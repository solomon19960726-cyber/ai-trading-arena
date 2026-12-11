/**
 * 報價：Yahoo（UrlFetch，含盤前盤後 5 分 K）或 GOOGLEFINANCE（試算表公式，只有現價）。
 * 指令碼屬性 QUOTE_SOURCE：yahoo（預設）／googlefinance／auto（先 Yahoo，失敗改 GOOGLEFINANCE）。取捨見 apps_script/README.md。
 */
var Quotes = (function () {
  var memo = {};   // 同一次執行內的快取

  function yahoo_(tk) {
    var url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(tk) + '?range=1d&interval=5m&includePrePost=true';
    var last = null;
    for (var i = 0; i < 3; i++) {
      try {
        var r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126 Safari/537.36' } });
        if (r.getResponseCode() !== 200) throw new Error('Yahoo HTTP ' + r.getResponseCode());
        var res = JSON.parse(r.getContentText()).chart.result[0];
        var q = res.indicators.quote[0], bars = [];
        (res.timestamp || []).forEach(function (t, k) {
          var o = q.open[k], h = q.high[k], l = q.low[k], c = q.close[k];
          if (o === null || h === null || l === null || c === null) return;
          bars.push({ t: t, o: o, h: h, l: l, c: c });
        });
        var price = res.meta.regularMarketPrice, ptime = res.meta.regularMarketTime || 0;
        if (bars.length && bars[bars.length - 1].t > ptime) { price = bars[bars.length - 1].c; ptime = bars[bars.length - 1].t; }   // 盤前盤後有更新的成交
        return { price: price, time: ptime, bars: bars, source: 'yahoo' };
      } catch (e) {
        last = e;
        Utilities.sleep(1500);
      }
    }
    throw new Error(String(last && last.message || last));
  }

  /** 一次抓多檔 GOOGLEFINANCE：寫到帳本的「報價」分頁，等公式算完再讀回 */
  function googleBatch_(tickers) {
    var sh = Ledger.sheet('報價');
    sh.clearContents();
    var rows = [['代號', '現價', '成交時間']];
    tickers.forEach(function (tk, i) {
      var r = i + 2;
      rows.push([tk, '=IFERROR(GOOGLEFINANCE(A' + r + ',"price"),"")', '=IFERROR(GOOGLEFINANCE(A' + r + ',"tradetime"),"")']);
    });
    sh.getRange(1, 1, rows.length, 3).setValues(rows);
    var out = {};
    for (var tries = 0; tries < 5; tries++) {
      SpreadsheetApp.flush();
      Utilities.sleep(tries ? 2000 : 500);
      var vals = sh.getRange(2, 1, tickers.length, 3).getValues(), waiting = false;
      vals.forEach(function (v) {
        if (typeof v[1] === 'number' && v[1] > 0) {
          out[v[0]] = { price: v[1], time: v[2] instanceof Date ? Math.floor(v[2].getTime() / 1000) : 0, bars: [], source: 'googlefinance' };
        } else waiting = true;
      });
      if (!waiting) break;
    }
    return out;
  }

  function get(tk) {
    tk = String(tk).toUpperCase();
    if (memo[tk]) return memo[tk];
    var src = String(prop_('QUOTE_SOURCE', 'yahoo')).toLowerCase(), q = null, err = null;
    if (src !== 'googlefinance') {
      try { q = yahoo_(tk); } catch (e) { err = e; }
    }
    if (!q && src !== 'yahoo') {
      q = googleBatch_([tk])[tk] || null;
      if (!q) err = new Error('GOOGLEFINANCE 沒有 ' + tk + ' 的報價');
    }
    if (!q) throw err || new Error(tk + ' 報價失敗');
    memo[tk] = q;
    return q;
  }

  /** 先把一批代號抓好（GOOGLEFINANCE 模式一次寫公式比較快） */
  function prefetch(tickers) {
    var src = String(prop_('QUOTE_SOURCE', 'yahoo')).toLowerCase();
    var need = tickers.filter(function (t) { return !memo[t]; });
    if (src === 'googlefinance' && need.length) {
      var got = googleBatch_(need);
      Object.keys(got).forEach(function (k) { memo[k] = got[k]; });
    }
  }

  function prices(tickers) {
    var out = {};
    prefetch(tickers);
    tickers.forEach(function (t) { try { out[t] = get(t).price; } catch (e) { /* 抓不到就用進場價 */ } });
    return out;
  }

  /** 今天是不是休市：Yahoo 看 SPY 今天有沒有成交，讀不到就看 CFG.HOLIDAYS */
  function isHoliday(et) {
    if (CFG.HOLIDAYS.indexOf(et.date) >= 0) return true;
    if (et.min < 4 * 60 + 20 || String(prop_('QUOTE_SOURCE', 'yahoo')).toLowerCase() === 'googlefinance') return false;
    try {
      var bars = yahoo_('SPY').bars;
      return !bars.some(function (b) { return Utilities.formatDate(new Date(b.t * 1000), 'America/New_York', 'yyyy-MM-dd') === et.date; });
    } catch (e) {
      return false;
    }
  }

  function reset() { memo = {}; }

  return { reset: reset, get: get, prefetch: prefetch, prices: prices, isHoliday: isHoliday, _yahoo: yahoo_, _google: googleBatch_ };
})();

/** 手動比較兩種報價來源（在編輯器選這個函式按「執行」，看執行紀錄） */
function compareQuotes() {
  var tks = ['SPY', 'NVDA', 'AVGO', 'BIIB'];
  var g = Quotes._google(tks);
  tks.forEach(function (tk) {
    var y = null, err = '';
    var t0 = Date.now();
    try { y = Quotes._yahoo(tk); } catch (e) { err = e.message; }
    var ms = Date.now() - t0;
    var fmt = function (ts) { return ts ? Utilities.formatDate(new Date(ts * 1000), 'America/New_York', 'MM/dd HH:mm') : '—'; };
    Logger.log(tk + '｜Yahoo ' + (y ? y.price + '（' + fmt(y.time) + '，5 分 K ' + y.bars.length + ' 根，' + ms + 'ms）' : '失敗：' + err) +
               '｜GOOGLEFINANCE ' + (g[tk] ? g[tk].price + '（' + fmt(g[tk].time) + '）' : '沒有'));
  });
}
