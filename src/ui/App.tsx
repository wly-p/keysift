import { type ButtonHTMLAttributes, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { baseOf, groupsOf, planOf, toPicks, usedBases } from '../core/names.ts';
import { parsePath } from '../core/path.ts';
import { checkRecipe, jsonlProblem, recipeWarnings, type FieldRule, type Indent, type Output, type Recipe } from '../core/recipe.ts';
import { Selection } from '../core/select.ts';
import { both, textOf, type Text } from '../core/text.ts';
import type { Line } from '../core/view.ts';
import { andWhere, literal, parseWhere, wherePath, type FieldRef } from '../core/where.ts';
import { UNITS } from '../core/writers.ts';
import { Cancelled, request, WorkerError, type Job } from '../worker/client.ts';
import type { Preview } from '../core/preview.ts';
import type { OpenResult } from '../worker/protocol.ts';
import { copyLater, copyNow } from './copy.ts';
import { findAll, hiddenLines, litLines, type Hit } from './find.ts';
import { GLOBE, MOON, RAW, SUN, SWAP, TIDY, TRASH } from './icons.tsx';
import { RawView, TidyView } from './JsonView.tsx';
import { Result, useAway, type Shot } from './Result.tsx';
import { language, narrow, say, setLanguage, setTheme, systemDark, t, theme, touch } from './settings.ts';
import { Two } from './Two.tsx';
import { Where } from './Where.tsx';

declare const __VERSION__: string;
const RELEASES = 'https://github.com/wly-p/keysift/releases';

interface Problem { message: Text; context?: string }
interface Busy { label: Text; bytes: number; total: number; cancel(): void }
interface Doc { blob: Blob; name: string; pasted: boolean }
/** 按「清除」時留下的內容，供復原 */
interface Work { doc: Doc; info: OpenResult; query: string; good: string; fields: FieldRule[]; output: Output; past: Blob[] }
type SavePicker = (o: { suggestedName: string }) => Promise<FileSystemFileHandle>;

const savePicker = (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker?.bind(window);
const size = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} KB` : `${n} B`);
const num = (n: number) => n.toLocaleString();
const problemOf = (e: unknown): Problem => ({ message: textOf(e), context: e instanceof WorkerError ? e.context : '' });
const safeName = (s: string) => s.replace(/[\\/:*?"<>|]/g, '_');
/** 貼上的內容超過這個大小就不放回輸入框，避免畫面變慢 */
const EDITABLE = 1e6;
const INDENTS: [Indent, Text, Text][] = [
  ['2', both('2 格', '2 spaces'), both('縮排 2 格', '2 spaces')], ['4', both('4 格', '4 spaces'), both('縮排 4 格', '4 spaces')],
  ['tab', both('Tab', 'Tab'), both('縮排 Tab', 'Tab')], ['min', both('壓縮', 'None'), both('壓縮成一行', 'None (one line)')],
];
/** 英文的複數 */
const some = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
const PASTE_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘V' : 'Ctrl+V';
const SAMPLE = `{"id":"req-88","meta":{"id":"m-1","total":4},
"data":{
      "orders":[
  {"id":10023,"user":{"id":7,"name":"林雅婷","phone":"0912345678"},
        "items":[{"id":1,"sku":"A1","price":110},{"id":2,"sku":"B2","price":20}],"paid":true},
  {"id":10024, "user":{"id":9,"name":"陳志明","phone":"0922111333"},"items":[{"id":1,"sku":"C3","price":560}],"paid":false},
{ "id":10025,
     "user":{"id":7,"name":"林雅婷","phone":"0912345678"},"items":[],"paid":true},
      {"id":10026,"user":{"id":12,"name":"王小美","phone":"0933555777"},"items":[{"id":1,"sku":"A1","price":110}],"paid":true}
  ],
 "customers":[{"id":7,"name":"林雅婷","level":"gold"},{"id":9,"name":"陳志明",
   "level":"basic"}]}}`;
const SAMPLE_EN = SAMPLE.replaceAll('林雅婷', 'Emma Chen').replaceAll('陳志明', 'David Lin').replaceAll('王小美', 'Grace Wang');
const START: Output = { format: 'json', shape: 'nested', indent: '2', bom: true, escapeFormula: false };

function check(query: string, known: FieldRef[]): { fields: FieldRef[]; error: Text | null } {
  try { return { fields: parseWhere(query, known).fields, error: null }; } catch (e) { return { fields: [], error: textOf(e) }; }
}

function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

/** 顯示按下去會變成的樣子 */
/** 只有圖示的按鈕，滑過去或用鍵盤移到時立刻顯示名稱 */
function Tool({ name, className = 'ico', ...rest }: { name: string } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button className={className} aria-label={name} data-tip={name} {...rest} />;
}

export function App() {
  // 語言與深淺色存在 settings.ts，改變時整頁重畫
  const [, repaint] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const watched = [systemDark, narrow, touch];
    for (const m of watched) m.addEventListener('change', repaint);
    return () => { for (const m of watched) m.removeEventListener('change', repaint); };
  }, []);
  const dark = theme() === 'dark', otherTheme = dark ? t('切換成淺色', 'Switch to light') : t('切換成深色', 'Switch to dark');
  const [doc, setDoc] = useState<Doc | null>(null);
  const [info, setInfo] = useState<OpenResult | null>(null);
  const [draft, setDraft] = useState('');
  const [cleared, setCleared] = useState<Work | null>(null);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  /** 左邊的提示，與右下角的完成訊息 */
  const [tip, setTip] = useState<Text | null>(null);
  const [notice, setNotice] = useState<Text | null>(null);
  const [asIs, setAsIs] = useState(false);
  const [find, setFind] = useState({ text: '', regex: false, matchCase: false });
  const [put, setPut] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [now, setNow] = useState(0);
  const [past, setPast] = useState<Blob[]>([]);
  /** 使用者選到的 key，整包只有一筆 */
  const [chosen, setChosen] = useState<FieldRule[]>([]);
  /** query 是輸入框裡的文字，good 是最後一個寫對的條件 */
  const [query, setQuery] = useState('');
  const [good, setGood] = useState('');
  const [output, setOutput] = useState<Output>(START);
  const [shot, setShot] = useState<Shot | null>(null);
  const [slow, setSlow] = useState(false);
  const [previewProblem, setPreviewProblem] = useState<Problem | null>(null);
  const [menu, setMenu] = useState<'indent' | 'export' | null>(null);
  /** 窄螢幕目前看哪一邊；寬螢幕兩邊都顯示 */
  const [side, setSide] = useState<'source' | 'result'>('source');
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const turn = useRef(0);
  /** 最近一次工作是真的出錯，不是取消 */
  const failed = useRef(false);
  useAway(menu !== null, () => setMenu(null));

  const rows = info?.rows ?? [];
  const working = busy !== null;
  const typed = useMemo(() => check(query, rows), [query, rows]);
  const selection = useMemo(() => new Selection(rows), [info]);
  const flat = output.format === 'csv' || output.shape === 'flat';
  const fields = useMemo(() => (flat ? selection.leaves(chosen) : chosen), [flat, selection, chosen]);
  const where = useMemo(() => check(good, rows).fields, [good, rows]);
  const recipe = useMemo<Recipe>(() => ({ version: 2, name: '', fields, where: good, output }), [fields, good, output]);
  const issues = useMemo(() => checkRecipe(recipe), [recipe]);
  const warnings = useMemo(() => recipeWarnings(recipe), [recipe]);

  const picked = useMemo(() => selection.covered(chosen), [selection, chosen]);

  /** 執行一件有進度、可取消的工作；失敗、取消或被新的工作取代時回傳 null */
  async function track<T>(label: Text, total: number, start: (onProgress: (n: number) => void) => Job<T>): Promise<T | null> {
    const id = ++turn.current;
    const job = start((bytes) => { if (id === turn.current) setBusy((b) => (b ? { ...b, bytes } : b)); });
    setBusy({ label, bytes: 0, total, cancel: job.cancel });
    setProblem(null);
    setNotice(null);
    failed.current = false;
    try {
      const r = await job.result;
      return id === turn.current ? r : null;
    } catch (e) {
      if (id !== turn.current) return null;
      if (e instanceof Cancelled) setNotice(both(`已取消${label.zh}`, `${label.en} canceled`));
      else { failed.current = true; setProblem(problemOf(e)); }
      return null;
    } finally {
      if (id === turn.current) setBusy(null);
    }
  }
  const openBlob = (d: Doc) => track(both('讀取', 'Loading'), d.blob.size, (p) => request('open', { file: d.blob, name: d.name, mergePaths: [] }, p));

  /** 換成一份新的資料。結構相同時沿用已選的 key，條件清空。 */
  async function load(next: Doc): Promise<boolean> {
    const r = await openBlob(next);
    if (!r) return false;
    const known = new Set(r.rows.map((x) => x.path));
    const kept = chosen.filter((f) => known.has(f.path));
    setDoc(next);
    setInfo(r);
    setShot(null);
    setChosen(kept);
    changeQuery('', r.rows);
    setCleared(null);
    setPast([]);
    setNow(0);
    setDraft('');
    let note: Text | null = null;
    if (next.pasted && !asIs && !r.view.truncated && next.blob.size <= EDITABLE) {
      const before = (await next.blob.text()).trim().split('\n').length, after = r.view.lines.length;
      if (before !== after) note = both(`已自動排版：${num(before)} 行 → ${num(after)} 行`, `Formatted: ${some(before, 'line')} → ${some(after, 'line')}`);
    }
    setTip(note);
    return true;
  }
  async function loadText(text: string) {
    if (!text.trim()) { turn.current++; setBusy(null); setProblem(null); return; }
    const ok = await load({ blob: new Blob([text]), name: 'pasted', pasted: true });
    // 內容有錯：留在輸入框讓使用者改，原本的資料可以復原
    if (!ok && failed.current && doc) { clear(); if (text.length <= EDITABLE) setDraft(text); }
  }
  const loadFile = (f: File) => load({ blob: f, name: f.name, pasted: false });

  function clear() {
    if (doc && info) setCleared({ doc, info, query, good, fields: chosen, output, past });
    setDoc(null);
    setInfo(null);
    setShot(null);
    changeQuery('', []);
    setPast([]);
    setTip(null);
    setNotice(null);
    setDraft('');
    setSide('source');
  }
  function restore() {
    const w = cleared!;
    turn.current++;
    setBusy(null);
    setProblem(null);
    setDoc(w.doc);
    setInfo(w.info);
    setQuery(w.query);
    setGood(w.good);
    setChosen(w.fields);
    setOutput(w.output);
    setPast(w.past);
    setCleared(null);
    setDraft('');
    setTip(both('已復原', 'Restored'));
  }

  // 不管焦點在哪裡，直接貼上就載入；在一般輸入框裡貼上則照常
  const onPaste = useRef<(e: ClipboardEvent) => void>(() => {});
  onPaste.current = (e) => {
    const el = e.target as HTMLElement;
    if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.id !== 'paste') return;
    const file = e.clipboardData?.files[0];
    const text = e.clipboardData?.getData('text/plain') ?? '';
    if (!file && !text) return;
    // 輸入框已有內容時，貼上是在修改那段內容
    if (el.id === 'paste' && draft && text) return;
    e.preventDefault();
    if (!text) { void loadFile(file!); return; }
    if (!doc) setDraft(text.length <= EDITABLE ? text : '');
    void loadText(text);
  };
  useEffect(() => {
    const f = (e: ClipboardEvent) => onPaste.current(e);
    window.addEventListener('paste', f);
    return () => window.removeEventListener('paste', f);
  }, []);
  // 在輸入框裡打字或修改：停下來就試著讀取
  const typing = useRef(0);
  function edit(text: string) {
    setDraft(text);
    clearTimeout(typing.current);
    typing.current = window.setTimeout(() => void loadText(text), 400);
  }

  function changeQuery(q: string, known: FieldRef[] = rows) {
    setTip(null); // 換成說明變暗意思的文字
    setQuery(q);
    if (!check(q, known).error) setGood(q);
  }
  function addFilter(l: Line) {
    const path = wherePath(parsePath(l.path!));
    changeQuery(andWhere(good, l.type === 'null' ? `${path} IS NULL` : `${path} = ${literal(l.type, l.text)}`));
  }
  function togglePath(path: string) {
    const on = picked.has(path), base = baseOf(parsePath(selection.canon(path)));
    setChosen(selection.toggle(chosen, path));
    if (!on && base && base !== output.list) setOutput({ ...output, list: base, level: undefined });
  }

  const baseName = () => (doc!.pasted ? 'keysift' : doc!.name.replace(/\.[^.]+$/, ''));
  // ---- 左邊：過濾、搜尋、取代 ----
  const view = info?.view;
  const lines = view?.lines ?? [];
  // 預覽更新但濾掉的資料沒變時，左邊不重算，搜尋位置才不會跳掉
  const hiddenKey = shot ? JSON.stringify([shot.preview.hidden, shot.preview.noMatch]) : '[{},false]';
  const off = useMemo(() => { const [h, none] = JSON.parse(hiddenKey); return hiddenLines(lines, h, none); }, [lines, hiddenKey]);
  const dims = useMemo(() => off.some(Boolean), [off]);
  // 搜尋時不看條件，改條件才不會讓搜尋位置跳掉
  const skip = replacing ? off : null;
  const found = useMemo<{ hits: Hit[]; error: Text | null }>(() => {
    try { return { hits: findAll(lines, skip, find, put, replacing), error: null }; } catch (e) { return { hits: [], error: textOf(e) }; }
  }, [lines, skip, find, put, replacing]);
  const { hits } = found;
  const at = hits.length ? now % hits.length : 0;
  /** 內容比左邊顯示的多時，看不到符合的值也可能在後面 */
  const canAll = hits.length > 0 || (!!view?.truncated && !!find.text && !found.error);
  const step = (d: number) => { if (hits.length) setNow((at + d + hits.length) % hits.length); };
  const look = (patch: Partial<typeof find>) => { setFind({ ...find, ...patch }); setNow(0); setTip(null); };
  /** 內容比左邊顯示的多時，列出只出現在後面的 key */
  const later = useMemo(() => {
    if (!view?.truncated || !find.text || find.regex || replacing) return [];
    const seen = new Set(lines.map((l) => l.pick)), q = find.text.toLowerCase();
    return rows.filter((r) => !seen.has(r.path) && r.values.length > 0 && r.path.toLowerCase().includes(q)).slice(0, 20);
  }, [view, find, replacing, lines, rows]);

  async function reopen(blob: Blob): Promise<boolean> {
    const next = { ...doc!, blob };
    const r = await openBlob(next);
    if (!r) return false;
    setDoc(next);
    setInfo(r);
    return true;
  }
  /** 剛改條件、還不知道哪些資料符合時，不能逐個取代 */
  const settled = !good || shot?.recipe.where === good;
  async function swap(one: boolean) {
    if (!doc || working || !(one ? hits.length && settled : canAll)) return;
    const h = hits[at];
    const only = one && h ? { at: lines[h.line]!.at, nth: h.nth } : undefined;
    const r = await track(both('取代', 'Replacing'), doc.blob.size, (p) => request('replace', { request: { find, put, where: only ? '' : good, only } }, p));
    if (!r) return;
    if (!r.count) { setTip(both('整份檔案裡都沒有符合的值', 'No matching value in the whole file')); return; }
    const before = doc.blob;
    if (!(await reopen(r.blob))) return;
    setPast([...past, before].slice(-20));
    // 新的文字裡可能又有符合的內容，逐個取代時要跳過，才不會重複改到
    const again = one && h ? findAll([{ ...lines[h.line]!, key: null, type: 'string', text: h.put }], null, find, '', true).length : 0;
    setNow(one ? at + again : 0);
    setTip(both(`已取代 ${num(r.count)} 處`, `Replaced ${some(r.count, 'match', 'matches')}`));
  }
  async function undo() {
    if (!past.length || working || !(await reopen(past.at(-1)!))) return;
    setPast(past.slice(0, -1));
    setTip(both('已復原', 'Restored'));
  }

  // ---- 右邊：預覽 ----
  const previewKey = JSON.stringify([fields, good, { ...output, indent: '', bom: 0, escapeFormula: 0 }]);
  useEffect(() => {
    if (!info || working || issues.length) return;
    let job: Job<Preview> | null = null, live = true;
    const wait = setTimeout(() => setSlow(true), 600);
    const timer = setTimeout(() => {
      job = request('preview', { recipe });
      job.result.then(
        (preview) => { if (!live) return; clearTimeout(wait); setSlow(false); setPreviewProblem(null); setShot({ preview, recipe, plan: planOf(recipe, where) }); },
        (e) => { if (!live || e instanceof Cancelled) return; clearTimeout(wait); setSlow(false); setShot(null); setPreviewProblem(problemOf(e)); },
      );
    }, shot ? 120 : 0);
    return () => { live = false; clearTimeout(wait); clearTimeout(timer); setSlow(false); job?.cancel(); };
    // previewKey 已涵蓋會影響結果的設定
  }, [previewKey, info, working, issues.length]);

  const isCsv = output.format === 'csv', nested = !isCsv && output.shape === 'nested';
  const picks = useMemo(() => toPicks(issues.length ? [] : fields), [fields, issues]);
  const groups = useMemo(() => groupsOf(picks, where), [picks, where]);
  const plan = useMemo(() => planOf({ ...recipe, fields: picks.map((p) => p.rule) }, where), [recipe, picks, where]);
  const group = plan.group;
  const used = usedBases(where);
  const total = (base: string) => rows.find((r) => r.path === base)?.count ?? 0;
  const countOf = (base: string) => shot?.preview.counts.find((c) => c.base === base);
  const complete = !shot || shot.preview.complete;
  const filtered = (base: string) => where.length > 0 && used.every((b) => b === base);
  const records = (shown: string, n: number) => both(`${shown} 筆`, `${shown} ${n === 1 ? 'record' : 'records'}`);
  const part = (kept: number, seen: number) => { const r = records(`${num(kept)} / ${num(seen)}`, seen); return complete ? r : both(`前面 ${r.zh}`, `first ${r.en}`); };
  const tally = (base: string) => {
    if (!filtered(base)) return records(num(total(base)), total(base));
    const c = countOf(base);
    return c ? part(c.kept, c.seen) : records(num(total(base)), total(base));
  };
  // 剛改條件、結果還沒算好時，先維持上一次的筆數，不用舊數字配新條件
  const lastStatus = useRef<Text>(both('', ''));
  const status = ((): Text => {
    if (!info) return both('', '');
    if (slow || (!shot && !previewProblem)) return both('計算中…', 'Working…');
    if (shot && shot.recipe !== recipe && shot.recipe.where !== good) return lastStatus.current;
    if (group) return part(shot?.preview.rows.kept ?? 0, shot?.preview.rows.seen ?? 0);
    const bases = used.length ? used : [...new Set(picks.map((p) => baseOf(p.segs)))].filter(Boolean);
    const each = bases.slice(0, 2).map((b) => ({ b, n: tally(b) }));
    return both(each.map(({ b, n }) => `${b} ${n.zh}`).join('、'), each.map(({ b, n }) => `${b} ${n.en}`).join(', '));
  })();
  lastStatus.current = status;
  /** 手機分頁上的筆數。條件還在算時先維持上一次的 */
  const lastBadge = useRef('');
  const badge = ((): string => {
    if (!info || (!fields.length && !where.length)) return '';
    if (!shot || (shot.recipe !== recipe && shot.recipe.where !== good)) return lastBadge.current;
    const count = (kept: number, seen: number) => `${num(kept)}/${num(seen)}${complete ? '' : '+'}`;
    if (group) { const { kept, seen } = shot.preview.rows; return where.length ? count(kept, seen) : num(total(group.base) || seen); }
    const bases = used.length ? used : [...new Set(picks.map((p) => baseOf(p.segs)))].filter(Boolean);
    // 選到好幾份清單或不在清單裡的 key 時，沒有單一的筆數，只標示有變化
    if (bases.length !== 1) return '✓';
    const c = countOf(bases[0]!);
    return filtered(bases[0]!) && c ? count(c.kept, c.seen) : num(total(bases[0]!));
  })();
  lastBadge.current = badge;
  const entire = !!info && !fields.length && !isCsv;
  const skipped = !fields.length && !used.length ? '' : used.length > 1
    ? t(`條件同時用到 ${used.join(' 和 ')}，這是兩份不同的清單，無法一起比對，所以目前沒有過濾`, `The condition uses ${used.join(' and ')}. These are separate lists and can’t be matched together, so nothing is filtered`)
    : group && used.length && used[0] !== group.base ? t(`條件只過濾 ${used[0]}，這份 ${group.base || '資料'} 會全部顯示`, `The condition only filters ${used[0]}. ${group.base || 'This data'} is shown in full`) : '';
  const guide = !info ? t('左邊貼上 JSON 後，結果會出現在這裡', 'Paste JSON on the left and the result appears here') : isCsv && group ? t('點欄位標題可以改名、脫敏', 'Click a column title to rename or mask it') : isCsv ? ''
    : entire ? t('還沒選 key，先顯示整份', 'No keys selected yet, showing everything') : output.indent === 'min' ? t('切回縮排才能點 key 修改', 'Turn indent back on to edit keys') : t('點 key 可以改名、脫敏', 'Click a key to rename or mask it');
  const ready = !!info && !working && !issues.length && !previewProblem && (!isCsv || !!group);
  const lineProblem = info ? jsonlProblem(recipe, info.format === 'jsonl' || rows.some((r) => r.path === '[]')) : '';

  const done = (what: Text, r: { records: number; bytes: number; errorCount: number }) => both(
    `${what.zh} ${r.records ? `${num(r.records)} 筆，` : ''}${size(r.bytes)}${r.errorCount ? `；略過 ${num(r.errorCount)} 行格式錯誤的資料` : ''}`,
    `${what.en} ${r.records ? `${some(r.records, 'record')}, ` : ''}${size(r.bytes)}${r.errorCount ? `; skipped ${some(r.errorCount, 'invalid line')}` : ''}`,
  );
  async function doExport(format: Output['format']) {
    if (!doc) return;
    setMenu(null);
    const suggestedName = `${safeName(`${baseName()}-export`)}.${format}`;
    let handle: FileSystemFileHandle | null = null;
    if (savePicker) {
      try { handle = await savePicker({ suggestedName }); } catch (e) {
        if ((e as DOMException).name !== 'AbortError') setProblem(problemOf(e));
        return;
      }
    }
    const r = await track(both('匯出', 'Exporting'), doc.blob.size, (p) => request('export', { recipe: { ...recipe, output: { ...output, format } }, handle }, p));
    if (!r) return;
    if (r.blob) download(r.blob, suggestedName);
    const notes = [done(both('已匯出', 'Exported'), r)];
    if (r.formulaCells) notes.push(both(`${num(r.formulaCells)} 格以 = + - @ 開頭${output.escapeFormula ? "，已加上 '" : '，試算表可能當成公式'}`, `${some(r.formulaCells, 'cell')} starting with = + - @${output.escapeFormula ? ", ' was added" : ' may be read as formulas by spreadsheets'}`));
    setNotice(both(notes.map((n) => n.zh).join('；'), notes.map((n) => n.en).join('; ')));
  }
  /** 被瀏覽器擋下時留著內容，再按一次就能直接複製 */
  const held = useRef<{ key: string; blob: Blob; text: string; notice: Text } | null>(null);
  async function doCopy() {
    if (!doc) return;
    const key = JSON.stringify(recipe), kept = held.current;
    held.current = null;
    if (kept && kept.key === key && kept.blob === doc.blob) {
      setProblem(null);
      try { await copyNow(kept.text); setNotice(kept.notice); } catch {
        setProblem({ message: both('瀏覽器不允許寫入剪貼簿，請改用匯出檔案', 'The browser blocked clipboard access. Export a file instead') });
      }
      return;
    }
    // 剪貼簿內容不需要 BOM 與結尾的換行
    const job = track(both('複製', 'Copying'), doc.blob.size, (p) => request('export', { recipe: { ...recipe, output: { ...output, bom: false } }, handle: null }, p));
    const text = job.then(async (r) => { if (!r) throw new Cancelled(); return (await r.blob!.text()).replace(/\r?\n$/, ''); });
    const copied = copyLater(text).then(() => true, () => false); // 這行之前不可以有 await
    const r = await job;
    if (!r) return;
    const notice = done(both('已複製', 'Copied'), r);
    if (await copied) { setNotice(notice); return; }
    held.current = { key, blob: doc.blob, text: await text, notice };
    setProblem({ message: both('瀏覽器擋下了這次複製。內容已準備好，請再按一次複製', 'The browser blocked this copy. The result is ready, so press copy again') });
  }
  // 設定改變後，「已複製」就不再成立
  useEffect(() => setNotice(null), [previewKey, output.indent]);
  useEffect(() => { held.current = null; }, [previewKey, output.indent, doc]);

  const hint = replacing ? (where.length ? both('只取代值，而且只改目前條件內的資料', 'Replaces values only, within the current condition') : narrow.matches ? both('只取代值；要改 key 的名稱請到「結果」點 key', 'Replaces values only. To rename a key, tap it in Result') : both('只取代值；要改 key 的名稱請點右邊的 key', 'Replaces values only. To rename a key, click it on the right'))
    : dims ? both('點 key 加入結果，變暗的是不符合條件的', 'Click a key to add it. Shaded parts don’t match') : both('點 key 加入結果，點值加入條件', 'Click a key to add it, a value to filter by it');
  const lit = useMemo(() => litLines(lines, picked), [lines, picked]);
  const common = { picked, lit, hits, now: hits[at], replacing, onPick: togglePath, onFilter: addFilter };
  const unit = INDENTS.find((x) => x[0] === output.indent)![1];
  const kind = isCsv ? 'CSV' : 'JSON';
  const list = group && groups.length > 1 ? group.base : '', kept = group && complete && shot ? records(num(shot.preview.rows.kept), shot.preview.rows.kept) : null;
  const inEn = [list, kept?.en].filter(Boolean).join(', ');
  const copyLabel = both(['複製', list, kept?.zh, kind].filter(Boolean).join(' '), `Copy ${kind}${inEn && ` (${inEn})`}`);

  const showing = info ? side : 'source';
  const progress = busy && (
    <span className="progress" role="status">
      <Two {...busy.label} /> <progress max={busy.total || 1} value={busy.bytes} /> <i>{Math.min(100, Math.floor((busy.bytes / (busy.total || 1)) * 100))}%</i>
      <button onClick={busy.cancel}><Two zh="取消" en="Cancel" /></button>
    </span>
  );
  const problemText = problem && <><b>{say(problem.message)}</b> {problem.context && <code>{problem.context}</code>}</>;

  return (
    <div
      className={`app show-${showing}${info ? '' : ' empty'}${dragging ? ' dragging' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as globalThis.Node | null)) setDragging(false); }}
      onDrop={(e) => { e.preventDefault(); setDragging(false); const f = e.dataTransfer.files[0]; if (f) void loadFile(f); }}
    >
      <input ref={fileInput} id="file" type="file" hidden accept=".json,.jsonl,.ndjson,.txt,.log" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void loadFile(f); }} />

      <section className="left" aria-label="JSON">
        <header>
          <a className="name" href={RELEASES} target="_blank" rel="noreferrer" title={t('看每一版改了什麼', 'See what changed in each version')}><h1>KeySift</h1><span>v{__VERSION__}</span></a>
          {doc && !doc.pasted && <span className="file" title={doc.name}>{doc.name}{t('・', ' · ')}{size(doc.blob.size)}</span>}
          <div className="tools">
            {info && (
              <div className="looks" role="group" aria-label={t('左邊的顯示方式', 'View on the left')}>
                <Tool name={t('自動排版', 'Formatted')} aria-pressed={!asIs} onClick={() => { setAsIs(false); setTip(null); }}>{TIDY}</Tool>
                <Tool name={t('原樣', 'Original')} aria-pressed={asIs} onClick={() => { setAsIs(true); setTip(null); }}>{RAW}</Tool>
              </div>
            )}
            {(doc || draft) && <><Tool name={t('清除 JSON', 'Clear JSON')} disabled={working} onClick={() => { clear(); setProblem(null); }}>{TRASH}</Tool><span className="sep" /></>}
            <Tool name={t('English', '中文')} className="ico quiet" lang={t('en', 'zh-Hant')} onClick={() => { setLanguage(language() === 'zh' ? 'en' : 'zh'); repaint(); }}>{GLOBE}</Tool>
            <Tool name={otherTheme} className="ico quiet" onClick={() => { setTheme(dark ? 'light' : 'dark'); repaint(); }}>{dark ? SUN : MOON}</Tool>
          </div>
        </header>
        <div className="search">
          <div className="box">
            <input
              id="find" value={find.text} aria-label={t('搜尋 key 或值', 'Search keys or values')} placeholder={t('搜尋 key 或值', 'Search keys or values')} autoComplete="off" spellCheck={false} onChange={(e) => look({ text: e.target.value })}
              onKeyDown={(e) => { if (e.nativeEvent.isComposing) return; if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1); } else if (e.key === 'Escape') look({ text: '' }); }}
            />
            <div className="finds">
              <span className={found.error || !hits.length ? 'count none' : 'count'} role="status">{!find.text || !doc ? '' : hits.length ? `${num(at + 1)} / ${num(hits.length)}` : <Two {...(found.error ?? both('找不到', 'No match'))} />}</span>
              {find.text && doc && <>
                <Tool className="flag" name={t('上一個（Shift+Enter）', 'Previous (Shift+Enter)')} disabled={!hits.length} onClick={() => step(-1)}>↑</Tool>
                <Tool className="flag" name={t('下一個（Enter）', 'Next (Enter)')} disabled={!hits.length} onClick={() => step(1)}>↓</Tool>
              </>}
              <Tool className="flag" name={t('區分大小寫', 'Match case')} aria-pressed={find.matchCase} onClick={() => look({ matchCase: !find.matchCase })}>Aa</Tool>
              <Tool className="flag" name={t('使用正規表示式', 'Use regular expression')} aria-pressed={find.regex} onClick={() => look({ regex: !find.regex })}>.*</Tool>
              <span className="sep" />
              <Tool name={t('取代', 'Replace')} aria-expanded={replacing} onClick={() => { setReplacing(!replacing); setNow(0); setTip(null); }}>{SWAP}</Tool>
            </div>
          </div>
          {replacing && (
            <div className="replace">
              <input
                value={put} aria-label={t('取代成', 'Replace with')} placeholder={t('取代成（留空就是刪除）', 'Replace with (empty deletes)')} autoComplete="off" spellCheck={false} onChange={(e) => { setPut(e.target.value); setTip(null); }}
                onKeyDown={(e) => { if (e.nativeEvent.isComposing) return; if (e.key === 'Enter') { e.preventDefault(); void swap(true); } else if (e.key === 'Escape') setReplacing(false); }}
              />
              <button disabled={!hits.length || !settled || working} onClick={() => void swap(true)}><Two zh="取代這個" en="Replace this" /></button>
              <button className="mint" disabled={!canAll || working} onClick={() => void swap(false)}><Two zh={`全部取代${!canAll ? '' : view?.truncated ? '（整份）' : ` ${num(hits.length)} 處`}`} en={`Replace all${!canAll ? '' : view?.truncated ? ' (whole file)' : ` (${num(hits.length)})`}`} /></button>
            </div>
          )}
        </div>
        {later.length > 0 && (
          <div className="later">{narrow.matches ? <Two zh="上面沒顯示到，但檔案裡有：" en="Not shown here, but in the file:" /> : <Two zh="左邊沒顯示到，但檔案裡有：" en="Not shown on the left, but in the file:" />}
            {later.map((r) => <button key={r.path} aria-pressed={picked.has(r.path)} onClick={() => togglePath(r.path)}>{r.path}</button>)}
          </div>
        )}
        <div className="tip">
          {progress ?? <span role="status">{info ? <Two wrap {...(tip ?? hint)} /> : cleared ? <Two zh="已清除" en="Cleared" /> : ''}</span>}
          {!info && cleared && <button className="link" onClick={restore}><Two zh="復原" en="Undo" /></button>}
          {info && past.length > 0 && <button className="link" disabled={working} onClick={() => void undo()}><Two zh="復原取代" en="Undo replace" /></button>}
        </div>
        {info && problem && <p className="bar" role="alert">{problemText}</p>}
        {!info ? (
          <div className="paste">
            <textarea id="paste" autoFocus={!touch.matches} spellCheck={false} aria-label={t('貼上 JSON', 'Paste JSON')} value={draft} onChange={(e) => edit(e.target.value)} placeholder={touch.matches ? t('長按這裡，貼上 JSON', 'Long-press here to paste JSON') : t(`在這裡按 ${PASTE_KEY}，也可以把檔案拖進來`, `Press ${PASTE_KEY} here, or drop a file`)} />
            {problem && <p className="bad" role="alert">{say(problem.message)} {problem.context && <code>{problem.context}</code>}</p>}
            <div className="row">
              <button onClick={() => fileInput.current!.click()}><Two zh="選擇檔案" en="Choose file" /></button>
              <button className="link" onClick={() => void loadText(t(SAMPLE, SAMPLE_EN))}><Two zh="改用範例" en="Try a sample" /></button>
              <span>{t('支援 JSON 與 JSONL，內容只在這台裝置上處理', 'JSON and JSONL. Everything stays on this device')}</span>
            </div>
          </div>
        ) : asIs ? <RawView view={info.view} blob={doc!.blob} off={off} {...common} /> : <TidyView view={info.view} off={off} {...common} />}
      </section>

      <section className="right" aria-label={t('結果', 'Result')}>
        <Where query={query} problem={typed.error && (good ? both(`${typed.error.zh}（目前沿用上一個條件）`, `${typed.error.en} (still using the last valid condition)`) : typed.error)} rows={rows} onChange={changeQuery} />
        <div className="tabs">
          <button aria-pressed={!isCsv} onClick={() => setOutput({ ...output, format: 'json' })}>JSON</button>
          <button aria-pressed={isCsv} onClick={() => setOutput({ ...output, format: 'csv' })}><Two zh="表格" en="Table" /></button>
          {!isCsv && info && (
            <div className="shape">
              <div className="seg" role="group" aria-label={t('層級', 'Structure')}>
                <button aria-pressed={nested} title={'{ "user": { "id": 7 } }'} onClick={() => setOutput({ ...output, shape: 'nested' })}><Two zh="保留層級" en="Nested" /></button>
                <button aria-pressed={!nested} title={'{ "user_id": 7 }'} onClick={() => setOutput({ ...output, shape: 'flat' })}><Two zh="攤平" en="Flat" /></button>
              </div>
              <div className="holder" data-pop="opt">
                <button className="indent" aria-expanded={menu === 'indent'} aria-label={t(`縮排：${unit.zh}`, `Indent: ${unit.en}`)} onClick={() => setMenu(menu === 'indent' ? null : 'indent')}>{narrow.matches ? <Two zh={<b>{unit.zh}</b>} en={<b>{unit.en.replace('spaces', 'sp')}</b>} /> : <Two zh={<>縮排 <b>{unit.zh}</b></>} en={<>Indent <b>{unit.en}</b></>} />} <span aria-hidden="true">▾</span></button>
                {menu === 'indent' && (
                  <div className="pop options">
                    {INDENTS.map(([v, , label]) => <button key={v} className="item" aria-pressed={output.indent === v} onClick={() => { setOutput({ ...output, indent: v }); setMenu(null); }}><i>{output.indent === v ? '✓' : ''}</i><span>{say(label)}</span></button>)}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
        {group && groups.length > 1 && (
          <div className="choose" role="group" aria-label={t('選擇清單', 'Choose a list')}>
            <span className="full">{t(`你選的 key 來自 ${groups.length} 份清單，${isCsv ? '表格' : '攤平後'}一次只能放一份`, `Your keys come from ${groups.length} lists. ${isCsv ? 'A table' : 'Flat output'} can hold only one at a time`)}</span>
            <div className="seg code">{groups.map((g) => <button key={g.base} aria-pressed={g.base === group.base} onClick={() => setOutput({ ...output, list: g.base, level: undefined })}>{g.base}&nbsp; <Two {...tally(g.base)} /></button>)}</div>
          </div>
        )}
        {group && group.levels.length > 1 && (
          <div className="choose" role="group" aria-label={t('每一筆', 'Record level')}><Two zh="每一筆是一個" en="One record per" />
            <div className="seg code">{group.levels.map((l) => <button key={l} aria-pressed={l === plan.level} onClick={() => setOutput({ ...output, list: group.base, level: l })}>{l}</button>)}</div>
          </div>
        )}
        {skipped && <p className="note warn">{skipped}</p>}
        {issues.map((i) => <p key={i.zh} className="note error">{say(i)}</p>)}
        {warnings.map((w) => <p key={w.zh} className="note warn">{say(w)}</p>)}
        {previewProblem && <p className="note error">{say(previewProblem.message)} <code>{previewProblem.context}</code></p>}
        {info && info.errorCount > 0 && (
          <details className="note warn"><summary>{t(`有 ${num(info.errorCount)} 行格式錯誤，會略過`, `${some(info.errorCount, 'invalid line')} will be skipped`)}</summary>
            <ul>{info.errors.map((e, i) => <li key={i}>{say(e.message)} <code>{e.context}</code></li>)}</ul></details>
        )}
        {info && info.duplicateKeys.count > 0 && <p className="note warn">{t(`有 ${num(info.duplicateKeys.count)} 個重複的 key，結果採用最後一個，例如 ${info.duplicateKeys.paths.slice(0, 3).join('、')}`, `${some(info.duplicateKeys.count, 'duplicate key')}, the last one is used, e.g. ${info.duplicateKeys.paths.slice(0, 3).join(', ')}`)}</p>}
        <div className="status"><b role="status">{say(status)}</b><span>{guide}</span></div>
        {info && shot
          ? <Result shot={shot} fields={fields} rows={rows} unit={UNITS[output.indent]} canon={(p) => selection.canon(p)} onRemove={(path) => setChosen(selection.remove(chosen, path))}
              onChange={(path, patch) => setChosen(selection.own(chosen, path).map((f) => (f.path === path ? { ...f, ...patch } : f)))} />
          : <div className="out" />}
        <footer>
          {/* 左邊的進度與錯誤，窄螢幕停在「結果」時看不到，所以這裡也顯示 */}
          {info && (progress || problem) && <div className="echo">{progress}{problem && <p role="alert">{problemText}</p>}</div>}
          {fields.some((f) => f.mask) && <p>{t('脫敏只處理有設定的 key，其他內容（例如備註）可能仍有個資，請自己檢查。', 'Only the keys you set are masked. Other content, such as notes, may still contain personal data. Please check it yourself.')}</p>}
          {notice && <p role="status"><b>{say(notice)}</b></p>}
          <div className="row">
            <button className="primary" disabled={!ready} onClick={() => void doCopy()}>{say(copyLabel)}</button>
            <div className="holder" data-pop="opt">
              <button disabled={!ready} aria-expanded={menu === 'export'} onClick={() => setMenu(menu === 'export' ? null : 'export')}><Two zh="匯出檔案" en="Export" /> ▾</button>
              {menu === 'export' && (
                <div className="pop options up wide">
                  {isCsv ? (
                    <>
                      <button className="item" onClick={() => void doExport('csv')}><i /><span>{t('CSV 檔', 'CSV file')}</span></button>
                      <hr />
                      <label className="check"><input type="checkbox" checked={output.bom !== false} onChange={(e) => setOutput({ ...output, bom: e.target.checked })} /> {t('讓 Excel 正確顯示中文（BOM）', 'Show non-English text correctly in Excel (BOM)')}</label>
                      <label className="check"><input type="checkbox" checked={!!output.escapeFormula} onChange={(e) => setOutput({ ...output, escapeFormula: e.target.checked })} /> {t('防止文字被當成公式（前面加 \'）', 'Stop text being read as formulas (adds \')')}</label>
                      <p>{!!shot?.preview.formulaCells && t(`預覽中有 ${shot.preview.formulaCells} 格可能被當成公式。`, `${some(shot.preview.formulaCells, 'cell')} in the preview may be read as formulas. `)}{t('Excel 直接開啟 CSV 會改動長數字與開頭的 0，請改用「資料 → 從文字」。', 'Opening a CSV directly in Excel changes long numbers and leading zeros. Use Data → From Text instead.')}</p>
                    </>
                  ) : (
                    <>
                      <button className="item" onClick={() => void doExport('json')}><i /><span>{t('JSON 檔', 'JSON file')}</span></button>
                      <button className="item" disabled={!!lineProblem} onClick={() => void doExport('jsonl')}><i /><span>{t('JSONL 檔（一行一筆）', 'JSONL file (one record per line)')}</span></button>
                      {lineProblem && <p>{say(lineProblem)}</p>}
                    </>
                  )}
                  {!savePicker && <p>{t('這個瀏覽器不支援直接寫入檔案，匯出大小會受記憶體限制。', 'This browser can’t write straight to a file, so export size is limited by memory.')}</p>}
                </div>
              )}
            </div>
          </div>
        </footer>
      </section>

      <nav className="sides" aria-label={t('切換畫面', 'Switch view')}>
        <button aria-pressed={showing === 'source'} onClick={() => setSide('source')}>{t('原始資料', 'Source')}</button>
        <button aria-pressed={showing === 'result'} disabled={!info} onClick={() => setSide('result')}>{t('結果', 'Result')}{badge && <span className="badge">{badge}</span>}</button>
      </nav>
    </div>
  );
}
