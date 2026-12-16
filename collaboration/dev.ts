// Disposable local browser demo. The owner profile stays outside the served assets.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store";
import { serveCollaboration } from "./server";

const dir = mkdtempSync(join(tmpdir(), "blimp-chat-"));
const profile = join(dir, "owner.json");
const db = new Store(dir);
const owner = db.bootstrap("Alex", "Flight club");
db.createWorkspace(db.authenticate(owner.token), "Private hangar");
writeFileSync(profile, JSON.stringify(owner), { mode: 0o600 });
const server = serveCollaboration(db, 0);
const fixture = Bun.spawn([process.execPath, join(import.meta.dir, "fixture.ts"), server.url.origin, profile], {
  env: { HOME: dir, PATH: process.env.PATH }, stdout: "inherit", stderr: "inherit",
});
console.log(`Open ${server.url.origin} in two fresh tabs.
In the first, open this profile (on Mac, press ⇧⌘G in the file picker):
${profile}
Invite a friend, then join with the code in the second tab.
Ctrl-C stops the server and deletes the demo.`);
async function stop(code = 0) {
  fixture.kill();
  await fixture.exited;
  await server.stop(true);
  db.close();
  rmSync(dir, { recursive: true, force: true });
  process.exit(code);
}
process.once("SIGINT", () => stop());
process.once("SIGTERM", () => stop());

if (process.argv[2] === "--check") {
  const output = process.argv[3] || mkdtempSync(join(tmpdir(), "blimp-captures-"));
  console.log("Captures:", output);
  const check = Bun.spawn(["node", join(import.meta.dir, "browser-demo.mjs"), server.url.origin, profile, output],
    { stdout: "inherit", stderr: "inherit" });
  await stop(await check.exited);
}
