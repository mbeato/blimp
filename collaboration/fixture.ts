// Standalone sample publisher. Never execute workspace files or parse a test transcript.
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [origin, profile] = process.argv.slice(2);
const url = new URL(origin);
if (url.origin !== origin || url.protocol !== "http:" || url.hostname !== "127.0.0.1")
  throw new Error("use a loopback HTTP origin");
url.protocol = "ws:";
url.pathname = "/publisher";
const { token } = JSON.parse(readFileSync(profile, "utf8"));
const project = mkdtempSync(join(tmpdir(), "blimp-flight-"));
for (const file of ["flight.py", "test_flight.py"])
  copyFileSync(join(import.meta.dir, "sample", file), join(project, file));

const ws = new WebSocket(url, { headers: { Authorization: "Bearer " + token } });
let live: string | undefined;
let grant: { id: string; expires: number; claim?: string } | undefined;
let running = false;
async function run(requested = false) {
  if (grant && Date.now() >= grant.expires) grant = undefined;
  if (running || (!requested && grant?.claim) || (requested && !grant)) return;
  running = true;
  const shareId = live;
  function emit(result: string) {
    if (shareId && live === shareId && ws.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify({ shareId, result }));
  }
  try {
    emit(requested ? "rerunning" : "running");
    const task = Bun.spawn(["python3", "-I", "-m", "unittest", "discover"], {
      cwd: project, env: { HOME: project, PATH: "/usr/bin:/bin:/usr/local/bin" },
      stdin: "ignore", stdout: "ignore", stderr: "ignore",
    });
    emit(await task.exited === 0 ? "passed" : "failed");
  } finally { running = false; }
}
ws.onmessage = e => {
  const frame = JSON.parse(String(e.data));
  if (frame.sessionId) {
    console.log("Sample publisher ready");
    run();
  } else if (frame.start) {
    grant = undefined;
    live = frame.shareId;
    run();
  } else if (frame.stopped && frame.stopped === live) {
    live = grant = undefined;
  } else if (frame.cancel && frame.cancel === grant?.id) {
    grant = undefined;
  } else if (live && frame.shareId === live) {
    if (frame.grant) {
      grant = { id: frame.grant, expires: frame.expires };
    } else if (grant && grant.id === frame.grantId && Date.now() < grant.expires) {
      if (frame.offer && !running) {
        grant.claim = frame.offer;
        ws.send(JSON.stringify({ shareId: live, claim: frame.offer }));
      } else if (frame.execute && frame.execute === grant.claim) {
        delete grant.claim;
        run(true);
      }
    }
  }
};
const timer = setInterval(() => run(), 4000);
function stop() {
  clearInterval(timer);
  ws.close();
  rmSync(project, { recursive: true, force: true });
}
ws.onclose = stop;
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
