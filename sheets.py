# -*- coding: utf-8 -*-
"""
Google 試算表下單（Claude、Spark、Muse）：每次撮合時讀各隊試算表的新列，照 paper.py 的 open／close／modify 規則撮合。

試算表第一列是標題，欄位依序（A～J）：
  送出時間(美東)、動作、代號、方向、股數、停損、停利、倉位ID、理由、引擎處理結果
  - 動作：open／開倉、close／平倉、modify／調整、note／決策紀錄（大小寫、中英都可）
  - open 要填 代號、方向（long／short、多／空）、股數、停損、停利、理由；close 填 倉位ID、理由；modify 填 倉位ID、停損、停利、理由；note 只填理由

讀取方式（Actions secrets 切換，兩種都沒設就不讀）：
  (a) GOOGLE_SA_KEY：Google 服務帳號金鑰（JSON 全文）。用 Sheets API 讀，並把結果寫回「引擎處理結果」欄（服務帳號要有編輯權限）。
  (b) ORDERS_CSV_CLAUDE／ORDERS_CSV_SPARK／ORDERS_CSV_MUSE：該隊試算表「發布到網路 → CSV」的網址。只讀，不回寫。
  (a) 有設就優先用 (a)。

同一列只撮合一次：處理過的列記在 data/sheet_orders.json（以該列 A～I 的內容當鍵）；交易單在夜盤會留到開盤時段再處理。
Spark、Muse 改用試算表後，帳戶仍在 data/external_agents.json，但開倉／平倉／停損停利都由引擎撮合，Discord 推播只當決策紀錄（備援：沒設試算表時照舊解析推播）。
Spark、Muse 從 Discord 解析出來的帳可能有誤，所以要在 data/sheet_takeover.json 寫好確認過的起始現金與持倉（經 PR 審閱合併）才會接手；
還沒寫的隊伍就算設了 secret 也不讀試算表，照舊解析 Discord。
"""
import csv, hashlib, io, json, os, re, time, urllib.parse, urllib.request
from datetime import datetime, timedelta

import paper

BASE = os.path.dirname(os.path.abspath(__file__))
LEDGER = os.path.join(BASE, 'data', 'sheet_orders.json')
EXT_FILE = os.path.join(BASE, 'data', 'external_agents.json')
TAKEOVER = os.path.join(BASE, 'data', 'sheet_takeover.json')   # Spark／Muse 的起始帳戶（經 PR 審閱後才接手）

SHEETS = {   # 試算表 ID（不是機密：沒有分享權限的人打不開）
    'claude': '1kzvHX0DlambvA1WuR2rUQXSfmDxX0snI6wRS0i1baeA',
    'spark': '1iukLTud-04hvS4BjDY45hNBfLik6J4MAquODb-Hpajc',
    'muse': '1kGMn7EVFjMbO6m3150OMexvm-6KXwSjL1He8tk-0KTI',
}
EXTERNAL = ('spark', 'muse')   # 帳戶在 external_agents.json 的兩隊
COLS = ['送出時間(美東)', '動作', '代號', '方向', '股數', '停損', '停利', '倉位ID', '理由', '引擎處理結果']
RESULT_COL = 'J'
STALE_DAYS = 4   # 送出超過 4 天還沒處理的單（例如中間一直讀不到試算表）不撮合，避免用很舊的判斷成交

ACTIONS = {'open': 'open', '開倉': 'open', '買進': 'open', '建倉': 'open',
           'close': 'close', '平倉': 'close', '出場': 'close',
           'modify': 'modify', '調整': 'modify', '修改': 'modify',
           'note': 'note', '決策紀錄': 'note', '紀錄': 'note', '決策': 'note'}
SIDES = {'long': 'long', '多': 'long', '做多': 'long', '多單': 'long', 'buy': 'long',
         'short': 'short', '空': 'short', '放空': 'short', '做空': 'short', '空單': 'short', 'sell': 'short'}


# ---------- 讀取方式 ----------
def mode(agent):
    """'api'（服務帳號，可回寫）、'csv'（發布網址，只讀）或 None（沒設定，不讀）"""
    if agent not in SHEETS:
        return None
    if os.environ.get('GOOGLE_SA_KEY', '').strip():
        return 'api'
    if os.environ.get(f'ORDERS_CSV_{agent.upper()}', '').strip():
        return 'csv'
    return None


def _json(fp):
    try:
        return json.load(open(fp, encoding='utf-8'))
    except Exception:
        return {}


def active(agent):
    """這一隊是否改用試算表下單（Spark／Muse 為 True 時，Discord 推播只記錄不記帳）；Spark／Muse 要有確認過的起始帳戶或已經接手"""
    if mode(agent) is None:
        return False
    if agent in EXTERNAL:
        return agent in _json(TAKEOVER) or bool(_json(EXT_FILE).get(agent, {}).get('sheet_since'))
    return True


_token = {'value': None, 'exp': 0}


def _sa_token():
    """服務帳號換 access token（google-auth；只有設了 GOOGLE_SA_KEY 才會用到，workflow 會先裝好）"""
    if _token['value'] and _token['exp'] > time.time() + 60:
        return _token['value']
    from google.oauth2 import service_account
    import google.auth.transport.requests
    info = json.loads(os.environ['GOOGLE_SA_KEY'])
    creds = service_account.Credentials.from_service_account_info(
        info, scopes=['https://www.googleapis.com/auth/spreadsheets'])
    creds.refresh(google.auth.transport.requests.Request())
    _token['value'] = creds.token
    _token['exp'] = creds.expiry.timestamp() if creds.expiry else time.time() + 3000
    return _token['value']


def _api(method, url, body=None):
    req = urllib.request.Request(url, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={'Authorization': f'Bearer {_sa_token()}', 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode() or '{}')


def read_rows(agent):
    """回傳 [(列號, [A～J 的字串])]，不含第一列標題；列號是試算表上的列號（標題是第 1 列）"""
    m = mode(agent)
    if m == 'api':
        rng = urllib.parse.quote('A1:J', safe='')
        d = _api('GET', f'https://sheets.googleapis.com/v4/spreadsheets/{SHEETS[agent]}/values/{rng}')
        rows = d.get('values', [])
    elif m == 'csv':
        req = urllib.request.Request(os.environ[f'ORDERS_CSV_{agent.upper()}'].strip(), headers=paper.UA)
        with urllib.request.urlopen(req, timeout=20) as r:
            rows = list(csv.reader(io.StringIO(r.read().decode('utf-8-sig'))))
    else:
        return []
    out = []
    for i, row in enumerate(rows[1:], start=2):
        cells = [str(c).strip() for c in row] + [''] * (len(COLS) - len(row))
        if any(cells[:9]):
            out.append((i, cells[:len(COLS)]))
    return out


def write_results(agent, results):
    """只有服務帳號模式才回寫「引擎處理結果」欄；results = {列號: 文字}"""
    if mode(agent) != 'api' or not results:
        return
    data = [{'range': f'{RESULT_COL}{r}', 'values': [[txt[:500]]]} for r, txt in sorted(results.items())]
    _api('POST', f'https://sheets.googleapis.com/v4/spreadsheets/{SHEETS[agent]}/values:batchUpdate',
         {'valueInputOption': 'RAW', 'data': data})


# ---------- 解析 ----------
def row_key(cells):
    """同一列只撮合一次：用 A～I 的內容當鍵（引擎處理結果欄不算，回寫後鍵不會變）"""
    return hashlib.sha1('\x1f'.join(c.strip() for c in cells[:9]).encode('utf-8')).hexdigest()[:16]


def _num(v):
    v = re.sub(r'[,$\s＄，]|US', '', str(v or ''))
    try:
        return float(v)
    except ValueError:
        return None


def parse_time(v):
    """送出時間（美東）：2026-12-11 09:35、2026/12/11 9:35:00、12/11/2026 9:35:00 都可以；看不懂回傳 None"""
    v = re.sub(r'\s+', ' ', str(v or '').strip().replace('T', ' ').replace('上午', 'AM').replace('下午', 'PM'))
    for fmt in ('%Y-%m-%d %H:%M:%S', '%Y-%m-%d %H:%M', '%Y/%m/%d %H:%M:%S', '%Y/%m/%d %H:%M',
                '%m/%d/%Y %H:%M:%S', '%m/%d/%Y %H:%M', '%Y-%m-%d', '%Y/%m/%d', '%m/%d/%Y',
                '%Y/%m/%d %p %I:%M:%S', '%Y/%m/%d %I:%M:%S %p', '%m/%d/%Y %I:%M:%S %p'):
        try:
            return datetime.strptime(v, fmt)
        except ValueError:
            pass
    return None


def parse_row(agent, cells):
    """一列 → paper.handle_order 吃的單；格式不對回傳 (None, 原因)"""
    t, act, tk, side, qty, stop, target, pid, reason = cells[:9]
    a = ACTIONS.get(act.strip().lower()) or ACTIONS.get(act.strip())
    if not a:
        return None, f'動作看不懂「{act}」（open／close／modify／note）'
    o = {'agent': agent, 'action': a, 'reason': reason, 'source': 'sheet', 'sheet_time': t}
    if a == 'open':
        sd = SIDES.get(side.strip().lower()) or SIDES.get(side.strip())
        q, sl, tp = _num(qty), _num(stop), _num(target)
        if not tk.strip():
            return None, '開倉要填代號'
        if not sd:
            return None, f'方向看不懂「{side}」（long／short）'
        if q is None or q != int(q) or q <= 0:
            return None, '股數要是正整數'
        if sl is None or tp is None:
            return None, '開倉要填停損、停利'
        o.update(ticker=tk.strip().upper(), side=sd, qty=int(q), stop=sl, target=tp)
    elif a in ('close', 'modify'):
        if not pid.strip():
            return None, f'{a} 要填倉位ID'
        o['position_id'] = pid.strip()
        if a == 'modify':
            sl, tp = _num(stop), _num(target)
            if sl is None or tp is None:
                return None, 'modify 要填新的停損、停利'
            o.update(stop=sl, target=tp)
    else:
        o = {'agent': agent, 'action': 'note', 'text': reason, 'source': 'sheet', 'sheet_time': t}
    return o, None


# ---------- 撮合 ----------
def _load_ledger():
    try:
        return json.load(open(LEDGER, encoding='utf-8'))
    except Exception:
        return {}


def _save_ledger(led):
    os.makedirs(os.path.dirname(LEDGER), exist_ok=True)
    json.dump(led, open(LEDGER, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)


def run_agent(agent, s, is_open, allowed=None, now=None):
    """讀一隊的試算表、撮合新列（s 是 paper 的狀態或 Spark／Muse 的帳戶視圖），回傳處理筆數；讀取失敗只記錄"""
    if not active(agent):
        return 0
    try:
        rows = read_rows(agent)
    except Exception as e:
        paper.log(f'[試算表] 讀不到 {paper.NAMES.get(agent, agent)} 的試算表：{e}')
        return 0
    now = now or paper.et_now()
    led = _load_ledger()
    done = led.setdefault(agent, {})
    results, n = {}, 0
    for r, cells in rows:
        k = row_key(cells)
        if k in done:
            continue
        o, err = parse_row(agent, cells)
        if o and o['action'] != 'note' and not is_open:
            if not cells[9]:   # 夜盤：交易單留到開盤時段再處理，不記成處理過
                results[r] = '⏳ 夜盤，等 4:00 盤前開盤再撮合'
            continue
        t = parse_time(cells[0])
        if o and t and now.replace(tzinfo=None) - t > timedelta(days=STALE_DAYS):
            err = f'送出時間超過 {STALE_DAYS} 天，不撮合'
        if err:
            txt = paper.reject(s, {'agent': agent, 'row': r, 'source': 'sheet'}, f'試算表第 {r} 列：{err}')
        else:
            try:
                txt = paper.handle_order(s, o, allowed=allowed)
            except Exception as e:
                txt = paper.reject(s, o, f'撮合失敗：{e}')
        done[k] = {'row': r, 'at': now.isoformat(timespec='seconds'), 'result': txt}
        results[r] = f"{now.strftime('%m/%d %H:%M')} ET｜{txt}"
        n += 1
    _save_ledger(led)
    try:
        write_results(agent, results)
    except Exception as e:
        paper.log(f'[試算表] {paper.NAMES.get(agent, agent)} 寫回處理結果失敗：{e}')
    if n:
        paper.log(f'[試算表] {paper.NAMES.get(agent, agent)} 處理 {n} 列')
    return n


def run_engine_agents(s, is_open):
    """Claude：帳戶在 data/state.json，跟下單匣共用同一套撮合"""
    for a in ('claude',):
        run_agent(a, s, is_open)


def external_view(agent, info, now_ts=None):
    """把 external_agents.json 的帳戶包成 paper 撮合用的狀態；舊倉位補上 stop0、last_check（從接手那一刻起檢查停損停利）"""
    now_ts = now_ts or int(time.time())
    pos = []
    for p in info.get('positions', []):
        p = dict(p, agent=agent)
        p.setdefault('stop0', p.get('stop'))
        p.setdefault('last_check', now_ts)
        pos.append(p)
    return {'accounts': {agent: {'cash': float(info.get('cash', paper.START_CASH))}}, 'positions': pos,
            'trades': [dict(t, agent=agent) for t in info.get('trades', [])], 'rejected': info.get('rejected', [])}


def _start_key(start):
    return start.get('as_of') or json.dumps(start, sort_keys=True, ensure_ascii=False)


def reset_account(agent, info, start):
    """用確認過的帳（現金＋持倉）取代 Discord 解析出來的帳；已平倉紀錄保留，同代號沿用原本的倉位ID"""
    old = {p['ticker']: p for p in info.get('positions', [])}
    if 'cash' in start:
        info['cash'] = round(float(start['cash']), 2)
    if 'positions' in start:
        now = paper.et_now().isoformat(timespec='seconds')
        info['positions'] = []
        for p in start['positions']:
            o = old.get(p['ticker'], {})
            info['positions'].append({
                'id': p.get('id') or o.get('id') or f"{agent[:2]}_{p['ticker'].lower()}", 'agent': agent, 'ticker': p['ticker'],
                'side': p.get('side', 'long'), 'qty': int(p['qty']), 'entry': float(p['entry']), 'stop': float(p['stop']),
                'stop0': float(p.get('stop0', o.get('stop0', p['stop']))), 'target': float(p['target']),
                'reason': o.get('reason', '起始帳戶（sheet_takeover.json）'), 'opened_at': o.get('opened_at', now)})
    info['start_applied'] = _start_key(start)


def apply_start(log=None):
    """合併後第一次執行就套用 data/sheet_takeover.json 修正 Spark／Muse 的帳（不管有沒有讀試算表）；每份內容只套用一次，之後照舊解析 Discord"""
    log = log or paper.log
    starts = _json(TAKEOVER)
    if not starts or not os.path.exists(EXT_FILE):
        return []
    ext = json.load(open(EXT_FILE, encoding='utf-8'))
    done = []
    for a in EXTERNAL:
        start, info = starts.get(a), ext.get(a)
        if not start or info is None or info.get('start_applied') == _start_key(start) or info.get('sheet_since'):
            continue
        reset_account(a, info, start)
        done.append(a)
        log(f"[帳戶修正] {paper.NAMES[a]} 以確認過的帳為準（{start.get('as_of', '')}）：現金 {info.get('cash')}、"
            f"持倉 {', '.join(p['ticker'] for p in info['positions']) or '無'}；之後照舊解析 Discord")
    if done:
        json.dump(ext, open(EXT_FILE, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
    return done


def take_over(agent, info, start):
    """改用試算表下單：起始帳戶已由 apply_start 套用過就不再重套（避免蓋掉之後 Discord 記到的交易）"""
    if start and info.get('start_applied') != _start_key(start):
        reset_account(agent, info, start)
    info['sheet_since'] = paper.et_now().isoformat(timespec='seconds')
    info['sheet_start'] = start
    paper.log(f"[試算表] {paper.NAMES[agent]} 改用試算表下單：起始現金 {info.get('cash')}、持倉 {len(info.get('positions', []))} 檔；"
              f"之後由引擎撮合與檢查停損停利，Discord 推播只記錄")


def run_external(is_open):
    """Spark、Muse：讀試算表撮合，並由引擎檢查停損停利；帳戶仍存在 external_agents.json"""
    todo = [a for a in EXTERNAL if active(a)]
    if not todo:
        return
    ext = json.load(open(EXT_FILE, encoding='utf-8')) if os.path.exists(EXT_FILE) else {}
    for a in todo:
        info = ext.setdefault(a, {'name': paper.NAMES[a], 'cash': paper.START_CASH, 'positions': [], 'trades': []})
        if not info.get('sheet_since'):
            take_over(a, info, _json(TAKEOVER).get(a) or {})
        v = external_view(a, info)
        run_agent(a, v, is_open, allowed=(a,))
        if is_open:
            paper.check_exits(v)
        info['cash'] = round(v['accounts'][a]['cash'], 2)
        info['positions'] = v['positions']
        info['trades'] = v['trades']
        info['rejected'] = v['rejected'][-100:]
        info['equity_source'] = 'sheet'   # 淨值改用引擎算的，不再用自行回報
    json.dump(ext, open(EXT_FILE, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
