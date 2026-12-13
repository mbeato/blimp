// Redacted append-only telemetry log for Blimp V1–V3 sibling awareness (whiteboard, file overlaps,
// semantic relevance pings, and cross-session read/send actions).
//
// Writes JSONL to ~/.blimp/siblings-log.jsonl (0o600, rotating to .1 at 5 MiB). Strictly fail-open
// so logging can never throw or stall Claude/Codex hooks or background daemon ticks.

import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Harness } from "./kinds";
import type { RelatedReason } from "./pings";
import { blimpDir } from "./sessions";
import type { OverlapKind } from "./siblings";

export const MAX_LOG_BYTES = 5 * 1024 * 1024;
export const siblingsLogFile = (dir = blimpDir()) => join(dir, "siblings-log.jsonl");

export type WhiteboardLogEvent = {
  ts: number;
  event: "whiteboard";
  session: string;
  sessionId?: string;
  repo: string;
  siblings: number;
  overlaps: number;
  overlapKinds: OverlapKind[];
  chars: number;
  reminded: boolean;
};

export type OverlapLogEvent = {
  ts: number;
  event: "overlap";
  session: string;
  sessionId?: string;
  repo: string;
  files: string[];
  withSessions: string[];
  sameCheckout: boolean;
  chars: number;
};

export type PingEvalTargetLog = {
  name: string;
  harness: Harness;
  title: string;
  branch?: string;
  reason: RelatedReason;
};

export type PingEvalLogEvent = {
  ts: number;
  event: "ping-eval";
  from: string;
  fromHarness: Harness;
  fromTitle: string;
  fromBranch?: string;
  repo: string;
  targets: PingEvalTargetLog[];
  outcome: "ping" | "none" | "error";
  durationMs: number;
  pings: { id: string; to: string; text: string }[];
  promptPreview?: string;
  replyPreview: string;
};

export type PingSkipLogEvent = {
  ts: number;
  event: "ping-skip";
  from: string;
  fromHarness: Harness;
  fromTitle: string;
  fromBranch?: string;
  repo: string;
  siblingCount: number;
  reason: "unrelated";
  promptPreview?: string;
  replyPreview: string;
};

export type PingDeliverLogEvent = {
  ts: number;
  event: "ping-deliver";
  session: string;
  sessionId?: string;
  pingIds: string[];
  fromSessions: string[];
  chars: number;
};

export type PingDismissLogEvent = {
  ts: number;
  event: "ping-dismiss";
  pingId: string;
  from: string;
  to: string;
  ageMs: number;
  wasInjected: boolean;
};

export type SiblingActionLogEvent = {
  ts: number;
  event: "sibling-action";
  action: "read" | "send";
  session?: string;
  target: string;
};

export type SiblingsLogEvent =
  | WhiteboardLogEvent
  | OverlapLogEvent
  | PingEvalLogEvent
  | PingSkipLogEvent
  | PingDeliverLogEvent
  | PingDismissLogEvent
  | SiblingActionLogEvent;

const REDACT_RULES: [RegExp, string][] = [
  [/\bsk-ant-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED:anthropic-key]"],
  [/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED:api-key]"],
  [/\b(?:gh[poasr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g, "[REDACTED:github-token]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED:aws-key]"],
  [/\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?/g, "[REDACTED:jwt]"],
  [/\bBearer\s+(?!\[REDACTED:)[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [REDACTED:bearer]"],
  [/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:)(?!\[REDACTED:)[^/\s@]{3,}(@)/gi, "$1[REDACTED:url-secret]$2"],
  [
    /\b([A-Za-z0-9_-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)["']?\s*[:=]\s*)(?!\[REDACTED:)(?:"[^"\n]{3,}(?:"|$)|'[^'\n]{3,}(?:'|$)|[^\s,;'"`)\]}]{3,})/gi,
    "$1[REDACTED:secret]",
  ],
];

export function redactText(text: string): string {
  let out = text;
  for (const [re, replacement] of REDACT_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}

export function clipRedacted(text: string, max: number): string {
  const clean = redactText(text).replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = Math.max(1, max - 1);
  const end = /[\ud800-\udbff]/.test(clean[cut - 1]) ? cut - 1 : cut;
  return clean.slice(0, end) + "…";
}

function sanitizeEvent(entry: SiblingsLogEvent): SiblingsLogEvent {
  if (entry.event === "ping-eval") {
    return {
      ...entry,
      fromTitle: clipRedacted(entry.fromTitle, 120),
      targets: entry.targets.map((t) => ({ ...t, title: clipRedacted(t.title, 120) })),
      pings: entry.pings.map((p) => ({ ...p, text: redactText(p.text) })),
      ...(entry.promptPreview !== undefined && { promptPreview: clipRedacted(entry.promptPreview, 240) }),
      replyPreview: clipRedacted(entry.replyPreview, 320),
    };
  }
  if (entry.event === "ping-skip") {
    return {
      ...entry,
      fromTitle: clipRedacted(entry.fromTitle, 120),
      ...(entry.promptPreview !== undefined && { promptPreview: clipRedacted(entry.promptPreview, 240) }),
      replyPreview: clipRedacted(entry.replyPreview, 320),
    };
  }
  return entry;
}

const ROTATE_LOCK_STALE_MS = 30_000;

function rotateIfOversized(file: string, maxBytes: number): boolean {
  try {
    if (statSync(file).size < maxBytes) return false;
  } catch {
    return false;
  }
  const lock = `${file}.rot.lock`;
  let fd: number | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fd = openSync(lock, "wx", 0o600);
      break;
    } catch (e: any) {
      if (e?.code !== "EEXIST") return false;
      try {
        if (Date.now() - statSync(lock).mtimeMs > ROTATE_LOCK_STALE_MS) {
          unlinkSync(lock);
          continue;
        }
      } catch {
        continue;
      }
      return false; // another process is currently rotating
    }
  }
  if (fd === undefined) return false;
  try {
    try {
      closeSync(fd);
    } catch {}
    if (statSync(file).size >= maxBytes) {
      renameSync(file, `${file}.1`);
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    try {
      unlinkSync(lock);
    } catch {}
  }
}

export function appendSiblingsLog(entry: SiblingsLogEvent, file = siblingsLogFile(), maxBytes = MAX_LOG_BYTES): void {
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    let existed = existsSync(file);
    if (existed && rotateIfOversized(file, maxBytes)) {
      existed = false;
    }
    const clean = sanitizeEvent(entry);
    appendFileSync(file, JSON.stringify(clean) + "\n", { mode: 0o600 });
    if (!existed) {
      try {
        chmodSync(file, 0o600);
      } catch {}
    }
  } catch {}
}

const VALID_EVENTS = new Set([
  "whiteboard",
  "overlap",
  "ping-eval",
  "ping-skip",
  "ping-deliver",
  "ping-dismiss",
  "sibling-action",
]);

function readJsonlFile(path: string, sinceMs: number | undefined, out: SiblingsLogEvent[]): void {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.ts !== "number" ||
        !Number.isFinite(parsed.ts) ||
        typeof parsed.event !== "string" ||
        !VALID_EVENTS.has(parsed.event)
      ) {
        continue;
      }
      if (sinceMs !== undefined && parsed.ts < sinceMs) continue;
      out.push(parsed as SiblingsLogEvent);
    } catch {}
  }
}

export function readSiblingsLog(file = siblingsLogFile(), opts?: { sinceMs?: number }): SiblingsLogEvent[] {
  const events: SiblingsLogEvent[] = [];
  readJsonlFile(`${file}.1`, opts?.sinceMs, events);
  readJsonlFile(file, opts?.sinceMs, events);
  events.sort((a, b) => a.ts - b.ts);
  return events;
}
