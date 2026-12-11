/**
 * 引擎主流程：觸發器每 15 分鐘呼叫 runEngine()。
 * 每次最多跑 CFG.TIME_BUDGET_MS（4.5 分鐘），時間到就先存檔，剩下的下次接續：
 *   - 下單表：處理過的列記在帳本「已處理」，下次只會處理沒做過的列
 *   - 停損停利：先檢查最久沒檢查的持倉（last_check 最舊的優先）
 *   - Discord：送不出去的留在「推播佇列」，下次再送
 */
function etNow_() {
  var d = new Date();
  var s = Utilities.formatDate(d, 'America/New_York', "yyyy-MM-dd|HH|mm|u|yyyy-MM-dd'T'HH:mm:ssXXX").split('|');
  return { date: s[0], min: Number(s[1]) * 60 + Number(s[2]), wd: Number(s[3]) % 7, iso: s[4] };   // u：1=週一…7=週日
}

function makeCtx_() {
  return {
    et: etNow_(),
    nowTs: Math.floor(Date.now() / 1000),
    quote: function (tk) { return Quotes.get(tk); },
    newId: function () { return Utilities.getUuid().replace(/-/g, '').slice(0, 6); },
    log: function (m) { Ledger.log(m); }
  };
}

function sha1_(text) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_1, text, Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

function fmtSheetDate_(d) { return Utilities.formatDate(d, 'America/New_York', 'yyyy-MM-dd HH:mm'); }

/** 讀一隊的下單表（第一個分頁，第 2 列起，A–J） */
function readOrderRows_(agent) {
  var sh = SpreadsheetApp.openById(CFG.ORDER_SHEETS[agent]).getSheets()[0];
  var n = sh.getLastRow() - 1;
  if (n <= 0) return { sheet: sh, rows: [] };
  var vals = sh.getRange(2, 1, n, CFG.RESULT_COL).getValues();
  return { sheet: sh, rows: vals.map(function (v, i) { return { row: i + 2, cells: v }; }) };
}

function writeResults_(sh, results) {
  if (prop_('DRY_RUN') === '1') return;
  Object.keys(results).forEach(function (row) {
    var cell = sh.getRange(Number(row), CFG.RESULT_COL);
    if (cell.getValue() !== results[row]) cell.setValue(results[row]);
  });
}

function runEngine() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) { Ledger.log('上一輪還在跑，這次略過'); return; }
  var t0 = Date.now();
  var budgetLeft = function () { return Date.now() - t0 < CFG.TIME_BUDGET_MS; };
  try {
    Quotes.reset();   // 每輪重新抓報價
    var ctx = makeCtx_();
    var s = Ledger.load();
    CFG.AGENTS.forEach(function (a) { Core.ensureAccount(s, a, CFG.START_CASH); });
    var sess = Core.session(ctx.et, Quotes.isHoliday(ctx.et));
    var open = Core.isOpen(sess);
    var changed = false;   // 休市又沒有新單時，不重抓報價（省 Apps Script 每天的執行時間額度）

    // 1. 下單表（每隊處理完先存帳本，再回寫 J 欄：就算之後逾時，也不會有「寫了成交但帳本沒記」）
    CFG.AGENTS.forEach(function (a) {
      if (!budgetLeft()) return;
      var got;
      try { got = readOrderRows_(a); } catch (e) { Ledger.log(CFG.NAMES[a] + ' 下單表讀取失敗：' + e.message); return; }
      var out = Core.runSheet(s, ctx, a, got.rows, open, sha1_, fmtSheetDate_, budgetLeft);
      if (out.done) { changed = true; Ledger.save(s); Ledger.log(CFG.NAMES[a] + ' 下單表處理 ' + out.done + ' 列'); }
      try { writeResults_(got.sheet, out.results); } catch (e) { Ledger.log(CFG.NAMES[a] + ' 回寫結果失敗：' + e.message); }
    });

    // 2. 停損停利（最久沒檢查的先）
    if (open) {
      var todo = s.positions.slice().sort(function (x, y) { return (x.last_check || 0) - (y.last_check || 0); });
      Quotes.prefetch(todo.map(function (p) { return p.ticker; }));
      for (var i = 0; i < todo.length && budgetLeft(); i++) {
        try { Core.checkExit(s, ctx, todo[i]); } catch (e) { Ledger.log('檢查 ' + todo[i].ticker + ' 失敗：' + e.message); }
      }
    }

    // 3. 盤中每 30 分鐘記一筆淨值曲線
    var slot = ctx.et.date + ' ' + ('0' + Math.floor(ctx.et.min / 60)).slice(-2) + ':' + ('0' + (ctx.et.min - ctx.et.min % CFG.CURVE_EVERY_MIN) % 60).slice(-2);
    if (open && budgetLeft() && (!s.curve.length || s.curve[s.curve.length - 1].t < slot)) {
      var px = Quotes.prices(uniqTickers_(s));
      var pt = { t: slot };
      CFG.AGENTS.forEach(function (a) { pt[a] = Core.round(Core.equity(s, a, px), 2); });
      s.curve.push(pt);
    }

    // 4. 20:05 後一天一次：每日淨值＋各隊每日戰報＋帳戶頁快照
    if (ctx.et.wd >= 1 && ctx.et.wd <= 5 && ctx.et.min >= CFG.REPORT_AFTER_MIN && s.meta.last_report_date !== ctx.et.date && budgetLeft()) {
      if (!Quotes.isHoliday(ctx.et)) {
        var px2 = Quotes.prices(uniqTickers_(s));
        var row = { date: ctx.et.date };
        CFG.AGENTS.forEach(function (a) {
          row[a] = Core.round(Core.equity(s, a, px2), 2);
          s.events.push({ agent: a, title: '每日戰報', text: Core.dailyReport(s, a, px2, CFG.NAMES, ctx.et.date) });
        });
        s.equity_history.push(row);
        s.meta.brief = Core.briefText(s, px2, CFG.NAMES, ctx.et);
      }
      s.meta.last_report_date = ctx.et.date;
      changed = true;
    }

    // 5. 帳戶頁快照（網頁的 ?page=status 直接讀，不用每次重抓報價）
    if (budgetLeft() && (open || changed || !s.meta.updated)) {
      var px3 = Quotes.prices(uniqTickers_(s));
      CFG.AGENTS.forEach(function (a) { s.meta['status_' + a] = Core.statusText(s, a, px3, CFG.NAMES, ctx.et); });
      s.meta.prices = JSON.stringify(px3);
      s.meta.updated = ctx.et.iso;
      if (!s.meta.brief) s.meta.brief = Core.briefText(s, px3, CFG.NAMES, ctx.et);
    }

    var qs = Quotes.summary();
    if (qs.yahoo.length || qs.googlefinance.length) {
      s.meta.quote_sources = JSON.stringify({ at: ctx.et.iso, yahoo: qs.yahoo, googlefinance: qs.googlefinance, yahoo_error: qs.yahoo_error });
      if (qs.googlefinance.length) Ledger.log('報價改用 GOOGLEFINANCE：' + qs.googlefinance.join('、') + (qs.yahoo_error ? '（Yahoo：' + qs.yahoo_error.slice(0, 120) + '）' : ''));
    }
    Ledger.save(s);
    Discord.flush(s, function () { return Date.now() - t0 < CFG.TIME_BUDGET_MS + 45 * 1000; });
    Ledger.save(s);
    if (!budgetLeft()) Ledger.log('這輪時間用完，剩下的下一輪接續');
  } catch (e) {
    Ledger.log('引擎錯誤：' + (e && e.stack || e));
    throw e;
  } finally {
    lock.releaseLock();
  }
}

function uniqTickers_(s) {
  var seen = {};
  s.positions.forEach(function (p) { seen[p.ticker] = 1; });
  return Object.keys(seen);
}
