// The HTTP + WebSocket API (docs/DESIGN.md). It listens only on a unix socket that only you can open;
// the app reaches it through `ssh -L`. The forwarded port on the Mac is open to anything there,
// web pages included, so every request also needs the token.

import { timingSafeEqual, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import pkg from "../package.json";
import { answerOnce } from "./answer";
import { antigravitySummary } from "./antigravity";
import { ASSISTANT, assistantDir, assistantOn, setAssistantOn, startAssistant } from "./assistant";
import { writeMcpConfig } from "./browser/mcp";
import { browserTabs, closeTab, hasTab, onBrowserChange, openTab, startBrowserGate, viewTab, wakeTab } from "./browser/service";
import { parseViewSize, type ViewSize } from "./browser/view";
import { bindThreadChannel, createChannel, deleteChannel, GENERAL_CHANNEL_ID, hasChannel, readChannels, renameChannel, reorderChannels, setThreadPin } from "./channels";
import { type ChatData, chatData, chatMessage, closeChat, openChat } from "./chatsocket";
import { codexSummary } from "./codex";
import { sessionCommands } from "./commands";
import {
  coordinatorName,
  killChannelCoordinator,
  readCoordinatorMessages,
  setCoordinatorModel,
  startCoordinators,
  wakeCoordinator,
} from "./coordinator";
import { assistantMessage, browserMessage, closeEvents, type EventsData, eventsData, eventsMessage, openEvents, publishBotPostsNow, publishChannelsNow, publishSchedulesNow, publishSessionsNow } from "./events";
import { createFile, deleteEntry, download, guard, guardEntry, guardFile, guardList, HttpError, listDirAsync, listFiles, makeDir, MAX_UPLOAD, readFile, realHome, renameEntry, tempChatImage, upload, writeFile } from "./files";
import { conversations, projectFolderName, readPastMessages, recentActivity, recentFolders, resumedAntigravityKind, resumedKind, tempRoots } from "./folders";
import { appendPrompt, harnessOf, installed, isAntigravityKind, isClaudeKind, launchFor, listKinds, readKindsFile, removeZaiKey, setZaiKey, zaiKey } from "./kinds";
import { askHandoff, startHandoffs } from "./handoff";
import { readHidden, setHidden } from "./hidden";
import { SpecRuns, type SpecInput, type SpecProvider } from "./specRuns";
import { saveJob } from "./jobs";
import { isValidMarkerKey, parseMarker, removeMarker, setMarker } from "./markers";
import { documentModels, modelAdvice } from "./modelAdvice";
import { CLAUDE_AGY_EFFORTS, effortMap, isValidEffort, listSwitchModels } from "./models";
import { markSent, messagesOn, relayKeyFile } from "./messages/store";
import { startMessages, theTexter } from "./messages/texter";
import { addOpened, readOpened } from "./opened";
import { readConfig, saveConfig, startNaming } from "./names";
import { startDigests } from "./digests";
import { askNewsChat, FeedChatError, isFeedReplying } from "./feed/chat";
import { feedTick, refreshFeed, startFeed } from "./feed/job";
import { FEED_ID, feedChanged, feedMessage, markFeedSeen, onFeedChange, saveFeedInterests, setFeedSaved, shownFeed } from "./feed/store";
import { listSecrets, removeSecret, saveSecret, tellSecret } from "./secrets";
import { testIntegration } from "./integrations/bridge";
import { type IntegrationInput, listIntegrations, removeIntegration, saveIntegration, toggleIntegration } from "./integrations/store";
import { syncIntegrations } from "./integrations/sync";
import { startNotes } from "./notes";
import { addDevice, addWidget, isDeviceToken, isPushEnv, isWidgetToken, removeDevice, removeWidget } from "./push/store";
import { startPush } from "./push/watch";
import { startAccounts } from "./accounts/switcher";
import { listSaved, readRecord, readState } from "./accounts/store";
import { recap } from "./recaps";
import { startReports } from "./reports";
import { sessionPorts } from "./ports";
import { bindProject, claimProject, linkedSessions, projectIdentity, projectInput, resumeProjects } from "./projects";
import { cleanText } from "./prompt";
import { checkCommand, sendResult, startRun } from "./runs";
import {
  createSchedule,
  deleteBotPost,
  deleteChannelSchedules,
  deleteSchedule,
  getSchedule,
  type JobAction,
  listBotPosts,
  listSchedules,
  markBotPostsSeen,
  moveChannelBotPosts,
  updateSchedule,
  validateAction,
} from "./schedules";
import { getScheduler, startScheduler, stopScheduler } from "./scheduler";
import { markSeen, startSeen } from "./seen";
import { currentWhiteboard, setSiblingsOn, siblingsOn, siblingsTick, startSiblings } from "./siblings";
import { clearPingsCache, dismissPing, isValidPingId, pingsOn, pingsTick, setPingsOn, startPings } from "./pings";
import {
  checkZmxDir,
  blimpDir,
  chatable,
  claudeDir,
  isSafeName,
  killSession,
  listSessions,
  listSessionsLite,
  parseZmxList,
  realDir,
  repliedAtForSession,
  sessionExists,
  socketPath,
  startSession,
  zmxListAsync,
} from "./sessions";
import { cleanUploads, saveUpload } from "./uploads";
import { cancelSwitch, isSwapping, isSwitching, startSwitch } from "./switcher";
import { openUsage } from "./usage/db";
import { readPrices } from "./usage/prices";
import { ensureScan, startUsage } from "./usage/service";
import { readLimits, statuslineInstalled } from "./usage/statusline";
import { isDay, nowView, summarize } from "./usage/summary";
import { visualResponse } from "./visuals/http";
import { cleanVisuals, makeVisual, visualKey } from "./visuals/store";
import { widgetKey, widgetSummary } from "./widget";
import { awaitWorktree, checkWorker, writeWorkerSettings } from "./worker";
import { type AttachData, attachMessage, closeAttach, openAttach, termSize } from "./terminal";

// GET /usage's and /usage/now's tz: minutes east of UTC, as the apps' clocks say.
// GET /usage's range: from and to, local days both in ("2026-12-01"), else the last `days` days. Dates win.
function usageRange(q: URLSearchParams): { days: number } | { from: string; to: string } {
  const from = q.get("from");
  const to = q.get("to");
  if (from === null && to === null) {
    const days = Number(q.get("days") ?? 30);
    if (!Number.isInteger(days) || days < 1 || days > 3660) throw new HttpError(400, "days must be a whole number from 1 to 3660");
    return { days };
  }
  if (!isDay(from) || !isDay(to)) throw new HttpError(400, "from and to must both be dates, like 2026-12-01");
  if (from > to) throw new HttpError(400, "from must not be after to");
  return { from, to };
}

function usageTz(q: URLSearchParams): number {
  const tz = Number(q.get("tz") ?? 0);
  if (!Number.isInteger(tz) || tz < -840 || tz > 840) throw new HttpError(400, "tz must be minutes east of UTC, a whole number from -840 to 840");
  return tz;
}

// A live view of a server browser tab (browser/view.ts): input waits in queue until it's open.
type ViewData = { kind: "view"; id: string; size?: ViewSize; view?: Awaited<ReturnType<typeof viewTab>>; queue: string[]; gone?: boolean };
// `phone`: the phone token a socket came in with. It is closed once that token is gone (see serve).
type WsData = (AttachData | EventsData | ChatData | ViewData) & { phone?: string };

// <socket dir>/token, made once: 32 random bytes as hex, readable only by you.
export function loadToken(dir: string): string {
  const file = join(dir, "token");
  let token = "";
  try {
    token = readFileSync(file, "utf8").trim();
  } catch {}
  if (!token) writeFileSync(file, (token = randomBytes(32).toString("hex")), { mode: 0o600 });
  chmodSync(file, 0o600);
  return token;
}

const TOKEN_RACY_MS = 50;

type CachedToken = {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  safe: boolean;
  value: string;
  widget?: string;
  visual?: string;
};

const tokenCache = new Map<string, CachedToken>();

function readCachedToken(file: string, derive = false): CachedToken | undefined {
  const now = Date.now();
  let st;
  try {
    st = statSync(file);
  } catch {
    tokenCache.delete(file);
    return undefined;
  }
  const prev = tokenCache.get(file);
  if (
    prev &&
    prev.safe &&
    prev.dev === st.dev &&
    prev.ino === st.ino &&
    prev.size === st.size &&
    prev.mtimeMs === st.mtimeMs &&
    prev.ctimeMs === st.ctimeMs &&
    (!derive || (prev.widget !== undefined && prev.visual !== undefined))
  ) {
    return prev;
  }
  let value: string;
  try {
    value = readFileSync(file, "utf8").trim();
  } catch {
    tokenCache.delete(file);
    return undefined;
  }
  const reuse = prev && prev.value === value;
  const widget = derive ? (reuse && prev.widget !== undefined ? prev.widget : widgetKey(value)) : undefined;
  const visual = derive ? (reuse && prev.visual !== undefined ? prev.visual : visualKey(value)) : undefined;
  const entry: CachedToken = {
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    // Only trust stat equality once the file is past the filesystem's coarse timestamp window.
    safe: now - Math.max(st.mtimeMs, st.ctimeMs) >= TOKEN_RACY_MS,
    value,
    widget,
    visual,
  };
  if (tokenCache.size > 64) tokenCache.clear();
  tokenCache.set(file, entry);
  return entry;
}

// <socket dir>/phone-token, made by `blimpd pair` and deleted by `blimpd pair --revoke`. Stat-validated on
// every request, so a revoke or re-pair takes effect at once without re-reading or re-hashing unchanged files.
// Missing or empty: "", which matches nothing.
export function readPhoneToken(dir: string): string {
  return readCachedToken(join(dir, "phone-token"), true)?.value ?? "";
}

function readPhoneAuth(dir: string): { token: string; widget: string; visual: string } {
  const entry = readCachedToken(join(dir, "phone-token"), true);
  return entry ? { token: entry.value, widget: entry.widget!, visual: entry.visual! } : { token: "", widget: "", visual: "" };
}

function readRelayKeyCached(dir: string): string {
  return readCachedToken(relayKeyFile(dir))?.value ?? "";
}

const same = (given: Buffer, token: string) => {
  const want = Buffer.from(token);
  return token !== "" && given.length === want.length && timingSafeEqual(given, want);
};

// Which token the request carries: the Mac's, the phone's (its value), the widget key (it reads only GET /widget,
// widget.ts), the relay's (only /messages/, see serve), or none (undefined).
function authorized(req: Request, url: URL, token: string, dir: string): "mac" | "widget" | "relay" | { phone: string } | undefined {
  const dev = req.headers.get("sec-websocket-protocol")?.match(/^blimp,\s*dev\.([a-f0-9]{64})$/);
  const h = req.headers.get("authorization");
  const given = Buffer.from(h?.startsWith("Bearer ") ? h.slice(7) : (dev?.[1] ?? url.searchParams.get("token") ?? ""));
  const phone = readPhoneAuth(dir);
  // All compared every time, so the answer takes as long whichever matched.
  const [mac, ph, widget, relay] = [same(given, token), same(given, phone.token), same(given, phone.widget), same(given, readRelayKeyCached(dir))];
  return mac ? "mac" : ph ? { phone: phone.token } : widget ? "widget" : relay ? "relay" : undefined;
}

const error = (status: number, message: string, extra = {}) => Response.json({ error: message, ...extra }, { status });

function errorResponse(e: any): Response {
  if (e instanceof HttpError) return error(e.status, e.message, e.extra);
  if (e?.code === "ENOENT") return error(404, "not found");
  if (e?.code === "ENOTDIR" || e?.code === "EISDIR") return error(400, "not a folder, or not a file");
  if (e?.code === "EACCES" || e?.code === "EPERM") return error(403, "permission denied");
  if (e instanceof SyntaxError || e instanceof URIError) return error(400, "bad request");
  return error(500, e?.message ?? String(e));
}

const isDir = (p: string) => statSync(p).isDirectory();
const CHANNEL_ID_RE = /^ch_[0-9a-f]{8}$/;
const PROMPT_BUILT_IN_KINDS = new Set(["claude", "claude-glm", "codex", "antigravity"]);

function parseChannelFilter(channelId: string | null): string | undefined {
  if (channelId === null) return undefined;
  if (channelId !== GENERAL_CHANNEL_ID && !CHANNEL_ID_RE.test(channelId)) {
    throw new HttpError(400, "invalid channelId");
  }
  return channelId;
}

function validatePromptHarnessKind(action: JobAction): void {
  if (action.kind !== "prompt") return;
  const custom = readKindsFile().kinds;
  if (
    !PROMPT_BUILT_IN_KINDS.has(action.harnessKind) &&
    !custom.some((k) => k.id === action.harnessKind && (isClaudeKind(k.id, custom) || isAntigravityKind(k.id, custom)))
  ) {
    throw new HttpError(400, `unsupported prompt kind: ${action.harnessKind}`);
  }
}

async function bodyPath(req: Request): Promise<string> {
  const { path } = (await req.json()) as Record<string, unknown>;
  if (typeof path !== "string") throw new HttpError(400, "path is required");
  return path;
}

async function jsonObject(req: Request): Promise<Record<string, unknown>> {
  const b = await req.json();
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "expected JSON object");
  return b as Record<string, unknown>;
}

// The recent folders: not the hidden ones, nor the assistant's folder, which isn't a project (by its path and its
// real path: Claude's transcripts can name either).
const recent = () => recentFolders(claudeDir(), tempRoots(), new Set([...readHidden(), assistantDir(), realDir(assistantDir())]), readOpened());

async function specRoute(req: Request, match: RegExpMatchArray, specs: SpecRuns, providers: () => Promise<SpecProvider[]>) {
  const [, parent, action] = match;
  const json = (body: unknown) => Response.json(body, { headers: { "Cache-Control": "no-store" } });
  if (req.method === "GET" && !action) return json(specs.list(parent));
  if (req.method === "POST" && action === "stop") {
    const { id } = await jsonObject(req);
    if (typeof id !== "string") throw new HttpError(400, "Missing run");
    specs.stop(parent, id);
    return json(specs.list(parent));
  }
  const sessions = listSessionsLite(claudeDir(), await zmxListAsync());
  if (!sessions.some(s => s.chat && !s.assistant && !s.coordinator && !s.worker &&
      (s.segmentIds?.[0] ?? s.sessionId) === parent)) throw new HttpError(409, "Open the private session first.");
  if (req.method === "GET" && action === "choices") {
    const choices = await providers().catch(() => []);
    return json(choices.map(({ id, writer, reviewer }) => ({ id, writer, reviewer })));
  }
  if (req.method === "POST" && !action) {
    void specs.start(parent, await jsonObject(req)).catch(() => console.error("Could not save private spec progress"));
    return json(specs.list(parent));
  }
  throw new HttpError(405, "Invalid spec action");
}

async function route(req: Request, url: URL, server: Server, phone?: string): Promise<Response | undefined> {
  const { pathname: path, searchParams: q } = url;
  const get = req.method === "GET";
  const upgrade = (data: WsData) => server.upgrade(req, {
    data: Object.assign(data, { phone }),
    ...(req.headers.get("sec-websocket-protocol")?.startsWith("blimp,") &&
      { headers: { "Sec-WebSocket-Protocol": "blimp" } }),
  });

  if (path === "/health" && get) return Response.json({ version: pkg.version, home: realHome(), ...projectIdentity() });

  if (path === "/sessions" && get) return Response.json(linkedSessions(listSessions(claudeDir(), await zmxListAsync())));
  if (!phone && path === "/projects/input" && req.method === "POST" && projectIdentity()) {
    await projectInput(await jsonObject(req));
    return Response.json({ ok: true });
  }
  const project = !phone && path === "/projects" && !!projectIdentity();
  if ((path === "/sessions" || project) && req.method === "POST") {
    const { dir, name, resume, shell, kind, prompt, model, effort, worktree, worker, channelId, ticket } = await jsonObject(req);
    if (project && (kind !== "codex" || !prompt || resume || worker || worktree))
      throw new HttpError(400, "Choose a new Codex session");
    if (typeof dir !== "string") throw new HttpError(400, "dir is required");
    if (name !== undefined && typeof name !== "string") throw new HttpError(400, "name must be a string");
    if (resume !== undefined && (typeof resume !== "string" || !/^[0-9a-f-]{36}$/.test(resume)))
      throw new HttpError(400, "resume must be a conversation id");
    if (shell !== undefined && typeof shell !== "boolean") throw new HttpError(400, "shell must be true or false");
    if (kind !== undefined && typeof kind !== "string") throw new HttpError(400, "kind must be a string");
    if (shell && kind !== undefined && kind !== "shell") throw new HttpError(400, "shell: true and a kind other than shell");
    if (prompt !== undefined && (typeof prompt !== "string" || prompt.length > 100_000 || !cleanText(prompt).trim()))
      throw new HttpError(400, "prompt must be text of at most 100 000 characters");
    // Claude's --model and --effort (kinds.ts). A model can't start with "-", so it's never read as another option.
    if (model !== undefined && (typeof model !== "string" || !/^[A-Za-z0-9._[\]][A-Za-z0-9._[\]-]{0,59}$/.test(model)))
      throw new HttpError(400, "model must be 1 to 60 letters, digits and . _ - [ ], not starting with -");
    if (effort !== undefined && !isValidEffort(effort))
      throw new HttpError(400, "effort must be low, medium, high, xhigh or max");
    // The worktree Claude makes (worker.ts): a name that can't start with "-", so it's never read as an option.
    // No dots: git refuses a..b, x.lock and a. as a branch (worktree-<name>).
    if (worktree !== undefined && (typeof worktree !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/.test(worktree)))
      throw new HttpError(400, "worktree must be 1 to 50 letters, digits, _ and -, starting with a letter or digit");
    if (worker !== undefined && typeof worker !== "boolean") throw new HttpError(400, "worker must be true or false");
    if (channelId !== undefined && typeof channelId !== "string") throw new HttpError(400, "channelId must be a string");
    const real = guard(dir);
    if (!isDir(real)) throw new HttpError(400, `not a folder: ${dir}`);
    if (channelId !== undefined && !hasChannel(readChannels(), real, channelId)) throw new HttpError(400, "no such channel");
    const kindsData = readKindsFile();
    const custom = kindsData.kinds;
    // shell: true is what the app sent before kinds. A resume without a kind checks Claude transcripts first, then Antigravity, then Codex.
    let k: string;
    if (shell) k = "shell";
    else if (kind !== undefined) k = kind;
    else if (resume) {
      const transcript = join(claudeDir(), "projects", projectFolderName(realDir(real)), `${resume}.jsonl`);
      if (existsSync(transcript)) k = resumedKind(real, resume, claudeDir(), kindsData.glm);
      else if (antigravitySummary(resume)) k = resumedAntigravityKind(resume, custom);
      else if (codexSummary(resume)) k = "codex";
      else k = "claude";
    } else {
      k = "claude";
    }
    const claude = isClaudeKind(k, custom);
    const agy = isAntigravityKind(k, custom);
    const h = harnessOf(k, custom);
    const canChat = k !== "codex-login" && chatable(h);
    if (resume && !claude && !agy && k !== "codex") throw new HttpError(400, "only Claude Code, Antigravity or Codex can resume a conversation");
    if (prompt !== undefined && !canChat) throw new HttpError(400, "only an agent session takes a first message");
    // Built-in Claude Code, Antigravity, and Codex take model and effort flags; GLM/Shell/custom kinds set their own or have none.
    const takesModelEffort = k === "claude" || k === "antigravity" || k === "codex";
    if (model !== undefined && !takesModelEffort) throw new HttpError(400, "only Claude Code, Antigravity or Codex takes a model");
    if (effort !== undefined && !takesModelEffort) throw new HttpError(400, "only Claude Code, Antigravity or Codex takes an effort");
    if (effort !== undefined && k !== "codex" && !(CLAUDE_AGY_EFFORTS as readonly string[]).includes(effort))
      throw new HttpError(400, "effort must be low, medium, high, xhigh or max");
    if (resume && (model !== undefined || effort !== undefined)) throw new HttpError(400, "a resumed conversation keeps its model");
    await checkWorker(real, k, resume, prompt, worktree, worker);
    if (worker) writeWorkerSettings(); // put back if it was changed or deleted since blimpd started
    const run = await launchFor(k, resume, undefined, undefined, undefined, { model, effort, worktree, worker });
    const claim = project ? await claimProject(ticket) : undefined;
    if (claim && !claim.first) throw new HttpError(409, "Already started");
    if (typeof prompt === "string") appendPrompt(run, h, claim ? prompt + " " + claim.run.marker : prompt);
    const started = await startSession(real, { name: name || undefined, kind: k, run, ...(resume && { resume }), ...(worker && { worker: true as const }) });
    if (claim) {
      const session = listSessionsLite(claudeDir(), await zmxListAsync()).find(s => s.name === started);
      if (session) bindProject(session, claim.thread, claim.run);
    }
    if (typeof worktree === "string") await awaitWorktree(join(real, ".claude", "worktrees", worktree), started);
    // A session started in a hidden project shows it again: you went back to it. The session runs either way,
    // so a failed write mustn't answer 500 and get the start retried.
    try {
      for (const d of new Set([dir, real])) setHidden(d, false);
    } catch {}
    if (typeof channelId === "string" && channelId !== GENERAL_CHANNEL_ID) {
      try {
        bindThreadChannel(real, `name:${started}`, channelId, { sessionName: started });
        publishChannelsNow(server);
      } catch {}
    }
    return Response.json({ name: started }, { status: 201 });
  }

  // Run a command Claude handed over, in a session of its own beside Claude's; then its result back to Claude.
  if (path === "/runs" && req.method === "POST") {
    const { session, command } = ((await req.json()) ?? {}) as Record<string, unknown>;
    if (typeof session !== "string") throw new HttpError(400, "session is required");
    const cmd = checkCommand(command);
    const parent = listSessions(claudeDir(), await zmxListAsync()).find((s) => s.name === session);
    if (!parent) throw new HttpError(404, `no session named ${session}`);
    // Its result goes back to Claude there, so Claude must be running there (as for a secret's note).
    if (!parent.sessionId) throw new HttpError(400, `Claude isn't running in ${session}`);
    return Response.json({ name: await startRun(parent, cmd) }, { status: 201 });
  }
  const runSend = path.match(/^\/runs\/([^/]+)\/send$/);
  if (runSend && req.method === "POST") {
    const name = decodeURIComponent(runSend[1]);
    if (!isSafeName(name)) throw new HttpError(404, `no run named ${name}`);
    await sendResult(name);
    return new Response(null, { status: 204 });
  }

  // The assistant's jobs (jobs.ts): `blimpd start`, `send` and `answer` record one when the assistant runs them.
  if (path === "/assistant/jobs" && req.method === "POST") {
    const { session, reason } = ((await req.json()) ?? {}) as Record<string, unknown>;
    if (typeof session !== "string" || !isSafeName(session) || session === ASSISTANT) throw new HttpError(400, "session must be another session's name");
    const words = typeof reason === "string" && reason.length <= 200 ? cleanText(reason).replace(/\s+/g, " ").trim() : "";
    if (!words) throw new HttpError(400, "reason must be text of at most 200 characters");
    if (!(await sessionExists(session))) throw new HttpError(404, `no session named ${session}`);
    saveJob(session, words, Date.now());
    return new Response(null, { status: 204 });
  }
  // The assistant's switch, for the apps' Settings: GET says whether it's on, and names its session while one runs;
  // PUT turns it on or off (off ends the session), as `blimpd assistant on | off` does.
  if (path === "/assistant" && get) return Response.json({ on: assistantOn(), ...((await sessionExists(ASSISTANT)) && { session: ASSISTANT }) });
  if (path === "/assistant" && req.method === "PUT") {
    const { on } = ((await req.json()) ?? {}) as Record<string, unknown>;
    if (typeof on !== "boolean") throw new HttpError(400, "on must be true or false");
    await setAssistantOn(on);
    return new Response(null, { status: 204 });
  }
  // Live Conflict Radar, Active Siblings Whiteboard (siblings.ts) & Relevance Pings (pings.ts): toggles + live snapshot.
  if (path === "/siblings" && get) return Response.json({ on: siblingsOn(), pings: pingsOn(), whiteboard: currentWhiteboard() ?? null });
  if (path === "/siblings" && req.method === "PUT") {
    const { on, pings } = ((await req.json()) ?? {}) as Record<string, unknown>;
    if (on === undefined && pings === undefined) throw new HttpError(400, "on or pings must be true or false");
    if (on !== undefined && typeof on !== "boolean") throw new HttpError(400, "on must be true or false");
    if (pings !== undefined && typeof pings !== "boolean") throw new HttpError(400, "pings must be true or false");
    if (typeof on === "boolean") {
      setSiblingsOn(on);
      if (on) void siblingsTick();
      else clearPingsCache();
    }
    if (typeof pings === "boolean") {
      setPingsOn(pings);
      if (pings && siblingsOn()) void pingsTick();
    }
    return new Response(null, { status: 204 });
  }
  const pingDismiss = path.match(/^\/pings\/([^/]+)\/dismiss$/);
  if (pingDismiss && req.method === "POST") {
    const id = decodeURIComponent(pingDismiss[1]);
    if (!isValidPingId(id)) throw new HttpError(400, "invalid ping id");
    if (!dismissPing(id)) throw new HttpError(404, "no such ping");
    return new Response(null, { status: 204 });
  }
  // Texting the assistant (messages/): the relay on a Mac, with its own key (serve lets nothing else here).
  if (path.startsWith("/messages/")) {
    if (!messagesOn()) throw new HttpError(403, "messages is off");
    theTexter().touch();
    if (path === "/messages/in" && req.method === "POST") return Response.json(await theTexter().receive(await req.json().catch(() => undefined)));
    if (path === "/messages/out" && get) {
      // Held open up to 25 s, which serve's idleTimeout allows.
      const wait = Math.min(Math.max(Number(q.get("wait")) || 0, 0), 25);
      return Response.json({ texts: await theTexter().waitOut(wait * 1000, req.signal) });
    }
    const done = path.match(/^\/messages\/out\/([^/]+)\/sent$/);
    if (done && req.method === "POST") {
      markSent(decodeURIComponent(done[1]));
      return Response.json({ ok: true });
    }
  }
  if (path === "/kinds" && get) return Response.json(listKinds(await installed()));
  if (!phone && path === "/models/advice" && get)
    return Response.json(await modelAdvice(q.get("job") ?? "", q.get("writer") ?? ""), { headers: { "Cache-Control": "no-store" } });
  if (path === "/models" && get) return Response.json({ groups: listSwitchModels(await installed()), efforts: effortMap() });
  // Keys go in, never out: GET /keys only says whether there is one.
  if (path === "/keys" && get) return Response.json({ zai: !!zaiKey() });
  if (path === "/keys/zai" && req.method === "PUT") {
    setZaiKey(((await req.json()) as Record<string, unknown> | null)?.key);
    return new Response(null, { status: 204 });
  }
  if (path === "/keys/zai" && req.method === "DELETE") {
    removeZaiKey();
    return new Response(null, { status: 204 });
  }

  // Secrets for sessions (secrets.ts): in, never out. GET /secrets lists names and times only.
  if (path === "/secrets" && get) return Response.json(listSecrets());
  const secret = path.match(/^\/secrets\/([^/]+)(\/tell)?$/);
  if (secret && !secret[2] && req.method === "PUT") {
    saveSecret(decodeURIComponent(secret[1]), ((await req.json()) as Record<string, unknown> | null)?.value);
    return new Response(null, { status: 204 });
  }
  if (secret && !secret[2] && req.method === "DELETE") {
    removeSecret(decodeURIComponent(secret[1]));
    return new Response(null, { status: 204 });
  }
  if (secret && secret[2] && req.method === "POST") {
    await tellSecret(decodeURIComponent(secret[1]), ((await req.json()) as Record<string, unknown> | null)?.session);
    return new Response(null, { status: 204 });
  }

  // Shared MCP integrations (integrations/): secrets go in, never out; harness configs sync on change.
  if (path === "/integrations" && get) return Response.json({ integrations: listIntegrations() });
  const integTest = path.match(/^\/integrations\/([^/]+)\/test$/);
  if (integTest && req.method === "POST") return Response.json(await testIntegration(decodeURIComponent(integTest[1])));
  const integ = path.match(/^\/integrations\/([^/]+)$/);
  if (integ && req.method === "PUT") {
    const view = saveIntegration(decodeURIComponent(integ[1]), (await req.json()) as IntegrationInput);
    syncIntegrations();
    return Response.json(view);
  }
  if (integ && req.method === "PATCH") {
    const body = (await req.json()) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "expected JSON object");
    const view = toggleIntegration(decodeURIComponent(integ[1]), body.enabled as boolean);
    syncIntegrations();
    return Response.json(view);
  }
  if (integ && req.method === "DELETE") {
    removeIntegration(decodeURIComponent(integ[1]));
    syncIntegrations();
    return new Response(null, { status: 204 });
  }

  // Manual color dots and icons on sessions and past conversations (markers.ts).
  const marker = path.match(/^\/markers\/([^/]+)$/);
  if (marker && (req.method === "PUT" || req.method === "DELETE")) {
    const key = decodeURIComponent(marker[1]);
    if (!isValidMarkerKey(key)) throw new HttpError(400, "invalid marker key");
    if (req.method === "PUT") {
      setMarker(key, parseMarker(await req.json()));
    } else {
      removeMarker(key);
    }
    publishSessionsNow(server);
    return new Response(null, { status: 204 });
  }

  const one = path.match(/^\/sessions\/([^/]+)$/);
  if (one && req.method === "DELETE") {
    const name = decodeURIComponent(one[1]);
    if (!isSafeName(name) || !(await sessionExists(name))) throw new HttpError(404, `no session named ${name}`);
    await killSession(name);
    return new Response(null, { status: 204 });
  }

  // Continue in a new session (same kind or cross-model target): agent writes a handoff, then a new session reads it (handoff.ts).
  const handoff = path.match(/^\/sessions\/([^/]+)\/handoff$/);
  if (handoff && req.method === "POST") {
    const raw = await req.text();
    let b: any = {};
    if (raw.trim()) {
      try {
        b = JSON.parse(raw);
      } catch {
        throw new HttpError(400, "expected a JSON object");
      }
      if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "expected a JSON object");
    }
    return Response.json(
      await askHandoff(decodeURIComponent(handoff[1]), { kind: b.kind, model: b.model, effort: b.effort }),
      { status: 202 },
    );
  }

  // Switch a chat session's model or tool in place (switcher.ts).
  const sw = path.match(/^\/sessions\/([^/]+)\/switch$/);
  if (sw && req.method === "POST") {
    const name = decodeURIComponent(sw[1]);
    const b = (await req.json()) as any;
    if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "expected switch target");
    const res = await startSwitch(
      name,
      { kind: b.kind, model: b.model, effort: b.effort, currentEffort: b.currentEffort, skipHandoff: b.skipHandoff },
      { onChange: () => publishSessionsNow(server) },
    );
    return Response.json(res, { status: "status" in res ? 200 : 202 });
  }
  if (sw && req.method === "DELETE") {
    const name = decodeURIComponent(sw[1]);
    await cancelSwitch(name, { onChange: () => publishSessionsNow(server) });
    return new Response(null, { status: 204 });
  }

  // Slash commands and skills available in a session's harness (commands.ts).
  const cmds = path.match(/^\/sessions\/([^/]+)\/commands$/);
  if (cmds && get) {
    const name = decodeURIComponent(cmds[1]);
    const s = isSafeName(name) ? listSessionsLite(claudeDir(), await zmxListAsync()).find((x) => x.name === name) : undefined;
    if (!s) throw new HttpError(404, `no session named ${name}`);
    return Response.json(sessionCommands(s));
  }

  // The return card: what a Claude session is for, what's done, in progress, stuck and next (recaps.ts). min: 404
  // unless it has had that many prompts.
  const recapOf = path.match(/^\/sessions\/([^/]+)\/recap$/);
  if (recapOf && get) {
    const name = decodeURIComponent(recapOf[1]);
    const min = Number(q.get("min") ?? 0);
    if (!Number.isInteger(min) || min < 0) throw new HttpError(400, "min must be a whole number");
    const s = isSafeName(name) ? listSessions(claudeDir(), await zmxListAsync()).find((x) => x.name === name) : undefined;
    if (!s) throw new HttpError(404, `no session named ${name}`);
    return Response.json(await recap(s, min));
  }

  const attach = path.match(/^\/sessions\/([^/]+)\/attach$/);
  if (attach && get) {
    const name = decodeURIComponent(attach[1]);
    // `zmx attach` would create a missing session, so check fresh first (or hold open while swapping).
    if (!isSafeName(name) || (!isSwapping(name) && !(await sessionExists(name)))) throw new HttpError(404, `no session named ${name}`);
    const data: AttachData = { kind: "attach", name, ...termSize(q.get("cols"), q.get("rows")) };
    if (upgrade(data)) return;
    throw new HttpError(400, "expected a WebSocket");
  }

  const chat = path.match(/^\/sessions\/([^/]+)\/chat$/);
  if (chat && get) {
    const name = decodeURIComponent(chat[1]);
    if (!isSafeName(name) || (!isSwapping(name) && !(await sessionExists(name, { maxAgeMs: 400 })))) throw new HttpError(404, `no session named ${name}`);
    // ?draft=1: the Mac's chat, which shows the reply as it's written (chatsocket.ts).
    if (upgrade(chatData(name, q.get("draft") === "1"))) return;
    throw new HttpError(400, "expected a WebSocket");
  }

  // Answering what Claude asks without a chat socket (answer.ts): the chat's answer {at, pick, label} or
  // {at, answers, labels}, {stop: true[, at]} for its interrupt, {deny: true, at, text} for no and why.
  // An id makes a retry safe: one already typed is answered again without typing.
  const ans = path.match(/^\/sessions\/([^/]+)\/answer$/);
  if (ans && req.method === "POST") {
    const name = decodeURIComponent(ans[1]);
    const b = (await req.json()) as any;
    if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "expected an answer");
    if (b.id !== undefined && (typeof b.id !== "string" || !b.id || b.id.length > 100)) throw new HttpError(400, "id must be a string of 1 to 100 characters");
    if (!isSafeName(name)) throw new HttpError(404, `no session named ${name}`);
    if (isSwitching(name)) throw new HttpError(409, "Switching models — try again in a moment");
    if (b.stop !== true && b.deny !== true && !Number.isInteger(b.pick) && !Array.isArray(b.answers))
      throw new HttpError(400, "expected an answer: pick, answers, stop or deny");
    const id: string = b.id ?? randomUUID();
    await answerOnce(name, id, b.stop === true ? { type: "interrupt", at: b.at } : b.deny === true ? { type: "deny", at: b.at, text: b.text } : { ...b, type: "answer" });
    return Response.json({ id });
  }

  // Phone notifications (push/): a phone asks for them with its device token, and says when it stops.
  if (path === "/push/device" && (req.method === "POST" || req.method === "DELETE")) {
    const { token: device, env } = ((await req.json()) ?? {}) as Record<string, unknown>;
    if (!isDeviceToken(device)) throw new HttpError(400, "token must be the phone's device token, in hex");
    if (req.method === "DELETE") removeDevice(device);
    else if (isPushEnv(env)) addDevice(device, env);
    else throw new HttpError(400, 'env must be "development" or "production"');
    return new Response(null, { status: 204 });
  }

  // The widgets' push tokens (iOS 26 widget push): the pinger (push/widgets.ts) tells them to reload.
  if (path === "/push/widget" && (req.method === "POST" || req.method === "DELETE")) {
    const { token: widget, env } = ((await req.json()) ?? {}) as Record<string, unknown>;
    if (!isWidgetToken(widget)) throw new HttpError(400, "token must be the widgets' push token, in hex");
    if (req.method === "DELETE") removeWidget(widget);
    else if (isPushEnv(env)) addWidget(widget, env);
    else throw new HttpError(400, 'env must be "development" or "production"');
    return new Response(null, { status: 204 });
  }

  // The phone's widgets (widget.ts): what they show, and the key they read it with while the phone is locked.
  if (path === "/widget" && get) return Response.json(widgetSummary(listSessionsLite(claudeDir(), await zmxListAsync()), new Set(readHidden())));
  if (path === "/widget/key" && get) {
    const key = phone ? widgetKey(phone) : readPhoneAuth(blimpDir()).widget;
    if (!key) throw new HttpError(404, "no phone is paired (blimpd pair)");
    return Response.json({ key });
  }

  // Usage (usage/): tokens and cost at API prices by day, account, model and project, and for the bottom bar
  // the limits and today's cost. Read only here: the scan, a child process (usage/service.ts), writes.
  if (path === "/usage" && get) {
    const range = usageRange(q);
    const tz = usageTz(q);
    ensureScan();
    const emails = new Map(listSaved().filter((a) => a.email).map((a) => [a.id, a.email]));
    const record = readRecord();
    if (record?.email && !emails.has(record.id)) emails.set(record.id, record.email);
    const db = openUsage(undefined, true);
    try {
      return Response.json(summarize(db, { ...range, account: q.get("account") ?? undefined, tz, now: Date.now(), prices: readPrices(), emails }));
    } finally {
      db?.close();
    }
  }
  if (path === "/usage/now" && get) {
    const tz = usageTz(q);
    const state = readState();
    const record = readRecord();
    const db = openUsage(undefined, true);
    try {
      return Response.json(
        nowView(db, { tz, now: Date.now(), prices: readPrices(), saved: listSaved(undefined, state), active: state.active, record: record && { id: record.id, email: record.email }, limits: readLimits(), statusline: statuslineInstalled() }),
      );
    } finally {
      db?.close();
    }
  }

  // Visuals (visuals/store.ts): a session's show tool hands over a page (visuals/mcp.ts); the apps hear of it on
  // the events socket and read it with their visual key (served before the token check, in serve).
  if (path === "/visuals/key" && get) return Response.json({ key: visualKey(phone ?? loadToken(blimpDir())) });
  if (path === "/visuals" && req.method === "POST") {
    const { session, path: file, title } = (await req.json()) as Record<string, unknown>;
    if (typeof session !== "string" || typeof file !== "string" || typeof title !== "string") throw new HttpError(400, "session, path and title are required");
    const s = listSessionsLite(claudeDir(), await zmxListAsync()).find((x) => x.name === session);
    if (!s) throw new HttpError(404, `no session named ${session}`);
    const v = makeVisual(session, s.cwd ?? s.dir, file, title); // a relative path is from where Claude is
    server.publish("sessions", JSON.stringify({ type: "visual", ...v }));
    return Response.json({ id: v.id }, { status: 201 });
  }

  if (path === "/events" && get) {
    if (upgrade(eventsData())) return;
    throw new HttpError(400, "expected a WebSocket");
  }

  // The server browser's tabs (browser/service.ts): all of them, or one folder's.
  if (path === "/browser/tabs" && get) {
    const dir = q.get("dir");
    const real = dir === null ? null : guard(dir);
    return Response.json(browserTabs().filter((t) => real === null || t.folder === real));
  }
  if (path === "/browser/tabs" && req.method === "POST") {
    const { dir, url } = (await req.json()) as Record<string, unknown>;
    if (typeof dir !== "string") throw new HttpError(400, "dir is required");
    if (typeof url !== "string" || !/^https?:\/\/[^/\s]+/i.test(url)) throw new HttpError(400, "url must be an http or https address");
    const real = guard(dir);
    if (!isDir(real)) throw new HttpError(400, `not a folder: ${dir}`);
    return Response.json({ id: await openTab(real, url) }, { status: 201 });
  }
  const view = path.match(/^\/browser\/tabs\/([^/]+)\/view$/);
  if (view && get) {
    const id = decodeURIComponent(view[1]);
    if (!hasTab(id)) throw new HttpError(404, "no such browser tab");
    // Through upgrade(), so a view the phone opened closes when its token is revoked.
    if (upgrade({ kind: "view", id, size: parseViewSize(q), queue: [] })) return;
    throw new HttpError(400, "expected a WebSocket");
  }
  // A sleeping tab opens again: the new tab's id, for the app to put where the old one was.
  const wake = path.match(/^\/browser\/tabs\/([^/]+)\/wake$/);
  if (wake && req.method === "POST") return Response.json({ id: await wakeTab(decodeURIComponent(wake[1])) });
  const tab = path.match(/^\/browser\/tabs\/([^/]+)$/);
  if (tab && req.method === "DELETE") {
    await closeTab(decodeURIComponent(tab[1]));
    return new Response(null, { status: 204 });
  }

  if (path === "/ports" && get) return Response.json(await sessionPorts(parseZmxList(await zmxListAsync())));
  if (path === "/folders/recent" && get) return Response.json(recent());
  if (path === "/activity/recent" && get) {
    const limitParam = q.get("limit");
    const limit = limitParam !== null && limitParam.trim() !== "" ? Number(limitParam) : 50;
    const live = listSessions(claudeDir(), await zmxListAsync());
    const extraDirs = live
      .filter((s) => !s.assistant && !s.coordinator)
      .map((s) => s.workspaceDir ?? s.dir);
    return Response.json(
      recentActivity({
        limit,
        extraDirs,
        claudeDir: claudeDir(),
        temp: tempRoots(),
        hidden: new Set([...readHidden(), assistantDir(), realDir(assistantDir())]),
        opened: readOpened(),
      }),
    );
  }
  // The projects you hid from the phone's strip; POST { dir, hidden } hides one or shows it again.
  if (path === "/folders/hidden" && get) return Response.json(readHidden());
  if (path === "/folders/hidden" && req.method === "POST") {
    const { dir, hidden } = ((await req.json()) ?? {}) as Record<string, unknown>;
    if (typeof dir !== "string" || !dir.startsWith("/")) throw new HttpError(400, "dir must be a folder's full path");
    if (typeof hidden !== "boolean") throw new HttpError(400, "hidden must be true or false");
    return Response.json(setHidden(dir, hidden));
  }
  // A folder the phone's browser opened as a project: shown again if it was hidden, and kept in the recent folders
  // so it stays a project before Claude has run there. Answers with the recent folders.
  if (path === "/folders/opened" && req.method === "POST") {
    const { dir } = ((await req.json()) ?? {}) as Record<string, unknown>;
    if (typeof dir !== "string" || !dir.startsWith("/")) throw new HttpError(400, "dir must be a folder's full path");
    // The same form /fs/list answers with, so /a/./b and /a/b/ are the folder /a/b, not another entry.
    const full = resolve(dir);
    let folder = false;
    try {
      folder = isDir(guardList(full));
    } catch {}
    if (!folder) throw new HttpError(400, "dir must be a folder inside your home folder");
    setHidden(full, false);
    addOpened(full);
    return Response.json(recent());
  }
  if (path === "/conversations" && get) {
    const dir = q.get("dir");
    if (!dir) throw new HttpError(400, "dir is required");
    return Response.json(conversations(dir));
  }
  // A past conversation's messages, as the chat's history, without starting a session.
  const past = path.match(/^\/conversations\/([0-9a-f-]{36})\/messages$/);
  if (past && get) {
    const dir = q.get("dir");
    if (!dir) throw new HttpError(400, "dir is required");
    const real = realDir(guard(dir));
    const msgs = await readPastMessages(real, past[1]);
    if (!msgs) throw new HttpError(404, "no such conversation in that folder");
    return Response.json(msgs);
  }
  // Workspace channels and thread bindings (channels.ts).
  if (path === "/channels" && get) {
    const dir = q.get("dir");
    const store = readChannels();
    if (dir === null) return Response.json(store);
    const ws = realDir(guard(dir));
    const scopedCoords = store.coordinators
      ? Object.fromEntries(Object.entries(store.coordinators).filter(([, m]) => realDir(m.workspace) === ws))
      : undefined;
    return Response.json({
      workspaces: Object.hasOwn(store.workspaces, ws) ? { [ws]: store.workspaces[ws] } : {},
      bindings: Object.fromEntries(Object.entries(store.bindings).filter(([, b]) => b.workspace === ws)),
      ...(scopedCoords && Object.keys(scopedCoords).length ? { coordinators: scopedCoords } : {}),
    });
  }
  if (path === "/channels" && req.method === "POST") {
    const { dir, name } = await jsonObject(req);
    if (typeof dir !== "string") throw new HttpError(400, "dir is required");
    const ws = realDir(guard(dir));
    if (!isDir(ws)) throw new HttpError(400, `not a folder: ${dir}`);
    const ch = createChannel(ws, name);
    publishChannelsNow(server);
    return Response.json(ch, { status: 201 });
  }
  if (path === "/channels/order" && req.method === "PUT") {
    const { dir, order } = await jsonObject(req);
    if (typeof dir !== "string") throw new HttpError(400, "dir is required");
    const ws = realDir(guard(dir));
    const channels = reorderChannels(ws, order);
    publishChannelsNow(server);
    return Response.json({ channels });
  }
  const coordMsgs = path.match(/^\/channels\/([^/]+)\/coordinator\/messages$/);
  if (coordMsgs && get) {
    const channelId = decodeURIComponent(coordMsgs[1]);
    const dir = q.get("dir");
    if (!dir) throw new HttpError(400, "dir is required");
    const ws = realDir(guard(dir));
    const store = readChannels();
    if (!hasChannel(store, ws, channelId)) throw new HttpError(404, "no such channel");
    const rawLimit = q.get("limit");
    let limit: number | undefined;
    if (rawLimit !== null) {
      const n = Number(rawLimit);
      if (!Number.isInteger(n) || n < 1 || n > 1000) throw new HttpError(400, "limit must be a whole number from 1 to 1000");
      limit = n;
    }
    const name = coordinatorName(ws, channelId);
    const model = store.coordinators && Object.hasOwn(store.coordinators, name) ? store.coordinators[name]?.model : undefined;
    const [running, messages] = await Promise.all([
      sessionExists(name),
      readCoordinatorMessages(ws, channelId, limit !== undefined ? { limit } : {}),
    ]);
    return Response.json({ name, running, ...(model && { model }), messages });
  }
  const coordWake = path.match(/^\/channels\/([^/]+)\/coordinator\/wake$/);
  if (coordWake && req.method === "POST") {
    const channelId = decodeURIComponent(coordWake[1]);
    const { dir } = await jsonObject(req);
    if (typeof dir !== "string") throw new HttpError(400, "dir is required");
    const ws = realDir(guard(dir));
    if (!isDir(ws)) throw new HttpError(400, `not a folder: ${dir}`);
    const store = readChannels();
    if (!hasChannel(store, ws, channelId)) throw new HttpError(404, "no such channel");
    const name = coordinatorName(ws, channelId);
    const hadMeta = !!(store.coordinators && Object.hasOwn(store.coordinators, name));
    const res = await wakeCoordinator(ws, channelId);
    if (res.woke || !hadMeta) publishChannelsNow(server);
    if (res.woke) publishSessionsNow(server);
    return Response.json(res);
  }
  const coordModel = path.match(/^\/channels\/([^/]+)\/coordinator\/model$/);
  if (coordModel && req.method === "PUT") {
    const channelId = decodeURIComponent(coordModel[1]);
    const { dir, model } = await jsonObject(req);
    if (typeof dir !== "string") throw new HttpError(400, "dir is required");
    const ws = realDir(guard(dir));
    if (!hasChannel(readChannels(), ws, channelId)) throw new HttpError(404, "no such channel");
    const name = coordinatorName(ws, channelId);
    const wasRunning = await sessionExists(name);
    const res = await setCoordinatorModel(ws, channelId, model as string | null | undefined);
    publishChannelsNow(server);
    if (wasRunning && !(await sessionExists(name))) publishSessionsNow(server);
    return Response.json(res);
  }
  const chRoute = path.match(/^\/channels\/([^/]+)$/);
  if (chRoute && req.method === "PATCH") {
    const { dir, name } = await jsonObject(req);
    if (typeof dir !== "string") throw new HttpError(400, "dir is required");
    const ws = realDir(guard(dir));
    const ch = renameChannel(ws, decodeURIComponent(chRoute[1]), name);
    publishChannelsNow(server);
    return Response.json(ch);
  }
  if (chRoute && req.method === "DELETE") {
    const dir = q.get("dir");
    if (!dir) throw new HttpError(400, "dir is required");
    const ws = realDir(guard(dir));
    const id = decodeURIComponent(chRoute[1]);
    deleteChannel(ws, id);
    const removedJobs = deleteChannelSchedules(ws, id);
    const movedPosts = moveChannelBotPosts(ws, id);
    try {
      await killChannelCoordinator(ws, id);
    } catch {}
    publishChannelsNow(server);
    publishSessionsNow(server);
    if (removedJobs > 0) publishSchedulesNow(server);
    if (movedPosts > 0) publishBotPostsNow(server);
    return new Response(null, { status: 204 });
  }
  // Scheduled jobs and bot posts (schedules.ts, scheduler.ts).
  if (path === "/schedules" && get) {
    const dir = q.get("dir");
    const ws = dir === null ? undefined : realDir(guard(dir));
    const channelId = parseChannelFilter(q.get("channelId"));
    const schedules = listSchedules({
      ...(ws !== undefined ? { workspace: ws } : {}),
      ...(channelId !== undefined ? { channelId } : {}),
    });
    const visible = new Set(schedules.map((j) => j.id));
    const runningIds = getScheduler()
      .runningIds()
      .filter((id) => visible.has(id));
    return Response.json({ schedules, runningIds });
  }
  if (path === "/schedules" && req.method === "POST") {
    const { dir, channelId, name, enabled, schedule, action } = await jsonObject(req);
    if (typeof dir !== "string") throw new HttpError(400, "dir is required");
    const ws = realDir(guard(dir));
    if (!isDir(ws)) throw new HttpError(400, `not a folder: ${dir}`);
    const targetChannel = channelId === undefined ? GENERAL_CHANNEL_ID : channelId;
    if (typeof targetChannel !== "string" || !targetChannel) throw new HttpError(400, "invalid channelId");
    if (!hasChannel(readChannels(), ws, targetChannel)) throw new HttpError(400, "no such channel");
    const validatedAction = validateAction(action);
    validatePromptHarnessKind(validatedAction);
    const job = createSchedule({
      workspace: ws,
      channelId: targetChannel,
      name,
      enabled,
      schedule,
      action: validatedAction,
    });
    publishSchedulesNow(server);
    return Response.json(job, { status: 201 });
  }
  const schedRun = path.match(/^\/schedules\/([^/]+)\/run$/);
  if (schedRun && req.method === "POST") {
    const post = await getScheduler().runNow(decodeURIComponent(schedRun[1]));
    return Response.json({ post }, { status: 202 });
  }
  const schedRoute = path.match(/^\/schedules\/([^/]+)$/);
  if (schedRoute && req.method === "PATCH") {
    const id = decodeURIComponent(schedRoute[1]);
    const body = await jsonObject(req);
    const existing = getSchedule(id);
    if (!existing) throw new HttpError(404, "no such schedule");
    if (body.channelId !== undefined) {
      if (typeof body.channelId !== "string" || !body.channelId) throw new HttpError(400, "invalid channelId");
      if (!hasChannel(readChannels(), existing.workspace, body.channelId)) throw new HttpError(400, "no such channel");
    }
    let validatedAction: JobAction | undefined;
    if (body.action !== undefined) {
      validatedAction = validateAction(body.action);
      validatePromptHarnessKind(validatedAction);
    }
    const job = updateSchedule(id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      ...(body.channelId !== undefined ? { channelId: body.channelId } : {}),
      ...(body.schedule !== undefined ? { schedule: body.schedule } : {}),
      ...(validatedAction !== undefined ? { action: validatedAction } : {}),
    });
    publishSchedulesNow(server);
    return Response.json(job);
  }
  if (schedRoute && req.method === "DELETE") {
    deleteSchedule(decodeURIComponent(schedRoute[1]));
    publishSchedulesNow(server);
    return new Response(null, { status: 204 });
  }
  if (path === "/bot-posts" && get) {
    const dir = q.get("dir");
    const ws = dir === null ? undefined : realDir(guard(dir));
    const channelId = parseChannelFilter(q.get("channelId"));
    const rawLimit = q.get("limit");
    let limit: number | undefined;
    if (rawLimit !== null) {
      if (!rawLimit.trim()) throw new HttpError(400, "limit must be a whole number from 1 to 500");
      const n = Number(rawLimit);
      if (!Number.isInteger(n) || n < 1 || n > 500) {
        throw new HttpError(400, "limit must be a whole number from 1 to 500");
      }
      limit = n;
    }
    return Response.json({
      posts: listBotPosts({
        ...(ws !== undefined ? { workspace: ws } : {}),
        ...(channelId !== undefined ? { channelId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    });
  }
  if (path === "/bot-posts/seen" && req.method === "POST") {
    const { dir, channelId, ids } = await jsonObject(req);
    if (dir === undefined && ids === undefined) {
      throw new HttpError(400, "dir or ids is required");
    }
    let ws: string | undefined;
    if (dir !== undefined) {
      if (typeof dir !== "string") throw new HttpError(400, "dir must be a string");
      ws = realDir(guard(dir));
    }
    let ch: string | undefined;
    if (channelId !== undefined) {
      if (typeof channelId !== "string") throw new HttpError(400, "invalid channelId");
      ch = parseChannelFilter(channelId);
    }
    let idList: string[] | undefined;
    if (ids !== undefined) {
      if (
        !Array.isArray(ids) ||
        !ids.length ||
        ids.length > 500 ||
        !ids.every((id) => typeof id === "string" && id.trim().length > 0)
      ) {
        throw new HttpError(400, "ids must be a non-empty list of post ids");
      }
      idList = ids as string[];
    }
    const count = markBotPostsSeen({
      ...(ws !== undefined ? { workspace: ws } : {}),
      ...(ch !== undefined ? { channelId: ch } : {}),
      ...(idList !== undefined ? { ids: idList } : {}),
    });
    if (count > 0) publishBotPostsNow(server);
    return Response.json({ count });
  }
  const botPostRoute = path.match(/^\/bot-posts\/([^/]+)$/);
  if (botPostRoute && req.method === "DELETE") {
    const id = decodeURIComponent(botPostRoute[1]);
    if (!deleteBotPost(id)) throw new HttpError(404, "no such bot post");
    publishBotPostsNow(server);
    return new Response(null, { status: 204 });
  }
  if (path === "/threads/channel" && req.method === "PUT") {
    const { dir, key, channelId, sessionName } = await jsonObject(req);
    if (typeof dir !== "string") throw new HttpError(400, "dir is required");
    if (typeof key !== "string" || typeof channelId !== "string") throw new HttpError(400, "key and channelId are required");
    if (sessionName !== undefined && typeof sessionName !== "string") throw new HttpError(400, "sessionName must be a string");
    const ws = realDir(guard(dir));
    const binding = bindThreadChannel(ws, key, channelId, sessionName ? { sessionName } : {});
    publishChannelsNow(server);
    publishSessionsNow(server);
    return Response.json(binding);
  }
  if (path === "/threads/pin" && req.method === "PUT") {
    const { dir, key, pinned, channelId, sessionName } = await jsonObject(req);
    if (typeof dir !== "string") throw new HttpError(400, "dir is required");
    if (typeof key !== "string" || typeof pinned !== "boolean") throw new HttpError(400, "key and pinned are required");
    if (channelId !== undefined && typeof channelId !== "string") throw new HttpError(400, "channelId must be a string");
    if (sessionName !== undefined && typeof sessionName !== "string") throw new HttpError(400, "sessionName must be a string");
    const ws = realDir(guard(dir));
    const binding = setThreadPin(ws, key, pinned, {
      ...(typeof channelId === "string" ? { channelId } : {}),
      ...(sessionName ? { sessionName } : {}),
    });
    publishChannelsNow(server);
    publishSessionsNow(server);
    return Response.json(binding);
  }
  // The conversation was on screen in an app: its replies so far are seen, in both apps.
  if (path === "/seen" && req.method === "POST") {
    const { sessionId } = ((await req.json()) ?? {}) as Record<string, unknown>;
    if (typeof sessionId !== "string" || !/^[0-9a-f-]{36}$/i.test(sessionId)) throw new HttpError(400, "sessionId must be a conversation id");
    const replied = repliedAtForSession(sessionId);
    if (replied && markSeen(sessionId, replied)) publishSessionsNow(server);
    return new Response(null, { status: 204 });
  }

  // Desktop and phone share one hourly run and the same saved and read items.
  if (path === "/feed" && get) return Response.json(shownFeed(undefined, undefined, undefined, { replying: isFeedReplying() }));
  if (path === "/feed" && req.method === "PUT") {
    if (phone) throw new HttpError(403, "change News from the desktop");
    const mode = (await req.json())?.mode;
    if (mode !== "digest" && mode !== "articles" && mode !== "off") throw new HttpError(400, "unknown news mode");
    const { feed } = readConfig() as { feed?: Record<string, unknown> };
    saveConfig({ feed: { ...feed, on: mode !== "off", digest: mode === "digest" } });
    feedChanged();
    if (mode === "digest") void feedTick();
    return Response.json(shownFeed(undefined, undefined, undefined, { replying: isFeedReplying() }));
  }
  if (path === "/feed/chat" && req.method === "POST") {
    const body = await jsonObject(req);
    try {
      return Response.json(
        await askNewsChat({
          text: body.text as string | undefined,
          cardId: body.cardId as string | undefined,
          retryId: body.retryId as string | undefined,
        }),
      );
    } catch (e) {
      if (e instanceof FeedChatError) throw new HttpError(e.status, e.message);
      throw e;
    }
  }
  if (path === "/feed/interests" && req.method === "PUT") {
    if (phone) throw new HttpError(403, "change News from the desktop");
    const { interests } = await jsonObject(req);
    if (!Array.isArray(interests)) throw new HttpError(400, "interests must be an array");
    saveFeedInterests(interests);
    feedChanged();
    return Response.json(shownFeed(undefined, undefined, undefined, { replying: isFeedReplying() }));
  }
  if (path === "/feed/refresh" && req.method === "POST") {
    if (phone) throw new HttpError(403, "change News from the desktop");
    return Response.json(await refreshFeed());
  }
  if (path === "/feed/seen" && req.method === "POST") {
    const { ids } = ((await req.json()) ?? {}) as Record<string, unknown>;
    if (!Array.isArray(ids) || ids.length > 500 || !ids.every((id) => typeof id === "string" && FEED_ID.test(id))) throw new HttpError(400, "ids must be card ids");
    markFeedSeen(ids as string[]);
    return new Response(null, { status: 204 });
  }
  if (path === "/feed/saved" && req.method === "POST") {
    const { id, saved } = ((await req.json()) ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || !FEED_ID.test(id) || typeof saved !== "boolean") throw new HttpError(400, "id must be a card id, and saved true or false");
    if (!setFeedSaved(id, saved)) throw new HttpError(404, "no such card");
    return new Response(null, { status: 204 });
  }

  if (path === "/chat/temp-image" && get) {
    if (phone) throw new HttpError(403, "temporary screenshots require the Mac token");
    return tempChatImage(q.get("path"));
  }

  if (path === "/fs/list" && get) {
    const p = q.get("path");
    const real = guardList(p);
    return Response.json({ ...(await listDirAsync(real)), path: resolve(p!), real });
  }
  if (path === "/fs/file" && get) return readFile(guardFile(q.get("path")));
  if (path === "/fs/file" && req.method === "PUT") {
    const real = guardFile(q.get("path"));
    const base = q.get("baseMtime");
    if (base !== null && !Number.isFinite(Number(base))) throw new HttpError(400, "baseMtime must be a number");
    const body = new Uint8Array(await req.arrayBuffer());
    return Response.json(writeFile(real, body, base === null ? undefined : Number(base)));
  }
  if (path === "/fs/file" && req.method === "DELETE") {
    await deleteEntry(guardEntry(q.get("path")));
    return new Response(null, { status: 204 });
  }
  // A rename, or a move into another folder.
  if (path === "/fs/rename" && req.method === "POST") {
    const { from, to } = ((await req.json()) ?? {}) as Record<string, unknown>;
    if (typeof from !== "string" || typeof to !== "string") throw new HttpError(400, "from and to are required");
    return Response.json(await renameEntry(guardEntry(from), guardEntry(to)));
  }
  if (path === "/fs/download" && get) return download(guardFile(q.get("path")), req.signal);
  if (path === "/fs/upload" && req.method === "PUT") {
    const r = await upload(guardFile(q.get("path")), req.body, q.get("mode") ?? "new", Number(req.headers.get("content-length") ?? 0));
    return Response.json(r, { status: 201 });
  }
  // A photo or a video for a session, from the phone's chat (uploads.ts): saved in ~/.blimp/uploads under a plain,
  // free name. Its path then goes with the message, in the chat socket's `files`.
  if (path === "/uploads" && req.method === "POST")
    return Response.json(await saveUpload(q.get("name"), req.body, Number(req.headers.get("content-length") ?? 0)), { status: 201 });
  if (path === "/fs/mkdir" && req.method === "POST") return Response.json(makeDir(guardFile(await bodyPath(req))), { status: 201 });
  if (path === "/fs/create" && req.method === "POST") return Response.json(createFile(guardFile(await bodyPath(req))), { status: 201 });
  if (path === "/fs/files" && get) {
    const root = guardList(q.get("root"));
    if (!isDir(root)) throw new HttpError(400, "root must be a folder");
    return Response.json(await listFiles(root));
  }

  return error(404, "not found");
}

function openViewSocket(ws: ServerWebSocket<ViewData>) {
  Promise.resolve()
    .then(() =>
      viewTab(
        ws.data.id,
        {
          send: (d) => void ws.send(d),
          sendFrame: (meta, data) => void ws.cork(() => (ws.send(meta), ws.send(data))),
          bufferedAmount: () => ws.getBufferedAmount(),
          close: (code, reason) => ws.close(code, reason),
        },
        ws.data.size,
      ),
    )
    .then(
      (v) => {
        if (ws.data.gone) return v.close();
        ws.data.view = v;
        for (const m of ws.data.queue.splice(0)) v.message(m);
      },
      (e) => ws.close(1011, String((e as Error).message).slice(0, 120)),
    );
}

// The ordinary terminal workers can edit files. Only an explicitly supplied
// document-only provider may handle a spec. No fallback to a chat or worker.
type DocumentTurn = (model: string, effort: string | undefined, input: SpecInput, signal: AbortSignal) => Promise<unknown>;

export function serve(documentTurn?: DocumentTurn): Server {
  checkZmxDir(); // refuse to start, rather than fail every zmx call later
  const sock = socketPath();
  mkdirSync(dirname(sock), { recursive: true });
  chmodSync(dirname(sock), 0o700);
  rmSync(sock, { force: true });
  const dir = dirname(sock);
  const token = loadToken(dir);
  async function providers(): Promise<SpecProvider[]> {
    if (!documentTurn) return [];
    const ask = documentTurn;
    return (await documentModels()).map(({ id, writer, reviewer }) => ({
      id, writer: writer.label, reviewer: reviewer.label,
      ask(review, input, signal) {
        const target = review ? reviewer : writer;
        return ask(target.model, target.effort, input, signal);
      },
    }));
  }
  const specs = new SpecRuns(dir, providers);
  const macVisualKey = visualKey(token);
  resumeProjects();
  startSeen();
  // Visuals' copies over 30 days old, and the oldest of what's over 2 GB: now, then once a day.
  cleanVisuals();
  setInterval(() => cleanVisuals(), 24 * 3600 * 1000);
  // Files the apps handed to sessions over 30 days ago, the same.
  cleanUploads();
  setInterval(() => cleanUploads(), 24 * 3600 * 1000);
  // Sockets opened with the phone token close within a second of `blimpd pair --revoke` (or a new pair).
  const phoneSockets = new Set<ServerWebSocket<WsData>>();
  setInterval(() => {
    if (!phoneSockets.size) return;
    const now = readPhoneToken(dir);
    for (const ws of phoneSockets) if (ws.data.phone !== now) ws.close(4001, "token revoked");
  }, 1000);
  const server = Bun.serve<WsData>({
    unix: sock,
    // Uploads stream to disk; the cap itself is checked as they go (files.ts).
    maxRequestBodySize: MAX_UPLOAD + 1024 * 1024,
    // The relay's GET /messages/out waits up to 25 s for texts, and POST /feed/chat can wait up to 130 s
    // (10 s page read + 120 s Claude reply). Bun closes a request quiet for its default 10 s (about 12 in
    // practice), and server.timeout() for one request does nothing on a unix socket.
    idleTimeout: 150,
    async fetch(req, server) {
      // Preflights carry no token. `*` is safe because the token isn't a cookie.
      if (req.method === "OPTIONS")
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Headers": "Authorization, Content-Type",
            "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          },
        });
      const url = new URL(req.url);
      // A visual's page and blimp's kit (visuals/http.ts), read with the visual key in the path instead of a token,
      // so the page's relative kit/ paths carry it. It reads these and nothing else; a wrong key is a 401.
      const visual = url.pathname.match(/^\/visuals\/([0-9a-f]{64})\/(.+)$/);
      if (visual && req.method === "GET") {
        const given = Buffer.from(visual[1]);
        const ok = [same(given, macVisualKey), same(given, readPhoneAuth(dir).visual)].some(Boolean);
        return ok ? await visualResponse(visual[1], visual[2], req) : error(401, "wrong or missing token");
      }
      // No CORS header on a 401: any web page could read it and learn that this port is blimp.
      const who = authorized(req, url, token, dir);
      // The widget key reads the widgets' summary and nothing else. The relay key reaches /messages/, and nothing
      // else does.
      const texting = url.pathname.startsWith("/messages/");
      if (!who || (who === "widget" && !(url.pathname === "/widget" && req.method === "GET")) || (who === "relay") !== texting) return error(401, "wrong or missing token");
      let res: Response | undefined;
      try {
        const spec = url.pathname.match(/^\/specs\/([^/]+)(?:\/(choices|stop))?$/);
        if (spec) {
          if (who !== "mac" || projectIdentity()) throw new HttpError(403, "Private desktop sessions only");
          res = await specRoute(req, spec, specs, providers);
        } else res = await route(req, url, server, typeof who === "string" ? undefined : who.phone);
      } catch (e) {
        res = errorResponse(e);
      }
      res?.headers.set("Access-Control-Allow-Origin", "*");
      return res;
    },
    websocket: {
      open(ws) {
        if (ws.data.phone) phoneSockets.add(ws);
        if (ws.data.kind === "attach") openAttach(ws as any);
        else if (ws.data.kind === "chat") openChat(ws as any);
        else if (ws.data.kind === "view") openViewSocket(ws as any);
        else openEvents(ws as any, server);
      },
      message(ws, msg) {
        if (ws.data.kind === "attach") attachMessage(ws as any, msg);
        else if (ws.data.kind === "chat") chatMessage(ws as any, msg);
        else if (ws.data.kind === "view") {
          const d = ws.data;
          if (d.view) d.view.message(String(msg));
          else d.queue.push(String(msg));
        } else eventsMessage(ws as any, msg);
      },
      drain(ws) {
        if (ws.data.kind === "view") ws.data.view?.drain();
      },
      close(ws) {
        phoneSockets.delete(ws);
        if (ws.data.kind === "attach") closeAttach(ws as any);
        else if (ws.data.kind === "chat") closeChat(ws as any);
        else if (ws.data.kind === "view") {
          ws.data.gone = true;
          ws.data.view?.close();
        } else closeEvents(ws as any);
      },
    },
  });
  chmodSync(sock, 0o600);
  onBrowserChange(() => server.publish("sessions", browserMessage()));
  // Sessions get blimp's own MCP (the show tool) from the start, and the browser's once the gate is up (it writes
  // the file again); without the gate, sessions just don't get the browser.
  writeMcpConfig(false);
  syncIntegrations();
  writeWorkerSettings(); // the workers' profile (worker.ts), written again before each worker starts
  startBrowserGate().catch((e) => console.log(`browser: ${(e as Error).message}`));
  startNaming(); // off with {"names": false} in <socket dir>/config.json
  startNotes(); // the same switch
  startDigests(); // and again
  // The feed's message for the phone's Feed button, published when it changes (a run, a summary, a seen card, the switch).
  let lastFeed = "";
  onFeedChange(() => {
    const m = feedMessage();
    if (m !== lastFeed) server.publish("sessions", (lastFeed = m));
  });
  startFeed(); // off unless {"feed": {"on": true}} in <socket dir>/config.json
  startHandoffs();
  startSiblings(); // off with {"siblings": false} in <socket dir>/config.json
  startPings(); // off with {"pings": false} or {"siblings": false} or {"names": false}
  startAssistant(); // off unless {"assistant": true} in <socket dir>/config.json
  // Whether the assistant is on, published when it changes: PUT /assistant, `blimpd assistant on | off`, or
  // config.json edited by hand, each within a second.
  let lastAssistant = assistantMessage();
  setInterval(() => {
    const m = assistantMessage();
    if (m !== lastAssistant) server.publish("sessions", (lastAssistant = m));
  }, 1000);
  startReports(); // the assistant's job updates (reports.ts): nothing while it's off or has no jobs
  startMessages(); // texting (messages/texter.ts): nothing while it's off, unless {"messages": {"on": true}}
  startCoordinators(); // channel coordinator auto-sleep + snapshot updates (coordinator.ts)
  startScheduler((changed) => {
    if (changed.schedules) publishSchedulesNow(server);
    if (changed.botPosts) publishBotPostsNow(server);
  });
  const origStop = server.stop.bind(server);
  server.stop = ((...args: Parameters<typeof server.stop>) => {
    stopScheduler();
    getScheduler().setOnChange(undefined);
    return origStop(...args);
  }) as typeof server.stop;
  // Phone notifications, and the widgets' pings: nothing runs until there's a push key and a phone that asked, or a
  // widget push token (push/watch.ts).
  startPush();
  startAccounts(); // saved Claude logins: files a new one, and switches when the one in use runs out (accounts/switcher.ts)
  startUsage(); // token usage: a scan 30 s after the start, then every 10 minutes (usage/service.ts)
  console.log(`blimpd ${pkg.version} listening on ${sock}`);
  return server;
}
