#!/usr/bin/python3
"""Disposable interactive Codex. No network or credentials."""
import datetime, json, os, pathlib, sqlite3, sys, time, tty, uuid

home = pathlib.Path.home()
if sys.argv[1:] == ["login", "status"]:
    sys.exit(0 if (home / ".codex/auth.json").exists() else 1)
sid = str(uuid.uuid4())
log = home / (sid + ".jsonl")
db = sqlite3.connect(pathlib.Path(os.environ.get("CODEX_HOME", home / ".codex")) / "state_5.sqlite")
db.execute("create table if not exists threads(id text primary key, cwd text, rollout_path text, created_at integer)")
db.execute("insert into threads values (?,?,?,?)", (sid, os.getcwd(), str(log), int(time.time())))
db.commit()
tty.setraw(0)

def emit(kind, **payload):
    with log.open("a") as f:
        print(json.dumps(dict(timestamp=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                              type=kind, payload=payload)), file=f)

def answer(text):
    emit("response_item", type="message", role="assistant", id=str(uuid.uuid4()), content=[dict(type="output_text", text=text)])

def turn(text):
    with (home / "calls").open("a") as f:
        print(json.dumps(text), file=f)
    index = len((home / "calls").read_text().splitlines())
    emit("event_msg", type="task_started", turn_id=str(uuid.uuid4()))
    emit("event_msg", type="item_completed", item=dict(type="UserMessage", id=str(uuid.uuid4()), content=text))
    emit("response_item", type="message", role="user", content=text)
    emit("response_item", type="function_call", name="shell", arguments="raw-private-data")
    if index == 1 and (home / "review").exists():
        print("\r\n".join(["  Hooks need review", "  3 hooks are new or changed.",
              "  Hooks can run outside the sandbox after you trust them.", "", "› 1. Review hooks",
              "  2. Trust all and continue", "  3. Continue without trusting (hooks won't run)",
              "", "  enter confirm · esc skip"]), flush=True)
    while not (home / str(index)).exists():
        time.sleep(.05)
    if (home / "review").exists():
        print("\033[2J\033[H", flush=True)
    label = str(index)
    if index == 1 and (home / "provider").exists():
        label = (home / "provider").read_text()
        fixture = pathlib.Path("fixture")
        fixture.write_text(fixture.read_text() + " by " + label)
    answer("Progress " + label)
    time.sleep(1)
    answer("Result " + label)
    emit("event_msg", type="task_complete", duration_ms=1000)
    emit("event_msg", type="task_started")
    emit("event_msg", type="item_completed", item=dict(type="UserMessage", content="plan the rollout"))
    answer("private terminal result")
    emit("event_msg", type="task_complete")

answer("Private history")
turn(sys.argv[-1])
while True:
    data = b""
    while not data.endswith(b"\r"):
        part = os.read(0, 4096)
        if not part:
            sys.exit()
        data += part
    turn(data.decode().replace("\033[200~", "").replace("\033[201~", "").strip())
