"""Two trusted zmx tasks and an isolated development blimpd. No collaboration credentials."""
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import subprocess
import sys
import time

here = Path(__file__).resolve().parent
names = ("flight", "weather")


def task(status, marker):
    def state(value):
        temp = status.with_suffix(".tmp")
        temp.write_text(json.dumps(dict(state=value, at=int(time.time() * 1000), prompt=marker)))
        temp.replace(status)

    print(marker, flush=True)
    while True:
        state("working")
        subprocess.run([sys.executable, "-I", "-m", "unittest", "discover"], check=True)
        time.sleep(1.5)
        state("waiting")  # Controlled agent hook, no provider or actual approval.
        time.sleep(1.5)
        state("done")
        time.sleep(1.5)


def serve(root, daemon):
    root.mkdir(mode=0o700)
    status = root / "daemon/status"
    status.mkdir(parents=True)
    (root / "zmx").mkdir(mode=0o700)
    zmx = Path(shutil.which("zmx")).resolve()
    (root / "bin").mkdir()
    (root / "bin/zmx").symlink_to(zmx)
    env = dict(HOME=str(root), SHELL="/bin/sh", PATH=f"{root}/bin:/usr/bin:/bin",
               ZMX_DIR=str(root / "zmx"), CLAUDE_CONFIG_DIR=str(root / "claude"),
               ANTIGRAVITY_APP_DATA_DIR=str(root / "agy"), CODEX_HOME=str(root / "codex"),
               BLIMPD_SOCKET=str(root / "daemon/blimpd.sock"))
    marker = "private-" + secrets.token_hex(12)
    (root / "marker").write_text(marker)

    def session(*args):
        return subprocess.run([zmx, *args], cwd=root, env=env, timeout=10,
                              stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    daemon[0] = shutil.which(daemon[0])
    with subprocess.Popen([*daemon, "serve"], cwd=root, env=env, stdin=subprocess.DEVNULL) as child:
        try:
            for name in names:
                project = root / (name + "-" + marker)
                project.mkdir()
                for file in ("flight.py", "test_flight.py"):
                    shutil.copyfile(here / "sample" / file, project / file)
                session("attach", name, sys.executable, "-I", __file__, "task",
                        status / (name + ".json"), marker, project).check_returncode()
            for _ in range(150):
                if child.poll() is not None:
                    raise RuntimeError("development daemon stopped")
                if Path(env["BLIMPD_SOCKET"]).is_socket() and all((status / (n + ".json")).exists() for n in names):
                    break
                time.sleep(.1)
            else:
                raise RuntimeError("development sessions did not start")
            print("Development ready", flush=True)
            child.wait()
        finally:
            child.terminate()
            for name in names:
                session("kill", name)


if __name__ == "__main__":
    if sys.argv[1] == "task":
        os.chdir(sys.argv[4])
        task(Path(sys.argv[2]), sys.argv[3])
    else:
        serve(Path(sys.argv[1]).resolve(), sys.argv[2:])
