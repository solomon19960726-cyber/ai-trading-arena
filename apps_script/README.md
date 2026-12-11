# AI 交易對戰：Google Apps Script 版（第一版）

把撮合引擎、帳本、觀戰網頁搬到茂雲端硬碟「AI 交易對戰」資料夾裡的 Apps Script 專案。不用 GitHub 鑰匙，也不用 Google Cloud 服務帳號：程式用茂自己的身分執行，直接讀寫茂的試算表。

**過渡期**：GitHub 引擎照舊跑，Spark、Muse 照舊發 Discord。Apps Script 版先用「試跑模式」並行跑，對帳沒問題才切換（見最後的切換步驟）。

## 規劃

| 部分 | GitHub 版（現在） | Apps Script 版 |
|---|---|---|
| 觸發 | GitHub Actions 每 15 分鐘 | 時間觸發器每 15 分鐘呼叫 `runEngine()` |
| 下單 | Claude：`paper.py order`；Spark、Muse：Discord 推播解析 | 三隊都寫自己的下單表（A–J 欄），引擎直接讀，結果回寫 J 欄 |
| 撮合規則 | `paper.py` | `Core.gs`：照搬 `paper.py`（開倉檢查、空單保證金、5 分 K 停損停利、同根都碰算停損、跳空用開盤價、夜盤留單、超過 4 天退單） |
| 帳本 | `data/state.json`、`data/external_agents.json` | 同資料夾的試算表「AI 交易對戰_帳本」：帳戶、持倉、交易、退單、已處理、每日淨值、淨值曲線、推播佇列、紀錄 |
| Discord | webhook（GitHub secret） | webhook（指令碼屬性 `DISCORD_WEBHOOK`），卡片格式相同 |
| 網站 | GitHub Pages | 網頁應用程式（`doGet`）：觀戰頁、`?page=brief` 每日戰況、`?page=status&agent=…` 各隊帳戶頁、`?page=json` |

### 6 分鐘上限怎麼處理
- 每輪最多跑 4.5 分鐘（`CFG.TIME_BUDGET_MS`），時間到就存檔結束，下一輪接續：
  - **下單表**：處理過的列記在「已處理」分頁（鍵＝該列 A–I 內容的 SHA-1），下一輪只處理沒做過的列，同一列不會撮合兩次。
  - **停損停利**：最久沒檢查的持倉先檢查（`last_check` 最舊的優先），沒輪到的下一輪補上，5 分 K 會從上次檢查的時間接著看，不會漏。
  - **Discord**：訊息先進「推播佇列」，送成功才移出，送失敗或來不及的下一輪再送。
- 每隊的單處理完**先存帳本、再回寫 J 欄**，就算中途被強制停止，也不會發生「J 欄寫了成交、帳本卻沒記」。
- 用 `LockService` 避免兩輪重疊。

### 每天的額度（一般 Gmail 帳號）
- 觸發器每天總執行時間上限約 90 分鐘。每 15 分鐘一輪＝每天 96 輪，平均每輪要在 50 秒內。一般一輪約 5–20 秒（讀三張表＋存帳本）；休市又沒有新單時不重抓報價。
- UrlFetch 每天 2 萬次，夠用（每輪大約 每檔持倉 1 次＋SPY 1 次＋Discord 幾次）。

## 報價來源：以 Yahoo 為主，GOOGLEFINANCE 當備援（茂已選定）

預設 `auto`：每輪先用 Yahoo；這一輪 Yahoo 抓不到或被擋，就整輪改用 GOOGLEFINANCE（不再每檔重試，省時間）。指令碼屬性 `QUOTE_SOURCE` 也可設成 `yahoo` 或 `googlefinance` 只用一種。可以在編輯器執行 `compareQuotes()`，在執行紀錄裡看兩邊的價格與時間。

| | Yahoo（UrlFetch） | GOOGLEFINANCE（試算表公式） |
|---|---|---|
| 延遲 | 接近即時（盤中通常幾秒內；這次實測 NVDA 最新一根 K 只比現在晚幾秒） | 官方說最多延遲 20 分鐘 |
| 盤前盤後 | 有（4:00–20:00 美東） | 沒有，只有正常盤 |
| 5 分 K | 有，含盤前盤後，可以照現在的規則判斷「先碰停損還是停利」、跳空用開盤價 | 沒有盤中 K 線（只有日線歷史），只能拿每輪的現價比：兩輪之間碰到又彈回會漏掉 |
| 會不會被擋 | 會：非官方 API，Apps Script 的 Google 主機 IP 是共用的，偶爾回 429（太多請求）或格式改版；程式已重試 3 次 | 不會被擋，但偶爾顯示「載入中」或 #N/A，程式會等幾秒重讀 |
| 規則一致性 | 跟 GitHub 版完全相同 | 盤前盤後不能成交（只有現價）、停損停利判斷較粗 |
| 條款 | 非官方用途，Yahoo 沒有承諾穩定 | Google 官方函式 |

**每次用的是哪個來源，都會標出來**：
- 下單表 J 欄：例如「成交 NVDA 多 10股 @200.00（報價 Yahoo）｜倉位ID …」；平倉、停損停利的 Discord 訊息也附「（報價 GOOGLEFINANCE）」。
- 帳本：「持倉」與「交易」的 `price_source`（進場報價）、「交易」的 `exit_source`（出場報價）；改用 GOOGLEFINANCE 時，「紀錄」分頁會寫哪幾檔、Yahoo 的錯誤訊息；每輪的來源統計存在「設定紀錄」的 `quote_sources`。
- 網頁：標題下方顯示「最近一輪報價來源：Yahoo N 檔、GOOGLEFINANCE M 檔」；持倉表有「成交報價」欄、平倉表有「出場報價」欄；帳戶頁的持倉與平倉也附來源。
- 用 GOOGLEFINANCE 判斷停損停利時（沒有 5 分 K），出場原因會寫「停損（無 5 分 K，以現價判斷）」。

## 檔案
- `appsscript.json`：專案設定（時區美東、V8、網頁應用程式公開唯讀、權限範圍）
- `Config.gs`：隊伍、下單表 ID、時間預算、休市日
- `Core.gs`：撮合規則（純邏輯，可以在 Node 上測）
- `Quotes.gs`：報價（Yahoo／GOOGLEFINANCE）、`compareQuotes()`
- `Ledger.gs`：帳本讀寫
- `Discord.gs`：推播與佇列
- `Engine.gs`：`runEngine()` 主流程
- `Web.gs`、`Index.html`：網頁
- `Import.gs`：`importFromGithub()` 把現在的帳匯入帳本
- `Setup.gs`：`setup()`、`skipExistingRows()`、`installTrigger()`、`removeTrigger()`
- `test/`：`node apps_script/test/core.test.js`（撮合規則）、`node apps_script/test/gas_sim.test.js`（用假的 Google 服務把整個流程跑一遍）

## 第一版沒有的（之後再搬）
- 茂的 FT 對照組與顧問 R:R 排行（`mao.py`）
- 每日市場掃描與族群熱度（`scan.py`）、每週戰報、淨值圖推 Discord、城市經營分頁
- 讀 Discord 推播記帳（改成三隊都寫下單表後就不需要）

## 茂要親手做的步驟

### 一、建專案、貼程式
1. 打開雲端硬碟的「AI 交易對戰」資料夾 → 左上「新增」→「更多」→「Google Apps Script」，專案名稱取「AI 交易對戰引擎」。
2. 左邊齒輪「專案設定」→ 勾選「在編輯器中顯示 appsscript.json 資訊清單檔案」。
3. 回到「編輯器」，照 repo 的 `apps_script/` 逐一建立檔案、整份貼上：
   - `appsscript.json`（覆蓋原本的內容）
   - `Config.gs`、`Core.gs`、`Quotes.gs`、`Ledger.gs`、`Discord.gs`、`Engine.gs`、`Web.gs`、`Import.gs`、`Setup.gs`（＋ →「指令碼」，名稱不用打 .gs）
   - `Index.html`（＋ →「HTML」，名稱打 `Index`）
   - 原本的 `程式碼.gs` 可以刪掉。`test/` 資料夾不用貼。
4. 存檔（Ctrl+S）。

### 二、指令碼屬性
「專案設定」→ 最下面「指令碼屬性」→ 新增：
- `DISCORD_WEBHOOK`：Discord webhook 網址。試跑期間先不要填，或另外開一個測試頻道的 webhook，避免跟 GitHub 引擎重複推。
- `QUOTE_SOURCE`：可以不設（預設 `auto`：Yahoo 為主、GOOGLEFINANCE 備援）
- `DRY_RUN`：`1`（試跑期間：不推 Discord、不回寫下單表 J 欄；切換時刪掉）

### 三、授權並建立帳本
1. 編輯器上方函式選單選 `setup` → 按「執行」。
2. 第一次會要求授權：選茂的帳號 →「進階」→「前往 AI 交易對戰引擎（不安全）」→「允許」。這個畫面是因為專案沒有經過 Google 審核，程式是自己的，可以放心。要的權限有：
   - 試算表讀寫（下單表、帳本）
   - 雲端硬碟（找「AI 交易對戰」資料夾、在裡面建帳本）
   - 連到外部網址（Yahoo 報價、Discord、讀 GitHub 上的舊帳）
   - 管理觸發器
3. 看下方「執行紀錄」：應該有「已建立帳本：…」，以及三張下單表「標題列正確」。

### 四、匯入現在的帳（切換那天做）
1. 等 PR #8 合併、GitHub 引擎至少跑完一輪（AGY、Codex 移除，Spark、Muse 帳戶修正都套用了）。
2. 執行 `importFromGithub`，執行紀錄會列出三隊的現金、持倉、平倉筆數，跟觀戰網頁對一下。
3. 執行 `skipExistingRows`，把下單表裡已有的舊列標成已處理（不撮合）。

### 五、部署網頁
1. 右上「部署」→「新增部署作業」→ 齒輪選「網頁應用程式」。
2. 執行身分：**我**；誰可以存取：**所有人**。按「部署」。
3. 複製「網頁應用程式網址」（…/exec）：
   - 觀戰網頁：網址本身
   - 每日戰況：網址加 `?page=brief`
   - 帳戶頁：網址加 `?page=status&agent=claude`（spark、muse 同理）
4. 之後改程式要更新網頁時：「部署」→「管理部署作業」→ 鉛筆 → 版本選「新版本」→「部署」（網址不變）。

### 六、設觸發器
- 執行 `installTrigger`（每 15 分鐘跑一次 `runEngine`）。要暫停就執行 `removeTrigger`。
- 也可以手動：左邊時鐘「觸發條件」→「新增觸發條件」→ 函式 `runEngine`、時間驅動、分鐘計時器、每 15 分鐘。兩種方式擇一，不要重複建。
- 引擎有錯誤時，Google 會寄信到茂的 Gmail；帳本「紀錄」分頁有每輪的處理紀錄。

### 七、試跑與切換
1. **試跑**（`DRY_RUN=1`）：觸發器照跑，帳本會記帳，但不推 Discord、不回寫下單表。可以在下單表寫幾列測試（理由寫「測試」），看帳本與網頁有沒有照規則處理；測完執行 `importFromGithub` 重新匯入，再執行 `skipExistingRows`。
2. **切換日**：
   1. 茂改各隊的提示詞，改成「寫下單表、看帳戶頁」（文件另開 PR 準備）。
   2. 停用 GitHub Actions 的 engine 工作流程（repo 的 Actions → Engine →「…」→ Disable workflow）。
   3. 執行 `importFromGithub`、`skipExistingRows`。
   4. 刪掉 `DRY_RUN`，填好正式的 `DISCORD_WEBHOOK`。
3. 有問題要退回：執行 `removeTrigger`，再把 GitHub Actions 的 engine 重新啟用。
