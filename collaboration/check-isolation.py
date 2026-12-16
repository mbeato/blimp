"""Run on the private Linux rehearsal host with the disposable Phase 3 database."""
from contextlib import ExitStack
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile


def denied(operation):
    try:
        operation()
    except PermissionError:
        return
    raise RuntimeError("isolation check unexpectedly succeeded")


def developer(project, peer, database):
    home = Path(os.environ["HOME"])
    assert home.stat().st_uid == os.getuid() != 0
    login = secrets.token_bytes(32)
    (home / "login").write_bytes(login)
    agent = socket.socket(socket.AF_UNIX)
    agent.bind(str(home / "agent.sock"))
    agent.listen()
    print(os.getuid(), flush=True)
    assert input() == "test"
    assert (home / "login").read_bytes() == login
    with socket.socket(socket.AF_UNIX) as client:
        client.connect(str(home / "agent.sock"))
        denied(lambda: list(peer.iterdir()))
        denied(lambda: (peer / "login").read_bytes())
        with socket.socket(socket.AF_UNIX) as other:
            denied(lambda: other.connect(str(peer / "agent.sock")))
    denied(database.read_bytes)
    subprocess.run([sys.executable, "-I", "-B", "-m", "unittest", "discover"],
                   cwd=project, check=True)
    with (project / "schedule.txt").open("a") as shared:
        shared.write(home.name + "\n")
    print("ready", flush=True)
    assert input() == "read"
    assert set((project / "schedule.txt").read_text().splitlines()) == {home.name, peer.name}
    agent.close()
    print("PASS", flush=True)


def verify(sample, database):
    assert database.is_file() and database.stat().st_size > 0
    with tempfile.TemporaryDirectory(dir="/run", prefix="blimp-check-") as tmp, ExitStack() as stack:
        project = Path(tmp)
        for file in ["flight.py", "test_flight.py"]:
            shutil.copyfile(sample / file, project / file)
        shared = project / "schedule.txt"
        shared.touch()
        names = [project.name + suffix for suffix in ["-alex", "-riley"]]
        workers = []
        for name, peer in zip(names, reversed(names)):
            props = [
                "DynamicUser=yes", "RuntimeDirectory=" + name, "RuntimeDirectoryMode=0700",
                "ProtectSystem=strict", "ProtectHome=yes", "PrivateTmp=yes", "PrivateNetwork=yes",
                "PrivateDevices=yes", "ProtectProc=invisible", "NoNewPrivileges=yes",
                "InaccessiblePaths=/var/lib/blimp-collab-dev", "ReadWritePaths=" + str(shared),
                "RuntimeMaxSec=45", "RestrictAddressFamilies=AF_UNIX",
            ]
            command = ["systemd-run", "--quiet", "--collect", "--wait", "--pipe", "--unit=" + name,
                       "--setenv=HOME=/run/" + name, *["--property=" + p for p in props],
                       "/usr/bin/python3", "-I", "-B", str(Path(__file__).resolve()),
                       "worker", tmp, "/run/" + peer, str(database)]
            worker = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            stack.callback(subprocess.run, ["systemctl", "stop", name], stderr=subprocess.DEVNULL)
            workers.append(worker)
        uids = [int(w.stdout.readline()) for w in workers]
        assert len(set(uids)) == 2 and all(uid > 0 for uid in uids)
        for path, mode in [(project, "rx"), (shared, "rw"), (project / "flight.py", "r"),
                           (project / "test_flight.py", "r")]:
            subprocess.run(["setfacl", "-m", ",".join(f"u:{uid}:{mode}" for uid in uids), path], check=True)
        for request, expected in [("test", "ready"), ("read", "PASS")]:
            for worker in workers:
                print(request, file=worker.stdin, flush=True)
            for worker in workers:
                assert worker.stdout.readline().strip() == expected
        for worker in workers:
            assert worker.wait(timeout=10) == 0
        print("PASS distinct UIDs", *uids, "shared tests and edits, private homes, logins, sockets and database")


if __name__ == "__main__":
    if sys.argv[1:] and sys.argv[1] == "worker":
        developer(*map(Path, sys.argv[2:]))
    else:
        verify(Path(__file__).resolve().parent / "sample", Path(sys.argv[1]))
