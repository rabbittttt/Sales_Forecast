"""Manage the short-lived Excel file used for atomic summary publication."""
from __future__ import annotations

from contextlib import contextmanager
import hashlib
import logging
import os
from pathlib import Path
import re
import stat
from tempfile import gettempdir
import time

from core.build_lock import file_lock
from core.data_paths import FORECAST_SUMMARY_NAME


LOGGER = logging.getLogger(__name__)
# Previous releases used a fixed filename, then a per-build UUID.
_SUMMARY = Path(FORECAST_SUMMARY_NAME)
_REFRESHING = re.compile(rf"\.{re.escape(_SUMMARY.stem)}(?:\.[0-9a-f]{{32}})?\.refreshing\.xlsx")
STALE_SECONDS = 60 * 60


def _lock_path(output):
    # Private DB locations may differ even when two processes share an XLSX.
    identity = os.path.normcase(str(output.resolve())).encode()
    return Path(gettempdir()) / "sales-forecast-locks" / hashlib.sha256(identity).hexdigest()


def publication_lock(output):
    return file_lock(_lock_path(output))


def _staging_lock(output):
    # Protect active writers from the sweep without blocking readers of the last edition.
    return file_lock(_lock_path(output).with_suffix(".staging"))


def _discard(path):
    # Windows file scanners can hold the handle briefly after Excel is written.
    for attempt in range(3):
        try:
            path.unlink()
            return True
        except FileNotFoundError:
            return False
        except OSError as exc:
            if attempt == 2 or not isinstance(exc, PermissionError):
                LOGGER.warning("销量汇总临时文件暂未清理：%s（%s）", path.name, exc)
                return False
            time.sleep(0.1 * (attempt + 1))


@contextmanager
def stage_excel(output, temporary, workbook):
    with _staging_lock(output):
        stream = temporary.open("xb")
        try:
            with stream:
                workbook.save(stream)
            yield
        finally:
            _discard(temporary)


def _stale(path, cutoff):
    info = path.lstat()
    return stat.S_ISREG(info.st_mode) and info.st_mtime <= cutoff


def cleanup_stale_refreshes(output: Path):
    """Only sweep this project's exact old filenames, never inputs or symlinks."""
    if output.name != FORECAST_SUMMARY_NAME:
        return
    cutoff = time.time() - STALE_SECONDS
    for path in output.parent.glob(f".{_SUMMARY.stem}*.refreshing.xlsx"):
        if not _REFRESHING.fullmatch(path.name):
            continue
        try:
            if not _stale(path, cutoff):
                continue
            # Check again after waiting: a writer may have published or replaced it.
            with _staging_lock(output):
                if _stale(path, cutoff) and _discard(path):
                    LOGGER.info("已清理遗留销量汇总临时文件：%s", path.name)
        except FileNotFoundError:
            continue
        except OSError as exc:
            LOGGER.warning("检查销量汇总临时文件失败，将在下次扫描重试：%s", exc)
