import { openUsage } from "../src/usage/db";
import { adviceFixture } from "./advice-fixture";
// Two ordinary private connections. The Tauri bridge is replaced only in Chromium.
import { strict as assert } from "node:assert";
import { mkdirSync, readdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { machine } from "./project-machine";

const root = mkdtempSync("/tmp/run-on-");
const machines = ["claude1", "Urby"].map(name => machine(root + "/" + name, undefined, undefined, undefined, "collaboration/spec-daemon.ts"));
try {
  const hosts = await Promise.all(machines.map(m => m.open()));
  // The owner's execution credential on a linked machine cannot start or inspect private workflows.
  const linked = machine(root + "/linked", hosts[1].port, "workspace", "owner");
  try {
    const { port, token } = await linked.open();
    const url = "http://127.0.0.1:" + port + "/specs/" + crypto.randomUUID();
    for (const [method, path] of [["GET",""], ["GET","/choices"], ["GET","/build"], ["POST",""], ["POST","/stop"]]) {
      const res = await fetch(url + path, { method, headers: { Authorization: "Bearer " + token } });
      assert.equal(res.status, 403);
      await res.text();
    }
  } finally { await linked.close(); }
  for (const [i, h] of hosts.entries()) {
    adviceFixture(h.home, i === 0);
    if (!i) {
      const file = h.home + "/daemon/model-routing.json";
      const policy = JSON.parse(readFileSync(file, "utf8"));
      const writer = { kind: "claude", model: "claude-sonnet-5-6" };
      policy.routes.plan.primary = writer;
      policy.routes.review.primary = writer;
      writeFileSync(file, JSON.stringify(policy));
      const db = openUsage(h.home + "/daemon/usage")!;
      db.run("insert into rows values (?, 'fixture', ?, '', 0, '', 1, 10, 5, 0, 0, 0)", [Math.floor(Date.now()/3600000), writer.model]);
      db.close();
      const cwd = h.home + "/work";
      const git = (...args: string[]) => {
        const p = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture",
          "-c", "user.email=test@example.invalid", ...args], { cwd,
          env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
        assert.equal(p.exitCode, 0, p.stderr.toString());
      };
      mkdirSync(cwd + "/src");
      writeFileSync(cwd + "/src/total.ts", "export const total = (a, b) => a - b;\n");
      writeFileSync(cwd + "/src/other.ts", "private file");
      git("init", "--quiet", "--template=");
      git("add", "src");
      git("commit", "-qm", "Fixture");
      writeFileSync(cwd + "/src/total.ts", "unfinished local edits");
    }
    writeFileSync(h.home + "/work/fixture", "before");
    writeFileSync(h.home + "/provider", String(i));
    writeFileSync(h.home + "/1", "");
    writeFileSync(h.home + "/2", "");
  }
  const child = Bun.spawn(["node", "collaboration/run-on-browser.mjs"], {
    env: { ...process.env, FIXTURE: JSON.stringify(hosts) }, stdout: "inherit", stderr: "inherit",
  });
  assert.equal(await child.exited, 0);
  for (const [i, h] of hosts.entries()) {
    assert.equal(readFileSync(h.home + "/work/fixture", "utf8"), "before by " + i);
    assert.deepEqual(readFileSync(h.home + "/calls", "utf8").trim().split("\n").map(line => JSON.parse(line)), i ? ["private 1"] : ["private 0", "Plan the release for Tuesday"]);
  }
  // Kill a real daemon after the reviewer sees the draft. Reconnect with the
  // same identity and resubmit the same confirmation after the socket returns.
  const host = hosts[0];
  const parent = readdirSync(host.home + "/daemon").find(f => f.startsWith("spec-"))!.slice(5, -5);
  const url = "http://127.0.0.1:" + host.port + "/specs/" + parent;
  const headers = {Authorization:"Bearer " + host.token};
  const [choice] = await (await fetch(url + "/choices", {headers})).json();
  const id = crypto.randomUUID();
  const body = JSON.stringify({id, pair:choice.id, brief:"Restart check"});
  const saved = () => JSON.parse(readFileSync(host.home + "/daemon/spec-" + parent + ".json", "utf8"))[0];
  const start = async () => {
    const res = await fetch(url, {headers, method:"POST", body, keepalive:false});
    assert.equal(res.status, 200);
    const [current] = await res.json();
    assert.equal(current.id, id);
    return current;
  };
  const count = () => readFileSync(host.home + "/spec-calls", "utf8").trim().split("\n").length;
  const expected = count() + 2;
  assert.equal((await start()).state, "running");
  for (let i = 0; i < 160 && count() < expected; i++) await Bun.sleep(50);
  assert.equal(count(), expected);
  await machines[0].stop();
  assert.equal(await fetch(url, { headers, keepalive:false, signal:AbortSignal.timeout(1500) }).catch(() => null), null);
  assert.equal(saved().id, id);
  assert.equal(saved().state, "running");
  assert.equal(saved().results.length, 1);
  machines[0].restart();
  for (let i = 0; i < 100; i++) {
    const response = await fetch(url, {headers, keepalive:false}).catch(() => null);
    if (response?.ok) {
      const [restored] = await response.json();
      assert.equal(restored.id, id);
      assert.equal(restored.state, "paused");
      break;
    }
    await Bun.sleep(50);
  }
  assert.equal(saved().state, "paused");
  const run = await start();
  assert.equal(run.state, "paused");
  assert.equal(run.results[0].decision, "draft");
  assert.equal(count(), expected);
  console.log("Restart preserved the draft without repeating the review.");
  console.log("Both launches and the pinned reply ran exactly once in the intended private folder.");
} finally {
  for (const m of machines) await m.close();
  rmSync(root, { recursive: true, force: true });
}
