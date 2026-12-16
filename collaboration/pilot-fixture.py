"""Trusted script for the private test namespace only. Never starts a provider."""
import http.client
import itertools
import json
import os
from pathlib import Path
import socket
import subprocess as sp
import sys
import time

root = Path(sys.argv[1])
tool = [sys.executable, "-I", "-B", Path(__file__).with_name("codex-dev.py"), root]
with sp.Popen([*tool, "daemon"], stdout=sp.DEVNULL) as daemon:
    try:
        for name in ["flight", "weather"]:
            sp.run(["zmx", "attach", name, "cat"], env=dict(os.environ, ZMX_DIR=str(root / "zmx")),
                   stdin=sp.DEVNULL, stdout=sp.DEVNULL, check=True, timeout=5)
        for _ in range(100):
            if (root / "daemon/blimpd.sock").is_socket():
                break
            time.sleep(.05)
        client = http.client.HTTPConnection("blimpd")
        client.sock = socket.socket(socket.AF_UNIX)
        client.sock.connect(str(root / "daemon/blimpd.sock"))
        token = (root / "daemon/token").read_text().strip()
        client.request("GET", "/sessions", headers={"Authorization": "Bearer " + token})
        assert {row["name"] for row in json.load(client.getresponse())} == {"flight", "weather"}
        client.close()
        print("ready", flush=True)
        for turn in itertools.count():
            for name, event, text in [
                ("weather", "UserPromptSubmit", "wrong session"),
                ("flight", "Stop", "earlier reply"),
                ("flight", "UserPromptSubmit", "Check the flight plan."),
                ("flight", "PermissionRequest", "private tool data"),
                ("flight", "Stop", "The route is ready. <b>All clear.</b>"),
            ]:
                data = dict(hook_event_name=event, session_id=name, turn_id=str(turn),
                            prompt=text, last_assistant_message=text, cwd="private path")
                sp.run([*tool, "hook"], env=dict(os.environ, ZMX_SESSION=name),
                       input=json.dumps(data), text=True, check=True)
                time.sleep(.45)
    finally:
        daemon.terminate()
