// Trusted local selector. stdout is a private, one-way pipe to the forwarding identity.
import { signStatus } from "./status";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

function socketIdentity(path: string) {
  const s = lstatSync(path, { bigint: true });
  if (!s.isSocket()) throw new Error();
  return [s.dev, s.ino, s.birthtimeNs].join(":");
}

async function select([origin, root, name]: string[]) {
  const url = new URL(origin);
  if (url.origin !== origin || url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
      !isAbsolute(root) || process.stdout.isTTY || !name || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(name)) throw new Error();

  // No ambient socket, provider paths or personal client defaults. Pin both sockets
  // around every read, including the first, even when the session name is reused.
  const socket = join(root, "daemon/blimpd.sock");
  const source = join(root, "zmx", name);
  const identity = () => socketIdentity(socket) + "/" + socketIdentity(source);
  const binding = identity();
  const credential = readFileSync(join(root, "daemon/token"), "utf8").trim();
  async function read() {
    if (identity() !== binding) throw new Error();
    const response = await fetch("http://blimpd/sessions", {
      unix: socket, redirect: "error", signal: AbortSignal.timeout(2000),
      headers: { Authorization: "Bearer " + credential },
    } as any);
    if (!response.ok) throw new Error();
    const rows = await response.json() as { name: string; pid: number; created: number; state: string }[];
    const row = rows.find(r => r.name === name);
    if (identity() !== binding || !row || !(row.pid > 0 && row.created > 0)) throw new Error();
    return { pid: row.pid, created: row.created, state: row.state };
  }
  const { ticket } = JSON.parse(await Bun.stdin.text());
  const first = await read();
  url.protocol = "ws:";
  url.pathname = "/source";
  const ws = new WebSocket(url, { headers: { Authorization: "Bearer " + ticket } });
  let active: { shareId: string; key: string; seq: number; last?: string } | undefined;
  let listener: ReturnType<typeof Bun.serve> | undefined;
  function watch(share: NonNullable<typeof active>) {
    let pending: { session: string; turn: string } | undefined;
    const digest = createHash("sha256").update(name).digest("hex").slice(0, 16);
    return Bun.serve({
      unix: join(root, "daemon", "watch-" + digest), maxRequestBodySize: 210000,
      async fetch(request) {
        const message = await request.json().catch(() => null) as any;
        if (!message || identity() !== binding || active !== share || ws.readyState !== WebSocket.OPEN)
          return new Response(null, { status: 410 });
        const { session, turn, role, text } = message;
        if (!session || !turn || typeof text !== "string" || !text) return new Response(null, { status: 400 });
        if (role === "prompt") pending = { session, turn };
        else if (role === "reply" && pending?.session === session && pending?.turn === turn) pending = undefined;
        else return new Response(null, { status: 204 });
        const bounded = text.length > 16384 ? text.slice(0, 16360) + "… [truncated]" : text;
        ws.send(JSON.stringify({ shareId: share.shareId, role, text: bounded }));
        return new Response(null, { status: 204 });
      },
      error: () => new Response(null, { status: 400 }),
    });
  }
  function clear() {
    active = undefined;
    listener?.stop(true);
    listener = undefined;
  }
  ws.onmessage = event => {
    const frame = JSON.parse(String(event.data));
    if (frame.sessionId) console.error("Development selector ready");
    if (frame.start) {
      active = { shareId: frame.shareId, key: frame.key, seq: 0 };
      if (frame.conversation) listener = watch(active);
      console.log(JSON.stringify({ ticket: frame.ticket }));
    } else if (frame.stopped === active?.shareId) clear();
  };
  ws.onerror = () => { process.exitCode = 1; };
  const stop = () => ws.close();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    while (ws.readyState < WebSocket.CLOSING) {
      const share = active;
      const row = await read();
      if (row.pid !== first.pid || row.created !== first.created) break;
      const result = ["working", "waiting", "done"].includes(row.state) ? row.state : "unknown";
      if (share && active === share && share.last !== result && ws.readyState === WebSocket.OPEN) {
        const seq = ++share.seq;
        console.log(JSON.stringify({ seq, result, mac: signStatus(share.key, seq, result) }));
        share.last = result;
      }
      await Bun.sleep(350);
    }
  } finally { clear(); stop(); }
}

select(process.argv.slice(2)).catch(() => {
  console.error("Development source unavailable. Check the selected session, private root and pairing.");
  process.exitCode = 1;
});
