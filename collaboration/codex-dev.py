"""Private Codex terminal for a dedicated Linux user. Never run against a personal home."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import socket
import stat
import sys
import time


def private(path):
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        sys.exit("Use private directories owned by this user.")


states = {"UserPromptSubmit": "working", "PreToolUse": "working", "PostToolUse": "working",
          "PermissionRequest": "waiting", "Stop": "done"}


def hook(root):
    event = json.load(sys.stdin)
    state = states.get(event.get("hook_event_name"))
    name = os.environ.get("ZMX_SESSION", "")
    if state and re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]*", name):
        dest = root / "daemon/status" / (name + ".json")
        temp = dest.with_suffix(f".{os.getpid()}.tmp")
        temp.write_text(json.dumps(dict(state=state, at=int(time.time() * 1000))))
        temp.replace(dest)
        # Never spool conversation text. A private listener exists only during an opted-in share.
        field = {"UserPromptSubmit": "prompt", "Stop": "last_assistant_message"}.get(event["hook_event_name"])
        text = event.get(field)
        if not text or not isinstance(text, str) or event.get("agent_id"):
            return
        path = root / "daemon" / ("watch-" + hashlib.sha256(name.encode()).hexdigest()[:16])
        if not path.is_socket():
            return
        message = dict(session=event.get("session_id"), turn=event.get("turn_id"),
                       role="prompt" if field == "prompt" else "reply", text=text[:16385])
        try:
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(.5)
                client.connect(str(path))
                request = http.client.HTTPConnection("blimpd")
                request.sock = client
                request.request("POST", "/", json.dumps(message))
                request.getresponse().read()
        except (OSError, http.client.HTTPException):
            pass  # The owner may stop sharing while a hook is running.


def main(root, action, *args):
    if root.resolve() != root or not os.getuid() or root.name != "blimp-dev":
        sys.exit("Use an absolute private blimp-dev directory under a dedicated Linux user.")
    os.umask(0o077)
    root.mkdir(exist_ok=True)
    private(root)
    if action == "hook":
        return hook(root)
    for folder in ("daemon", "daemon/status", "zmx", "codex", "work"):
        (root / folder).mkdir(exist_ok=True)
        private(root / folder)
    os.chdir(root / "work")
    env = dict(HOME=str(root), PATH=os.environ["PATH"], SHELL="/bin/sh", TERM=os.environ.get("TERM", "xterm"),
               ZMX_DIR=str(root / "zmx"), CODEX_HOME=str(root / "codex"),
               BLIMPD_SOCKET=str(root / "daemon/blimpd.sock"))
    codex = shutil.which("codex")
    if not codex:
        sys.exit("Install the first-party Codex CLI in the private environment.")
    if action == "setup":
        command = shlex.join([sys.executable, "-I", "-B", str(Path(__file__).resolve()), str(root), "hook"])
        hooks = {event: [{"hooks": [{"type": "command", "command": command}]}] for event in states}
        with (root / "codex/hooks.json").open("x") as file:
            json.dump({"hooks": hooks}, file)
        with (root / "codex/config.toml").open("x") as file:
            file.write('cli_auth_credentials_store = "file"\n')
        return
    if action == "daemon":
        env["CODEX_HOME"] = str(root / "empty")
        os.execvpe("bun", ["bun", str(Path(__file__).resolve().parents[1] / "src/main.ts"), "serve"], env)
    if action == "list":
        os.execvpe("zmx", ["zmx", "list"], env)
    if action == "login":
        os.execve(codex, [codex, "login", "--device-auth"], env)
    if action == "status":
        os.execve(codex, [codex, "login", "status"], env)
    if action == "session" and len(args) == 1 and re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]*", args[0]):
        os.execvpe("zmx", ["zmx", "attach", args[0], codex], env)
    sys.exit("Choose setup, login, status, daemon, list or session NAME.")


if __name__ == "__main__":
    main(Path(sys.argv[1]), *sys.argv[2:])
