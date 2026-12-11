/**
 * 把 GitHub 引擎現有的帳匯入帳本（切換那天執行一次）：
 *   - data/state.json：Claude 的現金、持倉、交易、每日淨值
 *   - data/external_agents.json：Spark、Muse 的現金、持倉、交易
 *   - data/sheet_takeover.json：Spark、Muse 確認過的帳；GitHub 引擎還沒套用就在這裡套用
 *   - data/equity_curve.json：淨值曲線
 * AGY、Codex 不匯入。會覆蓋帳本的帳戶、持倉、交易、每日淨值、淨值曲線；「已處理」保留，所以下單表不會被重撮。
 * 讀的是公開的 GitHub repo（raw.githubusercontent.com），不需要 GitHub 鑰匙。
 */
var GITHUB_RAW = 'https://raw.githubusercontent.com/solomon19960726-cyber/ai-trading-arena/main/';

function fetchJson_(path, dflt) {
  var r = UrlFetchApp.fetch(GITHUB_RAW + path, { muteHttpExceptions: true });
  if (r.getResponseCode() === 404 && dflt !== undefined) return dflt;
  if (r.getResponseCode() !== 200) throw new Error(path + ' 讀取失敗：HTTP ' + r.getResponseCode());
  return JSON.parse(r.getContentText());
}

function importFromGithub() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) throw new Error('引擎正在跑，請稍後再試');
  try {
    var state = fetchJson_('data/state.json');
    var ext = fetchJson_('data/external_agents.json', {});
    var take = fetchJson_('data/sheet_takeover.json', {});
    var curve = fetchJson_('data/equity_curve.json', []);
    var old = Ledger.load();
    var s = Core.importLegacy(state, ext, take, CFG.REMOVED, Math.floor(Date.now() / 1000));
    s.processed = old.processed;   // 已處理的下單列保留
    s.meta = old.meta;
    var today = Utilities.formatDate(new Date(), 'America/New_York', 'yyyy-MM');
    s.curve = (curve || []).map(function (p) {
      var t = String(p.t), m = t.match(/^(\d{2})\/(\d{2}) (\d{2}:\d{2})/);   // 舊格式「12/11 09:51」沒有年份
      if (m) t = (Number(m[1]) > Number(today.slice(5)) ? Number(today.slice(0, 4)) - 1 : today.slice(0, 4)) + '-' + m[1] + '-' + m[2] + ' ' + m[3];
      var o = { t: t.slice(0, 16).replace('T', ' ') };
      CFG.AGENTS.forEach(function (a) { if (p.equity && p.equity[a] !== undefined && p.equity[a] !== null) o[a] = p.equity[a]; });
      return o;
    });
    CFG.AGENTS.forEach(function (a) { Core.ensureAccount(s, a, CFG.START_CASH); });
    s.meta.imported_at = new Date().toISOString();
    s.meta.last_report_date = state.last_report_date || '';
    Ledger.save(s);
    var msg = '匯入完成：' + CFG.AGENTS.map(function (a) {
      return CFG.NAMES[a] + ' 現金 ' + s.accounts[a].cash + '、持倉 ' + s.positions.filter(function (p) { return p.agent === a; }).map(function (p) { return p.ticker; }).join('/') +
             '、平倉 ' + s.trades.filter(function (t) { return t.agent === a; }).length + ' 筆';
    }).join('；');
    Ledger.log(msg);
    Logger.log(msg);
  } finally {
    lock.releaseLock();
  }
}
