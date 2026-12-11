/**
 * 網頁應用程式（部署 → 網頁應用程式，執行身分：我，存取權：所有人）。
 *   網址              觀戰網頁
 *   ?page=json        網頁用的資料（JSON）
 *   ?page=brief       每日戰況（純文字，給各隊 AI 看）
 *   ?page=status&agent=claude｜spark｜muse   各隊帳戶頁（純文字）
 * 只讀帳本，不撮合、不抓報價（價格用引擎上一輪存的），所以開網頁不會拖慢引擎。
 */
function doGet(e) {
  var p = (e && e.parameter) || {};
  var page = String(p.page || '');
  if (page === 'json') return ContentService.createTextOutput(JSON.stringify(webData_())).setMimeType(ContentService.MimeType.JSON);
  if (page === 'brief' || page === 'status') {
    var meta = metaOnly_();
    var key = page === 'brief' ? 'brief' : 'status_' + String(p.agent || '').toLowerCase();
    var text = meta[key] || (page === 'status' && CFG.AGENTS.indexOf(String(p.agent || '').toLowerCase()) < 0
      ? '沒有這個隊伍。可用：' + CFG.AGENTS.join('、') : '還沒有資料（引擎跑完第一輪後才會有）');
    return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.TEXT);
  }
  var t = HtmlService.createTemplateFromFile('Index');
  t.dataJson = JSON.stringify(webData_()).replace(/</g, '\\u003c');
  return t.evaluate().setTitle('AI 交易對戰').addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function metaOnly_() {
  var sh = Ledger.sheet('設定紀錄'), n = sh.getLastRow() - 1, out = {};
  if (n > 0) sh.getRange(2, 1, n, 2).getValues().forEach(function (r) { if (r[0]) out[r[0]] = r[1]; });
  return out;
}

function webData_() {
  var s = Ledger.load();
  var prices = {};
  try { prices = JSON.parse(s.meta.prices || '{}'); } catch (e) { prices = {}; }
  var agents = CFG.AGENTS.filter(function (a) { return s.accounts[a]; }).map(function (a) {
    var st = Core.stats(s, a, prices);
    return { id: a, name: CFG.NAMES[a], color: '#' + ('00000' + CFG.COLORS[a].toString(16)).slice(-6), equity: Core.round(st.equity, 2),
             ret: Core.round(st.ret, 2), cash: Core.round(st.cash, 2), n: st.n, win: st.win === null ? null : Math.round(st.win),
             avg_r: st.avg_r === null ? null : Core.round(st.avg_r, 2), mdd: Core.round(st.mdd, 1) };
  }).sort(function (x, y) { return y.equity - x.equity; });
  var qs = {};
  try { qs = JSON.parse(s.meta.quote_sources || '{}'); } catch (e) { qs = {}; }
  return {
    updated: s.meta.updated || '',
    quote_sources: { at: qs.at || '', yahoo: qs.yahoo || [], googlefinance: qs.googlefinance || [] },
    agents: agents,
    positions: s.positions.map(function (p) {
      var px = prices[p.ticker] !== undefined ? prices[p.ticker] : p.entry;
      return { agent: p.agent, id: p.id, ticker: p.ticker, side: p.side, qty: p.qty, entry: p.entry, price: px, stop: p.stop, target: p.target,
               pnl: Core.round(Core.unreal(p, px), 2), reason: String(p.reason || '').slice(0, 200), src: p.price_source || '' };
    }),
    trades: s.trades.slice(-60).reverse().map(function (t) {
      return { agent: t.agent, ticker: t.ticker, side: t.side, qty: t.qty, entry: t.entry, exit: t.exit, closed_at: t.closed_at,
               why: String(t.exit_reason || '').slice(0, 80), pnl: t.pnl, r: t.r_multiple, src: t.exit_source || '' };
    }),
    curve: s.curve.slice(-400),
    daily: s.equity_history
  };
}
