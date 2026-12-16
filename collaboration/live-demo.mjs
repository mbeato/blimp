// Local supervisor only. The service and task have separate homes and clean environments.
import { strict as assert } from "node:assert";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [name, check, output] = process.argv.slice(2);
assert(["flight", "weather"].includes(name), "Choose flight or weather");
const bun = execFileSync("bun", ["-e", "process.stdout.write(process.execPath)"], { encoding: "utf8" });
const dir = mkdtempSync("/tmp/blive-");
const root = join(dir, "development");
const state = join(dir, "service");
const profile = join(dir, "owner.json");
const service = join(import.meta.dirname, "main.ts");
const env = { HOME: dir, PATH: process.env.PATH };
const children = new Set();
let logs = "";
async function launch(command, args, pattern, pairing) {
  const child = spawn(command, args, { env, cwd: dir, stdio: [pairing ? "pipe" : "ignore", "pipe", "pipe"] });
  children.add(child);
  child.once("exit", () => children.delete(child));
  if (pairing) child.stdin.end(pairing);
  else child.stdout.on("data", chunk => logs += chunk);
  child.stderr.on("data", chunk => logs += chunk);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(command + " readiness timed out")), 20000);
    child.once("exit", () => { clearTimeout(timer); reject(new Error(command + " stopped before ready")); });
    child.once("error", reject);
    (pairing ? child.stderr : child.stdout).on("data", chunk => {
      const match = pattern.exec(String(chunk));
      if (match) { clearTimeout(timer); resolve({ child, line: match[0] }); }
    });
  });
}
async function stop(child) {
  if (!children.has(child)) return;
  const exit = once(child, "exit");
  child.kill();
  await exit;
}
async function cleanup() {
  await Promise.all([...children].map(stop));
  rmSync(dir, { recursive: true, force: true });
}
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, async () => { await cleanup(); process.exit(); });

try {
  mkdirSync(state);
  execFileSync("bun", [service, "init", state, "Alex", "Flight club", profile], { env, cwd: dir });
  const serve = port => launch("bun", [service, "serve", state, String(port)], /http:\/\/127\.0\.0\.1:\d+/);
  let server = await serve(0);
  const url = server.line;
  execFileSync("bun", [service, "request", url, profile, "POST", "/workspaces"],
    { env, cwd: dir, input: JSON.stringify({ name: "Private hangar" }) });
  await launch("python3", ["-I", join(import.meta.dirname, "development.py"), root, "bun",
    resolve(import.meta.dirname, "../src/main.ts")], /Development ready/);
  async function publish() {
    const pairing = execFileSync("bun", [service, "request", url, profile, "POST", "/sources"],
      { env, cwd: dir, input: JSON.stringify({ kind: "fixture" }) });
    const { child: selector } = await launch("bun", [join(import.meta.dirname, "live.ts"), url, root, name],
      /Development selector ready/, pairing);
    const child = spawn(bun, [join(import.meta.dirname, "forward.ts"), url],
      { env: {}, cwd: "/", stdio: [selector.stdout, "ignore", "pipe"] });
    await once(child, "spawn");
    children.add(child);
    child.stderr.on("data", chunk => logs += chunk);
    child.once("exit", () => {
      children.delete(child);
      if (children.has(selector)) selector.kill();
    });
    return { child, selector };
  }
  let publisher = await publish();
  console.log(`Selected ${name} locally. Open ${url} in two fresh profiles. Alex opens ${profile} and invites Riley.`);
  if (check !== "--check") {
    console.log("Share session in #general. Ctrl-C removes this demo.");
    await once(server.child, "exit");
  } else {
    const { verify } = await import("./live-browser.mjs");
    const captures = output || mkdtempSync("/tmp/live-captures-");
    const marker = readFileSync(join(root, "marker"), "utf8");
    const session = join(root, "zmx", name);
    const original = statSync(session).ino;
    const task = join(root, "daemon/status", name + ".json");
    const secrets = [marker, JSON.parse(readFileSync(profile)).token, readFileSync(join(root, "daemon/token"), "utf8").trim()];
    await verify(url, profile, captures, {
      secrets,
      async running() {
        const before = statSync(task).mtimeMs;
        await sleep(1900);
        assert.equal(statSync(session).ino, original);
        assert(statSync(task).mtimeMs > before);
      },
      async loss() {
        await stop(publisher.child);
        await stop(publisher.selector);
        publisher = await publish();
      },
      async restart() {
        await stop(server.child);
        server = await serve(new URL(url).port);
        publisher = await publish();
      },
      async replace() {
        const run = args => execFileSync("zmx", args, { cwd: root, stdio: "ignore", timeout: 5000,
          env: { ...env, HOME: root, ZMX_DIR: join(root, "zmx") } });
        run(["kill", name]);
        for (let i = 0; i < 100 && statSync(session, { throwIfNoEntry: false }); i++) await sleep(25);
        run(["attach", name, "cat"]);
        for (let i = 0; i < 100 && children.has(publisher.child); i++) await sleep(25);
        assert(!children.has(publisher.child));
        publisher = await publish();
      },
    });
    for (const secret of secrets) {
      for (const file of readdirSync(state)) assert(!readFileSync(join(state, file)).includes(secret));
      assert(!logs.includes(secret));
    }
    console.log("PASS private marker absent from logs and stored history. Captures:", captures);
  }
} finally { await cleanup(); }
