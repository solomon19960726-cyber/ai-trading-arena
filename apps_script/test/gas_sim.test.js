// 用假的 Google 服務（記憶體裡的試算表、假 Yahoo、假 Discord）把整個引擎跑一遍：node apps_script/test/gas_sim.test.js
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert'), crypto = require('crypto');

// ---------- 假試算表 ----------
function Sheet(name) { this.name = name; this.cells = []; }
Sheet.prototype.getName = function () { return this.name; };
Sheet.prototype.getLastRow = function () { for (let r = this.cells.length; r > 0; r--) if ((this.cells[r - 1] || []).some((v) => v !== '' && v !== undefined)) return r; return 0; };
Sheet.prototype.getRange = function (r, c, nr, nc) { return new Range(this, r, c, nr || 1, nc || 1); };
Sheet.prototype.setFrozenRows = function () {};
Sheet.prototype.clearContents = function () { this.cells = []; };
Sheet.prototype.appendRow = function (v) { this.getRange(this.getLastRow() + 1, 1, 1, v.length).setValues([v]); };
Sheet.prototype.deleteRows = function (r, n) { this.cells.splice(r - 1, n); };
function Range(sh, r, c, nr, nc) { Object.assign(this, { sh, r, c, nr, nc }); }
Range.prototype.getValues = function () { const out = []; for (let i = 0; i < this.nr; i++) { const row = []; for (let j = 0; j < this.nc; j++) { const v = (this.sh.cells[this.r - 1 + i] || [])[this.c - 1 + j]; row.push(v === undefined ? '' : v); } out.push(row); } return out; };
Range.prototype.getValue = function () { return this.getValues()[0][0]; };
Range.prototype.setValues = function (vals) { vals.forEach((row, i) => row.forEach((v, j) => { const R = this.r - 1 + i; this.sh.cells[R] = this.sh.cells[R] || []; this.sh.cells[R][this.c - 1 + j] = v; })); return this; };
Range.prototype.setValue = function (v) { return this.setValues([[v]]); };
Range.prototype.clearContent = function () { return this.setValues(Array.from({ length: this.nr }, () => Array(this.nc).fill(''))); };
Range.prototype.setNumberFormat = function () { return this; };
Range.prototype.setFontWeight = function () { return this; };
function Book(id) { this.id = id; this.sheets = [new Sheet('工作表1')]; }
Book.prototype.getSheetByName = function (n) { return this.sheets.find((s) => s.name === n) || null; };
Book.prototype.insertSheet = function (n) { const s = new Sheet(n); this.sheets.push(s); return s; };
Book.prototype.getSheets = function () { return this.sheets; };
Book.prototype.deleteSheet = function (s) { this.sheets = this.sheets.filter((x) => x !== s); };
Book.prototype.getId = function () { return this.id; };
Book.prototype.getUrl = function () { return 'https://docs.google.com/spreadsheets/d/' + this.id; };

const books = {};
const props = {};
const discord = [];
let yahooPx = { SPY: 600, NVDA: 200, BIIB: 306, AVGO: 330 };
let yahooBars = {};
let yahooDown = false;

function fmtDate(d, tz, pat) {
  const parts = {};
  new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short' })
    .formatToParts(d).forEach((p) => { parts[p.type] = p.value; });
  const off = (() => { const loc = new Date(d.toLocaleString('en-US', { timeZone: tz })); const utc = new Date(d.toLocaleString('en-US', { timeZone: 'UTC' })); const m = Math.round((loc - utc) / 60000); const s = m < 0 ? '-' : '+'; const a = Math.abs(m); return s + String(Math.floor(a / 60)).padStart(2, '0') + ':' + String(a % 60).padStart(2, '0'); })();
  const u = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[parts.weekday];
  return pat.replace(/'([^']*)'|yyyy|MM|dd|HH|mm|ss|XXX|u/g, (m, lit) => lit !== undefined ? lit :
    ({ yyyy: parts.year, MM: parts.month, dd: parts.day, HH: parts.hour, mm: parts.minute, ss: parts.second, XXX: off, u: String(u) })[m]);
}

let NOW = new Date('2026-12-14T15:00:00Z');   // 週一 10:00 美東
const RealDate = Date;
class FakeDate extends RealDate { constructor(...a) { if (a.length) super(...a); else super(NOW.getTime()); } static now() { return NOW.getTime(); } }

const G = {
  Date: FakeDate, JSON, Math, Number, String, Object, Array, Error, isFinite, encodeURIComponent, parseInt, RegExp,
  console,
  PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = v; } }) },
  SpreadsheetApp: { openById: (id) => { if (!books[id]) throw new Error('打不開 ' + id); return books[id]; }, create: (n) => { const id = 'ledger1'; books[id] = new Book(id); return books[id]; }, flush: () => {} },
  DriveApp: { getFoldersByName: () => ({ hasNext: () => true, next: () => ({}) }), getFileById: () => ({ moveTo: () => {} }) },
  Utilities: {
    formatDate: fmtDate, sleep: () => {}, getUuid: () => crypto.randomUUID(),
    DigestAlgorithm: { SHA_1: 'sha1' }, Charset: { UTF_8: 'utf8' },
    computeDigest: (alg, text) => Array.from(crypto.createHash(alg).update(text, 'utf8').digest()).map((b) => (b > 127 ? b - 256 : b)),
  },
  UrlFetchApp: {
    fetch: (url, opt) => {
      if (url.startsWith('https://discord.test')) { discord.push(JSON.parse(opt.payload)); return { getResponseCode: () => 204, getContentText: () => '' }; }
      const m = url.match(/chart\/([^?]+)/);
      if (m) {
        const tk = decodeURIComponent(m[1]);
        if (yahooDown || !(tk in yahooPx)) return { getResponseCode: () => 429, getContentText: () => '' };
        const t = Math.floor(NOW.getTime() / 1000) - 300;
        const bars = yahooBars[tk] || [{ t, o: yahooPx[tk], h: yahooPx[tk], l: yahooPx[tk], c: yahooPx[tk] }];
        const body = { chart: { result: [{ meta: { regularMarketPrice: yahooPx[tk], regularMarketTime: t }, timestamp: bars.map((b) => b.t),
          indicators: { quote: [{ open: bars.map((b) => b.o), high: bars.map((b) => b.h), low: bars.map((b) => b.l), close: bars.map((b) => b.c) }] } }] } };
        return { getResponseCode: () => 200, getContentText: () => JSON.stringify(body) };
      }
      throw new Error('unexpected fetch ' + url);
    },
  },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
  Logger: { log: (m) => G._logs.push(m) },
  ScriptApp: { getProjectTriggers: () => [], newTrigger: () => ({ timeBased: () => ({ everyMinutes: () => ({ create: () => {} }) }) }) },
  ContentService: { MimeType: { JSON: 'json', TEXT: 'text' }, createTextOutput: (t) => ({ text: t, setMimeType() { return this; } }) },
  HtmlService: { createTemplateFromFile: () => ({ evaluate() { return { setTitle() { return this; }, addMetaTag() { return this; }, data: this.dataJson }; } }) },
  _logs: [],
};
vm.createContext(G);
const dir = path.join(__dirname, '..');
fs.readdirSync(dir).filter((f) => f.endsWith('.gs')).sort((a, b) => (a === 'Config.gs' ? -1 : b === 'Config.gs' ? 1 : a.localeCompare(b)))
  .forEach((f) => vm.runInContext(fs.readFileSync(path.join(dir, f), 'utf8'), G, { filename: f }));
// 讓 vm 內的 const／var 物件可以從外面拿
vm.runInContext('this.CFG = CFG; this.Ledger = Ledger; this.Core = Core;', G);

const HEAD = ['送出時間(美東)', '動作', '代號', '方向', '股數', '停損', '停利', '倉位ID', '理由', '引擎處理結果'];
for (const a of ['claude', 'spark', 'muse']) { const b = new Book(G.CFG.ORDER_SHEETS[a]); b.sheets[0].getRange(1, 1, 1, 10).setValues([HEAD]); books[b.id] = b; }
const orders = (a) => books[G.CFG.ORDER_SHEETS[a]].sheets[0];
const addRow = (a, cells) => orders(a).appendRow(cells.concat(Array(10 - cells.length).fill('')));

let step = 0;
function check(name, fn) { step++; try { fn(); console.log('ok   ' + name); } catch (e) { console.log('FAIL ' + name + '\n     ' + (e.stack || e).split('\n').slice(0, 4).join('\n     ')); process.exitCode = 1; } }
const J = (x) => JSON.parse(JSON.stringify(x));

check('setup：建帳本、檢查下單表', () => {
  G.setup();
  assert.ok(props.LEDGER_ID);
  assert.ok(books.ledger1.getSheetByName('持倉'));
  assert.ok(G._logs.some((l) => /Claude 下單表：標題列正確/.test(l)));
});

check('匯入舊帳（模擬 GitHub）', () => {
  const st = { accounts: { claude: { cash: 9954.23 }, agy: { cash: 8000 } }, positions: [{ id: '00b19a', agent: 'agy', ticker: 'TGT', side: 'long', qty: 10, entry: 168.45, stop: 162.8, stop0: 162.8, target: 182.5 }],
               trades: [{ id: 't1', agent: 'claude', ticker: 'AMD', side: 'long', qty: 1, entry: 1, stop: 0.5, stop0: 0.5, target: 2, exit: 2, closed_at: '2026-12-01T10:00:00-05:00', exit_reason: '停利', pnl: 1, r_multiple: 2 }],
               equity_history: [{ date: '2026-12-10', equity: { claude: 9954.23, agy: 9600 } }], last_report_date: '2026-12-11' };
  const ext = { spark: { cash: 6846.14, positions: [{ id: 'sp606021', ticker: 'BIIB', side: 'long', qty: 9, entry: 303.57, stop: 291.5, stop0: 291.5, target: 327.71, reason: 'x', opened_at: '2026-12-09' }], trades: [], start_applied: 'a' },
                muse: { cash: 5820.61, positions: [{ id: 'mu633400', ticker: 'AVGO', side: 'long', qty: 10, entry: 322, stop: 300, stop0: 300, target: 360 }], trades: [], start_applied: 'b' } };
  const files = { 'data/state.json': st, 'data/external_agents.json': ext, 'data/sheet_takeover.json': {}, 'data/equity_curve.json': [{ t: '12/11 09:51', equity: { claude: 9954.23, agy: 1 } }] };
  const real = G.UrlFetchApp.fetch;
  G.UrlFetchApp.fetch = (url, opt) => { const k = url.replace(G.GITHUB_RAW || 'https://raw.githubusercontent.com/solomon19960726-cyber/ai-trading-arena/main/', ''); return k in files ? { getResponseCode: () => 200, getContentText: () => JSON.stringify(files[k]) } : real(url, opt); };
  G.importFromGithub();
  G.UrlFetchApp.fetch = real;
  const s = J(G.Ledger.load());
  assert.deepStrictEqual(Object.keys(s.accounts).sort(), ['claude', 'muse', 'spark']);
  assert.deepStrictEqual(s.positions.map((p) => p.id).sort(), ['mu633400', 'sp606021']);
  assert.strictEqual(s.accounts.spark.cash, 6846.14);
  assert.strictEqual(s.trades[0].r_multiple, 2);
  assert.deepStrictEqual([s.curve[0].t, s.curve[0].claude], ['2026-12-11 09:51', 9954.23]);
});

check('切換前的舊列標成已處理', () => {
  addRow('claude', ['2026-12-05 09:35', 'open', 'NVDA', 'long', '5', '190', '220', '', '舊單']);
  G.skipExistingRows();
  assert.strictEqual(Object.keys(G.Ledger.load().processed).length, 1);
});

check('盤中：開倉、決策紀錄、回寫 J 欄、推 Discord、帳戶頁', () => {
  props.DISCORD_WEBHOOK = 'https://discord.test/hook';
  addRow('claude', ['2026-12-14 09:50', '開倉', 'NVDA', '多', 10, 190, 220, '', '突破']);
  addRow('spark', ['2026-12-14 09:52', 'note', '', '', '', '', '', '', '大盤偏多；續抱 BIIB｜觀察：NVDA 看突破']);
  addRow('muse', ['2026-12-14 09:53', 'modify', '', '', '', 305, 365, 'mu633400', '移動停損']);
  G.runEngine();
  const s = J(G.Ledger.load());
  const nv = s.positions.find((p) => p.ticker === 'NVDA');
  assert.ok(nv && nv.agent === 'claude');
  assert.strictEqual(s.accounts.claude.cash, 7954.23);
  assert.match(orders('claude').getRange(3, 10).getValue(), /成交 NVDA 多 10股 @200.00（報價 Yahoo）｜倉位ID/);
  assert.strictEqual(orders('claude').getRange(2, 10).getValue(), '');   // 舊列不動
  assert.strictEqual(orders('spark').getRange(2, 10).getValue(), '已記錄決策');
  assert.match(orders('muse').getRange(2, 10).getValue(), /已調整 AVGO/);
  assert.strictEqual(s.positions.find((p) => p.id === 'mu633400').stop, 305);
  assert.ok(discord.some((d) => /【Claude】交易動態/.test(d.embeds[0].title) && /成交 NVDA/.test(d.embeds[0].description)));
  assert.ok(discord.some((d) => /【Spark】/.test(d.embeds[0].title) && /\n觀察：NVDA/.test(d.embeds[0].description)));
  assert.strictEqual(s.events.length, 0);
  assert.match(s.meta.status_claude, /NVDA 多 10 股/);
  assert.strictEqual(s.curve[s.curve.length - 1].t, '2026-12-14 10:00');
});

check('再跑一次不會重撮；停損觸發', () => {
  const before = discord.length;
  NOW = new RealDate('2026-12-14T15:20:00Z');
  yahooBars.NVDA = [{ t: Math.floor(NOW.getTime() / 1000) - 600, o: 195, h: 196, l: 188, c: 189 }];
  yahooPx.NVDA = 189;
  G.runEngine();
  const s = J(G.Ledger.load());
  assert.ok(!s.positions.some((p) => p.ticker === 'NVDA'));
  const t = s.trades.find((x) => x.ticker === 'NVDA');
  assert.deepStrictEqual([t.exit_reason, t.exit, t.pnl, t.r_multiple], ['停損', 190, -100, -1]);
  assert.deepStrictEqual([t.price_source, t.exit_source], ['yahoo', 'yahoo']);
  assert.strictEqual(Object.values(s.processed).filter((p) => p.agent === 'claude').length, 2);
  assert.ok(discord.slice(before).some((d) => /🔴 平倉 NVDA/.test(d.embeds[0].description)));
});

check('夜盤：交易單留著、隔天盤前成交', () => {
  NOW = new RealDate('2026-12-15T02:30:00Z');   // 12/14 21:30 美東
  addRow('claude', ['2026-12-14 21:20', 'open', 'NVDA', 'long', 5, 180, 210, '', '夜盤下單']);
  G.runEngine();
  assert.strictEqual(orders('claude').getRange(4, 10).getValue(), '夜盤／休市：等開盤再撮合');
  NOW = new RealDate('2026-12-15T09:05:00Z');   // 12/15 04:05 美東
  G.runEngine();
  assert.match(orders('claude').getRange(4, 10).getValue(), /成交 NVDA/);
});

check('20:05 後每日戰報與戰況', () => {
  NOW = new RealDate('2026-12-16T01:10:00Z');   // 12/15 20:10 美東
  const before = discord.length;
  G.runEngine();
  const s = J(G.Ledger.load());
  assert.strictEqual(s.meta.last_report_date, '2026-12-15');
  assert.strictEqual(s.equity_history[s.equity_history.length - 1].date, '2026-12-15');
  assert.strictEqual(discord.slice(before).filter((d) => /每日戰報/.test(d.embeds[0].title)).length, 3);
  assert.match(s.meta.brief, /## 名次/);
  G.runEngine();
  assert.strictEqual(J(G.Ledger.load()).equity_history.length, s.equity_history.length);   // 一天一次
});

check('Yahoo 被擋：auto 模式改用 GOOGLEFINANCE；Discord 失敗留在佇列', () => {
  NOW = new RealDate('2026-12-16T15:00:00Z');
  yahooDown = true;
  props.QUOTE_SOURCE = 'auto';
  // 假的 GOOGLEFINANCE：寫公式後「算出」價格
  const L = G.Ledger;
  const realSheet = L.sheet;
  const q = realSheet('報價');
  const origSet = q.getRange(1, 1, 1, 1).constructor.prototype.setValues;
  q.getRange = function (r, c, nr, nc) { const rg = Sheet.prototype.getRange.call(this, r, c, nr, nc); rg.setValues = function (vals) { origSet.call(this, vals.map((row) => row.map((v) => (typeof v === 'string' && v.startsWith('=IFERROR(GOOGLEFINANCE(A') ? (v.includes('"price"') ? 201 : new RealDate()) : v)))); return this; }; return rg; };
  props.DISCORD_WEBHOOK = 'https://discord.fail/hook';
  const real = G.UrlFetchApp.fetch;
  G.UrlFetchApp.fetch = (url, opt) => (url.startsWith('https://discord.fail') ? { getResponseCode: () => 500, getContentText: () => 'err' } : real(url, opt));
  addRow('spark', ['2026-12-16 09:55', 'open', 'NVDA', 'long', 1, 190, 220, '', 'auto 報價']);
  G.runEngine();
  G.UrlFetchApp.fetch = real;
  const s = J(L.load());
  const p = s.positions.find((x) => x.agent === 'spark' && x.ticker === 'NVDA');
  assert.ok(p && p.entry === 201, '用 GOOGLEFINANCE 的 201 成交');
  assert.strictEqual(p.price_source, 'googlefinance');
  assert.match(orders('spark').getRange(3, 10).getValue(), /@201.00（報價 GOOGLEFINANCE）/);
  const qs = JSON.parse(s.meta.quote_sources);
  assert.ok(qs.googlefinance.includes('NVDA') && /429/.test(qs.yahoo_error));
  assert.ok(s.events.length > 0, '推不出去的留在佇列');
  props.DISCORD_WEBHOOK = 'https://discord.test/hook';
  yahooDown = false;
  G.runEngine();
  assert.strictEqual(J(L.load()).events.length, 0);
});

check('網頁：JSON、帳戶頁、戰況都沒有茂／AGY／Codex', () => {
  const j = JSON.parse(G.doGet({ parameter: { page: 'json' } }).text);
  assert.deepStrictEqual(j.agents.map((a) => a.id).sort(), ['claude', 'muse', 'spark']);
  const st = G.doGet({ parameter: { page: 'status', agent: 'spark' } }).text;
  assert.match(st, /# Spark 帳戶/);
  const br = G.doGet({ parameter: { page: 'brief' } }).text;
  const html = G.doGet({ parameter: {} }).data;
  assert.doesNotMatch(st + br + html, /茂|AGY|Codex/);
  assert.ok(j.quote_sources && Array.isArray(j.quote_sources.yahoo));
  assert.ok(j.positions.some((p) => p.src === 'yahoo'));
  assert.ok(j.trades.some((x) => x.src === 'googlefinance'));   // 假 GOOGLEFINANCE 每檔都回 201，那一輪 BIIB、AVGO 被判停損
  assert.match(st, /（報價 (Yahoo|GOOGLEFINANCE)）/);
  assert.match(G.doGet({ parameter: { page: 'status', agent: 'agy' } }).text, /沒有這個隊伍/);
});

console.log(process.exitCode ? '有失敗' : `${step} 項全部通過`);
if (process.env.DUMP) console.log(books.ledger1.getSheetByName('紀錄').cells.map((r) => r.join(' ')).join('\n'));
if (process.env.DUMP2) console.log(JSON.stringify(J(G.Ledger.load()).positions.map((p) => [p.agent, p.ticker, p.entry, p.price_source])));
