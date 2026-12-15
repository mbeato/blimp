// Claude Code hooks that record each session's state in blimp's own files, as a backup for
// Claude's internal status files. `blimpd install-hooks` adds them; Claude runs `blimpd hook`.
// Codex takes hooks in the same format in ~/.codex/hooks.json and sends the same JSON, so the same
// install adds blimp's there too (`blimpd hook codex`): for Codex they are the only source of state.
// A Claude turn that ends on an API error (StopFailure) also records the error, so blimpd can tell
// when the account in use has run out. A /login that succeeded (the auth_success notice) leaves a note
// with its time and Claude folder beside the status folder, so blimpd knows a changed login file is a
// login, not a renewal.

import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { antigravityDir, antigravityRootId } from "./antigravity";
import { codexAutoApproves, codexDir } from "./codex";
import { codexPromptFromHook } from "./codexprompt";
import { enabledIntegrations, integrationsFile } from "./integrations/store";
import { promptFromHook } from "./prompt";
import { blimpDir, claudeDir, isSafeName, startedAsAntigravity } from "./sessions";
import {
  ACTIVE_WINDOW_MS,
  extractEditedPaths,
  formatOverlapWarning,
  formatWhiteboardContext,
  isEditTool,
  MAX_TOUCHED_FILES,
  normalizeRepoPath,
  readWhiteboard,
  siblingsOn,
  type TouchedFile,
  WHITEBOARD_STALE_MS,
  whiteboardFile,
  whiteboardHashOf,
} from "./siblings";
import { packPingsContext, pendingPingsFor, pingsFile, pingsOn, readPings } from "./pings";
import { appendSiblingsLog, siblingsLogFile } from "./siblings-log";
import {
  CHANNEL_SNAPSHOT_STALE_MS,
  VOICE_ANCHOR_EVERY_TURNS,
  channelSnapshotsFile,
  coordinatorVoiceAnchorFile,
  parseCoordinatorName,
  readChannelSnapshots,
  readCoordinatorVoiceAnchor,
} from "./coordinator";

const EVENTS = ["Notification", "Stop", "UserPromptSubmit", "PostToolUse", "PermissionRequest", "PreToolUse", "Elicitation", "StopFailure"];

// PreToolUse only for the question tool: it fires the moment Claude asks, and a hook on every tool call would
// add a process start to each one.
const MATCHERS: Record<string, string> = { PreToolUse: "AskUserQuestion" };

// PermissionRequest, PreToolUse(AskUserQuestion) and Elicitation fire as the prompt appears. Notification can
// come seconds later, so it's only a second signal for the same thing.
const STATES: Record<string, string> = {
  Notification: "waiting",
  PermissionRequest: "waiting",
  PreToolUse: "waiting",
  Elicitation: "waiting",
  UserPromptSubmit: "working",
  PostToolUse: "working",
  Stop: "done",
  // A turn that ended on an API error. accounts/switcher.ts reads the error from the file.
  StopFailure: "done",
};

// Claude also sends Notification for things that aren't a question, like idle_prompt (about 60 s after a
// finished turn) and auth_success. Only these mean Claude is stuck until the user answers.
const WAITING_NOTIFICATIONS = ["permission_prompt", "elicitation_dialog", "elicitation_url_dialog"];

// Codex: every tool call is work (there's no question tool), PermissionRequest is Codex asking
// before it runs something. Its own `notify` program is left alone.
const CODEX_STATES: Record<string, string> = {
  UserPromptSubmit: "working",
  PreToolUse: "working",
  PostToolUse: "working",
  PermissionRequest: "waiting",
  Stop: "done",
};

// Which file, which events, and what the hook runs: `blimpd hook` for Claude, `blimpd hook codex`.
export type HookSet = { events: string[]; matchers: Record<string, string>; arg: string };
export const CLAUDE_HOOKS: HookSet = { events: EVENTS, matchers: MATCHERS, arg: "hook" };
export const CODEX_HOOKS: HookSet = { events: Object.keys(CODEX_STATES), matchers: {}, arg: "hook codex" };
export const codexHooksFile = () => join(process.env.CODEX_HOME || join(homedir(), ".codex"), "hooks.json");

export const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

// Ours: any blimpd's hook (an older install, another path), or this exact command whatever the binary is called.
const isOurs = (h: any, command: string) =>
  typeof h?.command === "string" &&
  (h.command === command || h.command.includes("blimpd' hook") || h.command.includes("blimpd hook"));

// Merges blimp's hooks into settings.json, keeping everything else. Returns the events it added.
// New entries go at the end of each event's list: Codex remembers which hooks you trusted by their
// place in the list, so the ones already there keep theirs.
export function installHooks(blimpdPath: string, settingsPath = join(claudeDir(), "settings.json"), set = CLAUDE_HOOKS): string[] {
  const exists = existsSync(settingsPath);
  // Unreadable JSON throws here: better to stop than overwrite someone's settings.
  const settings = exists ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};
  settings.hooks ??= {};
  const command = `${shellQuote(blimpdPath)} ${set.arg}`;
  const added = [];
  for (const event of set.events) {
    const groups = (settings.hooks[event] ??= []);
    if (groups.some((g: any) => Array.isArray(g?.hooks) && g.hooks.some((h: any) => isOurs(h, command)))) continue;
    const matcher = set.matchers[event];
    groups.push({ ...(matcher && { matcher }), hooks: [{ type: "command", command, timeout: 5 }] });
    added.push(event);
  }
  if (!added.length) return added;

  const backup = settingsPath + ".blimp-backup";
  if (exists && !existsSync(backup)) copyFileSync(settingsPath, backup);
  writeSettings(settingsPath, settings);
  return added;
}

// Takes out the hooks installHooks added (any blimpd's, or this exact command) and keeps everything else.
// A group or event left empty goes too, so install then uninstall gives back the same settings.
// Returns the events it removed them from.
export function uninstallHooks(blimpdPath: string, settingsPath = join(claudeDir(), "settings.json"), set = CLAUDE_HOOKS): string[] {
  if (!existsSync(settingsPath)) return [];
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const hooks = settings.hooks;
  const command = `${shellQuote(blimpdPath)} ${set.arg}`;
  const removed = [];
  for (const event of set.events) {
    const groups = hooks?.[event];
    if (!Array.isArray(groups)) continue;
    const ours = (g: any) => Array.isArray(g?.hooks) && g.hooks.some((h: any) => isOurs(h, command));
    if (!groups.some(ours)) continue;
    const kept = groups
      .map((g: any) => (ours(g) ? { ...g, hooks: g.hooks.filter((h: any) => !isOurs(h, command)) } : g))
      .filter((g: any) => !Array.isArray(g?.hooks) || g.hooks.length);
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
    removed.push(event);
  }
  if (!removed.length) return removed;
  if (!Object.keys(hooks).length) delete settings.hooks;
  writeSettings(settingsPath, settings);
  return removed;
}

// Atomic (temp file, then rename), keeping the file's mode.
export function writeSettings(settingsPath: string, settings: unknown) {
  const exists = existsSync(settingsPath);
  mkdirSync(dirname(settingsPath), { recursive: true });
  // settings.json is often a symlink into a dotfiles repo: write its target, or the rename replaces the link.
  const target = exists ? realpathSync(settingsPath) : settingsPath;
  const mode = exists ? statSync(target).mode & 0o777 : 0o600;
  const tmp = `${target}.blimp-${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, target);
}

const MAX_WARNED_OVERLAPS = 50;
const MAX_DELIVERED_PINGS = 50;
const OVERLAP_REMIND_MS = 30 * 60_000;

// Runs inside Claude or Codex (which zmx started, so ZMX_SESSION names the session). Never fails their
// turn: any problem is swallowed. Returns optional hookSpecificOutput JSON for stdout
// with prompt context or a live file-overlap warning.
export function writeHookStatus(
  input: string,
  session: string | undefined,
  statusDir = join(blimpDir(), "status"),
  codex = false,
  loginNote = join(dirname(statusDir), "auth-success.json"), // read by accounts/store.ts readLoginNote
  codexDataDir = codexDir(),
  agyDir = antigravityDir(),
  wbFile = whiteboardFile(dirname(statusDir)),
  cfgFile = join(dirname(statusDir), "config.json"),
  pFile = pingsFile(dirname(statusDir)),
  logFile = siblingsLogFile(dirname(statusDir)),
  snapshotsFile = channelSnapshotsFile(dirname(statusDir)),
  voiceAnchorFile = coordinatorVoiceAnchorFile(dirname(statusDir)),
): string | undefined {
  let ev: any;
  try {
    ev = JSON.parse(input);
  } catch {
    return;
  }
  // Whatever the session: a /login in a session blimp didn't start counts too. It holds no secret. It
  // names the Claude folder, because a session with another (CLAUDE_CONFIG_DIR) runs this hook too.
  if (!codex && ev?.hook_event_name === "Notification" && ev.notification_type === "auth_success")
    try {
      const tmp = `${loginNote}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ at: Date.now(), dir: claudeDir() }));
      renameSync(tmp, loginNote);
    } catch {}
  // The name becomes a file name: "../x" or "a/b" must not write anywhere else.
  if (!session || !isSafeName(session)) return;
  let state = (codex ? CODEX_STATES : STATES)[ev?.hook_event_name];
  if (!state) return;
  if (
    codex &&
    ev.hook_event_name === "PermissionRequest" &&
    (ev.permission_mode === "dontAsk" ||
      ev.permission_mode === "bypassPermissions" ||
      codexAutoApproves(typeof ev.transcript_path === "string" ? ev.transcript_path : undefined, codexDataDir))
  ) {
    state = "working";
  }
  // Codex has no Notification event or question tool to tell apart.
  if (!codex && ev.hook_event_name === "Notification" && !WAITING_NOTIFICATIONS.includes(ev.notification_type)) return;
  if (!codex && ev.hook_event_name === "PreToolUse" && ev.tool_name !== MATCHERS.PreToolUse) return;
  // Claude (including GLM) and Codex launched inside agy inherit its ZMX_SESSION.
  // Claude names its transcript after the session, agy uses transcript.jsonl.
  const claude = typeof ev.transcript_path === "string" && ev.transcript_path.endsWith("/" + ev.session_id + ".jsonl");
  if ((codex || claude) && startedAsAntigravity(session, dirname(statusDir))) return;
  // Antigravity subagents share ZMX_SESSION with their parent; ignore their hooks so they don't hijack sessionId or state.
  if (!codex && typeof ev.session_id === "string" && ev.session_id && antigravityRootId(ev.session_id, agyDir) !== ev.session_id) return;
  mkdirSync(statusDir, { recursive: true, mode: 0o700 });
  const file = join(statusDir, `${session}.json`);
  // What Claude asks, for the phone. The Notification that follows a permission prompt seconds
  // later carries no details, so it keeps the prompt, and the time the wait started, already
  // recorded for this wait (the phone's answer names the wait by that time). In default mode a
  // question comes as PreToolUse then PermissionRequest: one wait, so it keeps the first time.
  let prompt = codex ? (state === "waiting" ? codexPromptFromHook(ev) : undefined) : promptFromHook(ev);
  let at = Date.now();
  let prev: any;
  try {
    prev = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  // A tool call that isn't the one waited on doesn't end the wait, as Claude still shows it (2.1.300). A
  // subagent's (in the same session, with its agent_id) ends only the subagent's own wait. The main thread's
  // ends a question only if it's the question's own call: another from the same message, like a background
  // Agent launched beside it, can finish after the question appeared. The question's PreToolUse names its
  // tool_use_id; its PermissionRequest and Notification don't, so the wait keeps it.
  const agent = typeof ev.agent_id === "string" ? ev.agent_id : undefined;
  const call = typeof ev.tool_use_id === "string" ? ev.tool_use_id : undefined;
  const waited = prev?.state === "waiting" && prev.sessionId === ev.session_id ? prev : undefined;
  if (state === "working" && waited && (agent ? waited.agent !== agent : !!call && !!waited.call && waited.call !== call)) return;
  let waitAgent = state === "waiting" ? agent : undefined;
  let waitCall = state === "waiting" && prompt?.kind === "question" ? call : undefined;
  if (state === "waiting" && (!prompt || prompt.kind === "question") && waited?.prompt) {
    if (!prompt) ({ prompt, at, agent: waitAgent, call: waitCall } = waited);
    else if (waited.prompt.kind === "question") {
      at = waited.at;
      waitCall ??= waited.call;
    }
  }
  // at is when this file was last written (what deriveState compares with Claude's file), or for a wait
  // the wait's own time. since is when the state began: each tool call while working keeps it. A file
  // from before since existed has only at.
  let since = at;
  if (state !== "waiting" && prev?.state === state && prev.sessionId === ev.session_id) {
    const t = prev.since ?? prev.at;
    if (typeof t === "number") since = t;
  }
  // Why the turn failed, for the account switcher. Only this event writes it, so the next one clears it.
  const cut = (v: unknown) => (typeof v === "string" ? v.slice(0, 300) : undefined);
  const failure =
    ev.hook_event_name === "StopFailure"
      ? { failure: typeof ev.error === "string" ? ev.error : "unknown", details: cut(ev.error_details), message: cut(ev.last_assistant_message) }
      : undefined;
  // Preserve sibling tracking state across events in the same conversation; reset on a new sessionId.
  const sameConv = prev && prev.sessionId === ev.session_id;
  const now = Date.now();
  let touchedFiles: TouchedFile[] = sameConv && Array.isArray(prev.touchedFiles)
    ? prev.touchedFiles.filter((f: any): f is TouchedFile => typeof f?.path === "string" && typeof f?.at === "number" && now - f.at <= ACTIVE_WINDOW_MS)
    : [];
  let whiteboardHash: string | undefined = sameConv && typeof prev.whiteboardHash === "string" ? prev.whiteboardHash : undefined;
  let whiteboardAt: number | undefined = sameConv && typeof prev.whiteboardAt === "number" ? prev.whiteboardAt : undefined;
  let warnedOverlaps: string[] = sameConv && Array.isArray(prev.warnedOverlaps)
    ? prev.warnedOverlaps.filter((k: unknown): k is string => typeof k === "string").slice(-MAX_WARNED_OVERLAPS)
    : [];
  let deliveredPings: string[] = sameConv && Array.isArray(prev.deliveredPings)
    ? prev.deliveredPings.filter((k: unknown): k is string => typeof k === "string").slice(-MAX_DELIVERED_PINGS)
    : [];
  let channelSnapshotHash: string | undefined =
    sameConv && typeof prev.channelSnapshotHash === "string" ? prev.channelSnapshotHash : undefined;
  let voiceAnchorTurns: number | undefined =
    sameConv && typeof prev.voiceAnchorTurns === "number" && Number.isInteger(prev.voiceAnchorTurns) && prev.voiceAnchorTurns >= 0
      ? prev.voiceAnchorTurns
      : undefined;
  let voiceAnchorToolDirty: boolean = sameConv && prev.voiceAnchorToolDirty === true;

  const isCoordinatorMain = !agent && !!parseCoordinatorName(session);
  if (isCoordinatorMain && ev.hook_event_name === "PostToolUse") {
    voiceAnchorToolDirty = true;
  }

  const editedPaths =
    ev.hook_event_name === "PostToolUse" && isEditTool(ev.tool_name)
      ? extractEditedPaths(ev.tool_name, ev.tool_input, typeof ev.cwd === "string" ? ev.cwd : undefined)
      : [];
  if (editedPaths.length) {
    const byPath = new Map<string, number>();
    for (const t of touchedFiles) byPath.set(t.path, t.at);
    for (const p of editedPaths) byPath.set(p, now);
    touchedFiles = [...byPath.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_TOUCHED_FILES)
      .map(([path, t]) => ({ path, at: t }));
    // Append-only POSIX O_APPEND log in a sibling dir so parallel Edit/Write hooks never clobber each other.
    try {
      const touchedDir = join(dirname(statusDir), "touched");
      mkdirSync(touchedDir, { recursive: true, mode: 0o700 });
      const lines = editedPaths.map((p) => JSON.stringify({ path: p, at: now, ...(ev.session_id && { sessionId: ev.session_id }) })).join("\n") + "\n";
      appendFileSync(join(touchedDir, `${session}.jsonl`), lines, { mode: 0o600 });
    } catch {}
  }

  // Advisory sibling context, relevance heads-ups, live file-overlap warning, and channel coordinator snapshots
  // (skip for subagents or when disabled/stale).
  let output: string | undefined;
  if (!agent && (ev.hook_event_name === "UserPromptSubmit" || editedPaths.length > 0)) {
    const parts: string[] = [];
    try {
      if (siblingsOn(cfgFile)) {
        const wb = readWhiteboard(wbFile);
        const freshWb = wb && now - wb.updatedAt <= WHITEBOARD_STALE_MS ? wb : undefined;
        const sw = freshWb?.bySession[session];
        if (ev.hook_event_name === "UserPromptSubmit") {
          if (freshWb && (!sw || !sw.siblings.length)) {
            whiteboardHash = undefined;
            whiteboardAt = undefined;
          } else if (sw && sw.siblings.length) {
            const hash = whiteboardHashOf(sw);
            const remind = sw.overlaps.length > 0 && now - (whiteboardAt ?? 0) >= OVERLAP_REMIND_MS;
            if (hash !== whiteboardHash || remind) {
              const ctx = formatWhiteboardContext(sw, now);
              if (ctx) {
                const reminded = hash === whiteboardHash && remind;
                whiteboardHash = hash;
                whiteboardAt = now;
                parts.push(ctx);
                appendSiblingsLog(
                  {
                    ts: now,
                    event: "whiteboard",
                    session,
                    ...(typeof ev.session_id === "string" && ev.session_id && { sessionId: ev.session_id }),
                    repo: sw.repoName,
                    siblings: sw.siblings.length,
                    overlaps: sw.overlaps.length,
                    overlapKinds: [...new Set(sw.overlaps.map((o) => o.kind))],
                    chars: ctx.length,
                    reminded,
                  },
                  logFile,
                );
              }
            }
          }
          if (pingsOn(cfgFile)) {
            const pending = pendingPingsFor(session, deliveredPings, readPings(pFile), now);
            if (pending.length) {
              const packed = packPingsContext(pending, now);
              if (packed.text) {
                parts.push(packed.text);
                for (const id of packed.deliveredIds) {
                  if (!deliveredPings.includes(id)) deliveredPings.push(id);
                }
                if (deliveredPings.length > MAX_DELIVERED_PINGS) deliveredPings = deliveredPings.slice(-MAX_DELIVERED_PINGS);
                appendSiblingsLog(
                  {
                    ts: now,
                    event: "ping-deliver",
                    session,
                    ...(typeof ev.session_id === "string" && ev.session_id && { sessionId: ev.session_id }),
                    pingIds: packed.deliveredIds,
                    fromSessions: [...new Set(pending.filter((p) => packed.deliveredIds.includes(p.id)).map((p) => p.from))],
                    chars: packed.text.length,
                  },
                  logFile,
                );
              }
            }
          }
        } else if (editedPaths.length && sw && sw.siblings.length) {
          const warnings: string[] = [];
          const warnedFiles = new Set<string>();
          const warnedWith = new Set<string>();
          let sameCheckout = false;
          for (const p of editedPaths) {
            const rel = normalizeRepoPath(p, sw.workRoot);
            if (!rel) continue;
            for (const sib of sw.siblings) {
              if (!sib.files.includes(rel)) continue;
              const key = `${sib.name}:${rel}`;
              if (warnedOverlaps.includes(key)) continue;
              warnedOverlaps.push(key);
              warnedFiles.add(rel);
              warnedWith.add(sib.name);
              if (sib.sameCheckout) sameCheckout = true;
              warnings.push(formatOverlapWarning(sib, rel, !!sib.sameCheckout, now));
            }
          }
          if (warnedOverlaps.length > MAX_WARNED_OVERLAPS) warnedOverlaps = warnedOverlaps.slice(-MAX_WARNED_OVERLAPS);
          if (warnings.length) {
            const warningText = warnings.join("\n");
            output = JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: warningText } });
            appendSiblingsLog(
              {
                ts: now,
                event: "overlap",
                session,
                ...(typeof ev.session_id === "string" && ev.session_id && { sessionId: ev.session_id }),
                repo: sw.repoName,
                files: [...warnedFiles],
                withSessions: [...warnedWith],
                sameCheckout,
                chars: warningText.length,
              },
              logFile,
            );
          }
        }
      }
    } catch {}
    if (ev.hook_event_name === "UserPromptSubmit") {
      // Tools can be deferred. Advertise only validated server IDs, never their private config.
      try {
        const ids = enabledIntegrations(integrationsFile(dirname(statusDir))).map((i) => i.id);
        if (ids.length) {
          parts.push(
            `[blimp: enabled integrations] ${ids.join(", ")}\n` +
              "For requests or links involving these services, use the matching Blimp MCP tool first unless the user specifies another method. " +
              "Search deferred tools by server name before trying the shell, browser, other APIs or asking for a login.",
          );
        }
      } catch {}
      try {
        const snaps = readChannelSnapshots(snapshotsFile);
        const snap = snaps.byCoordinator && Object.hasOwn(snaps.byCoordinator, session) ? snaps.byCoordinator[session] : undefined;
        if (snap && now - snap.updatedAt <= CHANNEL_SNAPSHOT_STALE_MS && snap.text && snap.hash !== channelSnapshotHash) {
          channelSnapshotHash = snap.hash;
          parts.push(snap.text);
        }
      } catch {}
      if (isCoordinatorMain) {
        if (voiceAnchorToolDirty || (voiceAnchorTurns !== undefined && voiceAnchorTurns >= VOICE_ANCHOR_EVERY_TURNS)) {
          try {
            const anchor = readCoordinatorVoiceAnchor(voiceAnchorFile);
            if (anchor) parts.push(anchor);
          } catch {}
          voiceAnchorTurns = 1;
          voiceAnchorToolDirty = false;
        } else if (voiceAnchorTurns === undefined) {
          // Turn 1 of a conversation already loaded blimp.md; wait for tool use or periodic refresh.
          voiceAnchorTurns = 1;
        } else {
          voiceAnchorTurns += 1;
        }
      }
      if (parts.length) {
        output = JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: parts.join("\n\n") } });
      }
    }
  }

  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify({
      state,
      at,
      since,
      sessionId: ev.session_id,
      event: ev.hook_event_name,
      ...(prompt && { prompt }),
      ...(waitAgent && { agent: waitAgent }),
      ...(waitCall && { call: waitCall }),
      ...(touchedFiles.length && { touchedFiles }),
      ...(whiteboardHash && { whiteboardHash }),
      ...(whiteboardAt !== undefined && { whiteboardAt }),
      ...(warnedOverlaps.length && { warnedOverlaps }),
      ...(deliveredPings.length && { deliveredPings }),
      ...(channelSnapshotHash && { channelSnapshotHash }),
      ...(voiceAnchorTurns !== undefined && { voiceAnchorTurns }),
      ...(voiceAnchorToolDirty && { voiceAnchorToolDirty: true }),
      ...failure,
    }),
  );
  renameSync(tmp, file); // the server never reads half a file
  return output;
}

export async function runHook(codex = false) {
  try {
    const out = writeHookStatus(await Bun.stdin.text(), process.env.ZMX_SESSION, undefined, codex);
    if (out) await Bun.write(Bun.stdout, out + "\n");
  } catch {}
  process.exit(0);
}
