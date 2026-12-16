"""Local Linux rehearsal. Each process sees only its private home and trusted tooling."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess as sp
import sys
import tempfile
import time

repo = Path(__file__).resolve().parents[1]
roles = ["service", "browser", "alex", "riley", "forward", "project"]
bun, node, zmx = [Path(shutil.which(name)).resolve() for name in ("bun", "node", "zmx")]
codex = next(Path(shutil.which("codex")).resolve().parents[1].glob("node_modules/@openai/codex-linux-x64/vendor/*/bin/codex"))
chromium = sp.check_output([node, "-p", 'require("playwright").chromium.executablePath()'], cwd=repo/"app", text=True)
browser = Path(chromium.strip()).parents[1]
browser = browser.with_name(browser.name.replace("chromium-", "chromium_headless_shell-"))
output = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(tempfile.mkdtemp(prefix="blimp-dev-shots-"))
output.mkdir(exist_ok=True)
script = "/repo/collaboration/"
python = ["/usr/bin/python3", "-I", "-B"]


def stop(child):
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(5)
        except sp.TimeoutExpired:
            child.kill()
            child.wait()


def launch(role, command, **options):
    uid = str(1001 + roles.index(role))
    cmd = ["bwrap", "--die-with-parent", "--unshare-user", "--unshare-pid", "--unshare-ipc",
           "--uid", uid, "--gid", uid, "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
           "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
           "--symlink", "usr/lib64", "/lib64", "--ro-bind", "/etc", "/etc",
           "--bind", str(tmp / role), "/private", "--chdir", "/private"]
    mounts = {bun: "/tools/bun", repo / "collaboration": "/repo/collaboration"}
    if role in ("alex", "riley"):
        mounts[tmp / "forward"] = "/relay"
        mounts.update({codex: "/tools/codex", zmx: "/tools/zmx", repo / "src": "/repo/src", repo / "package.json": "/repo/package.json"})
    if role == "service":
        mounts[repo / "app/src/assets"] = "/repo/app/src/assets"
    if role == "browser":
        mounts.update({node: "/tools/node", repo / "app/node_modules": "/repo/app/node_modules",
                       browser: "/browsers/" + browser.name})
    if role == "project":
        cmd += ["--unshare-net"]
    for source, target in mounts.items():
        cmd += ["--ro-bind", str(source), target]
    env = dict(HOME="/private", PATH="/tools:/usr/bin:/bin", PLAYWRIGHT_BROWSERS_PATH="/browsers")
    child = sp.Popen(cmd + list(map(str, command)), env=env, stdout=sp.PIPE, **options)
    stack.callback(stop, child)
    return child


def run(role, args, data=None):
    child = launch(role, args, stdin=sp.PIPE)
    out = child.communicate(data, timeout=15)[0]
    if child.returncode:
        raise RuntimeError(f"{role} command failed")
    return out


def serve(port=0):
    child = launch("service", ["bun", script + "pilot.ts", "serve", "state", port])
    url = child.stdout.readline().decode().strip()
    assert url.startswith("http://127.0.0.1:")
    return child, url


def check_developer(role):
    root = "/private/blimp-dev"
    tool = [*python, script + "codex-dev.py", root]
    run(role, [*tool, "setup"])
    status = launch(role, [*tool, "status"], stderr=sp.PIPE)
    out, err = status.communicate(timeout=15)
    assert status.returncode != 0 and b"not logged in" in (out + err).lower()
    private = tmp / role / "blimp-dev"
    marker = os.urandom(32).hex()
    (private / "codex/auth.json").write_text(marker)
    run(role, ["/usr/bin/env", "ZMX_SESSION=test", *tool, "hook"],
        json.dumps(dict(hook_event_name="PermissionRequest", prompt=marker)).encode())
    event = json.loads((private / "daemon/status/test.json").read_text())
    assert set(event) == {"state", "at"} and event["state"] == "waiting"
    marker_path = "blimp-dev/codex/" + role + "-marker"
    (tmp / role / marker_path).touch()
    for other in roles:
        if other != role:
            run(other, [*python, "-c", "import os; assert not os.path.exists('/private/blimp-dev/codex/auth.json')"
                       if other not in ("alex", "riley") else
                       f"import os; assert not os.path.exists('/private/{marker_path}')"])
    return marker


def wait_for(path):
    for _ in range(100):
        if path.exists():
            return
        time.sleep(.05)
    raise RuntimeError("private socket did not start")


def timeout(*_):
    raise TimeoutError("private pilot timed out")


signal.signal(signal.SIGALRM, timeout)
signal.alarm(150)
with tempfile.TemporaryDirectory(prefix="pilot-") as directory, ExitStack() as stack:
    tmp = Path(directory)
    for role in roles:
        (tmp / role).mkdir(mode=0o700)
    markers = [check_developer(role) for role in ("alex", "riley")]
    run("project", [*python, "-m", "unittest", "discover", "-s", script + "sample"])
    print("PASS isolated developer homes, signed-out Codex CLI, status-only hooks and separate project", flush=True)
    run("service", ["bun", script + "pilot.ts", "init", "state", "Alex", "Flight club", "code"])
    (tmp / "service/code").rename(tmp / "browser/code")
    server, url = serve()
    port = int(url.rsplit(":", 1)[1])
    forward = launch("forward", ["systemd-socket-activate", "--listen=/private/input", "--inetd", "--accept",
                                 "/usr/bin/env", "-i", "/tools/bun", script + "forward.ts", url])
    wait_for(tmp / "forward/input")
    browser_proc = launch("browser", ["node", script + "pilot-browser.mjs", url, "/private/code", "/private"],
                          stdin=sp.PIPE)
    while True:
        message = json.loads(browser_proc.stdout.readline())
        if "people" in message:
            for role, user in message["people"].items():
                run("service", ["bun", script + "pilot.ts", "bind", "state", user, "binding"])
                (tmp / "service/binding").rename(tmp / role / "binding")
            run("service", ["bun", script + "pilot.ts", "device", "state", message["people"]["alex"], "tablet"])
            (tmp / "service/tablet").rename(tmp / "browser/tablet")
        elif "role" in message:
            role = message["role"]
            root = "/private/blimp-dev"
            dev = tmp / role / "blimp-dev"
            task = launch(role, [*python, script + "pilot-fixture.py", root])
            assert task.stdout.readline() == b"ready\n"
            markers.append((dev / "daemon/token").read_text().strip())
            session = dev / "zmx/flight"
            inode = session.stat().st_ino
            selector = launch(role, [*python, script + "pair.py", root, "/private/binding", port, "flight",
                                     "/relay/input", "--fixture"], stdin=sp.PIPE, stderr=sp.PIPE)
            selector.stdout.close()
            selector.stdin.write((message["code"] + "\n").encode())
            selector.stdin.close()
            line = selector.stderr.readline()
            if b"selector ready" not in line:
                raise RuntimeError("selector failed: " + line.decode()[:120])
        elif "restart" in message:
            assert session.stat().st_ino == inode
            stop(server)
            server, restarted = serve(port)
            assert restarted == url
        elif "done" in message:
            break
        else:
            raise RuntimeError("unexpected browser response")
        browser_proc.stdin.write(b"ok\n")
        browser_proc.stdin.flush()
    assert browser_proc.wait(10) == 0
    assert session.stat().st_ino == inode
    for file in (tmp / "service/state").iterdir():
        data = file.read_bytes()
        assert all(secret.encode() not in data for secret in markers)
    for shot in (tmp / "browser").glob("*.png"):
        shutil.copyfile(shot, output / shot.name)
    print("PASS both developers, private selection, guest Watch, stop, restart, removal and sign-out.", output)
