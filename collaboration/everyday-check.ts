import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { Store } from "./store";
import { serveCollaboration } from "./server";
import { machine } from "./project-machine";

const root = mkdtempSync("/tmp/p11-");
const store = new Store(root + "/team");
const max = store.bootstrap("Max", "Team");
const owner = store.authenticate(max.token);
const workspace = max.workspace.id;
const service = serveCollaboration(store, 0, true, () => async () => { throw Error("Unexpected shared turn"); },
  { dir: "collaboration/desktop/dist", async codex() { return { state: "unavailable" }; } });
async function check(reference?: string) {
  const daemon = machine(root + (reference ? "/ref" : "/dev"), service.port!, workspace, max.user.id);
  try {
    const host = await daemon.open();
    writeFileSync(host.home + "/1", "");
    writeFileSync(host.home + "/provider", "solo");
    for (const name of ["alpha", "beta"]) {
      mkdirSync(host.home + "/" + name);
      writeFileSync(host.home + "/" + name + "/fixture", name);
    }
    const fixture = { reference, host, workspace, url: service.url.origin, owner: max.user.id, code: store.enroll(max.user.id) };
    const child = Bun.spawn(["node", "collaboration/everyday-browser.mjs"], {
      env: { ...process.env, FIXTURE: JSON.stringify(fixture) }, stdout: "inherit", stderr: "inherit",
    });
    assert.equal(await child.exited, 0);
  } finally {
    await daemon.close();
  }
}
try {
  if (process.env.REFERENCE) await check(process.env.REFERENCE);
  await check();
  const late = store.redeem(store.invite(owner, workspace).secret, "Later");
  const guest = store.authenticate(late.token);
  assert.doesNotMatch(JSON.stringify(store.channels(guest, workspace)), /alpha|beta|fixture|solo|Result/);
  assert.deepEqual(store.threads(guest, workspace, "GET", undefined, false, {}, () => {}).threads, []);
} finally {
  await service.stop(true);
  store.close();
  rmSync(root, { recursive: true, force: true });
}
