// 位元組 → 事件。詞法由 @streamparser/json 負責；這裡補上語法順序檢查、錯誤位置與 JSONL 逐行復原。
import { Tokenizer, TokenType } from '@streamparser/json';
import { both, TextError, type Text } from './text.ts';

export type ScalarType = 'string' | 'number' | 'boolean' | 'null';
export type Format = 'json' | 'jsonl';

export interface Handler {
  /** at 是這個符號在檔案中的位元組位置；JSONL 補上的最外層陣列沒有位置 */
  startObject(at?: number): void;
  endObject(at?: number): void;
  startArray(at?: number): void;
  endArray(at?: number): void;
  key(k: string, at?: number): void;
  /** number 的 text 是檔案中的原始文字 */
  scalar(type: ScalarType, text: string, at?: number): void;
  /** JSONL：一行成功結束 */
  commitLine?(): void;
  /** JSONL：這一行有錯，撤銷它造成的所有影響 */
  rollbackLine?(): void;
}

export class JsonError extends TextError {
  offset: number;
  line?: number;
  column?: number;
  context?: string;
  constructor(zh: string, en: string, offset: number) {
    super(zh, en);
    this.offset = offset;
  }
}

/** 第一個值獨佔一行、下一行又有新的值：其實是 JSONL */
export class LooksLikeJsonl extends Error {}

export const MAX_DEPTH = 2000;

class RawTokenizer extends Tokenizer {
  // 保留數字原始文字，不轉成 number
  override parseNumber(s: string): number {
    return s as unknown as number;
  }
}

const VALUE = 0, VALUE_OR_END = 1, KEY = 2, KEY_OR_END = 3, COLON = 4, COMMA_OR_END = 5, DONE = 6;
const EXPECTED: Text[] = [
  both('一個值', 'a value'), both('一個值或 ]', 'a value or ]'), both('用雙引號包住的 key', 'a key in double quotes'), both('用雙引號包住的 key 或 }', 'a key in double quotes or }'),
  both('冒號 :', 'a colon :'), both('逗號或結尾括號', 'a comma or a closing bracket'), both('檔案結尾', 'the end of the file'),
];

export class JsonReader {
  private tok!: RawTokenizer;
  private tokBase = 0;
  private pos = 0;
  private head: Uint8Array | null = new Uint8Array(0);
  private state = VALUE;
  private stack: boolean[] = []; // true = 陣列
  private skipping = false;
  private hasTokens = false;
  private sawNewlineAfterRoot = false;
  private rootMultiline = false;
  errors: JsonError[] = [];
  errorCount = 0;
  private handler: Handler;
  private format: Format;

  constructor(handler: Handler, format: Format) {
    this.handler = handler;
    this.format = format;
    this.resetTokenizer(0);
    if (format === 'jsonl') handler.startArray();
  }

  private resetTokenizer(base: number) {
    this.tokBase = base;
    this.tok = new RawTokenizer();
    this.tok.onToken = (t) => this.onToken(t.token, t.value as unknown as string, this.tokBase + t.offset);
    this.tok.onError = (e) => { throw e; };
    this.tok.onEnd = () => {};
  }

  write(chunk: Uint8Array): void {
    if (this.head) {
      // 檔頭 BOM 可能被切段，先湊滿 3 個位元組
      const joined = new Uint8Array(this.head.length + chunk.length);
      joined.set(this.head);
      joined.set(chunk, this.head.length);
      if (joined.length < 3) { this.head = joined; return; }
      this.startBody(joined);
      return;
    }
    this.body(chunk);
  }

  private startBody(bytes: Uint8Array) {
    this.head = null;
    if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
      throw new JsonError('這是 UTF-16 檔案，請先轉成 UTF-8', 'This file is UTF-16. Convert it to UTF-8 first', 0);
    }
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      this.pos = 3;
      this.resetTokenizer(3);
      bytes = bytes.subarray(3);
    }
    this.body(bytes);
  }

  private body(chunk: Uint8Array) {
    if (this.format === 'json') {
      this.feedJson(chunk);
      return;
    }
    // 合法的 JSON 字串內不會有原始換行，所以可以直接用 \n 切行
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(10, start);
      const end = nl < 0 ? chunk.length : nl + 1;
      if (!this.skipping) {
        try {
          this.feed(chunk.subarray(start, end));
          if (nl >= 0) this.finishLine(this.pos + end - start - 1);
        } catch (e) {
          this.lineError(e);
          this.skipping = true;
        }
      }
      this.pos += end - start;
      if (nl >= 0 && this.skipping) {
        this.skipping = false;
        this.resetTokenizer(this.pos);
      }
      start = end;
    }
  }

  private feedJson(chunk: Uint8Array) {
    // 只在根節點結束前後需要知道有沒有換行，用來辨認 JSONL
    if (!this.rootMultiline) {
      let from = 0;
      let nl: number;
      while (!this.rootMultiline && (nl = chunk.indexOf(10, from)) >= 0) {
        this.feed(chunk.subarray(from, nl + 1));
        this.pos += nl + 1 - from;
        from = nl + 1;
        if (this.state === DONE) this.sawNewlineAfterRoot = true;
        else if (this.hasTokens) this.rootMultiline = true;
      }
      chunk = chunk.subarray(from);
    }
    if (chunk.length) this.feed(chunk);
    this.pos += chunk.length;
  }

  private feed(bytes: Uint8Array) {
    try {
      this.tok.write(bytes);
    } catch (e) {
      throw this.translate(e);
    }
  }

  private translate(e: unknown): Error {
    if (e instanceof JsonError || e instanceof LooksLikeJsonl) return e;
    const msg = e instanceof Error ? e.message : String(e);
    const m = /^Unexpected "([\s\S]*)" at chunk position "\d+" \(absolute position "(\d+)"\)/.exec(msg);
    if (m) {
      const ch = m[1]!;
      const shown = ch === '\n' ? both('換行', 'line break') : ch < ' ' ? both('控制字元', 'control character') : both(`「${ch}」`, `“${ch}”`);
      return new JsonError(`不合法的字元：${shown.zh}`, `Unexpected character: ${shown.en}`, this.tokBase + Number(m[2]));
    }
    if (/utf-8/i.test(msg)) return new JsonError('含有不是 UTF-8 的位元組', 'Contains bytes that are not UTF-8', this.tokBase + this.tokenizerOffset());
    return new JsonError(`無法解析：${msg}`, `Can’t parse: ${msg}`, this.tokBase + this.tokenizerOffset());
  }

  private tokenizerOffset(): number {
    return Math.max(0, (this.tok as unknown as { offset: number }).offset);
  }

  end(): void {
    if (this.head) this.startBody(this.head);
    if (this.format === 'jsonl') {
      if (!this.skipping) {
        try {
          this.feed(new Uint8Array([10])); // 讓行尾的數字結束
          this.finishLine(this.pos);
        } catch (e) {
          this.lineError(e);
        }
      }
      this.handler.endArray();
      return;
    }
    this.feedEnd();
    if (this.state !== DONE) {
      const want = EXPECTED[this.state]!;
      throw this.hasTokens ? new JsonError(`內容在中途結束，後面應該還有${want.zh}`, `The content ends too early. Expected ${want.en}`, this.pos) : new JsonError('檔案是空的', 'The file is empty', this.pos);
    }
  }

  private feedEnd() {
    // 補一個空白讓根節點的數字結束；若停在字串或字面值中間，一律回報為中途結束
    try {
      this.tok.write(new Uint8Array([32]));
      this.tok.end();
    } catch (e) {
      if (e instanceof JsonError || e instanceof LooksLikeJsonl) throw e;
      throw new JsonError('內容在中途結束', 'The content ends too early', this.pos);
    }
  }

  private finishLine(offset: number) {
    if (!this.hasTokens) return; // 空行
    if (this.state !== DONE) throw new JsonError(`這一行沒有結束，後面應該還有${EXPECTED[this.state]!.zh}`, `This line isn’t complete. Expected ${EXPECTED[this.state]!.en}`, offset);
    this.handler.commitLine?.();
    this.state = VALUE;
    this.hasTokens = false;
  }

  private lineError(e: unknown) {
    if (!(e instanceof JsonError)) throw e;
    this.errorCount++;
    if (this.errors.length < 50) this.errors.push(e);
    this.handler.rollbackLine?.();
    this.stack.length = 0;
    this.state = VALUE;
    this.hasTokens = false;
  }

  private onToken(token: TokenType, value: string, offset: number) {
    const h = this.handler;
    const st = this.state;
    this.hasTokens = true;
    switch (token) {
      case TokenType.STRING:
        if (st === KEY || st === KEY_OR_END) { this.state = COLON; h.key(value, offset); return; }
        if (st > VALUE_OR_END) break;
        this.after(); h.scalar('string', value, offset); return;
      case TokenType.NUMBER:
        if (st > VALUE_OR_END) break;
        this.after(); h.scalar('number', value, offset); return;
      case TokenType.TRUE:
      case TokenType.FALSE:
        if (st > VALUE_OR_END) break;
        this.after(); h.scalar('boolean', token === TokenType.TRUE ? 'true' : 'false', offset); return;
      case TokenType.NULL:
        if (st > VALUE_OR_END) break;
        this.after(); h.scalar('null', 'null', offset); return;
      case TokenType.LEFT_BRACE:
      case TokenType.LEFT_BRACKET: {
        if (st > VALUE_OR_END) break;
        if (this.stack.length >= MAX_DEPTH) throw new JsonError(`巢狀超過 ${MAX_DEPTH} 層`, `Nested more than ${MAX_DEPTH} levels deep`, offset);
        const isArray = token === TokenType.LEFT_BRACKET;
        this.stack.push(isArray);
        this.state = isArray ? VALUE_OR_END : KEY_OR_END;
        if (isArray) h.startArray(offset); else h.startObject(offset);
        return;
      }
      case TokenType.RIGHT_BRACE:
        if (st !== KEY_OR_END && !(st === COMMA_OR_END && !this.stack.at(-1))) break;
        this.stack.pop(); this.after(); h.endObject(offset); return;
      case TokenType.RIGHT_BRACKET:
        if (st !== VALUE_OR_END && !(st === COMMA_OR_END && this.stack.at(-1))) break;
        this.stack.pop(); this.after(); h.endArray(offset); return;
      case TokenType.COLON:
        if (st !== COLON) break;
        this.state = VALUE; return;
      case TokenType.COMMA:
        if (st !== COMMA_OR_END) break;
        this.state = this.stack.at(-1) ? VALUE : KEY; return;
    }
    if (st === DONE && this.format === 'json' && this.sawNewlineAfterRoot && !this.rootMultiline) throw new LooksLikeJsonl();
    const want = st === DONE && this.format === 'jsonl' ? both('行尾', 'the end of the line') : EXPECTED[st]!;
    throw new JsonError(`這裡應該是${want.zh}`, `Expected ${want.en} here`, offset);
  }

  private after() {
    this.state = this.stack.length ? COMMA_OR_END : DONE;
  }
}
