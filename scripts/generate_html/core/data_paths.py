"""Shared inputs and the published summary; private reports and caches."""

from __future__ import annotations

import os
from pathlib import Path

from core.order_source import ORDER_FILES, PublishedReport, family, resolve_files


CODE_ROOT = Path(__file__).resolve().parents[2]
PROJECT_ROOT = CODE_ROOT.parent if CODE_ROOT.name.lower() == "scripts" else CODE_ROOT
FORECAST_SUMMARY_NAME = "鸿蒙智行销量数据汇总.xlsx"
ORDER_FILE_KEYWORDS = ("首销期订单节奏", "小订退订分析", "小订选配比例", "锁单选配比例", "大定选配比例")
FORECAST_ORDER_NAMES = tuple(name for name in ORDER_FILES if any(key in name for key in ORDER_FILE_KEYWORDS))


_SUBJECT_ONLY = {f"鸿蒙智行{name}.xlsx" for name in ("SKU收敛度报告", "选配金统计", "订单7级转化报表")}


def subject_only_workbook(name: str) -> bool:
    """Only these three families can be omitted without losing calculation inputs."""
    return family(name) in _SUBJECT_ONLY


def shared_data_root(project_root: Path = PROJECT_ROOT) -> Path:
    """Resolve relative settings against the project, independent of shell cwd.

    A missing shared directory remains authoritative: never consume old project
    copies just because a source directory or workbook has not been supplied.
    """
    project_root = Path(project_root).resolve()
    configured = os.environ.get("SHARED_DATA_ROOT", "").strip()
    base = (project_root / os.environ["PLANHUB_DATA_ROOT"]).resolve() if os.environ.get("PLANHUB_DATA_ROOT") else project_root.parent / "工作台数据"
    candidate = Path(configured).expanduser() if configured else base / "shared"
    return (candidate if candidate.is_absolute() else project_root / candidate).resolve()


def orders_input_directory(project_root: Path = PROJECT_ROOT) -> Path:
    return shared_data_root(project_root) / "订单汇总"


def forecast_source_files(directory: Path, project_root: Path = PROJECT_ROOT) -> list[Path | PublishedReport]:
    """Resolve once per inventory, in filename order even across different cache directories."""
    cache = assert_output_is_private(project_output_directory(project_root) / ".order-source", project_root)
    paths = resolve_files(directory, required=FORECAST_ORDER_NAMES, cache_dir=cache)
    if not paths and not directory.is_dir():
        raise FileNotFoundError(f"输入目录不存在: {directory}")
    return sorted(paths, key=lambda path: path.name.casefold())


def forecast_summary_path(project_root: Path = PROJECT_ROOT) -> Path:
    """The shared derived workbook published by this forecast project."""
    return orders_input_directory(project_root) / FORECAST_SUMMARY_NAME


def forecast_reference_directory(project_root: Path = PROJECT_ROOT) -> Path:
    return orders_input_directory(project_root)


def model_information_directory(project_root: Path = PROJECT_ROOT) -> Path:
    return shared_data_root(project_root) / "车型信息"


def assert_output_is_private(path: Path, project_root: Path = PROJECT_ROOT) -> Path:
    """Reject writes into shared sources, including resolved directory links."""
    resolved = Path(path).expanduser().resolve()
    shared_roots = {
        shared_data_root(project_root),
        (Path(project_root).resolve().parent / "工作台数据" / "shared").resolve(),
    }
    if any(resolved.is_relative_to(root) for root in shared_roots):
        raise ValueError(f"共享数据目录只读，输出或缓存必须放在项目输出目录：{resolved}")
    return resolved


def assert_summary_output(path: Path, project_root: Path = PROJECT_ROOT) -> Path:
    """Allow the one published summary, while protecting all other shared files."""
    resolved = Path(path).expanduser().resolve()
    expected = forecast_summary_path(project_root)
    # Resolve directory links without treating a file link to another shared
    # workbook as permission to overwrite that source workbook.
    expected = expected.parent.resolve() / expected.name
    if resolved == expected:
        return resolved
    return assert_output_is_private(resolved, project_root)


def project_output_directory(project_root: Path = PROJECT_ROOT) -> Path:
    configured = os.environ.get("SALES_FORECAST_DATA_DIR", "").strip()
    candidate = Path(configured).expanduser() if configured else persistent_directory(project_root)
    output = candidate if candidate.is_absolute() else Path(project_root) / candidate
    return assert_output_is_private(output, project_root)


def static_output_directory(project_root: Path = PROJECT_ROOT) -> Path:
    return assert_output_is_private(Path(project_root) / "output_file" / "static", project_root)


def dynamic_output_directory(project_root: Path = PROJECT_ROOT) -> Path:
    return project_output_directory(project_root) / "dynamic"


def forecast_database_path(project_root: Path = PROJECT_ROOT) -> Path:
    """Private, queryable edition of the shared sales summary."""
    path = project_output_directory(project_root) / "sales-summary.sqlite3"
    resolved = assert_output_is_private(path, project_root)
    if resolved != path:
        raise ValueError(f"销量汇总数据库文件不能指向其他文件：{path}")
    return resolved


def dynamic_log_directory(project_root: Path = PROJECT_ROOT) -> Path:
    root = Path(project_root).resolve()
    configured = os.environ.get("PLANHUB_APP_LOG_DIR")
    if configured:
        return assert_output_is_private(root / configured, root)
    base = root / (os.environ.get("PLANHUB_DATA_ROOT") or "../工作台数据")
    if not os.environ.get("PLANHUB_DATA_ROOT") and (root.parent / "app-release.json").is_file():
        # An independently launched release has only its external data directory.
        data = project_output_directory(root)
        base = data.parent.parent if data.parent.name == "database" else data
    return assert_output_is_private(base / "logs" / "forecast", root)


def excel_cache_directory(project_root: Path = PROJECT_ROOT) -> Path:
    return project_output_directory(project_root) / ".cache" / "excel"


def persistent_directory(root):
    root = Path(root).resolve()
    value = os.environ.get("PLANHUB_DATA_ROOT", "").strip()
    base = (root / value).resolve() if value else root.parent / "工作台数据"
    destination = base / "database" / "forecast"
    if not destination.exists() and (root / "output_file" / "dynamic").is_dir():
        raise RuntimeError("旧持久数据尚未迁移，请先停止服务并运行门户的数据迁移工具；不会创建空库。")
    return destination
