"""One systemd socket connection, one fresh Codex question. No daemon access."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def main():
    os.umask(0o077)
    question = json.loads(sys.stdin.buffer.readline(2 * 1024 * 1024))
    if not isinstance(question, str) or not (Path(os.environ["CODEX_HOME"]) / "auth.json").is_file():
        return
    with tempfile.TemporaryDirectory() as work:
        output = Path(work) / "answer"
        env = dict(HOME=work, CODEX_HOME=os.environ["CODEX_HOME"], PATH=os.environ["PATH"])
        result = subprocess.run([
            "codex", "exec", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config",
            "--ignore-rules", "--sandbox", "read-only", "--disable", "shell_tool",
            "--disable", "apps", "--disable", "memories", "--disable", "multi_agent",
            "-c", 'web_search="disabled"', "--output-last-message", str(output), "-",
        ], input=question.encode(), cwd=work, env=env, timeout=165,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if result.returncode == 0 and output.is_file() and output.stat().st_size <= 65536:
            sys.stdout.buffer.write(output.read_bytes())


if __name__ == "__main__":
    main()
