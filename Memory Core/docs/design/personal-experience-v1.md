# 個人經歷、來源與形成收據

Memory Core 持有個人事件的有效版本。桌寵持有原始 History、角色互動與形成工作。正式紀錄使用 `personal_experience@1`、`personal.experience`、既有 Record/revision/audit/FTS，以及有方向的 Record Link。

## 保存與權限

手動 MCP 維持既有 Candidate、Review、Approval 流程。自動入口使用專屬 Host credential，僅配置 `experience:append` 和 `records:read`。一般 MCP、reviewer、角色工具不取得 Host credential。公司機密與秘密排除規則見 [資料安全契約](../SecurityAndPrivacy.md)。

`MEMORY_CORE_EXPERIENCE_GRANTS` 是 Settings 讀取的 JSON 陣列，預設為空。每筆規則選定 Host client 名稱、角色、專案與起始時間。使用者選定後，由操作者建立新的 grant UUID，並把同一 UUID 配置於桌寵接收端。更換範圍時換發 UUID。空字串 project_id 只代表無專案的對話。下列為合成範例。

```json
[{
  "grant_id": "62b7a09e-71b4-4bce-a2d2-b677603d506a",
  "client_name": "example-desktop",
  "character_id": "kuro_01",
  "project_id": "example",
  "since": "2026-12-11T09:00:00+08:00",
  "allowed_relations": []
}]
```

服務啟動時載入設定。新增或移除 grant 後由既有 lifecycle 更新。停止收集保留既有紀錄及收據。首次建立 credential 請使用現有本機 admin client provisioning 並透過私有環境提供，token 只交由 Host 持有。Host 不需 `records:write`、review 或 restricted scope。

## 正式 API

所有路徑位於 `/api/v1`。HTTP 模型與欄位限制可由 FastAPI OpenAPI 取得。

| 操作 | 契約 |
| --- | --- |
| GET /experiences/status | 讀取契約版本、手動模式、已配置範圍數與 ChatGPT 接入狀態。 |
| POST /experiences/formations | 提交 grant_id、operation_id、formation_revision、source 與 findings。自動入口只接受 user_reported 的本人陳述。 |
| GET /experiences/formations/{operation_id} | 查回本 client 原操作的收據。首次遺失回應時先查，查無收據才依同身份與相同內容重送。 |
| GET /experiences/timeline | role、project、topic、start（含）、end（不含）、profile_only、limit、offset。只回傳該 scope 當前可見有效版本。回顧查詢以發生時間篩選，未知發生日的事件保留於無日期篩選的查詢。 |
| POST /experiences/{original_id}/relations | records:write；必須指定兩筆有效 Record 的版本、同事件／更正／新進展／爭議及理由。版本不合即回衝突。 |
| DELETE /records/{record_id}?expected_version=N | 原有封存，保留歷史版本。 |
| DELETE /experiences/sources/{source_id} | records:write；封存引用此來源的經歷並保留識別碼排除映射。重播、重新形成及經歷 schema 的正式匯入都會檢查。原入口 History、revision、audit 與備份仍依各自保留契約管理。 |

source 分開記錄提供者、接收角色、專案、來源時間、history/turn 與 source_event_id。各 finding 附主體、參與者（null 為未知）、進度、角色適用性與發生時間。參與者只依來源明示。現行 confirmed/disputed 沿用既有語意，來源證據分別為 user_reported、assistant_claim、tool_observed、inference。AI 回顧只能引用依據，讀取不新增事實。

技術重送保留原操作與請求；同身份不同內容回 409。來源的下一個形成版本需連續。no_new_record 是可追溯的終態。若已有正式輸出，改用版本化更正或關聯。收據是提交當下的 ID 與版本快照；目前值需重讀。遠端入口尚未送達的進度始終未知。

只有 grant 額外選定的 allowed_relations 可以在自動形成交易指定 target_id 及 expected_version。corrects 修訂原事件，same_event 保留原事件並加入另一來源，advances 保留兩筆階段事件，disputes 保留雙方並標示爭議。未解析到穩定身分的相似文字不會自動合併。應檢查來源與關聯，再做跨期成果計數。

## 升級與回復

Host 讀取 `GET /api/v1/experiences/status?include_own_grants=true` 可核對目前 credential 的名稱、scopes 和只屬於此 client 的已載入 grant。未加參數時沿用原始狀態格式。

依 [營運手冊](../Operations.md) 完成正式備份、完整性檢查、停止 writer、Alembic upgrade 與啟動。0007 只新增形成收據與來源排除映射。空輸出與操作身份需要獨立於 Record 存在，因此使用獨立交易表。回復時先停用新接收與提交，保留資料表、來源進度及 schema。正式 DB 降版會丟棄收據及排除資訊；僅在隔離 round-trip 使用 downgrade。可由本機 Viewer owner 的 `-Backup` 執行既有管理備份，`-ExperienceStatus` 讀取安全摘要。
