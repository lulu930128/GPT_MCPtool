# Project Workspace V3 工程查詢

## 3.3 大型專案調查

完整和 compact 的高階入口使用同一個 schema。先讀取專案入口、可見 Git 異動及明示的 runtime，並行整理來源。每節保留時間和缺口。摘要的 P1 表示需先查證的不可用觀察，P2 表示高資源用量或錯誤紀錄。只在已登錄維護窗口內且角色符合時標記 EXPECTED_MAINTENANCE。其餘不可用觀察保留原因未知。請交叉比對最新維護收據、進度與發布狀態。關鍵字與反向匯入只供定位。

```json
{"root":"projects","project":"demo","target":"project_reading","host":true,"focus":["health","database"],"logs":{"paths":["demo/logs/run.log","demo/logs/run.log.1"],"levels":["ERROR","WARN"]},"databaseFile":{"path":"demo/data/sample.db"}}
```

- `logs`、`databaseFile` 可另指定已登錄的 root。各自按該 root 相對路徑查詢。前者按新到舊列出輪替檔，從尾端倒讀。時間篩選 since、until 接受帶時區 ISO 字串，未知時間另計。每頁預設 50，最高 200 筆，按頁統計。只輸出時間、層級、代碼、檔名、byte offset 與可辨識的 JSON phase、stage、table、status、event、reused、production、ok 欄位，需上下文再用 read_file。帶回 logs.cursor=nextCursor。檔案有增寫或輪替即要求重開快照。資料庫檔案只讀 metadata 與 WAL 大小，SQL 未驗。
- 新的程式分析先用受保護的檔案清單、Git tracked 與合法 untracked、pyvenv.cfg、site-packages 和目錄分類辨識候選。coverage.excluded 計錄剪枝項目，不是子樹檔案總數。outsideGitInventory 包含 Git 未列出的整個目錄。groups.ignored 僅計已走訪的忽略檔。Git 不可用時回報 unknown。可直接指定政策允許的 vendor 或 site-packages 路徑查相依程式。無新增 deny。
- 有 symbol 或 focus 時，先以既有 rg 在已篩選檔案中定位，宣告優先，並為 symbol 建立常見單行匯入索引。第一頁至多解析 150 檔，遇候選邊界先回傳，可用 pageFiles 指定至 operator 上限。單頁解析仍受檔數、bytes 與時間預算約束。candidateInputBytes 是交予 rg 的邏輯來源大小，sourceBytes 是實際解析讀取量。兩者都不代表實體磁碟 I/O。
- 讀取 sections 中 code.data。相同參數加 cursor=nextCursor 取得下一批檔，cursor=resultCursor 展開本批每類下一段結果，先收完需要的明細再換檔。計數、定義狀態與反向影響以本頁為準。remaining 為本次清單未解析數。UNKNOWN 或 inventoryIncomplete 不能宣告不存在。多頁需彙整所有 definitions。大型頁面分別檢查兩種游標。inspect_project 的預覽可改用相同範圍的 analyze_code 深查。
- 每次重新核對 root、Git 分支及 HEAD、候選路徑、檔案身分、大小及時間。程序內最多保留四份排序與一份 60 秒解析頁。換頁不重跑相同候選 rg，快取淘汰時重算。SOURCE_CHANGED_OR_INVALID_CURSOR 代表需從首批再查。非原子讀取無法防止所有併發變更，關鍵證據請以檔案 hash 再確認。
- Python 支援 package root、本地相對與常見標準庫，TS 支援純 JSON tsconfig 的 paths。外部套件是候選分類，沒有檢查安裝。動態匯入、跨頁多行、extends、JSONC 與完整語意一律不保證。matchingTestFiles 是關鍵字或識別字命中的測試候選，與已解析 tests 分列。
- inspect_git 的工作樹 diff、git_diff 和 git_diff_file 使用相同 cursor。保留 mode、project、path、includeUntracked，按 nextCursor 串接同檔 diff 片段。行數統計為當頁。異動清單、索引或檔案識別變動時重查。歷史 revision 仍使用 offset 和 length。

## 選擇入口

原有 `/mcp` 和 STDIO 保留完整工具。HTTP 另提供 `/mcp/compact`，沿用相同的認證與 root 政策。更換 endpoint 時重新 initialize，兩個路徑的 session ID 無法互用。Host 若只允許原本路徑，請沿用完整入口並重新探索工具。此版本沒有變更 tunnel 或 Host 設定。

精簡連線提供 `workspace_info`、`list_projects`、`list_dir`、`find_files`、`search_text`、`read_file`、`read_files`、`inspect_git` 及以下四個工具。讀檔只接受 inline。原件、資產、SQLite SQL、網路診斷、寫入與維護請用完整入口。精簡連線仍可研究原本 root 許可的 Git 和二進位檔案。此選項用於精簡操作介面，持有相同認證的客戶端仍能另行連接完整入口。

## 主機快照

`inspect_host({})` 一次讀取執行 Workspace 的主機。CPU 使用兩次系統計數差值，預設間隔 750 ms，可設定 `sampleMs` 為 250 到 2000。只查容量時可用 `{"sections":["memory","disks"]}`，省去 CPU 等待。每次呼叫只取一次快照，不在背景輪詢或保存歷史。

容量單位為 bytes，使用率為百分比。磁碟已用量採總量扣除剩餘空間 `freeBytes`，呼叫帳號可使用的空間另列 `availableBytes`。Windows 固定查詢 C、D 槽容量，不接受路徑、磁碟代號或命令。缺少磁碟、讀取逾時或計數無效會在該項回報 `UNAVAILABLE` 與原因，其餘可用資料保留為 `PARTIAL`。同時最多四次取樣，超過回報 `BUSY`。

### 3.2 的選用項目

| sections | 回傳範圍 |
| --- | --- |
| `overview` | 展開為 cpu、memory、disks、hardware、gpu，結果在各自欄位 |
| `cpu`、`memory`、`disks` | 預設三項。detail 設為 detailed 可列出前 256 個邏輯處理器各自的使用率 |
| `hardware` | CPU 型號、核心數、Windows 回報時脈、主機板、BIOS、每條 RAM 的容量與配置速度、作業系統、虛擬記憶體 |
| `gpu` | 顯示介面與驅動。現有 NVIDIA 驅動若提供 NVML，可另讀使用率、顯存、溫度、風扇百分比、時脈和功耗 |
| `storage` | 實體磁碟型號、介面、容量、Windows 健康摘要，以及 C、D 槽容量與讀寫 bytes/s。分開呈現，不推定磁碟與槽位對應 |
| `network` | 實體網卡、連線狀態、連線速率 bits/s 與收送 bytes/s。僅在名稱可唯一比對時關聯計數器 |
| `display` | 使用中桌面輸出的解析度、更新率、主顯示器，以及獨立的螢幕型號清單。兩個陣列的索引沒有對應保證 |
| `peripherals` | 目前 USB 裝置節點的描述、類別、狀態。複合設備可能包含多個節點 |
| `power` | 本次開機時長、供電來源、電池電量、電源計畫、交流電及電池模式睡眠設定秒數，0 表示不自動睡眠 |
| `processes` | 明確選用才回傳程序名稱及 CPU、私有工作集、I/O 讀寫排名。detail 可選 summary、standard、detailed，各回傳前 3、5、10 名 |
| `health` | 一次 CPU、記憶體、C、D 槽取樣。CPU 達 95%、其餘達 90% 標 HIGH，缺值為 UNKNOWN。此為單次提醒，無法判斷長期異常 |

例如查詢磁碟壓力可用 `{"sections":["health","storage","processes"],"detail":"summary"}`。程序 I/O 包含其他類型的讀寫，無法單憑排名斷定特定槽位的寫入來源。速率採 Windows 效能計數器的取樣窗口，`sampleMs` 只調整 CPU。各項並非同時觀測。

進階欄位在 Windows x64 透過原生 API 及固定的本機 WMI 查詢取得。每個請求最多一個 worker，同時上限兩個，約 8.5 秒後回報已取得項目及缺漏。無法讀取的數值為 null，未安裝必要介面或超過上限時檢查各項 status、reasons。沒有背景服務或自動提權，不傳回序號、網路位址、命令列、程序路徑或檔案。所有裝置及程序文字均為不受信任的資料。

## 三個查詢範例

初次接手專案可先用 `inspect_project`。

```json
{"root":"mcp_tools","project":"project_reading","detail":"summary"}
```

查符號的定義、引用及反向匯入影響時用 `analyze_code`。指定單檔只能觀察該檔案，查跨檔案影響請選包含上下游的共同目錄。

```json
{"root":"mcp_tools","path":"project_reading/src","symbol":"readProjectContext","depth":2}
```

需同時比對 Git 與 runtime 時用 `investigate`。

```json
{"root":"mcp_tools","project":"project_reading","symbol":"readProjectContext","focus":["readProjectContext"],"target":"project_reading","detail":"standard"}
```

- `project` 和 `path` 從指定 root 起算。可明示 `.`。新報告中的檔案路徑可直接交給相同 root 的 `read_file`。舊版程式分析工具保留掃描目錄相對路徑，與 `basePath` 合併後才是 root 相對路徑。
- `detail` 支援 summary、standard、detailed，每類最多 8、25、80 筆，並受 operator 限制。每一節最多 512 KiB。輸出超出上限會回報原因，可縮小範圍重查。
- `includeGit` 控制專案與調查工具的狀態查詢，預設開啟。`includeTests` 預設開啟，關閉後篩除分析結果中的測試檔，目錄掃描於排名前排除測試。`depth` 為反向匯入跳數，預設 2，最多 5。`focus` 最多六個不分大小寫的字面關鍵字。命中行為 OR 比對。
- 高階工程入口中 `target` 僅供 investigate。未指定 target 和 mapping 時不查已登錄服務。可選 project_reading 或七個已登錄的 MCP 診斷目標。請分別驗證元件與專案的關聯。執行中版本不能證明目前檔案已被載入。
- `summary.relatedFiles` 依本次回傳證據的交集排序，標示定義、引用、關鍵字、依賴、測試及變更。沒出現的檔案仍可能有變更。`sections` 各自附狀態、原因與時間。`gaps` 列出未完整的項目。狀態包括 COMPLETE、PARTIAL、UNVERIFIED、STALE、UNSUPPORTED、DENIED、FAILED。輸入和路徑不合法時直接回傳 MCP 錯誤。
- `code.data.coverage` 分開記錄掃描、顯示與排除的數量。預設優先 src、lib、app、packages、apps 和測試，跳過巢狀 .local，避免歷史回滾資料佔滿配額。可明示原有政策允許的子目錄。查詢大專案時先查看 scanTruncated，再縮小 path 重新查詢。
- TS、JS、Python 使用 lexical 分析。匯入分類為 internal、external、unresolved。解析結果依本次掃到的檔案判定，無完整型別、套件別名或動態派發資訊。同名定義會合併候選範圍並提示歧義。反向依賴僅指出可能受影響檔案。文件提供標題和續讀線索，package scripts 僅列名稱。所有內容皆為不可信的資料。

## 驗證

在隔離副本使用既有依賴，將 TEMP 及 TMP 設在元件外，執行 `npm test`。已建置時，可執行 `node --test dist/tests/engineering.test.js dist/tests/code-intelligence.test.js`。正式更新後用 `workspace_runtime_status` 核對 running build，再以 `workspace_info` 核對 toolProfile、engineeringTools。從所用 Host 重新列出工具並執行以上範例，另驗證 Host 和 tunnel 行為。

SQLite SQL 研究使用完整入口的 `inspect_sqlite`。PostgreSQL 與 Windows 的固定結構查詢見 [RuntimeDiagnostics](RuntimeDiagnostics.md)。
