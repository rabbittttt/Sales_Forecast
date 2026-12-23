"""Read the ordered source sections embedded into the single-file report."""
from pathlib import Path
import re

SECTION = re.compile(r"^/\* @include ([\w-]+\.(?:js|css)) \*/$", re.MULTILINE)


def template_parts(entry: Path) -> list[Path]:
    content = entry.read_text(encoding="utf-8")
    return [entry.with_name(name) for name in SECTION.findall(content)]


LEGACY_BLOCK = re.compile(r"^/\* @legacy \*/\n.*?^/\* @endlegacy \*/\n", re.MULTILINE | re.DOTALL)


def read_template(entry: Path, *, forecast_only=False) -> str:
    content = entry.read_text(encoding="utf-8")
    if forecast_only:
        # Skip legacy panels before expanding includes, in both static and live builds.
        content = LEGACY_BLOCK.sub("", content)
    return SECTION.sub(lambda match: entry.with_name(match[1]).read_text(encoding="utf-8").removesuffix("\n"), content)
