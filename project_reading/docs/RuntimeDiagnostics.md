# Runtime 唯讀診斷

## 3.3 診斷與證據

`http_health_check` 的 ok 描述探測是否取得回應。httpHealthy 保留原有 2xx 判斷。transport 分列回應與完整性。application.state 只有 HEALTHY、UNHEALTHY、UNKNOWN。auto 辨識具 service、布林 ok 和已知 status 的健康封包。caller 亦可明示 contract 為 ok、healthy 或 status。本文不完整、非 JSON 或未識別時，未知不可提升為 Ready。healthy 保留舊相容值，但應用明示失敗會覆蓋 2xx。projection=health 最多評估 256 KiB 且不傳回原文。一般 preview 仍最多 16 KiB。

`inspect_runtime` 可指定 target 或 mapping，亦可單獨指定 windows、container 或 database。服務樣本與 CC connectivity 分列，時間可能不同。來源、安裝和執行中版本各有獨立證據，缺少安裝收據不可用原始碼補值。非前端程序的瀏覽器資料標示 NOT_APPLICABLE。未提供的 GC、heap、事件循環或日誌保留 NOT_INSTRUMENTED。檔案日誌從 investigate 讀取。

```json
{"windows":{"pid":1234,"service":"EventLog","task":"ScheduledDefrag","event":{"log":"System","provider":"Service Control Manager","id":7036}},"windowMinutes":30}
```

Windows 使用既有 x64 worker 與固定 WMI 投影。用回傳的 DMTF startTime 和 pid 重查，身分改變時不沿用舊程序。只列映像、有限系統公開路徑、parent 和至多 64 個後代、累積 CPU 與 IO、RSS、執行緒與 handles。啟動時間、Service 退出碼、事件和容器退出狀態各有獨立來源。消失的程序不推測退出原因。事件只讀 System 或 Application 的結構欄位，可加 since、until，最多 100 筆，不讀訊息、使用者或命令列。windowMinutes 只作用在事件查詢，其他數據是 point_sample。windows.distribution 透過 Windows WSL API 檢查註冊，不啟動發行版，執行狀態保留未驗。container 以確切名稱或 ID 透過本機 Docker Engine pipe 讀取狀態與一次 stats，不輸出容器環境、命令或 health log。

### Operator 設定

WORKSPACE_MCP_SERVICES 為非秘密 JSON 陣列。mapping 以 id 選取，investigate 會核對 root 和 project。登錄不賦予路徑、寫入或維護權限。沒有映射仍可查來源。每個角色指定 loopback port 和固定 probe。另可綁定 target、container、distribution、reader 與 maintenance。後者需要帶時區的 from、until、角色 roles 以及 reference。只有明確依賴 probe 使用原 CC 登錄的 upstream-health，沒有依檔案文字推斷端點。

```json
[{"id":"demo","root":"projects","project":"demo","services":[{"role":"backend","port":12345,"probe":"health"},{"role":"database","port":12346,"probe":"tcp"}]}]
```

WORKSPACE_MCP_PG_READERS 僅供獨立授權 reader。未配置時拒絕，不使用預設 PG、應用 DSN 或遷移 writer。每個 reader 密碼由 operator 以 WORKSPACE_MCP_READER_PASSWORD_ 加 id 注入。只允許 loopback 127.0.0.1 關閉 TLS。只設定經確認可公開的欄位，不加入含憑證、連線字串或私人內容的資料欄位。

```json
{"demo":{"host":"127.0.0.1","port":12346,"user":"demo_reader","database":"demo","schema":"public","readOnly":true,"tables":{"events":["id","observed_at"]}}}
```

```json
{"database":{"connection":"demo","operation":"query","table":"events","columns":["id","observed_at"],"orderBy":"id","pageSize":25}}
```

操作包含 overview、schema、indexes、stats、activity、locks、freshness、query、explain。查詢只接受已登錄普通表與欄位，可用 where.column 和 where.equals 綁定參數，投影最多 12 欄，每欄 512 字元。freshness 取指定一欄的 max，不能直接推論資料完備。EXPLAIN 不執行 ANALYZE。活動與鎖不傳 SQL 本文。統計資料是估計值。固定 search_path，REPEATABLE READ READ ONLY，拒絕高權限角色及目標 schema 中具表寫權的角色。最多四個同時開啟的 reader。沿用 SQLite 的 rows、columns、cursor、close、eof 慣例，以相同 MCP session 和 connection 換頁，最長閒置 30 秒。完成、錯誤、關閉或逾期回滾並斷線。正式 publication 和 consumer 需另查 owner。

## V2 的 inspect_runtime

`inspect_runtime(target, profile, windowMinutes?, include?)` 使用 Control Center 更新目標 registry，包含 `project_reading`、`mcp_control_center` 與已登記的其他元件。預設 `health` 讀取 health、process、dependencies、build；`performance` 讀取 process 與 performance；`full` 包含全部六節及 logs。`include` 可直接選取所需段落。

回應的 `coverage=point_sample` 表示本次取樣。`windowMinutes` 記在 `requestedWindowMinutes`，目前沒有歷史序列。每項量測標出 source、observedAt、identity、scope、conclusion。Workspace 可回報本程序 CPU 累積時間、RSS、V8 heap 與 event-loop utilization；其他程序依其 Owner 證據回傳。HTTP 耗時涵蓋單次 loopback 探測。來源缺少時請保留 `UNVERIFIED` 或 `NOT_INSTRUMENTED`。GC、瀏覽器 navigation、React 與 main-thread trace 未儀表化，使用者體感延遲仍未知。核對 installed build 時另讀部署 Owner 的收據與建置紀錄。

## 既有診斷工具

下列兩個唯讀工具於歷史版本 `1.7.0`、契約 `2026-10-14.2` 引入，V2 持續提供。

`workspace_runtime_status()` 不接受參數。identity 使用已載入 config 的 runtimeIdentity，
不重新讀取磁碟 build，避免把目前 source build 當成執行版本。權限沿用
`writeCapabilities` 的 policy-current 檢查，只回傳 mode、writeEnabled 與
manualMaintenanceEnabled，不輸出 token、policy 路徑／規則、root 或環境變數。
HTTP listener 來自同一 server 的 `listening`；STDIO 不聲稱有 HTTP listener。
MCP handler 正在回應不代表遠端 ChatGPT E2E。控制通道使用原 status IPC；
CC 無法連線不會隱藏 Workspace 自身 identity，也不作 self HTTP probe。

`mcp_component_diagnostics({componentId})` 必須指定且僅接受
`codex_bridge`、`omi_search`、`japanese_study`、`memory_core`、
`personal_asset_os`、`english_study`、`listening_audio`。
Workspace 與 CC 不在 allowlist。每個 evidence 區塊包含 source、observedAt、
value 與 reason；未知值為 null，且明示 UNVERIFIED／NO_PROVIDER／NOT_PUBLISHED。

| 區塊 | 證據與限制 |
| --- | --- |
| state／locality | `CC_TRAY_SNAPSHOT` 的 status、localStatus、readinessScope；不從 Ready 推論 Idle |
| connectivity | 逐 role 的 core、connectivity（tunnel）、dependency 成功與 TCP 觀察；不輸出 URL／原始錯誤 |
| ownership | CC probe 觀察的 known、PID、matchesExpected；不是獨立 attestation，也不是 lifecycle grant |
| workload | `CC_PROVIDER_HEALTH_SUMMARY` 的 Bridge 全部 jobs 計數與 controller；無 provider 則未知 |
| runtimeBuild | 成功 health probe 的 bounded hexadecimal buildId，來源仍是 provider observation |
| sourceBuild／maintenance／componentIpc | 既有快照沒有這些 canonical provider，明示 NOT_PUBLISHED；不掃私有 receipt／runtime 檔 |
| freshness | 使用原 checkedAt，90 秒上限；未更新快照不重新標時間，未來超過 1 秒亦拒用 |
| chatgptE2e | UNVERIFIED；本機 IPC 或 HTTP 不構成 ChatGPT E2E 證據 |

Bridge descriptor opt-in 四個安全 metadata：`jobs.active`、`jobs.awaitingApproval`、
`jobs.scope`、`controller`。CC 既有 health probe 原地擷取；不增加網路請求。
計數必須是 0 至 Int32.MaxValue 的整數，scope 必須精確為 `all`；controller
僅接受 provider 契約的 `idle`、`starting`、`ready`、`unavailable`。
未知、字串數字、負值、浮點、物件及不完整計數不提升成工作量。

工作量 state 必須先有 CC core ownerKnown=true、有效 PID、matchesExpected=true，
且 status/localStatus 不是 OwnershipUnknown、OwnershipMismatch 或 UNVERIFIED。
滿足後，只要 activeJobs 或 pendingApproval 大於 0 即 `ACTIVE`；兩者皆 0 且
controller 為 ready/idle 才 `IDLE`，其餘 `UNVERIFIED`。外來／未知 owner 的
安全原始計數仍可顯示，但 state 必為 UNVERIFIED。`ownershipMatched` 只是 CC
快照觀察；`maintenanceAuthorized=false` 永遠固定。任何 Idle 都不能取代
controller 的當下 ownership／active-work 檢查或使用者的維護授權。

IPC 沿用單一 `mcpcc-workspace-local-v1` owner、nonce/challenge、same-user ACL、
1800ms deadline、2 個 Workspace concurrent requests 與 16KiB frame 上限。
新增固定 `diagnostics` operation 與 `diagnosticsVersion=1` 的獨立回應；舊
status/preview/restart/receipt wire shape、UUID 綁定／防重播與收據語意不變。
舊 CC 不理解新 operation、schema mismatch、逾時或缺快照時，診斷回報 UNVERIFIED，
不降級成 TCP Ready。原 status 的既有 TCP fallback 不受影響。

驗證指令（source／隔離 fixture）：

```powershell
cd C:\GPT_MCPtool\project_reading
npm run build
node --test dist/tests/runtime-status.test.js dist/tests/cc-readonly.test.js dist/tests/component-recovery.test.js dist/tests/component-maintenance.test.js dist/tests/diagnostics.test.js
cd C:\GPT_MCPtool\mcp_control_center
& C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -File tests\test-runtime-diagnostics.ps1
& C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -File tests\test-workspace-local.ps1
```

1.7.0 的歷史驗收未 restart、切換 Tray 或部署。當時採用流程為依既有 owner／maintenance
流程安全更新 CC 與 Workspace，再由 ChatGPT tools/list 確認兩工具、比對 boot
buildId/runtimeStartedAt 與契約版號，並查詢唯讀診斷；不以測試 UUID 提交 reload。
