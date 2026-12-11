# -*- coding: utf-8 -*-
"""Google 試算表下單（sheets.py）與 Codex 退賽：不連網路，報價與試算表都用假的"""
import json, os, shutil, sys, tempfile, unittest
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import paper as P
import sheets as SH
import live_server as L

ET = timezone(timedelta(hours=-5))
NOW = datetime(2026, 12, 11, 10, 0, tzinfo=ET)
HEAD = ['送出時間(美東)', '動作', '代號', '方向', '股數', '停損', '停利', '倉位ID', '理由', '引擎處理結果']


def row(*cells):
    return list(cells) + [''] * (10 - len(cells))


class SheetOrders(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.old_take = SH.TAKEOVER
        SH.TAKEOVER = os.path.join(self.tmp, 'takeover.json')
        self.old = (SH.LEDGER, SH.EXT_FILE, P.LOG, P.chart, P.post_discord, SH.read_rows, SH.write_results, dict(os.environ))
        SH.LEDGER, SH.EXT_FILE, P.LOG = (os.path.join(self.tmp, 'ledger.json'), os.path.join(self.tmp, 'ext.json'),
                                         os.path.join(self.tmp, 'engine.log'))
        self.px = {'NVDA': 200.0, 'PLTR': 150.0}
        P.chart = lambda tk, *a, **k: {'price': self.px[tk], 'time': 0, 'bars': []}
        P.post_discord = lambda *a, **k: True
        self.rows, self.written = {}, []
        SH.read_rows = lambda agent: self.rows.get(agent, [])
        SH.write_results = lambda agent, res: self.written.append((agent, dict(res)))
        os.environ.pop('GOOGLE_SA_KEY', None)
        os.environ['ORDERS_CSV_CLAUDE'] = os.environ['ORDERS_CSV_SPARK'] = 'https://example.invalid/csv'
        P.EVENTS.clear()

    def tearDown(self):
        SH.LEDGER, SH.EXT_FILE, P.LOG, P.chart, P.post_discord, SH.read_rows, SH.write_results, env = self.old
        SH.TAKEOVER = self.old_take
        os.environ.clear(); os.environ.update(env)
        P.EVENTS.clear()
        shutil.rmtree(self.tmp)

    def state(self):
        return {'accounts': {a: {'cash': 10000.0} for a in P.AGENTS}, 'positions': [], 'trades': [], 'rejected': []}

    def test_parse_row(self):
        o, err = SH.parse_row('claude', row('2026-12-11 09:35', '開倉', 'nvda', '多', '5', '190', '220', '', '突破'))
        self.assertIsNone(err)
        self.assertEqual((o['action'], o['ticker'], o['side'], o['qty'], o['stop'], o['target']), ('open', 'NVDA', 'long', 5, 190.0, 220.0))
        self.assertEqual(SH.parse_row('claude', row('', 'CLOSE', '', '', '', '', '', 'ab12cd', '停利'))[0]['position_id'], 'ab12cd')
        self.assertIn('股數', SH.parse_row('claude', row('', 'open', 'NVDA', 'long', '2.5', '190', '220'))[1])
        self.assertIn('動作', SH.parse_row('claude', row('', 'buy?', 'NVDA'))[1])
        self.assertIn('倉位ID', SH.parse_row('claude', row('', 'modify', '', '', '', '190', '220'))[1])
        self.assertEqual(SH.parse_time('12/11/2026 9:35:00'), datetime(2026, 12, 11, 9, 35))

    def test_mode_switch(self):
        self.assertEqual((SH.mode('claude'), SH.mode('agy'), SH.mode('codex')), ('csv', None, None))
        os.environ['GOOGLE_SA_KEY'] = '{}'
        self.assertEqual(SH.mode('claude'), 'api')
        self.assertIsNone(SH.mode('agy'))   # AGY 已移出比賽，不讀 AGY_下單表
        self.assertFalse(SH.active('codex'))

    def test_open_once_and_close(self):
        s = self.state()
        self.rows['claude'] = [(2, row('2026-12-11 09:35', 'open', 'NVDA', 'long', '5', '190', '220', '', '突破'))]
        self.assertEqual(SH.run_agent('claude', s, True, now=NOW), 1)
        self.assertEqual(SH.run_agent('claude', s, True, now=NOW), 0)   # 同一列不會撮合兩次
        self.assertEqual(len(s['positions']), 1)
        self.assertAlmostEqual(s['accounts']['claude']['cash'], 9000.0)
        pid = s['positions'][0]['id']
        self.assertIn(pid, self.written[0][1][2])   # 結果含倉位ID
        self.rows['claude'].append((3, row('2026-12-11 09:50', 'close', '', '', '', '', '', pid, '停利')))
        self.px['NVDA'] = 210.0
        SH.run_agent('claude', s, True, now=NOW)
        self.assertEqual((s['positions'], s['trades'][0]['pnl']), ([], 50.0))

    def test_night_order_waits(self):
        s = self.state()
        self.rows['claude'] = [(2, row('2026-12-11 22:00', 'open', 'NVDA', 'long', '5', '190', '220')),
                               (3, row('2026-12-11 22:00', 'note', '', '', '', '', '', '', '夜盤不動作'))]
        SH.run_agent('claude', s, False, now=NOW)
        self.assertEqual(s['positions'], [])
        self.assertIn('夜盤', self.written[-1][1][2])
        SH.run_agent('claude', s, True, now=NOW)   # 開盤時才成交，決策紀錄不會再處理一次
        self.assertEqual(len(s['positions']), 1)
        self.assertEqual(list(self.written[-1][1]), [2])

    def test_bad_and_stale_rows_rejected(self):
        s = self.state()
        self.rows['claude'] = [(2, row('2026-12-11 09:35', 'open', 'NVDA', 'long', '5', '210', '220')),   # 停損高於現價
                               (3, row('2026-12-01 09:35', 'open', 'NVDA', 'long', '5', '190', '220'))]
        SH.run_agent('claude', s, True, now=NOW)
        res = self.written[-1][1]
        self.assertIn('退單', res[2]); self.assertIn('超過', res[3])
        self.assertEqual(s['positions'], [])

    def test_agy_codex_removed(self):
        s = self.state()
        s['accounts'].update({'agy': {'cash': 8300.0}, 'codex': {'cash': 9000.0}})
        s['positions'].append({'id': '00b19a', 'agent': 'agy', 'ticker': 'TGT', 'side': 'long', 'qty': 10, 'entry': 168.45,
                               'stop': 162.8, 'target': 182.5})
        s['trades'] = [{'agent': 'codex', 'ticker': 'NVDA', 'pnl': 10.0}, {'agent': 'claude', 'ticker': 'AMD', 'pnl': 5.0}]
        s['equity_history'] = [{'date': '2026-12-10', 'equity': {'claude': 10100.0, 'agy': 9900.0, 'codex': 9800.0}}]
        self.assertTrue(P.purge_removed(s))
        self.assertEqual(sorted(s['accounts']), sorted(P.AGENTS))
        self.assertEqual((s['positions'], [t['agent'] for t in s['trades']]), ([], ['claude']))
        self.assertEqual(s['equity_history'][0]['equity'], {'claude': 10100.0})
        self.assertFalse(P.purge_removed(s))   # 第二次不再變動
        self.assertNotIn('agy', P.AGENTS + list(P.NAMES)); self.assertFalse(hasattr(P, 'ensure_codex_once_per_boot'))
        self.assertIn('退單', P.handle_order(s, {'agent': 'codex', 'action': 'open', 'ticker': 'NVDA', 'side': 'long',
                                                'qty': 1, 'stop': 190, 'target': 220}))
        self.assertEqual(s['positions'], [])

    def test_start_applied_without_sheets(self):
        os.environ.pop('ORDERS_CSV_SPARK', None)   # 沒設讀取試算表
        json.dump({'spark': {'cash': 9000.0, 'positions': [
                      {'id': 'sp1', 'ticker': 'PLTR', 'side': 'long', 'qty': 16, 'entry': 140.0, 'stop': 130.0, 'target': 170.0},
                      {'id': 'sp2', 'ticker': 'BIIB', 'side': 'long', 'qty': 9, 'entry': 303.57, 'stop': 291.5, 'target': 327.71}],
                             'trades': [{'id': 'sp0', 'ticker': 'AVGO', 'pnl': 0.0}], 'equity_reported': 9555.14}}, open(SH.EXT_FILE, 'w'))
        json.dump({'spark': {'as_of': '12/11 08:18', 'cash': 6846.14, 'positions': [
                      {'id': 'sp2', 'ticker': 'BIIB', 'side': 'long', 'qty': 9, 'entry': 303.57, 'stop': 291.5, 'target': 327.71}]}},
                  open(SH.TAKEOVER, 'w'))
        self.assertEqual(SH.apply_start(log=lambda *a: None), ['spark'])
        e = json.load(open(SH.EXT_FILE))['spark']
        self.assertEqual((e['cash'], [p['id'] for p in e['positions']], len(e['trades'])), (6846.14, ['sp2'], 1))
        self.assertFalse(SH.active('spark')); self.assertNotIn('sheet_since', e)
        self.assertEqual(SH.apply_start(log=lambda *a: None), [])   # 同一份只套用一次
        old = L.EXT_FILE
        try:   # 之後照舊解析 Discord
            L.EXT_FILE = SH.EXT_FILE
            self.assertIn('開倉 AAPL', L.sync_message('spark', '【Spark】AAPL 成交 10股 @200 停損 190 停利 230'))
        finally:
            L.EXT_FILE = old
        self.assertEqual(SH.apply_start(log=lambda *a: None), [])
        os.environ['ORDERS_CSV_SPARK'] = 'https://example.invalid/csv'   # 之後改用試算表：不再重套起始帳戶
        SH.run_external(True)
        e = json.load(open(SH.EXT_FILE))['spark']
        self.assertIn('AAPL', [p['ticker'] for p in e['positions']]); self.assertTrue(e['sheet_since'])

    def test_spark_external_account(self):
        json.dump({'spark': {'cash': 6846.14, 'positions': [{'id': 'sp1', 'ticker': 'PLTR', 'side': 'long', 'qty': 16,
                                                              'entry': 140.0, 'stop': 130.0, 'target': 170.0}],
                             'trades': [], 'equity_reported': 9555.14}}, open(SH.EXT_FILE, 'w'))
        self.rows['spark'] = [(2, row('2026-12-11 09:35', 'open', 'NVDA', 'short', '3', '210', '180', '', '轉弱')),
                              (3, row('2026-12-11 09:36', 'close', '', '', '', '', '', 'sp1', '了結'))]
        SH.run_external(True)   # 還沒有確認過的起始帳戶：不接手、不讀試算表
        self.assertFalse(SH.active('spark'))
        self.assertNotIn('sheet_since', json.load(open(SH.EXT_FILE))['spark'])
        json.dump({'spark': {'cash': 7000.0, 'positions': [{'ticker': 'PLTR', 'side': 'long', 'qty': 16, 'entry': 140.0,
                                                             'stop': 130.0, 'target': 170.0}]}}, open(SH.TAKEOVER, 'w'))
        SH.run_external(True)
        e = json.load(open(SH.EXT_FILE))['spark']
        self.assertEqual([p['ticker'] for p in e['positions']], ['NVDA'])
        self.assertEqual(e['trades'][0]['pnl'], 160.0)                     # (150-140)*16，沿用原本的倉位ID sp1
        self.assertAlmostEqual(e['cash'], 7000.0 - 600 + 16 * 150, places=2)
        self.assertEqual(e['equity_source'], 'sheet')
        self.assertTrue(e['sheet_since'])
        # 改用試算表後，Discord 推播只記錄、不記帳
        old = L.EXT_FILE
        try:
            L.EXT_FILE = SH.EXT_FILE
            self.assertEqual(L.sync_message('spark', '【Spark】成交 AAPL｜做多｜10｜@200｜停損 190｜停利 230｜測試'),
                             ['試算表下單，只記錄訊息'])
        finally:
            L.EXT_FILE = old
        self.assertEqual(len(json.load(open(SH.EXT_FILE))['spark']['positions']), 1)


if __name__ == '__main__':
    unittest.main()
