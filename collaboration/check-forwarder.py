"""Run immediately before exec in the disposable publisher unit with env -i and private pipes."""
import fcntl
import os
from pathlib import Path
import socket
import stat
import sys


def denied(operation):
    try:
        operation()
    except PermissionError:
        return
    raise AssertionError("publisher has unexpected access")


root, task, profile, credential, database = map(Path, sys.argv[1:6])
assert os.getuid() != 0 and os.getuid() == os.geteuid()
assert set(os.environ) <= {"LC_CTYPE"}
for fd, mode in enumerate([os.O_RDONLY, os.O_WRONLY, os.O_WRONLY]):
    assert stat.S_ISFIFO(os.fstat(fd).st_mode)
    assert fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE == mode
for fd in os.listdir("/proc/self/fd"):
    if int(fd) > 2:
        assert not os.path.lexists("/proc/self/fd/" + fd)
for path in [root / "daemon/token", task / "marker", profile, credential, database]:
    denied(path.read_bytes)
for directory in [root / "zmx", root / "daemon/status", task / "status", profile.parent]:
    denied(lambda: list(directory.iterdir()))
for path in [root / "daemon/blimpd.sock", root / "zmx/flight", root / "zmx/weather"]:
    with socket.socket(socket.AF_UNIX) as client:
        denied(lambda: client.connect(str(path)))
# Run tasks in their own network namespace so even the kernel socket list hides their names.
sockets = Path("/proc/net/unix").read_text()
for home in [task, root]:
    assert str(home / "zmx") not in sockets
print("PASS publisher identity, files, inherited environment, descriptors and sockets", file=sys.stderr, flush=True)
os.execve(sys.argv[6], sys.argv[6:], {})
