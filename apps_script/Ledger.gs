/**
 * 帳本：放在雲端硬碟「AI 交易對戰」資料夾裡的試算表（setup() 建立，ID 存在指令碼屬性 LEDGER_ID）。
 * 每個分頁一張表，第一列是欄名；引擎每次執行整張讀進來、改完整張寫回。請不要手動改帳本（要修正請記在「紀錄」並經茂確認）。
 */
var Ledger = (function () {
  var TABLES = {
    '帳戶': ['agent', 'name', 'cash'],
    '持倉': ['id', 'agent', 'ticker', 'side', 'qty', 'entry', 'stop', 'stop0', 'target', 'reason', 'opened_at', 'last_check', 'modifications', 'price_source'],
    '交易': ['id', 'agent', 'ticker', 'side', 'qty', 'entry', 'stop', 'stop0', 'target', 'reason', 'opened_at', 'exit', 'closed_at', 'exit_reason', 'pnl', 'r_multiple', 'price_source', 'exit_source'],
    '退單': ['rejected_at', 'agent', 'action', 'ticker', 'position_id', 'why', 'raw'],
    '已處理': ['key', 'agent', 'row', 'at', 'result'],
    '每日淨值': ['date'].concat(CFG.AGENTS),
    '淨值曲線': ['t'].concat(CFG.AGENTS),
    '推播佇列': ['agent', 'title', 'text', 'created'],
    '設定紀錄': ['key', 'value']
  };
  var JSON_COLS = { modifications: true, raw: true };
  var NUM_COLS = { cash: 1, qty: 1, entry: 1, stop: 1, stop0: 1, target: 1, last_check: 1, exit: 1, pnl: 1, r_multiple: 1, row: 1 };
  var ss_ = null;

  function ss() {
    if (ss_) return ss_;
    var id = prop_('LEDGER_ID');
    if (!id) throw new Error('還沒有帳本：請先執行 setup()');
    ss_ = SpreadsheetApp.openById(id);
    return ss_;
  }

  function sheet(name) {
    var sh = ss().getSheetByName(name);
    if (!sh) sh = ss().insertSheet(name);
    return sh;
  }

  function ensureHeaders() {
    Object.keys(TABLES).forEach(function (name) {
      var sh = sheet(name), cols = TABLES[name];
      sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
      sh.setFrozenRows(1);
    });
    sheet('紀錄').getRange(1, 1, 1, 2).setValues([['time', 'msg']]).setFontWeight('bold');
  }

  function readTable(name) {
    var sh = sheet(name), cols = TABLES[name], n = sh.getLastRow() - 1;
    if (n <= 0) return [];
    return sh.getRange(2, 1, n, cols.length).getValues().map(function (row) {
      var o = {};
      cols.forEach(function (c, i) {
        var v = row[i];
        if (v instanceof Date) v = Utilities.formatDate(v, 'America/New_York', "yyyy-MM-dd'T'HH:mm:ssXXX");
        if (JSON_COLS[c] && v) { try { v = JSON.parse(v); } catch (e) { /* 保留原字串 */ } }
        o[c] = v;
      });
      return o;
    });
  }

  function writeTable(name, objs) {
    var sh = sheet(name), cols = TABLES[name];
    var rows = objs.map(function (o) {
      return cols.map(function (c) {
        var v = o[c];
        if (v === undefined || v === null) return '';
        if (JSON_COLS[c] && typeof v === 'object') return JSON.stringify(v);
        if (typeof v === 'string' && v.length > 45000) return v.slice(0, 45000);   // 儲存格上限 5 萬字
        return v;
      });
    });
    var old = sh.getLastRow() - 1;
    if (rows.length) {
      // 數字欄用數字格式，其他欄一律純文字（避免倉位ID「1e5…」或時間字串被試算表自動轉型）
      cols.forEach(function (c, i) {
        if (!NUM_COLS[c] && CFG.AGENTS.indexOf(c) < 0) sh.getRange(2, i + 1, rows.length, 1).setNumberFormat('@');
      });
      sh.getRange(2, 1, rows.length, cols.length).setValues(rows);
    }
    if (old > rows.length) sh.getRange(2 + rows.length, 1, old - rows.length, cols.length).clearContent();
  }

  function numify(o, keys) { keys.forEach(function (k) { if (o[k] !== '' && o[k] !== undefined && o[k] !== null) o[k] = Number(o[k]); }); return o; }

  /** 整份帳本 → Core 用的狀態 */
  function load() {
    var s = Core.emptyState();
    readTable('帳戶').forEach(function (r) { if (r.agent) s.accounts[r.agent] = { cash: Number(r.cash) }; });
    s.positions = readTable('持倉').filter(function (r) { return r.id; }).map(function (r) {
      if (!r.modifications) delete r.modifications;
      return numify(r, ['qty', 'entry', 'stop', 'stop0', 'target', 'last_check']);
    });
    s.trades = readTable('交易').filter(function (r) { return r.agent; }).map(function (r) {
      numify(r, ['qty', 'entry', 'stop', 'stop0', 'target', 'exit', 'pnl']);
      r.r_multiple = r.r_multiple === '' ? null : Number(r.r_multiple);
      return r;
    });
    s.rejected = readTable('退單');
    readTable('已處理').forEach(function (r) { if (r.key) s.processed[r.key] = { agent: r.agent, row: Number(r.row), at: r.at, result: r.result }; });
    s.equity_history = readTable('每日淨值').filter(function (r) { return r.date; });
    s.curve = readTable('淨值曲線').filter(function (r) { return r.t; });
    s.events = readTable('推播佇列').filter(function (r) { return r.text; });
    readTable('設定紀錄').forEach(function (r) { if (r.key) s.meta[r.key] = r.value; });
    return s;
  }

  function save(s) {
    writeTable('帳戶', Object.keys(s.accounts).map(function (a) { return { agent: a, name: CFG.NAMES[a] || a, cash: Core.round(s.accounts[a].cash, 4) }; }));
    writeTable('持倉', s.positions);
    writeTable('交易', s.trades);
    writeTable('退單', s.rejected.slice(-300).map(function (r) {
      return { rejected_at: r.rejected_at, agent: r.agent, action: r.action, ticker: r.ticker, position_id: r.position_id, why: r.why,
               raw: r.raw || { time: r.time, reason: r.reason, qty: r.qty, stop: r.stop, target: r.target, side: r.side } };
    }));
    writeTable('已處理', Object.keys(s.processed).map(function (k) { var p = s.processed[k]; return { key: k, agent: p.agent, row: p.row, at: p.at, result: p.result }; }));
    writeTable('每日淨值', s.equity_history);
    writeTable('淨值曲線', s.curve.slice(-2000));
    writeTable('推播佇列', s.events.map(function (e) { return { agent: e.agent, title: e.title, text: e.text, created: e.created || '' }; }));
    writeTable('設定紀錄', Object.keys(s.meta).map(function (k) { return { key: k, value: s.meta[k] }; }));
    SpreadsheetApp.flush();
  }

  function log(msg) {
    var sh = sheet('紀錄');
    sh.appendRow([Utilities.formatDate(new Date(), 'America/New_York', 'yyyy-MM-dd HH:mm:ss'), String(msg).slice(0, 1000)]);
    var n = sh.getLastRow();
    if (n > 3000) sh.deleteRows(2, n - 2500);
  }

  return { TABLES: TABLES, ss: ss, sheet: sheet, ensureHeaders: ensureHeaders, load: load, save: save, log: log,
           _reset: function () { ss_ = null; } };
})();
