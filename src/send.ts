// blimpd send <session> <message…>: types a message into another agent session (Claude, GLM, Codex,
// or Antigravity), the way the phone does (the chat socket's input: refused while the session asks
// something). Run from inside a blimp session, the message says which one it came from and how to
// answer, so sessions across models can talk. Run by the assistant, with --job <reason>, the session
// becomes one of its jobs (act.ts). It reaches the running blimpd on its socket, with the Mac's token.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { recordJob, takeJob } from "./act";
import { blimpDir, socketPath } from "./sessions";
import { appendSiblingsLog } from "./siblings-log";

export async function runSend(argv: string[]): Promise<number> {
  const fail = (m: string) => (console.error(`blimpd send: ${m}`), 1);
  const { args, job } = takeJob(argv);
  const [name, ...words] = args;
  const text = words.length ? words.join(" ") : await new Response(Bun.stdin.stream()).text();
  if (!name || !text.trim()) return fail('usage: blimpd send <session> <message> [--job <reason>] (or the message on stdin)');
  let token: string;
  try {
    token = readFileSync(join(blimpDir(), "token"), "utf8").trim();
  } catch {
    return fail("blimpd isn't set up here (no token)");
  }
  const sock = socketPath();
  let sessions: { name: string; sessionId?: string; chat?: boolean; harness?: string }[];
  try {
    sessions = await (await fetch("http://blimpd/sessions", { unix: sock, headers: { Authorization: `Bearer ${token}` } } as any)).json();
  } catch {
    return fail("blimpd isn't running");
  }
  const s = sessions.find((x) => x.name === name);
  if (!s) return fail(`no session named ${name}`);
  const canSend = !!s.sessionId || (!!s.chat && (s.harness === "antigravity" || s.harness === "codex"));
  if (!canSend) return fail(`${name} has no agent conversation to send to`);
  const from = process.env.ZMX_SESSION;
  const message = from ? `[from blimp session ${from}; reply with: blimpd send ${from} "<message>"]\n${text}` : text;

  const id = crypto.randomUUID();
  return await new Promise<number>((done) => {
    const ws = new WebSocket(`ws+unix://${sock}:/sessions/${encodeURIComponent(name)}/chat?token=${token}`);
    let over = false; // the answer is in: the socket closing after it isn't a lost connection
    const end = (code: number) => ((over = true), ws.close(), done(code));
    ws.onopen = () => ws.send(JSON.stringify({ type: "input", id, text: message }));
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id !== id) return;
      if (m.type === "ack") {
        console.log(`sent to ${name}`);
        if (from) {
          appendSiblingsLog({ ts: Date.now(), event: "sibling-action", action: "send", session: from, target: name });
        }
        over = true;
        ws.close();
        return void recordJob("send", name, job || text).then(() => done(0));
      }
      if (m.type === "error") end(fail(m.error));
    };
    ws.onclose = (e) => over || done(fail(e.code === 4000 ? `${name} ended` : "lost the connection to blimpd"));
  });
}
