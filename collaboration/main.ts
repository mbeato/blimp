import { instanceConfig } from "./hosted";
import { chmodSync, closeSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Store } from "./store";
import { serveCollaboration } from "./server";

const usage = `usage:
  bun collaboration/main.ts init <state-dir> <owner-name> <workspace-name> <new-profile-file>
  bun collaboration/main.ts host <state-dir> <127.0.0.1:port> <app-dir> <name> <https-origin>
  bun collaboration/main.ts serve <state-dir> <port>
  bun collaboration/main.ts join <url> <new-profile-file> <name>  (invite JSON on stdin)
  bun collaboration/main.ts request <url> <profile-file> <METHOD> <path>  (POST JSON on stdin)
  bun collaboration/main.ts watch <url> <profile-file> <workspace-id>`;

function reserve(file: string) {
  const fd = openSync(file, "wx", 0o600);
  closeSync(fd);
}
function save(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value) + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
}
function token(file: string) { return JSON.parse(readFileSync(file, "utf8")).token as string; }
function address(base: string, path: string) {
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/")
    throw new Error("use a server origin without credentials or a path");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
    throw new Error("HTTP is allowed only on loopback; use HTTPS otherwise");
  if (!path.startsWith("/") || path.startsWith("//")) throw new Error("use an absolute API path");
  const target = new URL(path, url);
  if (target.origin !== url.origin) throw new Error("API path must stay on this server");
  return target;
}
async function call(base: string, path: string, method: string, credential?: string, body?: string) {
  const response = await fetch(address(base, path), {
    method, redirect: "error",
    headers: { "Content-Type": "application/json", ...(credential ? { Authorization: `Bearer ${credential}` } : {}) },
    ...(body === undefined ? {} : { body }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`request failed (${response.status})`);
  return data;
}

export async function main(args: string[]) {
  const [command, ...a] = args;
  if (command === "init" && a.length === 4) {
    const [dir, name, workspace, profile] = a;
    reserve(profile);
    let db: Store | undefined;
    try {
      db = new Store(dir);
      save(profile, db.bootstrap(name, workspace));
      console.log("Owner initialized; credential saved in the private profile file.");
    } catch (error) {
      rmSync(profile, { force: true });
      throw error;
    } finally { db?.close(); }
    return;
  }
  if ((command === "serve" && a.length === 2) || (command === "host" && a.length === 5)) {
    const hosted = command === "host";
    const port = Number(hosted ? a[1].match(/^127\.0\.0\.1:(\d+)$/)?.[1] : a[1]);
    const browser = hosted ? { dir: a[2], instance: instanceConfig(a[3], a[4]) } : undefined;
    if (browser && !(await Bun.file(browser.dir + "/index.html").exists())) throw new Error("Missing browser build");
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("port must be 0–65535");
    const db = new Store(a[0]);
    const server = serveCollaboration(db, port, false, undefined, browser);
    console.log(JSON.stringify({ url: server.url.origin }));
    const stop = async () => { await server.stop(true); db.close(); process.exit(0); };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    return;
  }
  if (command === "join" && a.length === 3) {
    const [base, profile, name] = a;
    const invite = JSON.parse(await Bun.stdin.text());
    reserve(profile);
    try {
      save(profile, await call(base, "/invites/redeem", "POST", undefined, JSON.stringify({ invite: invite.secret, name })));
      console.log("Joined; credential saved in the private profile file.");
    } catch (error) {
      rmSync(profile, { force: true });
      throw error;
    }
    return;
  }
  if (command === "request" && a.length === 4) {
    const [base, profile, method, path] = a;
    console.log(JSON.stringify(await call(base, path, method, token(profile), method === "POST" ? await Bun.stdin.text() : undefined)));
    return;
  }
  if (command === "watch" && a.length === 3) {
    const [base, profile, workspace] = a;
    const url = address(base, `/workspaces/${encodeURIComponent(workspace)}/events`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token(profile)}` } });
    ws.onmessage = (e) => console.log(String(e.data));
    ws.onerror = () => { console.error("subscription failed"); process.exitCode = 1; };
    ws.onclose = (e) => console.log(JSON.stringify({ type: "closed", code: e.code }));
    return;
  }
  throw new Error(usage);
}

if (import.meta.main) main(process.argv.slice(2)).catch((error) => {
  // Known local errors contain no credential values; runtime failures may include request details.
  console.error(error instanceof Error && (error.message.startsWith("usage:") || error.message.startsWith("request failed"))
    ? error.message : "Command failed. Check arguments, state directory, and profile file.");
  process.exitCode = 1;
});
