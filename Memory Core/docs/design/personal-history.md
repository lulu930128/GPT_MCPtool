# 個人歷史與回顧

Memory Core 保留正式資料與版本，桌寵保留原始對話和形成收據。回顧由查詢即時推導。回顧問題、樣本、成長統計和建議一律不會自動寫成個人事實。

## 使用回顧

本機 V2 Viewer 上方的「我的回顧」提供月曆、年度比較、歷年今天、日期未定與主題查詢。點日期讀當日紀錄，雙擊明細回到原始紀錄。時間預設使用 Asia/Taipei。概略日期不會填成某一天的事件。跨月或跨年區間若與兩個期間重疊，兩段清單都能看到，請勿把清單筆數相加當成不同事件數。

年度比較對照所選年與前一年。計算的是可見紀錄筆數。只有具本人自述來源、未標爭議、已有發生日、已回報完成且未落在未來的項目會列入自述完成數。重複的報告不代表不同成果。歷程統計顯示證據版本與首末日期。進行中或受阻項目提供可以補記的問題，不判斷人格、健康或成就高低。

「歷年今天」採當地同月同日，排除今年、未確定日期、爭議、未完成和敏感內容。2 月 29 日只在閏年同日出現。若本人選擇開啟 `MEMORY_CORE_SHOW_ANNIVERSARIES=1`，V2 Viewer 啟動時自動開啟這個視窗。預設關閉，不會推播、播報或在背景打開桌寵。

## 時間與版本

`POST /api/v1/history/query` 只讀，接受 JSON。下例查詢 2025 年發生、且截至當年底已登錄的項目。

```json
{
  "start": "2025-01-01T00:00:00+08:00",
  "end": "2026-01-01T00:00:00+08:00",
  "known_at": "2025-12-31T23:59:59.999999+08:00",
  "timezone": "Asia/Taipei",
  "limit": 30
}
```

- 省略 `known_at` 會使用目前有效版本，包含後來的補記。指定時採截止點以前最後一個 Record revision，仍遵守現有封存與可見權限。歷史查詢不套用今天的關聯圖。附件、實體與關聯尚無完整跨表歷史快照。
- `start` 含，`end` 不含，事件期間採重疊比對。媒體已完成、無發生時間但有 `completed_on` 時，使用該日和查詢時區。日期未知另以 `undated_only` 查詢。登錄時間與來源時間分別在 `recorded_at` 和各來源的 `observed_at`。
- `effective_at` 查詢當時有效的狀態。搭配 `states_only=true` 只回傳狀態。用既有提案審核或本人編輯流程，在 personal_experience 的 payload 設定 `state_key`、`valid_from`、`valid_to`、`journeys`。有效期間含起點不含終點。同專案、主體、角色集合、鍵下取最近開始的狀態，較新狀態過期不會自動復活舊狀態。同時生效的多筆回報以 `ambiguous_states` 揭露。缺開始時間時使用明確發生時間，兩者皆缺就不宣稱在某日有效。
- 改正錯誤走更正關聯或修訂。真實變化以新狀態保存，保留舊事實。跨階段以 `advances` 串連，多主題可使用 `journeys`。穩定身分由本人確認，搜尋相似不會合併紀錄。
- `domain`、`journey`、`related_to`（裸 Record ID）及 `topic` 可縮小範圍。顯示可見紀錄間的一層關聯。查詢預設每頁 30 筆，最多 100 筆，接續 `next_offset`。掃描最多 10,000 筆候選，達上限會標示 `truncated_scan`，日期計數最多列 366 天。讀取期間若有更新，分頁可能移動。引用時使用 record_id 與 version。
- 主題檢索合併字串、雙字片段、本機概念向量與選用的詞向量。本人具 entities:read 時也納入可見實體名稱。自訂 `MEMORY_CORE_HISTORY_VECTORS` 指向可信本機 UTF-8 JSON，鍵為詞、值為同維度的非零數字陣列，2 至 1024 維，檔案最多 32 MiB。範例 `{"旅行":[1,0],"旅遊":[0.98,0.02]}` 僅示範格式。採最長詞切分、平均向量及餘弦相似度，前 2000 字參與向量比對。未提供檔案時使用內建概念與文字檢索。沒有內附訓練模型或外部請求。

## 讀取授權

新建的 Control Center client 含附件 scope，新建的 MCP tunnel client 含 history:read。Setup 不會對既有 credential 自動擴權。部署前須核對現有 client 的 scope，缺少權限時先以管理流程配置獲授權的 client，禁止直接修改資料庫。

本機持有 records:read 和 records:write 的 owner 可回顧，restricted 仍需相應 scope。附件另需 attachments:read 或 attachments:write。AI 建議使用獨立 history:read 憑證，桌寵接收端再加 experience:append。既有 records:read 仍允許一般讀取 API，部署時不可把這個廣泛 scope 視為受限授權。

`MEMORY_CORE_HISTORY_GRANTS` 預設空陣列。以下均為合成範例，依 client、role、project 完整比對。空字串代表無專案或無角色。一般跨領域資料只會在無專案範圍出現，generic 可用 payload.project_id 指定。每個角色、專案、用途請合併於同一條規則。

```json
[
  {"client_name":"example-host","role":"kuro_01","project":"example","domains":["personal.experience"],"reference":true,"external":true,"proactive":false},
  {"client_name":"example-mcp","role":"","project":"","domains":["media.anime","media.manga"],"reference":true,"external":true,"proactive":false}
]
```

`purpose` 分為手動 review、回答問題 reference 和主動提示 anniversary。grant 的 review、external、proactive 預設關閉。AI 入口固定要求 external，回傳前隱藏本機路徑欄位，不包含本文或原始對話。使用者主動詢問歷年今天可用 reference 加 anniversary_only。AI 僅可讀允許的 normal 與 personal/public 資料，角色不適用時整筆排除。外送與使用目的依賴受信任的 Host，已交付的內容無法由伺服器追回。不能將 Host credential 交給模型或其他使用者。

MCP `memory_history` 使用同一查詢，最多 20 筆。桌寵私有設定可啟用 `history_v2`，仍須配置 read、來源 grant 和伺服器端 history grant。拒絕、斷線時不會退回較寬的舊 API。舊模式與既有搜尋維持各自權限。停用新入口不會刪除資料。

## 附件、備份及回復

- 本人選取紀錄後可加入或下載對應版本的附件。單檔 1 byte 至 32 MiB。禁止秘密、原始公司機密或未獲授權的私人內容。伺服器以惰性二進位資料保存，不轉碼、不內嵌執行。相同版本及雜湊重送只保留第一個檔名。下載只允許新檔名。
- `POST /api/v1/records/{id}/attachments?version=N&filename=...` 使用 application/octet-stream。GET 同一路徑帶 version 列出清單，`GET /api/v1/attachments/{id}` 取得內容。附件固定於原版本，新修訂不會複製附件。舊版附件可由版本 API 搭配附件清單取回。封存後拒絕下載。
- 0008 新增內容表、版本鍵和去重索引。先依 [維運手冊](../Operations.md) 備份、核對舊資料、停止寫入、升級後再啟動。必須先更新 Core 再採用新版桌寵。若有待處理的舊附件 metadata，先核對原件，完整性驗證會拒絕無法還原的參照。已有內容時 migration 拒絕降版，回退時保留資料庫，停用新功能，切勿直接刪除資料表。
- SQLite 線上備份包含附件及版本。驗證資料庫結構、外鍵、附件長度與 SHA-256。手動備份沿用 Viewer。需要排程時由本人執行 `scripts/register_history_backup.ps1 -At 21:00`，可先用 `-WhatIf`。排程在目前 Windows 帳戶登入時使用既有 Viewer 管理流程，不改寫同名工作、不清理舊備份。請監控磁碟空間與工作結果，另存加密異地副本。
- `python scripts/memory_core_admin.py restore-copy BACKUP.db NEW_DIRECTORY` 會比對同名 manifest 與檔案雜湊，驗證副本後才產生 memory_core.db。僅接受不存在的目錄。失敗副本可能含私人內容，應保留於受保護目錄。命令不會切換正式資料庫，正式回復依維運手冊操作。
- `python scripts/memory_core_admin.py render-export EXPORT.json NEW_DIRECTORY` 以既有 JSON 匯出建立私人離線 HTML 和 Markdown。只列目前有效紀錄。JSON 不含附件位元組，正式還原使用 SQLite 備份。所有產物請留在 Git 外。
