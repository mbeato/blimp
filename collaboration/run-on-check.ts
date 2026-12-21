import { adviceFixture } from "./advice-fixture";
// Two ordinary private connections. The Tauri bridge is replaced only in Chromium.
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { machine } from "./project-machine";

const root = mkdtempSync("/tmp/run-on-");
const machines = ["claude1", "Urby"].map(name => machine(root + "/" + name));
try {
  const hosts = await Promise.all(machines.map(m => m.open()));
  for (const [i, h] of hosts.entries()) {
    adviceFixture(h.home, i === 0);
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
    assert.deepEqual(readFileSync(h.home + "/calls", "utf8").trim().split("\n").map(line => JSON.parse(line)), i ? ["private 1"] : ["private 0", "stay here"]);
  }
  console.log("Both launches and the pinned reply ran exactly once in the intended private folder.");
} finally {
  for (const m of machines) await m.close();
  rmSync(root, { recursive: true, force: true });
}
