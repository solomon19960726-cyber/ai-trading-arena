/**
 * 撮合核心（純邏輯，不呼叫任何 Google 服務，方便在 Node 上測試）。規則照 repo 的 paper.py／sheets.py：
 * - 開倉：代號、方向、股數、停損、停利；多單 停損 < 現價 < 停利，空單 停利 < 現價 < 停損；買進金額 ≤ 現金（空單先扣 股數×現價 當保證金）
 * - 平倉 close／調整 modify 用倉位ID；決策紀錄 note 隨時處理
 * - 盤前 4:00、盤中、盤後到 20:00 都能成交，用當下最新價；夜盤（20:00–4:00）的交易單留到盤前再成交
 * - 停損停利用 5 分 K（含盤前盤後）判斷；同一根都碰到算停損；跳空越過用開盤價
 *
 * ctx 由呼叫端提供：
 *   ctx.et    {date:'YYYY-MM-DD', min:分鐘數, wd:0=週日…6=週六, iso:'…-05:00'}（美東）
 *   ctx.nowTs 現在的 Unix 秒
 *   ctx.quote(ticker) → {price, time, bars:[{t,o,h,l,c}], source:'yahoo'|'googlefinance'}（bars 可以是空陣列：沒有 5 分 K 時改用現價判斷）
 *   ctx.newId() → 6 碼倉位ID
 *   ctx.log(msg)
 */
var Core = (function () {
  var ACTIONS = { open: 'open', '開倉': 'open', '買進': 'open', '建倉': 'open',
                  close: 'close', '平倉': 'close', '出場': 'close',
                  modify: 'modify', '調整': 'modify', '修改': 'modify',
                  note: 'note', '決策紀錄': 'note', '紀錄': 'note', '決策': 'note' };
  var SIDES = { long: 'long', '多': 'long', '做多': 'long', '多單': 'long', buy: 'long',
                short: 'short', '空': 'short', '放空': 'short', '做空': 'short', '空單': 'short', sell: 'short' };

  function round(v, n) { var m = Math.pow(10, n === undefined ? 2 : n); return Math.round(v * m) / m; }
  function fx(v) { return Number(v).toFixed(2); }
  function sideZh(s) { return s === 'long' ? '多' : '空'; }
  function srcLabel(s) { return s === 'googlefinance' ? 'GOOGLEFINANCE' : s === 'yahoo' ? 'Yahoo' : ''; }
  function srcTag(s) { return s ? '（報價 ' + srcLabel(s) + '）' : ''; }

  function emptyState() {
    return { accounts: {}, positions: [], trades: [], rejected: [], processed: {}, events: [],
             equity_history: [], curve: [], meta: {} };
  }

  function ensureAccount(s, agent, startCash) {
    if (!s.accounts[agent]) s.accounts[agent] = { cash: startCash || 10000 };
    return s.accounts[agent];
  }

  // ---------- 時段 ----------
  /** 'pre'／'regular'／'post'／'overnight'／'closed'；holiday=true 表示今天休市 */
  function session(et, holiday) {
    var m = et.min;
    if (et.wd === 0 || et.wd === 6) return 'closed';
    if (m < 4 * 60 || m >= 20 * 60) return (et.wd === 5 && m >= 20 * 60) ? 'closed' : 'overnight';
    if (holiday) return 'closed';
    if (m < 9 * 60 + 30) return 'pre';
    if (m < 16 * 60) return 'regular';
    return 'post';
  }
  function isOpen(sess) { return sess === 'pre' || sess === 'regular' || sess === 'post'; }

  // ---------- 帳務 ----------
  function posValue(p, price) {
    return p.side === 'long' ? p.qty * price : p.qty * p.entry + (p.entry - price) * p.qty;
  }
  function unreal(p, price) { return (price - p.entry) * p.qty * (p.side === 'long' ? 1 : -1); }
  function equity(s, agent, prices) {
    var e = s.accounts[agent] ? s.accounts[agent].cash : 0;
    s.positions.forEach(function (p) {
      if (p.agent === agent) e += posValue(p, prices[p.ticker] !== undefined ? prices[p.ticker] : p.entry);
    });
    return e;
  }

  function event(s, agent, text, title) { s.events.push({ agent: agent, title: title || '交易動態', text: text }); }

  function closePos(s, ctx, p, price, why, source) {
    var pnl = unreal(p, price);
    s.accounts[p.agent].cash = round(s.accounts[p.agent].cash + posValue(p, price), 4);
    var risk = Math.abs(p.entry - (p.stop0 !== undefined ? p.stop0 : p.stop)) * p.qty;
    s.positions = s.positions.filter(function (x) { return x !== p; });
    var t = JSON.parse(JSON.stringify(p));
    t.exit = round(price, 4); t.closed_at = ctx.et.iso; t.exit_reason = why;
    t.pnl = round(pnl, 2); t.r_multiple = risk ? round(pnl / risk, 2) : null; t.exit_source = source || '';
    delete t.last_check;
    s.trades.push(t);
    ctx.log(p.agent + ' 平倉 ' + p.ticker + ' ' + p.side + ' ' + p.qty + '股 @' + fx(price) + '（' + why + '）損益 ' + fx(pnl));
    var icon = why.indexOf('停損') === 0 ? '🔴' : why.indexOf('停利') === 0 ? '🟢' : '⚪';
    event(s, p.agent, icon + ' 平倉 ' + p.ticker + ' ' + sideZh(p.side) + ' ' + p.qty + '股 @' + fx(price) + '（進場 ' + fx(p.entry) + '）｜' +
          why + '｜損益 ' + (pnl >= 0 ? '+' : '') + fx(pnl) + '（' + (t.r_multiple === null ? '—' : t.r_multiple) + 'R）' + srcTag(source));
    return t;
  }

  function reject(s, ctx, o, why) {
    var r = JSON.parse(JSON.stringify(o)); r.rejected_at = ctx.et.iso; r.why = why;
    s.rejected.push(r);
    if (s.rejected.length > 300) s.rejected = s.rejected.slice(-300);
    ctx.log('拒絕 ' + o.agent + ' 的單：' + why);
    event(s, o.agent, '⛔ 退單 ' + (o.ticker || o.position_id || '') + '｜' + why);
    return '退單：' + why;
  }

  /** 處理一張單，回傳結果文字 */
  function handleOrder(s, ctx, o) {
    var agent = o.agent;
    if (!s.accounts[agent]) return reject(s, ctx, o, '沒有這個帳戶：' + agent);
    var act = o.action;
    if (act === 'open') {
      var tk = String(o.ticker || '').toUpperCase().trim();
      var side = o.side || 'long';
      var qty = Number(o.qty), stop = Number(o.stop), target = Number(o.target);
      if (!tk || !isFinite(qty) || !isFinite(stop) || !isFinite(target) || o.stop === '' || o.target === '' || o.qty === '')
        return reject(s, ctx, o, '代號／股數／停損／停利 缺少或格式錯誤');
      if ((side !== 'long' && side !== 'short') || qty <= 0 || Math.floor(qty) !== qty)
        return reject(s, ctx, o, '方向要 long 或 short，股數要是正整數');
      var price, src;
      try { var q0 = ctx.quote(tk); price = q0.price; src = q0.source || ''; } catch (e) { return reject(s, ctx, o, tk + ' 報價失敗：' + e.message); }
      if (!(price > 0)) return reject(s, ctx, o, tk + ' 沒有報價');
      if (side === 'long' && !(stop < price && price < target)) return reject(s, ctx, o, '多單需 停損 < 現價 ' + fx(price) + ' < 停利');
      if (side === 'short' && !(target < price && price < stop)) return reject(s, ctx, o, '空單需 停利 < 現價 ' + fx(price) + ' < 停損');
      var cost = qty * price, cash = s.accounts[agent].cash;
      if (cost > cash + 1e-6) return reject(s, ctx, o, '現金不足：需 ' + fx(cost) + '，剩 ' + fx(cash));
      s.accounts[agent].cash = round(cash - cost, 4);
      var p = { id: ctx.newId(), agent: agent, ticker: tk, side: side, qty: qty, entry: round(price, 4), stop: stop, stop0: stop,
                target: target, reason: String(o.reason || '').slice(0, 300), opened_at: ctx.et.iso, last_check: ctx.nowTs, price_source: src };
      s.positions.push(p);
      ctx.log(agent + ' 開倉 ' + tk + ' ' + side + ' ' + qty + '股 @' + fx(price));
      event(s, agent, '✅ 成交 ' + tk + ' ' + (side === 'long' ? '做多' : '放空') + ' ' + qty + '股 @' + fx(price) + '｜停損 ' + stop +
            '｜停利 ' + target + '｜風險 $' + Math.round(Math.abs(price - stop) * qty) + srcTag(src) + '\n　理由：' + p.reason);
      return '成交 ' + tk + ' ' + sideZh(side) + ' ' + qty + '股 @' + fx(price) + srcTag(src) + '｜倉位ID ' + p.id;
    }
    if (act === 'note') {
      var txt = String(o.reason || o.text || '').trim().slice(0, 1500).replace(/(?:\s*[；;|｜]\s*|\s+)(觀察\s*[:：])/g, '\n$1').trim();
      if (!txt) return '退單：決策紀錄是空的';
      event(s, agent, '📝 決策\n' + txt);
      return '已記錄決策';
    }
    if (act === 'close' || act === 'modify') {
      var pos = null;
      s.positions.forEach(function (x) { if (x.id === o.position_id && x.agent === agent) pos = x; });
      if (!pos) return reject(s, ctx, o, '找不到這個倉位ID（或不是你的倉位）');
      if (act === 'close') {
        var px, psrc;
        try { var q1 = ctx.quote(pos.ticker); px = q1.price; psrc = q1.source || ''; } catch (e) { return reject(s, ctx, o, pos.ticker + ' 報價失敗：' + e.message); }
        var t = closePos(s, ctx, pos, px, '主動平倉：' + String(o.reason || '').slice(0, 200), psrc);
        return '平倉 ' + pos.ticker + ' @' + fx(px) + srcTag(psrc) + '｜損益 ' + (t.pnl >= 0 ? '+' : '') + fx(t.pnl);
      }
      var ns = Number(o.stop), nt = Number(o.target);
      if (o.stop === '' || o.target === '' || !isFinite(ns) || !isFinite(nt)) return reject(s, ctx, o, 'modify 需要停損與停利');
      pos.stop = ns; pos.target = nt;
      (pos.modifications = pos.modifications || []).push({ at: ctx.et.iso, stop: ns, target: nt, reason: String(o.reason || '').slice(0, 200) });
      event(s, agent, '🔧 調整 ' + pos.ticker + '｜停損 ' + ns + '｜停利 ' + nt + '｜' + String(o.reason || '').slice(0, 200));
      return '已調整 ' + pos.ticker + '｜停損 ' + ns + '｜停利 ' + nt;
    }
    return reject(s, ctx, o, '動作只能是 open／close／modify／note');
  }

  /** 檢查一筆持倉的停損停利；回傳 true 表示平倉了 */
  function checkExit(s, ctx, p) {
    var q = ctx.quote(p.ticker);
    var bars = (q.bars || []).filter(function (b) { return b.t >= (p.last_check || 0) - 300; });
    if (!bars.length && q.price > 0) bars = [{ t: q.time || ctx.nowTs, o: q.price, h: q.price, l: q.price, c: q.price }];   // 沒有 5 分 K：只看現價
    var hit = null;
    for (var i = 0; i < bars.length && !hit; i++) {
      var b = bars[i];
      if (p.side === 'long') {
        if (b.l <= p.stop) hit = [Math.min(b.o, p.stop), '停損'];
        else if (b.h >= p.target) hit = [Math.max(b.o, p.target), '停利'];
      } else {
        if (b.h >= p.stop) hit = [Math.max(b.o, p.stop), '停損'];
        else if (b.l <= p.target) hit = [Math.min(b.o, p.target), '停利'];
      }
    }
    if (hit) { closePos(s, ctx, p, hit[0], hit[1] + ((q.bars || []).length ? '' : '（無 5 分 K，以現價判斷）'), q.source); return true; }
    p.last_check = ctx.nowTs;
    return false;
  }

  // ---------- 下單表 ----------
  function num(v) {
    if (v === null || v === undefined || v === '') return '';
    var x = Number(String(v).replace(/[,$\s]/g, '').replace('US', ''));
    return isFinite(x) ? x : NaN;
  }

  /** 送出時間：Date 物件（試算表自動轉）或「2026-12-11 09:35」字串（美東） → 'YYYY-MM-DD HH:MM'；看不懂回 '' */
  function normTime(v, fmtDate) {
    if (v instanceof Date || (v && typeof v.getTime === 'function')) return fmtDate(v);
    var m = String(v || '').trim().replace(/\//g, '-').match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})/);
    if (!m) return '';
    function pad(x) { return ('0' + x).slice(-2); }
    return m[1] + '-' + pad(m[2]) + '-' + pad(m[3]) + ' ' + pad(m[4]) + ':' + m[5];
  }

  /** 一列（A–I）→ [單, 錯誤]；空列回 [null, null] */
  function parseRow(agent, cells, fmtDate) {
    var c = cells.slice(0, 9).map(function (x) { return x === null || x === undefined ? '' : x; });
    if (c.every(function (x) { return String(x).trim() === ''; })) return [null, null];
    var when = normTime(c[0], fmtDate);
    var act = ACTIONS[String(c[1]).trim().toLowerCase()] || ACTIONS[String(c[1]).trim()];
    var o = { agent: agent, time: when, action: act, reason: String(c[8]).trim() };
    if (!when) return [o, '送出時間看不懂（格式 2026-12-11 09:35，美東）'];
    if (!act) return [o, '動作只能是 open／close／modify／note'];
    if (act === 'open') {
      o.ticker = String(c[2]).trim().toUpperCase();
      o.side = SIDES[String(c[3]).trim().toLowerCase()] || SIDES[String(c[3]).trim()];
      o.qty = num(c[4]); o.stop = num(c[5]); o.target = num(c[6]);
      if (!o.side) return [o, '方向要填 long 或 short'];
    } else if (act === 'close' || act === 'modify') {
      o.position_id = String(c[7]).trim();
      if (!o.position_id) return [o, '要填倉位ID'];
      if (act === 'modify') { o.stop = num(c[5]); o.target = num(c[6]); }
    } else if (!o.reason) {
      return [o, '決策紀錄是空的'];
    }
    return [o, null];
  }

  function rowKeySource(cells) {
    return cells.slice(0, 9).map(function (x) { return x instanceof Date ? x.toISOString() : String(x === null || x === undefined ? '' : x).trim(); }).join('␟');
  }

  function daysBetween(a, b) {   // 'YYYY-MM-DD' 字串
    return (Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86400000;
  }

  /**
   * 處理一隊的下單表。rows: [{row: 列號, cells: [A..J]}]；回傳 {results: {列號: 文字}, done: 處理幾列, pending: 留著幾列}
   * hash(source) → 去重鍵；同一列（A–I 內容相同）只處理一次。budgetLeft() 回傳 false 時停下，剩下的下次接續。
   */
  function runSheet(s, ctx, agent, rows, open, hash, fmtDate, budgetLeft) {
    var out = { results: {}, done: 0, pending: 0 };
    for (var i = 0; i < rows.length; i++) {
      if (budgetLeft && !budgetLeft()) { out.pending += rows.length - i; break; }
      var r = rows[i];
      var key = hash(agent + '|' + rowKeySource(r.cells));
      if (s.processed[key]) continue;
      var parsed = parseRow(agent, r.cells, fmtDate), o = parsed[0], err = parsed[1];
      if (!o) continue;
      var res;
      if (err) res = reject(s, ctx, o, err);
      else if (o.action !== 'note' && daysBetween(o.time.slice(0, 10), ctx.et.date) > 4) res = reject(s, ctx, o, '送出超過 4 天還沒處理，不撮合');
      else if (o.action !== 'note' && !open) { out.results[r.row] = '夜盤／休市：等開盤再撮合'; out.pending++; continue; }
      else res = handleOrder(s, ctx, o);
      s.processed[key] = { agent: agent, row: r.row, at: ctx.et.iso, result: res };
      out.results[r.row] = res;
      out.done++;
    }
    return out;
  }

  // ---------- 統計與文字 ----------
  function stats(s, agent, prices) {
    var tr = s.trades.filter(function (t) { return t.agent === agent; });
    var wins = tr.filter(function (t) { return t.pnl > 0; });
    var eq = equity(s, agent, prices);
    var hist = s.equity_history.map(function (h) { return h[agent] !== undefined && h[agent] !== '' ? Number(h[agent]) : 10000; }).concat([eq]);
    var peak = 10000, mdd = 0;
    hist.forEach(function (v) { peak = Math.max(peak, v); mdd = Math.max(mdd, (peak - v) / peak); });
    var rs = tr.filter(function (t) { return t.r_multiple !== null && t.r_multiple !== undefined && t.r_multiple !== ''; }).map(function (t) { return Number(t.r_multiple); });
    var gw = wins.reduce(function (a, t) { return a + t.pnl; }, 0);
    var gl = -tr.filter(function (t) { return t.pnl <= 0; }).reduce(function (a, t) { return a + t.pnl; }, 0);
    return { equity: eq, ret: (eq / 10000 - 1) * 100, n: tr.length, win: tr.length ? wins.length / tr.length * 100 : null,
             avg_r: rs.length ? rs.reduce(function (a, b) { return a + b; }, 0) / rs.length : null,
             pf: gl > 0 ? gw / gl : null, mdd: mdd * 100, cash: s.accounts[agent] ? s.accounts[agent].cash : 0 };
  }

  function pct(v) { return (v >= 0 ? '+' : '') + v.toFixed(2) + '%'; }
  function money(v) { return '$' + Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

  function dailyReport(s, agent, prices, names, today) {
    var st = stats(s, agent, prices), f = function (v, d, suf) { return v === null ? '—' : v.toFixed(d) + (suf || ''); };
    var L = ['淨值 ' + money(st.equity) + '（' + pct(st.ret) + '）｜勝率 ' + f(st.win, 0, '%') + '（' + st.n + ' 筆）｜平均 R ' +
             f(st.avg_r, 2) + '｜獲利因子 ' + f(st.pf, 2) + '｜最大回撤 ' + st.mdd.toFixed(1) + '%'];
    s.positions.filter(function (p) { return p.agent === agent; }).forEach(function (p) {
      var px = prices[p.ticker] !== undefined ? prices[p.ticker] : p.entry;
      L.push('　持倉 ' + p.ticker + ' ' + sideZh(p.side) + ' ' + p.qty + '股 @' + fx(p.entry) + ' → ' + fx(px) + '（' + Math.round(unreal(p, px)) +
             '）停損 ' + p.stop + ' 停利 ' + p.target + '｜' + String(p.reason || '').slice(0, 60));
    });
    s.trades.filter(function (t) { return t.agent === agent && String(t.closed_at).slice(0, 10) === today; }).forEach(function (t) {
      L.push('　今日平倉 ' + t.ticker + ' ' + String(t.exit_reason).slice(0, 20) + ' ' + Math.round(t.pnl) + '（' + (t.r_multiple === null ? '—' : t.r_multiple + 'R') + '）');
    });
    return L.join('\n');
  }

  /** 各隊帳戶頁（給 AI 看；不含茂） */
  function statusText(s, agent, prices, names, et) {
    var st = stats(s, agent, prices);
    var L = ['# ' + names[agent] + ' 帳戶（' + et.date + ' 美東 ' + ('0' + Math.floor(et.min / 60)).slice(-2) + ':' + ('0' + et.min % 60).slice(-2) + ' 更新）', '',
             '現金 ' + money(st.cash) + '｜淨值 ' + money(st.equity) + '（' + pct(st.ret) + '）｜已平倉 ' + st.n + ' 筆', '', '## 持倉'];
    var pos = s.positions.filter(function (p) { return p.agent === agent; });
    if (!pos.length) L.push('- 空手');
    pos.forEach(function (p) {
      var px = prices[p.ticker] !== undefined ? prices[p.ticker] : p.entry;
      L.push('- ' + p.ticker + ' ' + sideZh(p.side) + ' ' + p.qty + ' 股 @' + fx(p.entry) + srcTag(p.price_source) + '，現價 ' + fx(px) + '，停損 ' + p.stop + '／停利 ' + p.target + '｜倉位ID ' + p.id);
    });
    L.push('', '## 最近平倉');
    var tr = s.trades.filter(function (t) { return t.agent === agent; }).slice(-5).reverse();
    if (!tr.length) L.push('- 無');
    tr.forEach(function (t) { L.push('- ' + String(t.closed_at).slice(0, 16).replace('T', ' ') + '｜' + t.ticker + ' ' + sideZh(t.side) + '｜' + t.exit_reason + ' @' + fx(t.exit) + srcTag(t.exit_source) + '｜損益 ' + fx(t.pnl)); });
    L.push('', '## 下單表最近處理結果');
    var pr = Object.keys(s.processed).map(function (k) { return s.processed[k]; }).filter(function (x) { return x.agent === agent; })
      .sort(function (a, b) { return a.at < b.at ? 1 : -1; }).slice(0, 10);
    if (!pr.length) L.push('- 無');
    pr.forEach(function (x) { L.push('- 第 ' + x.row + ' 列（' + String(x.at).slice(0, 16).replace('T', ' ') + '）：' + x.result); });
    return L.join('\n');
  }

  /** 每日戰況（大家都看；不含茂） */
  function briefText(s, prices, names, et) {
    var ids = Object.keys(s.accounts);
    var rows = ids.map(function (a) { return { a: a, st: stats(s, a, prices) }; }).sort(function (x, y) { return y.st.equity - x.st.equity; });
    var L = ['# AI 模擬交易對戰｜每日戰況（' + et.date + ' 美東）', '', '## 名次'];
    rows.forEach(function (r, i) {
      L.push((i + 1) + '. ' + names[r.a] + '：淨值 ' + money(r.st.equity) + '（' + pct(r.st.ret) + '）｜已平倉 ' + r.st.n + ' 筆｜勝率 ' +
             (r.st.win === null ? '—' : Math.round(r.st.win) + '%') + '｜持倉 ' + s.positions.filter(function (p) { return p.agent === r.a; }).length + ' 檔');
    });
    L.push('', '## 目前持倉');
    rows.forEach(function (r) {
      var pos = s.positions.filter(function (p) { return p.agent === r.a; });
      L.push('- ' + names[r.a] + '：' + (pos.length ? pos.map(function (p) {
        return p.ticker + ' ' + sideZh(p.side) + ' ' + p.qty + ' 股 @' + fx(p.entry) + '（停損 ' + p.stop + '／停利 ' + p.target + '｜倉位ID ' + p.id + '）';
      }).join('；') : '空手'));
    });
    L.push('', '## 最近 3 天平倉');
    var recent = s.trades.filter(function (t) { return daysBetween(String(t.closed_at).slice(0, 10), et.date) <= 3; });
    if (!recent.length) L.push('- 無');
    recent.slice(-15).forEach(function (t) {
      L.push('- ' + String(t.closed_at).slice(5, 16).replace('T', ' ') + '｜' + names[t.agent] + '｜' + t.ticker + ' ' + sideZh(t.side) + '｜' +
             String(t.exit_reason).slice(0, 20) + ' @' + fx(t.exit) + '｜損益 ' + (t.pnl >= 0 ? '+' : '') + fx(t.pnl) + '（' + (t.r_multiple === null ? '—' : t.r_multiple) + 'R）');
    });
    return L.join('\n');
  }

  /** 匯入 repo 的 state.json（Claude）與 external_agents.json（Spark、Muse）；丟掉已移出比賽的隊伍；sheet_takeover.json 還沒套用就套用 */
  function importLegacy(state, ext, takeover, removed, nowTs) {
    var s = emptyState();
    function isRemoved(a) { return removed.indexOf(a) >= 0; }
    Object.keys(state.accounts || {}).forEach(function (a) { if (!isRemoved(a)) s.accounts[a] = { cash: round(Number(state.accounts[a].cash), 4) }; });
    (state.positions || []).forEach(function (p) { if (!isRemoved(p.agent)) s.positions.push(p); });
    (state.trades || []).forEach(function (t) { if (!isRemoved(t.agent)) s.trades.push(t); });
    (state.equity_history || []).forEach(function (h) {
      var row = { date: h.date };
      Object.keys(h.equity || {}).forEach(function (a) { if (!isRemoved(a)) row[a] = h.equity[a]; });
      s.equity_history.push(row);
    });
    ['spark', 'muse'].forEach(function (a) {
      var info = (ext || {})[a];
      if (!info) return;
      var start = (takeover || {})[a];
      if (start && info.start_applied === undefined && !info.sheet_since) {   // PR #8 的帳戶修正還沒在 GitHub 引擎套用
        var old = {};
        (info.positions || []).forEach(function (p) { old[p.ticker] = p; });
        info = JSON.parse(JSON.stringify(info));
        info.cash = start.cash;
        info.positions = (start.positions || []).map(function (p) {
          var o = old[p.ticker] || {};
          return { id: p.id || o.id, ticker: p.ticker, side: p.side || 'long', qty: p.qty, entry: p.entry, stop: p.stop,
                   stop0: o.stop0 !== undefined ? o.stop0 : p.stop, target: p.target, reason: o.reason || '起始帳戶', opened_at: o.opened_at || '' };
        });
      }
      s.accounts[a] = { cash: round(Number(info.cash), 4) };
      (info.positions || []).forEach(function (p) {
        var q = JSON.parse(JSON.stringify(p)); q.agent = a; q.stop0 = q.stop0 !== undefined ? q.stop0 : q.stop;
        q.reason = String(q.reason || '').slice(0, 300); q.last_check = nowTs; s.positions.push(q);
      });
      (info.trades || []).forEach(function (t) { var q = JSON.parse(JSON.stringify(t)); q.agent = a; q.reason = String(q.reason || '').slice(0, 300); s.trades.push(q); });
    });
    s.positions.forEach(function (p) { if (!p.last_check) p.last_check = nowTs; });
    return s;
  }

  return { ACTIONS: ACTIONS, SIDES: SIDES, emptyState: emptyState, ensureAccount: ensureAccount, session: session, isOpen: isOpen,
           posValue: posValue, unreal: unreal, equity: equity, handleOrder: handleOrder, checkExit: checkExit, closePos: closePos,
           parseRow: parseRow, rowKeySource: rowKeySource, runSheet: runSheet, stats: stats, dailyReport: dailyReport,
           statusText: statusText, briefText: briefText, importLegacy: importLegacy, daysBetween: daysBetween, round: round };
})();
