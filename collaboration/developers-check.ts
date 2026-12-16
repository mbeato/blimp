// Real private daemons and zmx. The only executables named codex are disposable fixtures.
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { serveCollaboration } from "./server";
import { Store } from "./store";
import { machine } from "./project-machine";

const root = mkdtempSync("/tmp/p10-");
const store = new Store(root + "/team");
const max = store.bootstrap("Max", "Team");
const owner = store.authenticate(max.token);
const workspace = max.workspace.id;
const other = store.createWorkspace(owner, "Other");
const alex = store.redeem(store.invite(owner, other.id).secret, "Alex");
const viewer = store.redeem(store.invite(owner, workspace).secret, "Alex");
const calls: string[] = [];
const service = serveCollaboration(store, 0, true, (space, user) => async input => {
  calls.push(user);
  assert.equal(space, workspace);
  assert.equal(user, alex.user.id);
  assert.ok(input.includes("Result red") && input.includes("just a comment"));
  assert.doesNotMatch(input, /Private history|private terminal|raw-private-data|blimp-turn|fixture-secret/);
  return "Alex shared reply";
}, { dir: "collaboration/desktop/dist", async codex() { return { state: "unavailable" }; } });
const machines = [max, alex].map((u,i) => machine(root + "/" + i, service.port!, workspace, u.user.id));
try {
  const hosts = await Promise.all(machines.map(async (m,i) => {
    const host = await m.open();
    const name = i ? "blue" : "red";
    writeFileSync(host.home + "/work/fixture", name);
    writeFileSync(host.home + "/provider", name);
    writeFileSync(host.home + "/review", "");
    writeFileSync(host.home + "/work/fixture-secret-" + name, "private");
    return host;
  }));
  const channel = store.channels(owner, other.id).channels[0].id;
  const {ticket} = store.threads(owner, other.id, "POST", undefined, false, {
    channel, model: "astra", prompt: "wrong workspace", requestId: crypto.randomUUID(),
  }, () => {}) as {ticket: string};
  for (const h of hosts) {
    const res = await fetch("http://127.0.0.1:" + h.port + "/projects", {
      method: "POST", headers: { Authorization: "Bearer " + h.token },
      body: JSON.stringify({ dir: h.home + "/work", kind: "codex", prompt: "wrong workspace", ticket }),
    });
    assert.equal(res.status, 409, "A different workspace cannot launch on this machine");
    assert.ok(!existsSync(h.home + "/calls"));
  }
  const accounts = [max, alex, viewer, store.redeem(store.invite(owner, workspace).secret, "Observer")];
  const fixture = { hosts, workspace, url: service.url.origin, users: accounts.map(a => a.user),
    codes: accounts.map(a => store.enroll(a.user.id)), invite: store.invite(owner, workspace).secret };
  const child = Bun.spawn(["node", "collaboration/developers-browser.mjs"], {
    env: { ...process.env, FIXTURE: JSON.stringify(fixture) }, stdout: "inherit", stderr: "inherit",
  });
  while (child.exitCode === null && !existsSync(hosts[1].home + "/disconnect")) await Bun.sleep(100);
  await machines[1].stop();
  assert.equal(await child.exited, 0);
  assert.deepEqual(calls, [alex.user.id]);
  for (const [i,h] of hosts.entries()) {
    assert.equal(readFileSync(h.home + "/work/fixture","utf8"), i ? "blue by blue" : "red by red");
    assert.equal(readFileSync(h.home + "/calls","utf8").trim().split("\n").length, i ? 1 : 2);
  }
  console.log("Only the intended providers ran and edited their own fixtures. Alex offline, Max continued.");
} finally {
  for (const m of machines) await m.close();
  await service.stop(true);
  store.close();
  rmSync(root, { recursive: true, force: true });
}
