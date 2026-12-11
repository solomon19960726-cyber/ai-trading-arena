// 在 Node 上測 Core.gs（純邏輯，不需要 Google 服務）：node apps_script/test/core.test.js
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert'), crypto = require('crypto');
const ctxVm = {};
vm.createContext(ctxVm);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'Core.gs'), 'utf8') + '\nthis.Core = Core;', ctxVm);
const Core = ctxVm.Core;

const ET = { date: '2026-12-11', min: 10 * 60, wd: 5, iso: '2026-12-11T10:00:00-05:00' };
const hash = (t) => crypto.createHash('sha1').update(t).digest('hex');
const fmt = (d) => d.toISOString().slice(0, 16).replace('T', ' ');
let n = 0;
function ctx(px, extra) {
  const logs = [];
  return Object.assign({ et: ET, nowTs: 1797000000, logs, newId: () => 'id' + (++n),
    quote: (tk) => { if (!(tk in px)) throw new Error('no quote'); return typeof px[tk] === 'object' ? px[tk] : { price: px[tk], time: 0, bars: [] }; },
    log: (m) => logs.push(m) }, extra || {});
}
function state() { const s = Core.emptyState(); ['claude', 'spark', 'muse'].forEach((a) => Core.ensureAccount(s, a, 10000)); return s; }
const row = (...c) => { while (c.length < 10) c.push(''); return c; };
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('開倉、現金、退單規則', () => {
  const s = state(), c = ctx({ NVDA: 200 });
  assert.match(Core.handleOrder(s, c, { agent: 'claude', action: 'open', ticker: 'nvda', side: 'long', qty: 10, stop: 190, target: 220 }), /成交 NVDA 多 10股 @200.00/);
  assert.strictEqual(s.accounts.claude.cash, 8000);
  assert.match(Core.handleOrder(s, c, { agent: 'claude', action: 'open', ticker: 'NVDA', side: 'long', qty: 10, stop: 210, target: 220 }), /退單：多單需/);
  assert.match(Core.handleOrder(s, c, { agent: 'claude', action: 'open', ticker: 'NVDA', side: 'short', qty: 10, stop: 190, target: 220 }), /退單：空單需/);
  assert.match(Core.handleOrder(s, c, { agent: 'claude', action: 'open', ticker: 'NVDA', side: 'long', qty: 100, stop: 190, target: 220 }), /現金不足/);
  assert.match(Core.handleOrder(s, c, { agent: 'claude', action: 'open', ticker: 'NVDA', side: 'long', qty: 1.5, stop: 190, target: 220 }), /正整數/);
  assert.match(Core.handleOrder(s, c, { agent: 'agy', action: 'open', ticker: 'NVDA', side: 'long', qty: 1, stop: 190, target: 220 }), /沒有這個帳戶/);
  assert.strictEqual(s.positions.length, 1);
});

test('空單保證金與平倉損益', () => {
  const s = state(), px = { TSLA: 300 }, c = ctx(px);
  Core.handleOrder(s, c, { agent: 'spark', action: 'open', ticker: 'TSLA', side: 'short', qty: 10, stop: 320, target: 260 });
  assert.strictEqual(s.accounts.spark.cash, 7000);
  assert.strictEqual(Core.equity(s, 'spark', { TSLA: 280 }), 10200);
  px.TSLA = 280;
  const id = s.positions[0].id;
  assert.match(Core.handleOrder(s, c, { agent: 'spark', action: 'close', position_id: id, reason: '了結' }), /損益 \+200.00/);
  assert.strictEqual(s.accounts.spark.cash, 10200);
  assert.strictEqual(s.trades[0].r_multiple, 1);
  assert.match(Core.handleOrder(s, c, { agent: 'muse', action: 'close', position_id: id }), /找不到/);
});

test('停損停利：5 分 K、同根都碰算停損、跳空用開盤價、沒有 K 用現價', () => {
  const mk = (bars) => { const s = state(); s.positions.push({ id: 'p', agent: 'claude', ticker: 'X', side: 'long', qty: 10, entry: 100, stop: 95, stop0: 95, target: 110, last_check: 1000 }); s.accounts.claude.cash = 9000; return [s, ctx({ X: { price: 100, time: 2000, bars } })]; };
  let [s, c] = mk([{ t: 600, o: 100, h: 120, l: 80, c: 100 }, { t: 1500, o: 100, h: 111, l: 94, c: 100 }]);
  Core.checkExit(s, c, s.positions[0]);
  assert.deepStrictEqual([s.trades[0].exit_reason, s.trades[0].exit], ['停損', 95]);   // t=600 早於 last_check-300，不算；1500 同根都碰 → 停損
  [s, c] = mk([{ t: 1500, o: 90, h: 92, l: 89, c: 91 }]);
  Core.checkExit(s, c, s.positions[0]);
  assert.strictEqual(s.trades[0].exit, 90);   // 跳空跌破，用開盤價
  [s, c] = mk([{ t: 1500, o: 101, h: 112, l: 99, c: 111 }]);
  Core.checkExit(s, c, s.positions[0]);
  assert.deepStrictEqual([s.trades[0].exit_reason, s.trades[0].exit, s.accounts.claude.cash], ['停利', 110, 10100]);
  [s, c] = mk([]);
  c.quote = () => ({ price: 94, time: 2000, bars: [], source: 'googlefinance' });
  Core.checkExit(s, c, s.positions[0]);
  assert.strictEqual(s.trades[0].exit, 94);   // GOOGLEFINANCE 模式：只看現價
  assert.deepStrictEqual([s.trades[0].exit_source, s.trades[0].exit_reason], ['googlefinance', '停損（無 5 分 K，以現價判斷）']);
  [s, c] = mk([{ t: 1500, o: 100, h: 105, l: 97, c: 101 }]);
  Core.checkExit(s, c, s.positions[0]);
  assert.deepStrictEqual([s.positions.length, s.positions[0].last_check], [1, 1797000000]);
});

test('下單表：解析、同一列只處理一次、夜盤留單、過期退單、note 隨時處理', () => {
  const s = state(), c = ctx({ NVDA: 200 });
  const rows = [
    { row: 2, cells: row('2026-12-11 09:35', '開倉', 'nvda', '多', '5', '190', '220', '', '突破') },
    { row: 3, cells: row('2026-12-11 09:36', 'note', '', '', '', '', '', '', '大盤偏多；本次加碼｜觀察：NVDA 守 200') },
    { row: 4, cells: row('2026-12-01 09:35', 'open', 'NVDA', 'long', '5', '190', '220') },
    { row: 5, cells: row('', '', '', '', '', '', '', '', '') },
    { row: 6, cells: row('明天', 'open', 'NVDA', 'long', '5', '190', '220') },
    { row: 7, cells: row(new Date('2026-12-11T14:40:00Z'), 'close', '', '', '', '', '', 'nope', '') },
  ];
  let out = Core.runSheet(s, c, 'claude', rows, true, hash, fmt);
  assert.match(out.results[2], /成交 NVDA/);
  assert.strictEqual(out.results[3], '已記錄決策');
  assert.match(out.results[4], /超過 4 天/);
  assert.strictEqual(out.results[5], undefined);
  assert.match(out.results[6], /送出時間看不懂/);
  assert.match(out.results[7], /找不到/);
  assert.ok(s.events.some((e) => e.text.includes('\n觀察：NVDA')));
  out = Core.runSheet(s, c, 'claude', rows, true, hash, fmt);
  assert.strictEqual(out.done, 0);   // 第二次全部略過
  assert.strictEqual(s.positions.length, 1);
  // 夜盤：交易單留著，note 照樣處理
  const s2 = state();
  const out2 = Core.runSheet(s2, c, 'spark', [{ row: 2, cells: row('2026-12-11 21:00', 'open', 'NVDA', 'long', '1', '190', '220') },
                                              { row: 3, cells: row('2026-12-11 21:01', 'note', '', '', '', '', '', '', '夜盤看法') }], false, hash, fmt);
  assert.deepStrictEqual([out2.results[2], out2.results[3], out2.pending, s2.positions.length], ['夜盤／休市：等開盤再撮合', '已記錄決策', 1, 0]);
  const out3 = Core.runSheet(s2, c, 'spark', [{ row: 2, cells: row('2026-12-11 21:00', 'open', 'NVDA', 'long', '1', '190', '220') }], true, hash, fmt);
  assert.match(out3.results[2], /成交/);
});

test('時間預算用完就停，下次接續', () => {
  const s = state(), c = ctx({ NVDA: 200 });
  const rows = [1, 2, 3].map((i) => ({ row: i + 1, cells: row('2026-12-11 09:3' + i, 'note', '', '', '', '', '', '', '紀錄 ' + i) }));
  let calls = 0;
  const out = Core.runSheet(s, c, 'muse', rows, true, hash, fmt, () => ++calls <= 2);
  assert.deepStrictEqual([out.done, out.pending], [2, 1]);
  const out2 = Core.runSheet(s, c, 'muse', rows, true, hash, fmt, () => true);
  assert.deepStrictEqual(Object.keys(out2.results), ['4']);
});

test('時段', () => {
  const S = (min, wd, hol) => Core.session({ min, wd }, hol);
  assert.deepStrictEqual([S(3 * 60, 2), S(5 * 60, 2), S(10 * 60, 2), S(17 * 60, 2), S(21 * 60, 2), S(21 * 60, 5), S(10 * 60, 6), S(10 * 60, 2, true)],
                         ['overnight', 'pre', 'regular', 'post', 'overnight', 'closed', 'closed', 'closed']);
});

test('匯入舊帳：丟掉 AGY／Codex、套用 sheet_takeover、保留交易', () => {
  const st = { accounts: { claude: { cash: 9954.23 }, agy: { cash: 8000 }, codex: { cash: 10079.15 } },
               positions: [{ id: '00b19a', agent: 'agy', ticker: 'TGT', side: 'long', qty: 10, entry: 168.45, stop: 162.8, stop0: 162.8, target: 182.5 }],
               trades: [{ agent: 'claude', ticker: 'AMD', pnl: 5, r_multiple: 0.5, closed_at: '2026-12-01' }, { agent: 'codex', ticker: 'X', pnl: 1 }],
               equity_history: [{ date: '2026-12-10', equity: { claude: 9954.23, agy: 9658.83, codex: 10079.15 } }] };
  const ext = { spark: { cash: 6846.14, positions: [{ id: 'sp583930', ticker: 'PLTR', side: 'long', qty: 16, entry: 179.16, stop: 179.2, stop0: 172, target: 193.48 },
                                                    { id: 'sp606021', ticker: 'BIIB', side: 'long', qty: 9, entry: 303.57, stop: 291.5, stop0: 291.5, target: 327.71 }],
                         trades: [{ ticker: 'AVGO', pnl: 0 }] },
                muse: { cash: 5820.61, positions: [], trades: [], start_applied: 'x' } };
  const take = { spark: { cash: 6846.14, positions: [{ id: 'sp606021', ticker: 'BIIB', side: 'long', qty: 9, entry: 303.57, stop: 291.5, target: 327.71 }] },
                 muse: { cash: 1, positions: [] } };
  const s = JSON.parse(JSON.stringify(Core.importLegacy(st, ext, take, ['agy', 'codex'], 123)));   // vm 裡的陣列換成本地陣列再比
  assert.deepStrictEqual(Object.keys(s.accounts).sort(), ['claude', 'muse', 'spark']);
  assert.deepStrictEqual(s.positions.map((p) => p.id), ['sp606021']);
  assert.deepStrictEqual(s.trades.map((t) => t.agent), ['claude', 'spark']);
  assert.deepStrictEqual(s.equity_history[0], { date: '2026-12-10', claude: 9954.23 });
  assert.strictEqual(s.accounts.muse.cash, 5820.61);   // 已在 GitHub 套用過，不再套
  assert.strictEqual(s.positions[0].last_check, 123);
});

test('帳戶頁與每日戰況文字', () => {
  const s = state(), c = ctx({ NVDA: 200 });
  Core.runSheet(s, c, 'claude', [{ row: 2, cells: row('2026-12-11 09:35', 'open', 'NVDA', 'long', '5', '190', '220', '', '突破') }], true, hash, fmt);
  const st = Core.statusText(s, 'claude', { NVDA: 210 }, { claude: 'Claude', spark: 'Spark', muse: 'Muse' }, ET);
  assert.match(st, /NVDA 多 5 股 @200.00，現價 210.00/);
  assert.match(st, /第 2 列/);
  const br = Core.briefText(s, { NVDA: 210 }, { claude: 'Claude', spark: 'Spark', muse: 'Muse' }, ET);
  assert.match(br, /1\. Claude：淨值 \$10,050.00/);
  assert.doesNotMatch(br + st, /茂|AGY|Codex/);
});

let fail = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log('ok   ' + name); } catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e.stack || e).split('\n').slice(0, 3).join('\n     ')); }
}
console.log(`${tests.length - fail}/${tests.length} 通過`);
process.exit(fail ? 1 : 0);
