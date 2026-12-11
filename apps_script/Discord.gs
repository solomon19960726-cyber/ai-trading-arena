/**
 * Discord 推播：webhook 網址放在指令碼屬性 DISCORD_WEBHOOK。格式照 paper.py：各隊同一種卡片，固定顏色＋圖示，底部附美東／台北時間。
 */
var Discord = (function () {
  function post(agent, title, text) {
    var url = prop_('DISCORD_WEBHOOK');
    if (prop_('DRY_RUN') === '1') return true;   // 試跑：不推
    if (!url) { Ledger.log('沒有設 DISCORD_WEBHOOK，略過推送：' + (title || '')); return true; }
    var chunks = [], cur = '';
    String(text).split('\n').forEach(function (line) {
      if (cur.length + line.length + 1 > 3800) { chunks.push(cur); cur = ''; }
      cur += line + '\n';
    });
    chunks.push(cur);
    var now = new Date();
    var foot = '美東 ' + Utilities.formatDate(now, 'America/New_York', 'MM/dd HH:mm') + '｜台北 ' +
               Utilities.formatDate(now, 'Asia/Taipei', 'MM/dd HH:mm') + '｜AI 模擬交易對戰';
    for (var i = 0; i < chunks.length; i++) {
      var emb = { title: ((CFG.ICONS[agent] || '') + ' 【' + (CFG.NAMES[agent] || agent) + '】' + (title || '')).trim() + (i ? '（續）' : ''),
                  description: chunks[i].trim(), color: CFG.COLORS[agent] || 0x6b7280, footer: { text: foot } };
      var payload = JSON.stringify({ username: CFG.NAMES[agent] || '模擬交易戰報', embeds: [emb] });
      for (var tries = 0; tries < 3; tries++) {
        var r = UrlFetchApp.fetch(url + (url.indexOf('?') >= 0 ? '&' : '?') + 'wait=true',
                                  { method: 'post', contentType: 'application/json', payload: payload, muteHttpExceptions: true });
        var code = r.getResponseCode();
        if (code < 300) break;
        if (code === 429) {   // 被限速：照 Discord 說的秒數等
          var wait = 2;
          try { wait = JSON.parse(r.getContentText()).retry_after || 2; } catch (e) { /* 預設 2 秒 */ }
          Utilities.sleep(Math.min(10, wait) * 1000);
          continue;
        }
        Ledger.log('Discord 推送失敗：HTTP ' + code + ' ' + r.getContentText().slice(0, 200));
        return false;
      }
      Utilities.sleep(800);
    }
    return true;
  }

  /** 送出佇列裡的訊息（同一隊合併成一則）；送成功的才移出佇列，失敗的下次再送 */
  function flush(s, budgetLeft) {
    var groups = {}, order = [];
    s.events.forEach(function (e) {
      var k = e.agent + '|' + e.title;
      if (!groups[k]) { groups[k] = []; order.push(k); }
      groups[k].push(e);
    });
    var left = [];
    order.forEach(function (k) {
      var es = groups[k];
      if ((budgetLeft && !budgetLeft()) || !post(es[0].agent, es[0].title, es.map(function (e) { return e.text; }).join('\n'))) left = left.concat(es);
    });
    s.events = left;
  }

  return { post: post, flush: flush };
})();
