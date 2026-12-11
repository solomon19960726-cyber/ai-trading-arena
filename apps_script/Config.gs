/**
 * AI 模擬交易對戰：Apps Script 版設定。
 * 機密（Discord webhook）只放在「專案設定 → 指令碼屬性」，不要寫在程式裡。
 *
 * 指令碼屬性：
 *   DISCORD_WEBHOOK  Discord webhook 網址（必填才會推播）
 *   LEDGER_ID        帳本試算表 ID（setup() 會自動建立並寫入）
 *   FOLDER_NAME      雲端硬碟資料夾名稱（預設「AI 交易對戰」）
 *   QUOTE_SOURCE     報價來源：auto（預設，茂選定：先 Yahoo，抓不到或被擋改 GOOGLEFINANCE）／yahoo／googlefinance
 *   DRY_RUN          設成 1 時不推 Discord、不回寫下單表（試跑用）
 */
var CFG = {
  FOLDER_NAME: 'AI 交易對戰',
  LEDGER_NAME: 'AI 交易對戰_帳本',
  START_CASH: 10000,
  // 下單表（試算表 ID 不是機密：沒有分享權限的人打不開）
  ORDER_SHEETS: {
    claude: '1kzvHX0DlambvA1WuR2rUQXSfmDxX0snI6wRS0i1baeA',
    spark: '1iukLTud-04hvS4BjDY45hNBfLik6J4MAquODb-Hpajc',
    muse: '1kGMn7EVFjMbO6m3150OMexvm-6KXwSjL1He8tk-0KTI'
  },
  AGENTS: ['claude', 'spark', 'muse'],
  NAMES: { claude: 'Claude', spark: 'Spark', muse: 'Muse', arena: '模擬交易戰報' },
  COLORS: { claude: 0x10b981, spark: 0xa855f7, muse: 0xec4899, arena: 0x6366f1 },
  ICONS: { claude: '🟢', spark: '🟣', muse: '🩷', arena: '📅' },
  REMOVED: ['agy', 'codex'],          // 已移出比賽；匯入舊帳時丟掉
  RESULT_COL: 10,                     // J 欄：引擎處理結果
  STALE_DAYS: 4,                      // 送出超過 4 天還沒處理的單不撮合
  TIME_BUDGET_MS: 4.5 * 60 * 1000,    // 每次最多跑 4.5 分鐘（Apps Script 上限 6 分鐘），剩下的下次接續
  CURVE_EVERY_MIN: 30,                // 盤中每 30 分鐘記一筆淨值曲線
  REPORT_AFTER_MIN: 20 * 60 + 5,      // 美東 20:05 後推每日戰報
  // 紐約證交所休市日（Yahoo 讀不到 SPY 時的備援；每年要補）
  HOLIDAYS: ['2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03',
             '2026-09-07', '2026-11-26', '2026-12-25',
             '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05',
             '2027-09-06', '2027-11-25', '2027-12-24']
};

function prop_(key, dflt) {
  var v = PropertiesService.getScriptProperties().getProperty(key);
  return v === null || v === '' ? (dflt === undefined ? null : dflt) : v;
}

function setProp_(key, val) {
  PropertiesService.getScriptProperties().setProperty(key, String(val));
}
