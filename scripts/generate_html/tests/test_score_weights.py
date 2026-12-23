"""Official weights use the verified portal actor and a private, revisioned store."""
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest import TestCase
from unittest.mock import patch

from core.live_server import ForecastServer, LiveMonitor
from core.score_weights import FIELDS, read_weights


class OfficialWeightsTests(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Path(temp.name) / "score-weights.sqlite3"
        self.monitor = LiveMonitor(lambda: None, lambda: None)
        self.monitor.seed(b"<html><head></head><body></body></html>")
        with patch.dict(os.environ, SALES_FORECAST_PROXY_SECRET="a"*64):
            self.server = ForecastServer(("127.0.0.1", 0), self.monitor, public_prefix="/forecast/",
                                         score_db=self.db)
        thread = Thread(target=self.server.serve_forever, kwargs={"poll_interval": .01})
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.headers = {"Content-Type":"application/json", "X-Forecast-Weights":"1",
                        "X-PlanHub-Forecast-Key":"a"*64, "X-PlanHub-Forecast-Admin":"DEPT\\manager"}
        self.points = dict(release_hour=1600, hour_slope=4200, hour_progress=2400, series=1000, price=800)
        self.body = dict(group="small.hourly", revision=0, basisPoints=self.points)

    def call(self, body=None, path="/forecast/api/score-weights", headers=None):
        conn = HTTPConnection(*self.server.server_address, timeout=5)
        try:
            conn.request("POST" if body else "GET", path, json.dumps(body) if body else None,
                         self.headers if headers is None else headers)
            r = conn.getresponse()
            return r.status, r.read().decode("utf-8")
        finally:
            conn.close()

    def test_status_reuses_revision_but_never_caches_permissions(self):
        from core.score_weights import publish_weights
        self.assertEqual(self.call(self.body)[0], 200)
        def status(headers):
            return json.loads(self.call(path="/api/status", headers=headers)[1])

        with patch("core.live_server.read_weights", wraps=read_weights) as read:
            self.assertEqual(status({})["weight_revision"], 1)
            self.assertTrue(status(self.headers)["weight_admin"])
            self.assertFalse(status({})["weight_admin"])
            self.assertEqual(read.call_count, 1)
            self.assertEqual(self.call(dict(self.body, revision=1, basisPoints=None))[0], 200)
            self.assertEqual(status({})["weight_revision"], 2)
            publish_weights(self.db, "manager", dict(self.body, revision=2))
            self.assertEqual(status({})["weight_revision"], 3)
            self.assertEqual(read.call_count, 3)

    def test_missing_forged_cross_site_and_standalone_are_read_only(self):
        for name in self.headers:
            bad = {**self.headers, name:"invalid"}
            if name == "X-PlanHub-Forecast-Admin":
                bad.pop(name)
            self.assertEqual(self.call(self.body, headers=bad)[0], 403)
        self.assertEqual(self.call(self.body, headers={**self.headers, "Sec-Fetch-Site":"cross-site"})[0], 403)
        self.assertNotIn("data-admin", self.call(path="/forecast/?admin=1", headers={})[1])
        self.assertNotIn("data-admin", self.call(path="/forecast/?sandbox=1")[1])
        self.assertIn("data-admin", self.call(path="/forecast/")[1])
        self.server.forecast_secret = ""
        self.assertEqual(self.call(self.body)[0], 403)
        self.assertFalse(self.db.exists())

    def test_stale_save_is_rejected_and_reset_is_per_task(self):
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(self.call, [self.body, self.body]))
        self.assertEqual(sorted(r[0] for r in results), [200, 409])
        self.assertEqual(read_weights(self.db)["groups"]["small.hourly"]["hour_slope"], .42)
        self.assertEqual(self.call(dict(self.body, revision=1))[0], 200)
        self.assertEqual(read_weights(self.db)["revision"], 1)
        other = dict(self.body, group="launch.hourly", revision=1)
        self.assertEqual(self.call(other, path="/api/score-weights")[0], 200)
        self.assertEqual(self.call(dict(self.body, revision=2, basisPoints=None))[0], 200)
        state = json.loads(self.call(path="/api/status", headers={})[1])
        self.assertFalse(state["weight_admin"])
        self.assertEqual(state["weight_revision"], 3)
        self.assertEqual(list(read_weights(self.db)["groups"]), ["launch.hourly"])
        page = self.call(path="/forecast/", headers={})[1]
        self.assertIn("launch.hourly", page)
        self.assertNotIn("manager", page)
        self.assertNotIn("a"*64, page)

    def test_publish_independent_new_score_fields(self):
        weights = {
            "launch.lock": {"tier": 800, "energy": 320, "days": 480, "size": 480, "earlyCancel": 1070,
                            "cumulativeLock": 2500, "cumulativeRetention": 1550, "recentDailySlope": 1500,
                            "series": 500, "price": 800},
            "small.daily": {"calendar": 925, "days": 1125, "slope": 4000, "d1": 1025, "size": 825,
                            "tier": 400, "node": 250, "energy": 150, "series": 500, "price": 800},
            "launch.conversion": {"cumulativeConversion": 2200, "earlySmall": 1650, "smallSlope": 1450,
                                  "dnSmallShape": 500, "recentDailySlope": 1300, "earlyCancel": 300,
                                  "tier": 400, "energy": 200, "days": 200, "size": 500, "series": 500, "price": 800},
            "launch.direct_share": {"cumulativeDirectShare": 1800, "earlyDirect": 1650, "directSlope": 1450,
                                    "dnDirectShape": 500, "recentDailySlope": 1700, "tier": 300, "node": 200,
                                    "period": 200, "days": 300, "size": 600, "series": 500, "price": 800},
        }
        for revision, (group, points) in enumerate(weights.items()):
            self.assertEqual(self.call(dict(group=group, revision=revision, basisPoints=points))[0], 200)
        saved = read_weights(self.db)["groups"]
        self.assertEqual(saved, {g: {k: n / 10000 for k, n in items.items()} for g, items in weights.items()})

    def test_whole_task_and_exact_total_required(self):
        for changes in [dict(group="unknown"), dict(revision=False), dict(basisPoints={}),
                        dict(basisPoints={**self.points, "extra":0}), dict(basisPoints=dict(self.points, series=1001)),
                        dict(basisPoints=dict(self.points, series=-1, price=1801)),
                        dict(basisPoints=dict(self.points, price=False, series=1800)),
                        dict(basisPoints=dict(self.points, price=800.0)), dict(actor="admin")]:
            self.assertEqual(self.call(dict(self.body, **changes))[0], 400, changes)
        self.assertFalse(self.db.exists())
        self.assertEqual(len(FIELDS), 13)
