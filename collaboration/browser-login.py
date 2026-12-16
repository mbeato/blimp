"""Serve one private browser status or device-login request over a systemd socket."""
import fcntl
import json
import os
from pathlib import Path
import socket
import subprocess
import sys


def respond(**fields):
    with socket.fromfd(1, socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.sendall(json.dumps(fields).encode())
        client.shutdown(socket.SHUT_WR)


def main():
    action = sys.stdin.buffer.readline(16).strip()
    home = Path(os.environ["CODEX_HOME"])
    if (home / "auth.json").is_file():
        return respond(state="ready")
    if action == b"status":
        return respond(state="login")
    if action != b"login":
        return

    # Keep the device flow alive after replying, without storing a code on disk.
    with (home / "browser-login.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        if (home / "auth.json").is_file():
            return respond(state="ready")
        with subprocess.Popen(["codex", "app-server"], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True) as process:
            def send(method, params, number=None):
                message = dict(method=method, params=params)
                if number is not None:
                    message["id"] = number
                process.stdin.write(json.dumps(message) + "\n")
                process.stdin.flush()

            try:
                send("initialize", {"clientInfo": {"name": "blimp_dev", "version": "1"}}, 1)
                for line in process.stdout:
                    event = json.loads(line)
                    if "error" in event:
                        return
                    if event.get("id") == 1:
                        send("initialized", {})
                        send("account/login/start", {"type": "chatgptDeviceCode"}, 2)
                    elif event.get("id") == 2:
                        result = event["result"]
                        respond(state="login", url=result["verificationUrl"], code=result["userCode"])
                    elif event.get("method") == "account/login/completed":
                        return
            finally:
                process.terminate()


if __name__ == "__main__":
    main()
