from __future__ import annotations

from decimal import Decimal
import re
import unicodedata
from functools import lru_cache
from pathlib import Path
from typing import Any

from core.campaign_source import campaign_batch, edition_signature, is_edition, open_source, preferred_source, source_available
from core.data_paths import orders_input_directory
from core.forecast_calendar import _as_date


CODE_ROOT = Path(__file__).resolve().parents[2]
PROJECT_ROOT = CODE_ROOT.parent if CODE_ROOT.name.lower() == "scripts" else CODE_ROOT
FORECAST_SOURCE_PATH = orders_input_directory(PROJECT_ROOT) / "小订及首销数据整理.xlsx"


_REMOVABLE_WORDS = re.compile(r"鸿蒙智行|车型|款|总计|汇总|合计", re.I)
_SEPARATORS = re.compile(r"[\s()（）/\\_\-&]+")


AGGREGATE_GENERATIONS = {
    "问界 M9&M9U 2026款": ("问界 F2N 2026款汇总",),
    "尊界 V680&V800 2026款": ("尊界 X6M 2026款汇总",),
    "尚界 Z7&Z7T 2026款": ("尚界 SHB 2026款汇总",),
    "享界 S9&S9T 2026款": ("享界 X4 2026款汇总",),
}


def raw_model_key(value: Any) -> str:
    """Normalize spelling without applying any generation renames."""
    text = str(value or "").strip().lower().replace("（", "(").replace("）", ")")
    text = _REMOVABLE_WORDS.sub("", text)
    return _SEPARATORS.sub("", text)


_AGGREGATE_KEYS = {
    raw_model_key(name): raw_model_key(canonical)
    for canonical, aliases in AGGREGATE_GENERATIONS.items()
    for name in (canonical, *aliases)
}
_AGGREGATE_NAMES = {raw_model_key(name): name for name in AGGREGATE_GENERATIONS}


def aggregate_generation_name(value: Any) -> str | None:
    """Recognize the configured old/new aggregate identities.

    Only the four declared group identities are aliases. Their individual
    members, other brands and model years must never be folded into a group.
    """
    return _AGGREGATE_NAMES.get(_AGGREGATE_KEYS.get(raw_model_key(value), ""))


def model_alias_keys(value: Any) -> set[str]:
    """Include raw browser keys for the declared old/new aggregate names."""
    key = model_key(value)
    return {key} | {alias for alias, canonical in _AGGREGATE_KEYS.items() if canonical == key}


def model_key(value: Any) -> str:
    """Return a brand-preserving identity key for propagation and generation names.

    Brand names are deliberately retained.  Removing them makes similarly named
    vehicles from different brands indistinguishable and can bind the wrong data.
    """

    key = raw_model_key(value)
    return _AGGREGATE_KEYS.get(key, key)


def usable_attribute(value: Any, default: str = "未维护") -> str:
    """Normalize blank and placeholder master-data attributes for the UI."""

    text = str(value or "").strip()
    return default if text in {"", "待维护", "未维护"} else text


def stage_name(record: dict) -> str:
    """Identity of a reservation/launch campaign; the parent is never its alias."""
    return str(record.get("二级代际名") or record.get("代际名") or record.get("车型") or record.get("历史传播名") or "").strip()


LAUNCH_PRICE = "起售价（元）"
PRESALE_PRICE = "预售起售价（元）"
PRICE_TIER = "价格档位"
_TIER_AMOUNT = r"(?:人民币|rmb|cny|¥)?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(万元?|元|w)?"
_TIER_RANGE = re.compile(
    rf"(?:(?:起售价?|起步价|指导价|售价|价格)\s*:?\s*)?(?:(?:>=?|≥|不低于)\s*)?{_TIER_AMOUNT}"
    rf"(?:\s*(?:[-~–—−至到]|--)\s*{_TIER_AMOUNT})?"
    r"\s*(?:起售?|起步|起价|及?以上|\+|档|级)?"
)


def price_tier_yuan(raw, header_unit="") -> int | None:
    """车型配置的价格档位可填单价或区间。只有上限时无法确定起售价。"""
    text = unicodedata.normalize("NFKC", str(raw)).strip().lower()
    match = _TIER_RANGE.fullmatch(text)
    if not match:
        return None

    def yuan(whole, fraction, unit):
        amount = Decimal(whole.replace(",", "") + (fraction or ""))
        unit = unit or header_unit
        if not unit:
            # 只有价格档位允许省略单位，四位数的口径不明确。
            if 1000 <= amount < 10000:
                return None
            unit = "万" if amount < 1000 else "元"
        if unit != "元":
            amount *= 10_000
        if 0 < amount <= 2**53 - 1 and amount == int(amount):
            return int(amount)
        return None

    low = yuan(match[1], match[2], match[3])
    if low and match[4]:
        high = yuan(match[4], match[5], match[6])
        if high is None or high < low:
            return None
    return low


def vehicle_prices(record: dict) -> dict[str, int]:
    """优先使用车型配置的价格档位。旧版的起售价和指导价仍要求明确单位。"""
    prices = {}
    for header, raw in record.items():
        if raw is None or "价" not in str(header):
            continue
        label = re.sub(r"[\s()/]", "", unicodedata.normalize("NFKC", str(header)))
        tier = re.fullmatch(rf"{PRICE_TIER}(万元?|元|[wW])?", label)
        if tier and str(raw).strip():
            price = price_tier_yuan(raw, tier[1])
            return {LAUNCH_PRICE: price} if price else {}
        column = re.fullmatch(r"(预售起售价|预售价|小订起售价|官方起售价|整车起售价|起售价|官方指导价|厂商指导价|指导价)(万?元|万)?", label)
        if not column:
            continue
        value = re.fullmatch(r"(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*(万?元|万)?", str(raw).strip().replace("，", ","))
        if not value:
            continue
        unit = value[3] or column[2]
        if not unit or (value[3] and column[2] and value[3][0] != column[2][0]):
            continue
        amount = Decimal(value[1].replace(",", "") + (value[2] or "")) * (10_000 if unit.startswith("万") else 1)
        if 0 < amount <= 2**53 - 1 and amount == int(amount):
            prices[column[1]] = int(amount)
    result = {}
    for field, names in ((LAUNCH_PRICE, ("起售价", "官方起售价", "整车起售价", "官方指导价", "厂商指导价", "指导价")),
                         (PRESALE_PRICE, ("预售起售价", "小订起售价", "预售价"))):
        for name in names:
            if name in prices:
                result[field] = prices[name]
                break
    return result


def has_reservation(record: dict, *, modern=True) -> bool | None:
    """False is explicit direct launch. None means the schedule is still pending."""
    marker = record.get("有小订")
    if marker not in (None, ""):
        return marker not in (False, 0, "否", "无", "false", "False")
    dates = [record.get(key) for key in ("小订开始日期", "小订结束日期", "小订开始", "小订结束")
             if record.get(key) not in (None, "")]
    if dates and all(str(value).strip().upper() in {"NA", "N/A", "#N/A"} for value in dates):
        return False
    if not modern or any(_as_date(value) for value in dates):
        return True  # Legacy reservation-only roster, or a maintained reservation date.
    if any(isinstance(record.get(key), (int, float)) and record[key] > 0
           for key in ("总小订", "小订天数")):
        return True
    return None


def stage_records(path) -> list[dict]:
    source = Path(path)
    if not source_available(source):
        return []
    if is_edition(source):
        with campaign_batch(source):
            return _stage_records(*edition_signature(source))
    stat = source.stat()
    return _stage_records(str(source.resolve()), stat.st_mtime_ns, stat.st_size)


@lru_cache(maxsize=8)
def _stage_records(path, stamp, size):
    book = open_source(path, read_only=True, data_only=True)
    try:
        sheet = book.worksheets[0]
        rows = sheet.iter_rows(values_only=True)
        headers = [str(v or "").strip() for v in next(rows, ())]
        if "代际名" not in headers:
            return []  # Legacy mappings have a separate compatibility reader.
        records = []
        for values in rows:
            record = dict(zip(headers, values))
            # Explicit small-order synonym only; never borrow a launch period.
            if "小订发布时段" not in headers and "小订发布时间" in headers:
                record["小订发布时段"] = record.get("小订发布时间")
            primary = str(record.get("代际名") or "").strip()
            if not primary:
                continue
            secondary = str(record.get("二级代际名") or "").strip()
            record.update({"代际名": primary, "二级代际名": secondary,
                           "历史传播名": secondary or primary,
                           "订单分析代际名": secondary or primary,
                           "primary_generation": primary, "secondary_generation": secondary})
            record.setdefault("品牌", primary.split(" ", 1)[0])
            records.append(record)
        return records
    finally:
        book.close()


def parent_generation(name, records) -> str:
    key = model_key(name)
    found = next((r for r in records if r.get("二级代际名") and model_key(r["二级代际名"]) == key), None)
    return str(found["代际名"]) if found else str(name or "")


def stage_label(name, parent) -> str:
    text = str(name or "").strip()
    if text.startswith(str(parent)):
        return text[len(str(parent)):].strip() or ""
    return text


def generation_records() -> list[dict]:
    return stage_records(preferred_source(FORECAST_SOURCE_PATH))


def resolve_stage_identity(name, records, launch=None):
    """Compatibility migration: exact identity or one confirmed family/window."""
    key = model_key(name)
    exact = [r for r in records if model_key(stage_name(r)) == key]
    if len(exact) == 1:
        return stage_name(exact[0])
    def family(value):
        return re.findall(r"[a-z]+\d+", model_key(re.sub(r"(?:20)?\d{2}款", "", str(value), flags=re.I)))
    families = family(name)
    if not families:
        return None
    year = re.search(r"(?:20)?(\d{2})款", str(name))
    launch_day = str(launch or "").split(" ")[0]
    brand = re.match(r"^([\u4e00-\u9fff]{1,3}界)", str(name).strip())
    candidates = []
    for r in records:
        if brand and not str(r.get("代际名") or stage_name(r)).startswith(brand[1]):
            continue
        candidate_key = model_key(stage_name(r))
        if family(stage_name(r)) != families:
            continue
        if year and ("20" + year[1]) not in candidate_key:
            continue
        if ("ultimate" in key) != ("ultimate" in candidate_key):
            continue
        versions = ("ultra", "pro", "纯电", "增程", "典藏大观")
        candidate_attributes = candidate_key + model_key(r.get("能源类型"))
        if any(v not in candidate_attributes for v in versions if v in key):
            continue
        if launch_day and str(r.get("开始大定日期") or r.get("首销开始") or "").split(" ")[0] != launch_day:
            continue
        candidates.append(r)
    return stage_name(candidates[0]) if len(candidates) == 1 else None
