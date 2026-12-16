"""Run in the verified developer's dedicated Linux account. No personal discovery."""
import getpass
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import socket
import stat
import subprocess
import sys


def own(path, kind):
    info = path.lstat()
    if info.st_uid != os.getuid() or not kind(info.st_mode):
        raise ValueError("wrong owner or file type")
    if kind != stat.S_ISSOCK and info.st_mode & 0o077:
        raise ValueError("expected private permissions")


def pair(root, binding, port, name, relay, fixture=False):
    if not os.getuid() or root.resolve() != root or root.name != "blimp-dev" or not re.fullmatch(r"[a-zA-Z0-9_-][a-zA-Z0-9_.-]*", name):
        raise ValueError("use a dedicated account, absolute home and session name")
    own(root, stat.S_ISDIR)
    own(binding, stat.S_ISREG)
    own(root / "zmx", stat.S_ISDIR)
    own(root / "zmx" / name, stat.S_ISSOCK)
    own(root / "daemon", stat.S_ISDIR)
    own(root / "daemon/blimpd.sock", stat.S_ISSOCK)
    own(root / "daemon/token", stat.S_ISREG)
    account = json.loads(binding.read_text())
    bun = str(Path(shutil.which("bun")).resolve())
    if fixture:
        code = input()
    else:
        print("Check your Blimp Dev account ID and session before pairing:", account["userId"], name)
        code = getpass.getpass("Matching account? Enter the private pairing code: ")
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    client.request("POST", "/pair/claim", json.dumps(dict(**account, code=code, kind="fixture" if fixture else "live")),
                   {"Content-Type": "application/json"})
    response = client.getresponse()
    if response.status != 201:
        raise ValueError("pairing refused")
    ticket = response.read()
    client.close()
    with socket.socket(socket.AF_UNIX) as dest:
        dest.connect(str(relay))
        command = [bun, Path(__file__).with_name("live.ts"), f"http://127.0.0.1:{port}", root, name]
        subprocess.run(command, input=ticket, stdout=dest, cwd="/", env={}, check=True)


if __name__ == "__main__":
    try:
        home, binding, port, name, relay, *options = sys.argv[1:]
        pair(Path(home), Path(binding), int(port), name, relay, options == ["--fixture"])
    except (OSError, ValueError, subprocess.SubprocessError):
        sys.exit("Pairing stopped. Check the private account, selected session and fresh code.")
