"""Locate the private research files and the offline browser used for replay."""
from importlib.util import find_spec
import os
from pathlib import Path
import shutil
import sys

ROOT = Path(__file__).resolve().parents[2]
PRIVATE_ROOT = ROOT
# The standalone report renderer also reads official scoring settings.
GENERATOR = str(ROOT / 'scripts' / 'generate_html')
if GENERATOR not in sys.path:
    sys.path.insert(0, GENERATOR)
if (ROOT.parent / 'app-release.json').is_file():
    from core.data_paths import project_output_directory
    PRIVATE_ROOT = project_output_directory(ROOT)

OUTPUTS = PRIVATE_ROOT / 'analysis_outputs'
REPORT = OUTPUTS / '预测回测' / '回测报告.html'
CACHE = PRIVATE_ROOT / '.cache' / 'forecast-backtest'


def browser_runtime():
    """Use the shared venv's matched Node + Playwright, or the existing JS setup."""
    env = os.environ.copy()
    package = find_spec('playwright')
    if package and package.origin:
        driver = Path(package.origin).parent / 'driver'
        node = driver / ('node.exe' if os.name == 'nt' else 'node')
        if node.is_file() and (driver / 'package' / 'package.json').is_file():
            env.setdefault('PLAYWRIGHT_MODULE', str(driver / 'package'))
            return str(node), env
    node = shutil.which('node')
    if not node:
        raise RuntimeError('回测缺少浏览器运行环境，请在项目共享 Python 环境安装 playwright')
    return node, env
