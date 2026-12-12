# ChatGPT 掛載教學

3.2 沿用原本的工具名稱與總數。重新整理工具後，檢查 `inspect_host` 是否接受 `{"sections":["hardware","gpu","display"]}`，並以 `workspace_info` 核對契約 `2026-12-12.3`。外掛顯示的封裝版本與 MCP 服務版本分開管理。

刷新後先核對 `workspace_info` 的 applicationVersion、toolContractVersion 與 buildId，並在用戶端確認能列出 `inspect_project`、`analyze_code`、`investigate`、`inspect_host`。可用「請呼叫 inspect_host 查本機 CPU、記憶體、C 和 D 槽」驗證。新版工具需重新探索，已開啟對話可能保留舊清單。

診斷時比對刷新前後本機 `/health` 的 `httpSessions`。舊版握手下 `server/discover` 可能先收到 400，觀察 `discoveryProbes`、`created`、`toolListRequests` 與 `toolListHttp200` 的增量，分辨是否建立 session、請求清單及完成 HTTP 200 回應。計數是整個程序的合計，無法證明個別用戶端已採用新清單。

這個專案會在本機開一個預設 read-only 的 MCP endpoint，讓 ChatGPT 透過受控 tunnel 讀取 operator 明確設定的 allowlist roots。讀取工具省略 root 時使用 configured default root。受限寫入需另行啟用獨立 policy 與 HTTP token，並明確指定 root；設定與限制見 [受限寫入與修改](Write-Operations.md)。

## 1. 先建置一次

```powershell
cd C:\GPT_MCPtool\project_reading
npm install
npm run build
npm run smoke:http
```

`npm run smoke:http` 是一次性驗證命令。它會自動啟動 HTTP MCP server、檢查 `/health` 和 `/mcp`，然後自動關閉。

## 2. 正式 Runtime 與歷史托盤

正式 V2 由 MCP Control Center 的 `project_reading` 元件 Owner 維護。部署新 source 時先執行 `mcp_component_update_preview`，依預覽 digest 送出 `update_from_source`，以原 requestId 查終態收據。已運行的服務沿用現有 tunnel。以下為歷史 rollback tray 的路徑：

```text
C:\GPT_MCPtool\project_reading\scripts\start-tray.vbs
```

legacy rollback tray 會透過 component-owned lifecycle controller 準備本機 MCP server 與
Secure MCP Tunnel。正式單一托盤架構則由 MCP Control Center 呼叫同一個 controller。

右鍵點托盤圖示可以看到：

- `{MCP Name} | Server: Running | Tunnel: Ready`（狀態值依實際 health 動態更新）
- `Ensure runtime running`
- `Repair connectivity`
- `Restart MCP server`
- `Reload full runtime`
- `Stop full runtime`
- `Copy MCP URL`
- `Copy health URL`
- `Copy tunnel ID`
- `Open MCP health`
- `Open tunnel UI`
- `Open runtime logs`
- `Exit diagnostic tray only` 或 legacy 模式的 `Exit and stop full runtime`

本機 MCP URL：

```text
http://127.0.0.1:18787/mcp
```

健康檢查 URL：

```text
http://127.0.0.1:18787/health
```

## 3. 啟動 OpenAI Secure MCP Tunnel

這個專案已把 `tunnel-client` 安裝在：

```text
C:\GPT_MCPtool\project_reading\vendor\tunnel-client\tunnel-client.exe
```

tunnel profile 已建立在：

```text
C:\GPT_MCPtool\project_reading\.tunnel-client\project-workspace.yaml
```

建立新 profile 前，先從 ChatGPT/OpenAI 的 tunnel 設定取得自己的 tunnel ID：

```text
tunnel_<your-id>
```

把它放在目前 PowerShell session 的 `WORKSPACE_MCP_TUNNEL_ID`，或在
`scripts\tunnel.ps1 -Action Init` 時傳入 `-TunnelId`。已建立的 profile 會把
ID 保存在 ignored 的 `.tunnel-client` 目錄，不需要寫入 README。

先確認本機設定：

```powershell
cd C:\GPT_MCPtool\project_reading
npm run tunnel:selftest
npm run tunnel:key:status
npm run tunnel:doctor
```

啟動 tunnel 前，需要設定 OpenAI control-plane API key。建議不要把 plaintext key 放進專案檔或 YAML；這個專案支援 Windows DPAPI 加密保存。

如果目前 PowerShell session 已經有 `CONTROL_PLANE_API_KEY`：

```powershell
$env:CONTROL_PLANE_API_KEY = '你的 OpenAI runtime API key'
npm run tunnel:key:save-from-env
npm run tunnel:run
```

如果要用不顯示輸入內容的提示保存：

```powershell
npm run tunnel:key:save
```

保存位置：

```text
C:\GPT_MCPtool\project_reading\.secrets\control-plane-api-key.dpapi
```

這是 Windows DPAPI current-user encrypted 檔案，只給目前 Windows 使用者解密；`.secrets/` 已被 git ignore。

`npm run tunnel:run` 是手動長駐入口。正式環境由 MCP Control Center 呼叫元件 Owner 維護既有 tunnel；連線修復、core restart 與完整停止各使用對應 action。

歷史 tray 的開機啟動方式：

```powershell
npm run startup:install
```

這會在目前 Windows 使用者的 Startup 資料夾建立捷徑。之後登入 Windows 時會開 tray，並自動啟動 MCP server 和 tunnel。

## 4. 掛到 ChatGPT

ChatGPT 不能直接連到你電腦上的 `127.0.0.1`。請使用 OpenAI Secure MCP Tunnel，或另一個受控的 HTTPS tunnel。

建議流程：

1. 保持這個 server 只綁定 `127.0.0.1:18787`。
2. 從既有 Control Center 確認 `project_reading` 的 server 與 tunnel Ready。
3. 在 ChatGPT 的 connector 設定中建立 custom connector / MCP connector。
4. 連線方式選 `Tunnel` / `通道`，不要選 `伺服器 URL`。
5. 如果畫面列出 tunnel，就選你剛建立的 `Project Workspace`；如果要手動貼 ID，就填自己的值：

```text
tunnel_<your-id>
```

6. tunnel 的本機 MCP target 是：

```text
http://127.0.0.1:18787/mcp
```

7. 驗證方式若可選，使用 tunnel 預設流程；不要把私人 workspace MCP endpoint 無驗證公開成 `伺服器 URL`。
8. 連上後，請 ChatGPT 列出 tools，或直接呼叫 `workspace_info`。

`workspace_info` 會列出可用 root id。其他工具使用 `root` 欄位選擇範圍。
`denyPolicy` 是通用排除規則；`researchReadPolicy` 說明 workspace root 研究工具可讀的 Git、資料庫與 binary 例外。`WORKSPACE_MCP_ROOT_DENY_DIRS` 記錄個別 root 的額外目錄排除。Asset scope 與寫入權限各由其既有政策決定。

## Auth 注意事項

使用本機 Secure MCP Tunnel 時，重要安全邊界是：server 只 listen 在 `127.0.0.1`，而 tunnel 由你的 ChatGPT 帳號控制。

不要把這個 server 直接暴露到 public internet。如果你要部署到公開 HTTPS host，請先加正式 OAuth 或 ChatGPT connector 相容的 auth flow，再讓它讀私人 workspace。

## 連上後可以這樣問 ChatGPT

V3 可先問「請用 inspect_project 整理這個專案」，再以 analyze_code 追蹤符號，或用 investigate 一次比對 Git 與原始碼。完整入口保留既有能力。若連接器和 tunnel 支援指定子路徑，可另連 `/mcp/compact`，用 workspace_info 確認 toolProfile 為 compact。兩個入口沿用同一驗證設定，切換時重新建立 session。參考 [V3 範例與回報範圍](ProjectWorkspaceV3.md)。

下列參數範例使用已設定的 `mcp_tools` 與 `projects`。先呼叫 `workspace_info({})` 檢查實際 root、權限、`limits.text`、buildId 與契約，再以正式 MCP 的 `tools/list` 核對已註冊的 schema。

| 工具 | 範例參數 |
| --- | --- |
| `find_files` | `{"root":"mcp_tools","path":".git","pattern":"HEAD"}` |
| `read_file` | `{"root":"mcp_tools","path":".git/index","format":"binary","offset":0,"length":32}` |
| `read_file` 取資料庫檔頭 | `{"root":"projects","path":"Open Market Intelligence/data/execution-runtime/production.sqlite","format":"binary","length":16}` |
| `read_files` | `{"root":"mcp_tools","files":[{"path":"project_reading/README.md","maxLines":20},{"path":".git/HEAD"}]}` |
| `inspect_git` | `{"root":"mcp_tools","project":".","operation":"log","revision":"HEAD"}` |
| `inspect_sqlite` | `{"root":"projects","path":"Open Market Intelligence/data/execution-runtime/production.sqlite","operation":"overview"}` |
| `inspect_runtime` | `{"target":"project_reading","profile":"health"}` |
| `search_text` | `{"root":"mcp_tools","path":"project_reading/src","query":"findFiles","includeGlobs":["**/*.ts"],"excludeGlobs":["**/*.test.ts"],"fileKinds":["source"]}` |

V2 預設接受最大 1 GiB 的來源檔。每個文字視窗預設讀 600 行，最多 20,000 行。inline 與 Resource 讀回均須符合每筆完整 MCP 訊息 10 MiB 的預算。文字續頁帶上原 `snapshotId`，將 `nextStartLine/nextOffset` 傳入 `startLine/offset`。批次續頁保留原 `files`，傳 `fileIndex=nextFileIndex`。搜尋以原條件加 `cursor=nextCursor`。SQLite 的 SQL 查詢走唯讀 reader，檔頭範例僅取得磁碟 bytes。

要完整原件可傳 `delivery=resource`。保存回傳的 taskId，呼叫 `get_segmented_transfer` 等待 ready，再用 `list_segmented_transfer` 取得各頁 manifest，以 `resources/read` 下載各 part 或 range。依 offset 重組，驗每片及全檔 SHA-256，再以 `finish_segmented_transfer` 回報完成。1 GiB 隔離測試的結果見[驗收紀錄](ProjectWorkspaceV2Evidence.md)。

換版後若 Host 還顯示舊參數，由使用者刷新 GPT 端連接器。刷新後的工具發現與 Resource 讀回須在該 Host 驗證。
