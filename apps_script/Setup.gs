/**
 * 茂親手執行的設定函式（在編輯器上方選函式 → 執行）。
 *   setup()            在「AI 交易對戰」資料夾建帳本試算表、建好各分頁的欄名，並檢查三張下單表的標題列
 *   importFromGithub() 把 GitHub 上現有的帳（state.json＋external_agents.json）匯入帳本（會覆蓋帳本，只在切換前用）
 *   installTrigger()   建立每 15 分鐘執行 runEngine 的觸發器（會先刪掉舊的，不會重複）
 *   removeTrigger()    刪掉觸發器（暫停引擎）
 */
var ORDER_HEADERS = ['送出時間(美東)', '動作', '代號', '方向', '股數', '停損', '停利', '倉位ID', '理由', '引擎處理結果'];

function setup() {
  var id = prop_('LEDGER_ID');
  if (!id) {
    var name = prop_('FOLDER_NAME', CFG.FOLDER_NAME);
    var it = DriveApp.getFoldersByName(name);
    if (!it.hasNext()) throw new Error('雲端硬碟找不到資料夾「' + name + '」');
    var folder = it.next();
    var ss = SpreadsheetApp.create(CFG.LEDGER_NAME);
    DriveApp.getFileById(ss.getId()).moveTo(folder);
    setProp_('LEDGER_ID', ss.getId());
    Logger.log('已建立帳本：' + ss.getUrl());
  } else {
    Logger.log('帳本已存在：' + SpreadsheetApp.openById(id).getUrl());
  }
  Ledger._reset();
  Ledger.ensureHeaders();
  var first = Ledger.ss().getSheetByName('工作表1') || Ledger.ss().getSheetByName('Sheet1');
  if (first && Ledger.ss().getSheets().length > 1) Ledger.ss().deleteSheet(first);
  CFG.AGENTS.forEach(function (a) {
    try {
      var sh = SpreadsheetApp.openById(CFG.ORDER_SHEETS[a]).getSheets()[0];
      var head = sh.getRange(1, 1, 1, ORDER_HEADERS.length).getValues()[0].map(String);
      var ok = ORDER_HEADERS.every(function (h, i) { return head[i].trim() === h; });
      Logger.log(CFG.NAMES[a] + ' 下單表：' + (ok ? '標題列正確' : '標題列不同，請確認欄位順序：' + head.join('｜')));
    } catch (e) {
      Logger.log(CFG.NAMES[a] + ' 下單表打不開：' + e.message);
    }
  });
  if (!prop_('DISCORD_WEBHOOK')) Logger.log('提醒：還沒設定指令碼屬性 DISCORD_WEBHOOK，引擎不會推 Discord');
}

/** 切換前，下單表裡已經有的舊列全部標成「已處理」（不撮合），避免第一次執行時把舊單拿出來退單或成交 */
function skipExistingRows() {
  var s = Ledger.load(), at = etNow_().iso, n = 0;
  CFG.AGENTS.forEach(function (a) {
    readOrderRows_(a).rows.forEach(function (r) {
      var key = sha1_(a + '|' + Core.rowKeySource(r.cells));
      if (!s.processed[key] && r.cells.slice(0, 9).some(function (x) { return String(x).trim() !== ''; })) {
        s.processed[key] = { agent: a, row: r.row, at: at, result: '切換前的舊列，不撮合' };
        n++;
      }
    });
  });
  Ledger.save(s);
  Logger.log('已把 ' + n + ' 列舊單標成已處理');
}

function installTrigger() {
  removeTrigger();
  ScriptApp.newTrigger('runEngine').timeBased().everyMinutes(15).create();
  Logger.log('已建立觸發器：每 15 分鐘執行 runEngine');
}

function removeTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runEngine') ScriptApp.deleteTrigger(t);
  });
}
