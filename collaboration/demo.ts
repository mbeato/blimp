// Each request and subscription is a separate CLI process, with separate owner/guest profile files.
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "blimp-collaboration-demo-"));
const cli = join(import.meta.dir, "main.ts");
const children: ReturnType<typeof Bun.spawn>[] = [];
const launch = (args: string[], input = "") => {
  const child = Bun.spawn([process.execPath, cli, ...args], {
    stdin: new Blob([input]), stdout: "pipe", stderr: "pipe",
  });
  children.push(child);
  return child;
};
async function command(args: string[], input = "", expected = 0) {
  const child = launch(args, input);
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  assert.equal(code, expected, "CLI exit status");
  return out.trim();
}
async function until(f: () => unknown) {
  const deadline = Date.now() + 5000;
  while (!f()) {
    if (Date.now() > deadline) throw new Error("demo timed out");
    await Bun.sleep(10);
  }
}
function watch(base: string, profile: string, workspace: string) {
  const child = launch(["watch", base, profile, workspace]);
  const state = { child, messages: [] as any[] };
  void (async () => {
    let text = "";
    for await (const chunk of child.stdout) {
      text += new TextDecoder().decode(chunk);
      let at: number;
      while ((at = text.indexOf("\n")) >= 0) {
        state.messages.push(JSON.parse(text.slice(0, at)));
        text = text.slice(at + 1);
      }
    }
  })();
  return state;
}
try {
  const args = process.argv.slice(2);
  assert.ok(args.length === 0 || args.length === 2, "usage: bun collaboration/demo.ts [url owner-profile]");
  let base = args[0];
  let owner = args[1] ?? join(root, "owner.json");
  if (!base) {
    await command(["init", join(root, "state"), "Demo owner", "A", owner]);
    const server = launch(["serve", join(root, "state"), "0"]);
    const reader = server.stdout.getReader();
    const first = await reader.read();
    base = JSON.parse(new TextDecoder().decode(first.value)).url;
    reader.releaseLock();
  }
  const req = async (profile: string, method: string, path: string, body?: object) =>
    JSON.parse(await command(["request", base, profile, method, path], body ? JSON.stringify(body) : ""));
  const me = await req(owner, "GET", "/me");
  const workspace = me.workspaces[0].id;
  const b = await req(owner, "POST", "/workspaces", { name: "Private B" });
  const ownerWatch = watch(base, owner, workspace);
  await until(() => ownerWatch.messages.some((m) => m.type === "ready"));
  const invitation = await req(owner, "POST", `/workspaces/${workspace}/invites`, {});
  const guest = join(root, "guest.json");
  await command(["join", base, guest, "Demo guest"], JSON.stringify(invitation));
  const guestMe = await req(guest, "GET", "/me");
  assert.deepEqual(guestMe.workspaces.map((w: any) => w.id), [workspace]);
  assert.equal(guestMe.user.name, "Demo guest");
  await until(() => ownerWatch.messages.some((m) => m.action === "joined"));
  await command(["request", base, guest, "GET", `/workspaces/${b.id}`], "", 1);
  const guestWatch = watch(base, guest, workspace);
  await until(() => guestWatch.messages.some((m) => m.type === "ready"));
  const deniedWatch = watch(base, guest, b.id);
  await until(() => deniedWatch.messages.some((m) => m.type === "closed"));
  assert.ok(!deniedWatch.messages.some((m) => m.type === "ready" || m.type === "membership"));
  const start = Date.now();
  await req(owner, "DELETE", `/workspaces/${workspace}/members/${guestMe.user.id}`);
  await until(() => guestWatch.messages.some((m) => m.type === "closed"));
  const elapsed = Date.now() - start;
  assert.equal(guestWatch.messages.find((m) => m.type === "closed").code, 4001);
  await command(["request", base, guest, "GET", `/workspaces/${workspace}`], "", 1);
  const reconnect = watch(base, guest, workspace);
  await until(() => reconnect.messages.some((m) => m.type === "closed"));
  assert.ok(!reconnect.messages.some((m) => m.type === "ready"));
  await until(() => ownerWatch.messages.some((m) => m.action === "removed"));
  assert.ok(!ownerWatch.messages.some((m) => m.type === "closed"));
  assert.equal((await req(owner, "GET", `/workspaces/${workspace}`)).id, workspace);
  assert.deepEqual((await req(guest, "GET", "/me")).workspaces, []);
  assert.ok(readFileSync(guest).length > 0);
  console.log(`PASS: independent owner and guest clients; A-only access; B denied; live revocation ${elapsed} ms; reconnect denied; owner still connected.`);
} finally {
  for (const child of children) if (child.exitCode === null) child.kill();
  await Promise.all(children.map((child) => child.exited));
  rmSync(root, { recursive: true, force: true });
}
