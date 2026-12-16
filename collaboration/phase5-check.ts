// Built React app, real collaboration server, simulated private daemon. Never run a provider.
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Store } from "./store";
import { serveCollaboration } from "./server";
const dir = mkdtempSync(tmpdir() + "/blimp-profiles-");
const store = new Store(dir);
const max = store.bootstrap("Max", "Blimp");
const user = store.authenticate(max.token);
const workspace = max.workspace.id;
const guest = (name: string) => store.redeem(store.invite(user, workspace).secret, name);
const a = guest("Alex"), b = guest("Steph"), c = guest("Alex");
const calls: string[] = [];
const browserGuest = process.argv.includes("--browser");
let signedIn = false, logins = 0;
const service = serveCollaboration(store, 0, true, (space, person) => {
  if (space !== workspace || ![max.user.id, a.user.id].includes(person)) return;
  return async input => {
    const { question } = JSON.parse(input.split("\n")[1]);
    const guest = person === a.user.id;
    if (browserGuest && guest && !signedIn) throw new Error("No login");
    if (guest !== question.startsWith("Alex asks") ||
        /Private history|raw-private-data|Private roadmap|Plan the rollout/.test(input)) return "Wrong context";
    if (question === "Check the test results" && !input.includes("All three checks passed")) return "Missing discussion";
    calls.push(guest ? "guest" : "owner");
    await Bun.sleep(guest ? 100 : 5);
    return guest ? "All three checks passed." : "Simulated reply — the tests pass.";
  };
}, browserGuest ? {
  dir: "collaboration/desktop/dist",
  async codex(space, person, start) {
    if (space !== workspace || person !== a.user.id) return { state: "unavailable" };
    if (start) {
      logins++;
      setTimeout(() => { signedIn = true; }, 600);
      return { state: "login", code: "TEST-1234", url: "https://auth.openai.com/codex/device" };
    }
    return { state: signedIn ? "ready" : "login" };
  },
} : undefined);
if (browserGuest) {
  const res = await fetch(new URL("/app", service.url));
  assert.equal(res.status, 200);
  assert.match(await res.text(), /id="root"/);
  assert.equal((await fetch(new URL("/assets/..%2fpilot.ts", service.url))).status, 404);
  assert.equal((await fetch(new URL("/workspaces/" + workspace + "/codex", service.url))).status, 401);
}
const env = { ...process.env, FIXTURE: JSON.stringify({ url: service.url.origin, browserGuest, workspace, max, a, b, c,
  rejoin: store.invite(user, workspace).secret, switchInvite: store.invite(user, workspace).secret, codes: [max, a, b, c].map(u => store.enroll(u.user.id)) }) };
try {
  const child = Bun.spawn(["node", "collaboration/phase5-browser.mjs"], { env, stdout: "inherit", stderr: "inherit" });
  process.exitCode = await child.exited;
  if (!process.exitCode) assert.equal(logins, Number(browserGuest));
  if (!process.exitCode) assert.deepEqual(calls.slice(0, 2), ["guest", "owner"]);
  if (!process.exitCode) assert.deepEqual(calls.sort(), ["guest", "guest", "owner", "owner"]);
} finally {
  await service.stop(true);
  store.close();
  rmSync(dir, { recursive: true });
}
