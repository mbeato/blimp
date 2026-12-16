// Built desktop renderer and browser, real private daemon and zmx. No personal environment.
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { machine } from "./project-machine";
import { Store } from "./store";
import { serveCollaboration } from "./server";

const dir = mkdtempSync("/tmp/p9-");
const store = new Store(dir + "/team");
const max = store.bootstrap("Max", "Blimp");
const workspace = max.workspace.id;
const guest = store.redeem(store.invite(store.authenticate(max.token), workspace).secret, "Alex");
const calls: string[] = [];
const service = serveCollaboration(store, 0, true, (_, id) => async input => {
  assert.equal(id, guest.user.id);
  assert.ok(input.includes("Result 1") && !input.includes("private terminal"));
  calls.push(id);
  return "Alex simulated response";
}, { dir: "collaboration/desktop/dist", async codex() { return { state: "ready" }; } });
// Lose an acknowledgement after commit, then allow the exact event to replay.
let attempts = 0;
const delivery = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const body = await req.text();
  const result = await fetch(new URL("/project-events", service.url), { method:"POST", headers: req.headers, body });
  if (JSON.parse(body).text === "Progress 2" && ++attempts === 1) return new Response("", { status: 503 });
  return result;
} });
const daemon = machine(dir, delivery.port!, workspace, max.user.id);
try {
  const host = await daemon.open();
  const home = host.home;
  const fixture = { ...host, url: service.url.origin, workspace, max, guest, codes: [max, guest].map(u => store.enroll(u.user.id)) };
  const child = Bun.spawn(["node", "collaboration/project-browser.mjs"], { env: { ...process.env, FIXTURE: JSON.stringify(fixture) },
    stdout: "inherit", stderr: "inherit" });
  let stopped = false;
  while (child.exitCode === null) {
    if (!stopped && existsSync(home + "/stop")) {
      await daemon.stop();
      stopped = true;
    } else if (stopped && existsSync(home + "/resume")) {
      daemon.restart();
      break;
    }
    await Bun.sleep(100);
  }
  process.exitCode = await child.exited;
  if (!process.exitCode) {
    assert.equal(attempts, 2);
    assert.deepEqual(calls, [guest.user.id]);
  }
} finally {
  await daemon.close();
  await delivery.stop(true);
  await service.stop(true);
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
