"""Start an explicitly selected, separately installed Windows Terminal bridge."""
import os
from pathlib import Path
import runpy
import sys

entry = Path(os.environ.get("FORGE_WT_ENTRY", ""))
if not entry.is_absolute() or entry.suffix.lower() != ".py" or not entry.is_file():
    sys.exit("Set FORGE_WT_ENTRY to the absolute path of WT Bridge mcp_server.py")
work = os.environ.get("FORGE_PLUGIN_WORK_DIR")
if work:
    if not Path(work).is_absolute():
        sys.exit("FORGE_PLUGIN_WORK_DIR must be absolute")
    os.chdir(work)
for stream in (sys.stdin, sys.stdout):
    stream.reconfigure(encoding="utf-8")
for key in ("OBSIDIAN_API_KEY", "COLAB_ACCESS_TOKEN"):
    os.environ.pop(key, None)
sys.path.insert(0, str(entry.parent))
sys.argv = [str(entry)]
runpy.run_path(str(entry), run_name="__main__")
