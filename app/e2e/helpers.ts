// Shared by the specs: zmx sessions named blimpe2e-*, and the app opened against the test blimpd.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type BrowserContext, type Page } from "@playwright/test";

// Every session a test makes starts with this, and only those are ever killed.
export const PREFIX = "blimpe2e-";

export const e2e = () => ({
  base: process.env.BLIMP_E2E_BASE!,
  token: process.env.BLIMP_E2E_TOKEN!,
  statusDir: process.env.BLIMP_E2E_STATUS!,
  fixtures: process.env.BLIMP_E2E_FIXTURES!, // the test blimpd's home
});

export function fixtureDir(name: string) {
  const dir = join(e2e().fixtures, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Inside a zmx session, ZMX_SESSION makes `zmx attach` switch sessions instead of creating one.
export function zmxEnv() {
  const env = { ...process.env };
  delete env.ZMX_SESSION;
  return env;
}

// `zmx attach NAME cmd` with stdin at /dev/null creates the session and detaches. No pipes: the
// session daemon would inherit them.
export function startSession(name: string, dir: string, cmd: string[] = ["cat"]) {
  if (!name.startsWith(PREFIX)) throw new Error(`test sessions must be named ${PREFIX}*`);
  execFileSync("zmx", ["attach", name, ...cmd], { cwd: dir, env: zmxEnv(), stdio: "ignore", timeout: 10_000 });
}

const sh = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`;

// Like startSession, but from a PTY of 120x36 (as blimpd's POST /sessions does), so the session
// has a real size from the start and what it prints before anyone attaches is on its screen.
// The PTY's client is killed once the session is listed and has had a moment to print.
export async function startSessionPty(name: string, dir: string, cmd: string[] = ["cat"]) {
  if (!name.startsWith(PREFIX)) throw new Error(`test sessions must be named ${PREFIX}*`);
  const line = `stty cols 120 rows 36; exec zmx attach ${[name, ...cmd].map(sh).join(" ")}`;
  const client = spawn("script", ["-qfec", line, "/dev/null"], { cwd: dir, env: zmxEnv(), stdio: ["pipe", "ignore", "ignore"] });
  try {
    for (const end = Date.now() + 10_000; ; await new Promise((r) => setTimeout(r, 100))) {
      const list = execFileSync("zmx", ["list", "--short"], { env: zmxEnv(), encoding: "utf8", timeout: 10_000 });
      if (list.split("\n").includes(name)) break;
      if (Date.now() > end) throw new Error(`zmx session ${name} didn't start`);
    }
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    client.kill();
  }
}

export function killSession(name: string) {
  if (!name.startsWith(PREFIX)) return;
  try {
    execFileSync("zmx", ["kill", name], { env: zmxEnv(), stdio: "ignore", timeout: 10_000 });
  } catch {}
}

// Leftovers from a failed run. Only names with our prefix.
export async function killTestSessions() {
  const out = execFileSync("zmx", ["list"], { env: zmxEnv(), encoding: "utf8", timeout: 10_000 });
  for (const m of out.matchAll(/name=(blimpe2e-[A-Za-z0-9_.-]+)/g)) killSession(m[1]);
}

// Clipboard access for E2E specs: Chromium grants clipboard permissions; WebKit rejects
// grantPermissions(["clipboard-read", ...]) and blocks readText(), so we intercept writes
// (navigator.clipboard.writeText, DataTransfer.setData, and native copy/cut selection) in an init
// script. Call before openApp / page.goto.
export async function useClipboard(page: Page, context: BrowserContext, browserName: string) {
  if (browserName === "webkit") {
    await page.addInitScript(() => {
      if (window !== window.top) return;
      (window as any).__clip = "";
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (s: string) => {
            (window as any).__clip = s;
          },
          readText: async () => (window as any).__clip as string,
          write: async () => {},
          read: async () => [],
        },
        configurable: true,
      });
      const setData = DataTransfer.prototype.setData;
      DataTransfer.prototype.setData = function (this: DataTransfer, format: string, data: string) {
        if (format === "text/plain") (window as any).__clip = data;
        return setData.call(this, format, data);
      };
      for (const ev of ["copy", "cut"] as const) {
        document.addEventListener(ev, (e) => {
          if (e.defaultPrevented) return;
          const el = document.activeElement;
          const text =
            el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
              ? el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)
              : (window.getSelection()?.toString() ?? "");
          if (text) (window as any).__clip = text;
        });
      }
    });
  } else {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  }
  return {
    read: () => page.evaluate(() => navigator.clipboard.readText()),
    write: (s: string) => page.evaluate((t) => navigator.clipboard.writeText(t), s),
  };
}

// Records what the app hands the web Notification API (the browser build's notify()), and every
// content security policy violation (window.__csp).
// place: open on that folder (and session) instead of Home, as a reload or a new window would.
// view: how sessions open (Settings' Open sessions as). Terminal unless a spec asks for chat, so the specs
// written before chat keep driving the terminal.
export async function openApp(page: Page, place: { dir?: string; session?: string; view?: "chat" | "terminal"; webgl?: boolean } = {}) {
  // Once per page, before the app starts: a reload, or a spec's own change in Settings, isn't undone.
  // This runs in every frame too; a sandboxed one has no storage, and throws.
  await page.addInitScript((view) => {
    try {
      if (!sessionStorage.getItem("blimp.e2e.view")) {
        sessionStorage.setItem("blimp.e2e.view", "1");
        const saved = JSON.parse(localStorage.getItem("blimp.settings") ?? "{}");
        localStorage.setItem("blimp.settings", JSON.stringify({ ...saved, sessionView: view }));
      }
    } catch {}
  }, place.view ?? "terminal");
  if (page.context().browser()?.browserType().name() === "webkit" && !place.webgl) {
    // WebKit has no --disable-3d-apis flag; turn off WebGL in the app frame so xterm uses its DOM renderer (.xterm-rows).
    await page.addInitScript(() => {
      if (window !== window.top) return;
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...args: unknown[]) {
        if (type === "webgl" || type === "webgl2" || type === "experimental-webgl") return null;
        return (getContext as (...a: unknown[]) => unknown).call(this, type, ...args);
      } as typeof getContext;
    });
  }
  await page.addInitScript(() => {
    const csp: string[] = [];
    (window as any).__csp = csp;
    document.addEventListener("securitypolicyviolation", (e) => csp.push(`${e.effectiveDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}:${e.columnNumber}`));
    const calls: { title: string; body?: string }[] = [];
    (window as any).__notifications = calls;
    (window as any).Notification = class {
      static permission = "granted";
      static requestPermission = async () => "granted";
      constructor(title: string, opts?: { body?: string }) {
        calls.push({ title, body: opts?.body });
      }
    };
  });
  const { base, token } = e2e();
  const q = new URLSearchParams({
    blimpd: base,
    token,
    ...((place.dir || place.session) && { server: "localhost" }),
    ...(place.dir && { dir: place.dir }),
    ...(place.session && { session: place.session }),
  });
  await page.goto(`/?${q}`);
}

export const cspViolations = (page: Page) => page.evaluate(() => (window as any).__csp as string[]);

export const notifications = (page: Page) => page.evaluate(() => (window as any).__notifications as { title: string; body?: string }[]);

// A running session's row in Home's session list (.srow) or a workspace channel's nested live list (.ch-thread-row).
export const sessionRow = (page: Page, name: string) => page.locator(`.wb:not([hidden]) .srow[data-session="${name}"]`);
export const channelSessionRow = (page: Page, name: string) => page.locator(`.wb:not([hidden]) .ch-thread-row[data-channel-session="${name}"]`);

// Opens the folder as the window's project and shows the session's terminal (or opens the folder's
// first active session from the channel sidebar when no session is specified).
export async function openSessionTab(page: Page, dir: string, session?: string, opts: { webgl?: boolean } = {}) {
  await openApp(page, { dir, session, ...opts });
  if (!session) {
    const first = frontTab(page).locator(".ch-thread-row .ch-thread-main").first();
    await first.waitFor({ state: "visible", timeout: 10_000 });
    await first.click();
  }
  const term = frontTerm(page);
  await expect(term.locator(".xterm")).toBeVisible();
  return term;
}

// The tab in front's workbench (other tabs stay mounted, hidden), and its focused terminal
// (works in both Home's TerminalPane and a workspace's WorkspaceCenter).
export const frontTab = (page: Page) => page.locator(".wb:not([hidden])");
export const frontTerm = (page: Page) => frontTab(page).locator(".term:not([hidden])").first();

// A zmx session that looks like Claude Code to blimpd, with a conversation file the test can append to.
// Returns the conversation's file. lines: Claude Code's own log entries. cmd: what the session runs (cat: echoes).
export function fakeClaude(name: string, dir: string, lines: object[] = [], cmd: string[] = ["cat"]) {
  const claude = process.env.BLIMP_E2E_CLAUDE!;
  startSession(name, dir, cmd);
  const pid = execFileSync("zmx", ["list"], { env: zmxEnv(), encoding: "utf8" }).match(new RegExp(`name=${name}\\tpid=(\\d+)`))![1];
  const sid = crypto.randomUUID();
  mkdirSync(join(claude, "sessions"), { recursive: true });
  mkdirSync(join(claude, "projects", "fake"), { recursive: true });
  writeFileSync(join(claude, "sessions", `${pid}.json`), JSON.stringify({ sessionId: sid, status: "idle" }));
  const file = join(claude, "projects", "fake", `${sid}.jsonl`);
  writeFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""));
  return file;
}
// Log entries as Claude Code writes them. The uuid is what blimpd's chat.ts makes each message's id from.
export const said = (text: string) => ({ type: "assistant", uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), message: { content: [{ type: "text", text }] } });
export const asked = (text: string) => ({ type: "user", uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), message: { role: "user", content: text } });
// A Bash call and its result: two entries, the call in Claude's and the result in the next user entry.
export const ran = (command: string, output = "") => {
  const id = `toolu_${crypto.randomUUID()}`;
  const timestamp = new Date().toISOString();
  return [
    { type: "assistant", uuid: crypto.randomUUID(), timestamp, message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } },
    { type: "user", uuid: crypto.randomUUID(), timestamp, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: output }] } },
  ];
};
// A zmx session that looks like Antigravity to blimpd: it runs cat under a command line that says agy (blimpd takes
// such a session for agy), and agy's hook file, as the owner's plugin writes it, names its conversation. Returns the
// conversation's log, which the test can append to, and the session's pid. lines: agy's own log lines (agyAsked…).
// named: false for a new session whose first prompt hasn't come (agyNamed names it later). trusted: false leaves the
// folder out of agy's trusted folders, so agy asks whether to trust it. screen: what the session prints first, as if agy
// drew it (a hand-written screen: an approval, a question, a reply being written); cat then echoes what is typed.
export function fakeAgy(name: string, dir: string, lines: object[] = [], o: { named?: boolean; trusted?: boolean; screen?: string } = {}) {
  agyTrust(dir, o.trusted !== false);
  let script = "exec cat";
  if (o.screen !== undefined) {
    const shown = join(dirname(e2e().statusDir), `${name}.screen.txt`);
    writeFileSync(shown, o.screen);
    script = `cat '${shown}'; exec cat`;
  }
  startSession(name, dir, ["sh", "-c", script, "agy"]);
  const pid = Number(execFileSync("zmx", ["list"], { env: zmxEnv(), encoding: "utf8" }).match(new RegExp(`name=${name}\\tpid=(\\d+)`))![1]);
  const sid = crypto.randomUUID();
  if (o.named !== false) agyNamed(name, sid);
  const logs = join(agyDir(), "brain", sid, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const file = join(logs, "transcript_full.jsonl");
  writeFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""));
  return { file, sid, pid };
}
// The test blimpd's agy folder (its ANTIGRAVITY_APP_DATA_DIR, e2e/setup.ts).
const agyDir = () => join(dirname(e2e().statusDir), "antigravity");
// agy's hook, as the owner's plugin runs it at a prompt: it names the session's conversation.
export function agyNamed(name: string, sid: string, state = "done") {
  const { statusDir } = e2e();
  mkdirSync(statusDir, { recursive: true });
  writeFileSync(join(statusDir, `${name}.json`), JSON.stringify({ state, at: Date.now(), sessionId: sid, event: "Stop" }));
}
// Puts a folder in agy's trusted folders (its settings.json), or takes it out, as agy keeps them: real paths.
function agyTrust(dir: string, yes: boolean) {
  const file = join(agyDir(), "settings.json");
  let list: string[] = [];
  try {
    list = JSON.parse(readFileSync(file, "utf8")).trustedWorkspaces ?? [];
  } catch {}
  const real = realpathSync(dir);
  list = list.filter((d) => d !== real);
  mkdirSync(agyDir(), { recursive: true });
  writeFileSync(file, JSON.stringify({ trustedWorkspaces: yes ? [...list, real] : list }, null, 2));
}
// Lines of agy's conversation log as agy 1.5.28 writes them (made-up content). step: its step_index, which is what
// blimpd's agychat.ts makes each message's id from; a reply with calls at step N has their results at N+1 ….
const agyLine = (step: number, type: string, o: object) => ({
  step_index: step,
  source: type === "USER_INPUT" ? "USER_EXPLICIT" : "MODEL",
  type,
  status: "DONE",
  created_at: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
  ...o,
});
export const agyAsked = (step: number, text: string) =>
  agyLine(step, "USER_INPUT", { content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: now.\n</ADDITIONAL_METADATA>` });
export const agySaid = (step: number, text: string) => agyLine(step, "PLANNER_RESPONSE", { model: "gemini-4-neon-high", content: text });
export const agyCall = (step: number, name: string, args: object) => agyLine(step, "PLANNER_RESPONSE", { model: "gemini-4-neon-high", tool_calls: [{ name, args }] });
export const agyError = (step: number, error: string) => agyLine(step, "ERROR_MESSAGE", { source: "SYSTEM", error });
export const agyCalls = (step: number, calls: { name: string; args: object; output: string }[]) => [
  agyLine(step, "PLANNER_RESPONSE", { model: "gemini-4-neon-high", tool_calls: calls.map(({ name, args }) => ({ name, args })) }),
  ...calls.map((c, i) => agyLine(step + 1 + i, "GENERIC", { content: `Created At: 2026-12-01T11:00:00+01:00\nCompleted At: 2026-12-01T11:00:01+01:00\n${c.output}` })),
];
// The session waits on a command approval, as blimpd reads it: agy's own log (the process's pid on its first line)
// shows the approval, and its conversation is RUNNING in agy's index.
// what: a command approval, or a question (agy's ask_question), at step 9.
export function agyWaiting(pid: number, sid: string, what: "approval" | "question" = "approval") {
  const logs = join(agyDir(), "log");
  mkdirSync(logs, { recursive: true });
  writeFileSync(
    join(logs, `cli-20261201_${String(pid % 1_000_000).padStart(6, "0")}.log`),
    [
      `I1201 10:00:00.000000      32 server.go:3342] Starting language server process with pid ${pid}`,
      what === "approval"
        ? `I1201 10:00:05.000000    3082 tool_confirmation_manager.go:278] Surfacing tool confirmation: "Bash" at step 9`
        : `I1201 10:00:05.000000    3082 conversation_manager.go:2243] Surfacing ask_question at step 9`,
      "",
    ].join("\n"),
  );
  agyConversation(sid, "CASCADE_RUN_STATUS_RUNNING", Date.now());
}
// The conversation's row in agy's index: its status, and when it last changed.
export function agyConversation(sid: string, status: string, at: number) {
  const db = new DatabaseSync(join(agyDir(), "conversation_summaries.db"));
  db.exec(
    "CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT, status TEXT, last_modified_time TEXT, parent_conversation_id TEXT DEFAULT '', nesting_depth INTEGER DEFAULT 0, killed INTEGER DEFAULT 0)",
  );
  db.prepare("INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, preview, workspace_uris, status, last_modified_time) VALUES (?, '', '', '[]', ?, ?)").run(
    sid,
    status,
    new Date(at).toISOString().replace("T", " ").replace("Z", "+00:00"),
  );
  db.close();
}
// A session waits on what Claude asks: its status file written by blimpd's own `hook` (src/hooks.ts), from
// the hook input Claude Code would send, so the prompt is the one promptFromHook makes of it.
export function waiting(name: string, hook: object) {
  const { statusDir } = e2e();
  execFileSync("bun", [join(import.meta.dirname, "../../src/main.ts"), "hook"], {
    input: JSON.stringify(hook),
    env: { ...zmxEnv(), BLIMPD_SOCKET: join(dirname(statusDir), "blimpd.sock"), ZMX_SESSION: name },
    timeout: 10_000,
  });
}
// Forgets what waiting wrote.
export const notWaiting = (name: string) => rmSync(join(e2e().statusDir, `${name}.json`), { force: true });
// Claude Code's hook inputs: asking to use a tool, asking questions (AskUserQuestion), and an MCP server asking
// for something (Elicitation).
export const permissionHook = (tool: string, input: object) => ({ hook_event_name: "PermissionRequest", session_id: "e2e", tool_name: tool, tool_input: input, cwd: "/" });
export const questionHook = (questions: object[]) => ({ hook_event_name: "PreToolUse", session_id: "e2e", tool_name: "AskUserQuestion", tool_input: { questions }, tool_use_id: "e2e-q" });
export const elicitationHook = () => ({ hook_event_name: "Elicitation", session_id: "e2e", mcp_server_name: "e2e", message: "Pick an account" });

// The front tab's chat on screen (a split's chat stays mounted, hidden, once shown).
export const frontChat = (page: Page) => frontTab(page).locator(".chat:not([hidden])").first();

// A split's terminal, by session.
export const splitTerm = (page: Page, name: string) => frontTab(page).locator(`.tsplit[data-split="${name}"] .term`);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The Workspace Rail tiles along the left edge (Home + open workspaces).
export const homeTile = (page: Page) => page.locator(".ws-rail .ws-home");
export const wsTile = (page: Page, name: string) =>
  page.locator(".ws-rail").getByRole("button", { name: new RegExp(`^${escapeRe(name)}(?:$|,| on )`) });
export const projectTab = (page: Page, name: string) => (name === "Home" ? homeTile(page) : wsTile(page, name));

// Modifier for ⌘-click on terminal links (followsLink checks /Mac/.test(navigator.userAgent);
// Playwright's WebKit reports a Mac user agent even on Linux, where Playwright's "ControlOrMeta"
// resolves to Control).
export const linkMod = async (page: Page): Promise<"Meta" | "Control"> =>
  (await page.evaluate(() => /Mac/.test(navigator.userAgent))) ? "Meta" : "Control";

// The terminal's text, from xterm's DOM renderer (the config turns WebGL off, so xterm uses it).
export const screenText = (term: ReturnType<Page["locator"]>) =>
  term.locator(".xterm-rows").innerText().then((t) => t.replace(/ /g, " "));
