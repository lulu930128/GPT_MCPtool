# 英日文練習音檔

`listening-audio-v3` 新增三個工具及一個唯讀 WAV 資源。請保留既有七個考試工具與題目資源。單純朗讀不建立題組、attempt、分數或 Study 紀錄。一般練習不要為了產音虛構考題。

## 產生

呼叫 `listening_generate_audio`。單句選用 voice，預設 female。每份稿件只有一種語言。一般文字或多段對話二選一。

```json
{"language":"en","voice":"male","text":"The next train to London leaves at seven thirty."}
```

```json
{
  "language":"ja",
  "segments":[
    {"voice":"male","text":"駅までは歩いて何分ですか。","spokenText":"駅までは歩いてなんぷんですか。"},
    {"voice":"female","text":"十分ぐらいですよ。","spokenText":"じゅっぷんぐらいですよ。"}
  ]
}
```

- 語言只接受 en、ja。台詞必須非空，最多 40 段，每段最多 2,000 字，原文及實際朗讀內容各最多 5,000 字，亦受 MCP 較小的本機上限約束。請在自然句界切分長稿。超出單檔 12 MiB 時改成多份短稿。
- voice 沿用 Trainer 的角色欄位。female、male、narrator 預設分別對應 Yuki、Kuro、Kuro。這些名稱不保證聽感上的性別、年齡或口音。播放器用 A、B、旁白標示。選用 spokenText 只協助讀音，畫面仍顯示 text。
- 僅限中央模式。只有這個請求可以觸發合成。Trainer 等待約 5 秒，若仍在合成則回 generating 與 audioId。相同請求可加入進行中的工作。不同工作共用非阻塞鎖，BUSY 時稍後再試。
- 回應遺失時重送相同輸入。完成後相同稿件、語言、角色設定、語音套件及段間靜音條件會重用快取。不同稿件或讀音有不同 ID。生成中的狀態只存於程序內，服務重啟後若查無音檔，使用相同輸入重試。內容錯誤和 AUDIO_TOO_LARGE 要先修改稿件。

## 查詢與播放

兩個唯讀工具只接受 `{"audioId":"<64 位小寫十六進位識別碼>"}`。

- `listening_get_audio` 取得 generating 或 ready。每隔數秒查詢即可。ready 附 language、segmentCount、durationMs、bytes、mimeType 和 resourceUri。
- `listening_render_audio` 在 ready 後開啟播放器。原文只在此工具的 UI 專用 _meta.segments，預設收起。一般工具文字不包含稿件或音訊。Host 需支援 serverResources 與 blob 媒體播放，下載另需 downloadFile。只支援下載時可下載 WAV。接受下載請求不保證落地。
- 其他 MCP Client 可對 `listening-audio://practice/{audioId}.wav` 執行 resources/read。音訊僅透過標準資源 blob 傳送，拒絕任意 URL、檔案路徑與模型參數。
- 既有音檔按 ID 讀取不依賴目前模型服務。Trainer 的 `data/audio/practice-v1.sqlite3` 會保存原文、朗讀文字、聲音欄位與 WAV，第一版沒有自動過期。檔案完整性失敗時拒絕播放。請把這個快取視為私人資料。

## 驗證與採用

1. 使用隔離 Trainer 工作目錄與 Python 環境，執行 `python -B -m unittest discover -s tests`。設定 PYTHONPATH 指到 Trainer 的 src。
2. 在隔離 MCP 副本跑 `npm test`、`npm run smoke:http`、`node scripts/smoke-player.mjs`。播放器測試需要 Edge 與現有 Playwright，可設定 PLAYWRIGHT_PACKAGE。
3. 真實合成沿用 README 的隔離 smoke:live 設定。另設 LISTENING_PRACTICE_TTS=1、LISTENING_LIVE_TTS=1、JLPT_TTS_MODE=central，執行 `npm run smoke:live`，會合成英日單句及對話並重試。請先確認本機中央服務可用。結果在忽略的 .tmp/live-*。
4. 正式採用前確保 Trainer 原始碼、MCP 和兩個 UI 一起更新。既有元件更新流程不會安裝 Trainer 原始碼。採用後核對 0.3.0、十工具、兩個音檔模板、兩個 UI，並在實際 Host 分別測試播放及下載。現有考試仍用原版資料與資源，獨立快取無須遷移。
