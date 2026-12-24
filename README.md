# KeySift

貼上 JSON，點出你要的 key，過濾、改名、脫敏後複製或匯出。不用寫程式，資料不離開你的瀏覽器。

*Paste JSON, click the keys you want, then filter, rename, mask and export. No code, and your data never leaves the browser. The interface is available in English and Traditional Chinese.*

## 可以做什麼

- **挑 key**：直接點 JSON 裡的 key，也可以點物件或陣列選整包
- **過濾**：用類似 SQL 的條件，路徑一律寫完整

  ```sql
  data.orders[].user.phone LIKE '0912*' AND data.orders[].paid = true
  ```

- **改名、脫敏**：代號、部分遮蔽或固定文字
- **搜尋、取代**：支援正規表示式，取代可以復原
- **輸出**：JSON、JSONL、CSV，可保留層級或攤平

## 隱私

- 沒有後端，也不使用分析工具、外部字型或 CDN。
- 網站用 CSP 的 `connect-src 'none'` 禁止程式對外連線，設定在 [`public/_headers`](public/_headers)。
- 瀏覽器只會記住深淺色與語言，不會儲存你的 JSON。

## 本機執行

需要 Node 22.18 以上。

```bash
npm ci
npm start
```

打開 http://localhost:4173 。

| 指令 | 用途 |
|---|---|
| `npm run dev` | 開發模式 |
| `npm test` | 執行測試 |
| `npm run build` | 型別檢查並輸出到 `dist` |

## 部署

推到 `master` 只會跑測試。`release` 只接受 PR 合併，合併後由 Cloudflare Workers 部署，並自動打上版號的 tag、建立 GitHub Release。

1. 升版號，新功能用 `minor`，修正用 `patch`：

   ```bash
   npm version patch --no-git-tag-version
   ```

2. commit 並推到 `master`。
3. 發一個 `master` → `release` 的 PR，檢查通過後用「Create a merge commit」合併。

PR 會先檢查這個版號的 tag 是否已存在，再跑測試和 build，沒過就不能合併。tag 和 Release 由 CI 建立，Release 的內容是上一版之後的 commit 標題。

自己架設時，在 Cloudflare 匯入 repo 並填入：

| 欄位 | 值 |
|---|---|
| Production branch | `release` |
| Build command | `npm test && npm run build` |
| Deploy command | `npx wrangler deploy` |

放到其他平台時，要自行設定 [`public/_headers`](public/_headers) 裡的標頭，否則不會有上面的連線限制。

## 開發

歡迎用 Issue 回報問題或提出想法。測試只用虛構資料，請不要提交或貼上真實檔案。

## 授權

[MIT](LICENSE)
