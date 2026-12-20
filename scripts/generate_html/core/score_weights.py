"""Official reference scoring settings. Only overrides live in the private database."""
from contextlib import closing
import json
from pathlib import Path
import sqlite3

from core.data_paths import PROJECT_ROOT, assert_output_is_private, project_output_directory


# Defaults and display names stay in the scoring code. Only these task keys may be published.
_HOURLY = "release_hour hour_slope hour_progress"
_FIELDS = {
    "small": "slope d1 size tier node energy days",
    "small.daily": "slope d1 size tier node energy days calendar",
    "small.hourly": _HOURLY,
    "steady": "tier energy node launch_shape steady_shape",
    "launch.hourly": _HOURLY,
    "launch.small_progress": "tier energy days size earlySmall smallSlope dnSmallShape recentDailySlope",
    "launch.direct_progress": "tier node weekday period days earlyDirect directSlope dnDirectShape recentDailySlope",
    "launch.conversion": "tier energy days size earlySmall smallSlope dnSmallShape earlyCancel cumulativeConversion recentDailySlope",
    "launch.direct_share": "tier node period days size earlyDirect directSlope dnDirectShape cumulativeDirectShare recentDailySlope",
    "launch.lock": "tier energy days size earlyCancel cumulativeLock cumulativeRetention recentDailySlope",
    "launch.daily": "tier days holiday weekday recentDailySlope",
    "launch.daily_slope": "tier days holiday dailySlopeMatch curve",
    "launch.scale": "tier energy days size",
}
FIELDS = {name: set(keys.split()) | {"series", "price"} for name, keys in _FIELDS.items()}


class WeightConflict(Exception):
    pass


def weights_path(project_root=PROJECT_ROOT):
    return assert_output_is_private(project_output_directory(project_root) / "score-weights.sqlite3", project_root)


def _latest(db):
    row = db.execute("SELECT revision, settings FROM weights ORDER BY revision DESC LIMIT 1").fetchone()
    return {"revision": row[0], "groups": json.loads(row[1])} if row else {"revision": 0, "groups": {}}


def read_weights(path: Path | None = None):
    path = path or weights_path()
    if not path.is_file():
        return {"revision": 0, "groups": {}}
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
        return _latest(db)


def publish_weights(path: Path, actor: str, request: dict):
    if not isinstance(request, dict) or set(request) != {"revision", "group", "basisPoints"}:
        raise ValueError("评分设置格式无效")
    revision, group, points = request["revision"], request["group"], request["basisPoints"]
    if type(revision) is not int or revision < 0 or not isinstance(group, str) or group not in FIELDS:
        raise ValueError("评分任务或版本无效")
    if points is not None:
        if not isinstance(points, dict) or set(points) != FIELDS[group]:
            raise ValueError("评分指标已变化，请刷新后重试")
        if any(type(n) is not int or not 0 <= n <= 10000 for n in points.values()) or sum(points.values()) != 10000:
            raise ValueError("各项权重须为 0 至 100%，合计 100%")
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS weights (
            revision INTEGER PRIMARY KEY, actor TEXT NOT NULL, task TEXT NOT NULL,
            saved_at TEXT DEFAULT CURRENT_TIMESTAMP, settings TEXT NOT NULL)""")
        db.execute("BEGIN IMMEDIATE")
        state = _latest(db)
        if revision != state["revision"]:
            raise WeightConflict
        groups = state["groups"]
        if points is None:
            if group not in groups:
                return state
            del groups[group]
        else:
            values = {key: n / 10000 for key, n in points.items()}
            if groups.get(group) == values:
                return state
            groups[group] = values
        db.execute("INSERT INTO weights(revision,actor,task,settings) VALUES(?,?,?,?)",
                   (revision + 1, actor, group, json.dumps(groups, sort_keys=True)))
        return {"revision": revision + 1, "groups": groups}
