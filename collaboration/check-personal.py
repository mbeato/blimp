"""Run only phase-1 personal regression checks, with no access to a live daemon."""
import os
from pathlib import Path
import subprocess
import tempfile

with tempfile.TemporaryDirectory(prefix="blimp-personal-check-") as home:
    env = dict(os.environ,
        HOME=home,
        ZMX_DIR=home + "/zmx",
        XDG_CONFIG_HOME=home + "/.config",
        XDG_DATA_HOME=home + "/.local/share",
        XDG_CACHE_HOME=home + "/.cache",
        CLAUDE_CONFIG_DIR=home + "/.claude",
        CODEX_HOME=home + "/.codex",
        ANTIGRAVITY_APP_DATA_DIR=home + "/antigravity",
        BLIMPD_SOCKET=home + "/personal/blimpd.sock",
    )
    result = subprocess.run([
        "bun", "test", "test/pair.test.ts", "test/collaboration-personal.test.ts",
        "test/server.test.ts", "test/server-features.test.ts",
        "--test-name-pattern", "pair|token|events|credentials",
    ], env=env, cwd=Path(__file__).resolve().parent.parent)
    assert not list(Path(home).rglob("collaboration.sqlite")), "personal mode created collaboration state"
    raise SystemExit(result.returncode)
