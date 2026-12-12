import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { newAgyScan } from "./agychat";
import { type ChatMessage, newScan, readLast } from "./chat";
import { newCodexScan } from "./codexchat";
import { blimpDir } from "./sessions";

export type ThreadSegment = {
  kind: string;
  harness: "claude" | "glm" | "antigravity" | "codex";
  model?: string;
  label: string;
  sessionId?: string;
  logFile?: string;
  endedAt: number;
  switchedTo: string;
  handoffFile?: string;
};

export type ThreadNotice = {
  id: string;
  at: number;
  text: string;
};

export type ThreadEffort = {
  level: string;
  at: number;
};

export type ThreadModel = {
  id: string;
  at: number;
};

export type ThreadRecord = {
  title?: string;
  segments: ThreadSegment[];
  notices?: ThreadNotice[];
  effort?: ThreadEffort;
  model?: ThreadModel;
};

export type ThreadsFile = Record<string, ThreadRecord>;

export const threadsFile = () => join(blimpDir(), "threads.json");

export function readThreads(file = threadsFile()): ThreadsFile {
  const out: ThreadsFile = {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object") return out;
    for (const [name, rec] of Object.entries(raw)) {
      if (!rec || typeof rec !== "object" || !Array.isArray((rec as any).segments)) continue;
      const eff = (rec as any).effort;
      const validEffort =
        eff &&
        typeof eff === "object" &&
        !Array.isArray(eff) &&
        typeof eff.level === "string" &&
        eff.level.trim().length > 0 &&
        typeof eff.at === "number" &&
        Number.isFinite(eff.at)
          ? { level: eff.level, at: eff.at }
          : undefined;
      const mod = (rec as any).model;
      const validModel =
        mod &&
        typeof mod === "object" &&
        !Array.isArray(mod) &&
        typeof mod.id === "string" &&
        mod.id.trim().length > 0 &&
        typeof mod.at === "number" &&
        Number.isFinite(mod.at)
          ? { id: mod.id, at: mod.at }
          : undefined;
      out[name] = {
        ...(typeof (rec as any).title === "string" && { title: (rec as any).title }),
        segments: (rec as any).segments,
        ...(Array.isArray((rec as any).notices) && (rec as any).notices.length > 0 && { notices: (rec as any).notices }),
        ...(validEffort && { effort: validEffort }),
        ...(validModel && { model: validModel }),
      };
    }
  } catch {}
  return out;
}

export function saveThreads(all: ThreadsFile, file = threadsFile()): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function recordSegment(name: string, seg: ThreadSegment, title?: string, file = threadsFile()): ThreadRecord {
  const all = readThreads(file);
  const existing = all[name] ?? { segments: [] };
  const next: ThreadRecord = {
    ...(existing.title ? { title: existing.title } : title ? { title } : {}),
    segments: [...existing.segments, seg],
    ...(existing.notices?.length && { notices: existing.notices }),
    ...(existing.effort && { effort: existing.effort }),
    ...(existing.model && { model: existing.model }),
  };
  all[name] = next;
  saveThreads(all, file);
  return next;
}

export function recordInPlaceSwitch(
  name: string,
  switchedTo: string,
  at = Date.now(),
  title?: string,
  file = threadsFile(),
  customText?: string,
): ThreadRecord {
  const all = readThreads(file);
  const existing = all[name] ?? { segments: [] };
  const text = customText ?? `Switched to ${switchedTo}`;
  const notices = [...(existing.notices ?? []), { id: `sw-${at}-${Math.random().toString(36).slice(2, 6)}`, at, text }];
  const next: ThreadRecord = {
    ...(existing.title ? { title: existing.title } : title ? { title } : {}),
    segments: existing.segments,
    notices,
    ...(existing.effort && { effort: existing.effort }),
    ...(existing.model && { model: existing.model }),
  };
  all[name] = next;
  saveThreads(all, file);
  return next;
}

export function recordInPlaceNotice(name: string, text: string, at = Date.now(), title?: string, file = threadsFile()): ThreadRecord {
  return recordInPlaceSwitch(name, "", at, title, file, text);
}

function setThreadField<K extends "effort" | "model">(
  key: K,
  name: string,
  val: ThreadRecord[K] | undefined,
  title?: string,
  file = threadsFile(),
): ThreadRecord {
  const all = readThreads(file);
  const existing = all[name];
  if (!val && !existing) {
    return { ...(title && { title }), segments: [] };
  }
  const base = existing ?? { segments: [] };
  const next: ThreadRecord = {
    ...(base.title ? { title: base.title } : title ? { title } : {}),
    segments: base.segments,
    ...(base.notices?.length && { notices: base.notices }),
    ...(base.effort && { effort: base.effort }),
    ...(base.model && { model: base.model }),
  };
  if (val) next[key] = val;
  else delete next[key];
  if (!next.title && !next.segments.length && !next.notices?.length && !next.effort && !next.model) {
    delete all[name];
  } else {
    all[name] = next;
  }
  saveThreads(all, file);
  return next;
}

export function threadEffort(name: string, file = threadsFile()): { level: string; at: number } | undefined {
  return readThreads(file)[name]?.effort;
}

export function setThreadEffort(
  name: string,
  effort: { level: string; at: number } | undefined,
  title?: string,
  file = threadsFile(),
): ThreadRecord {
  return setThreadField("effort", name, effort, title, file);
}

export function threadModel(name: string, file = threadsFile()): { id: string; at: number } | undefined {
  return readThreads(file)[name]?.model;
}

export function setThreadModel(
  name: string,
  model: { id: string; at: number } | undefined,
  title?: string,
  file = threadsFile(),
): ThreadRecord {
  return setThreadField("model", name, model, title, file);
}

export function forgetThread(name: string, file = threadsFile()): void {
  const all = readThreads(file);
  if (!(name in all)) return;
  delete all[name];
  saveThreads(all, file);
}

export function pruneThreads(keepNames: Set<string>, file = threadsFile()): void {
  const all = readThreads(file);
  let changed = false;
  for (const name of Object.keys(all)) {
    if (!keepNames.has(name)) {
      delete all[name];
      changed = true;
    }
  }
  if (changed) saveThreads(all, file);
}

export function threadTitle(name: string, file = threadsFile()): string | undefined {
  return readThreads(file)[name]?.title;
}

export function threadSegmentCount(name: string, file = threadsFile()): number {
  return readThreads(file)[name]?.segments.length ?? 0;
}

function tagSegment(messages: ChatMessage[], segmentIndex: number): ChatMessage[] {
  const p = `s${segmentIndex}:`;
  return messages.map((m) => (m.id.startsWith(p) ? m : { ...m, id: `${p}${m.id}` }));
}

export function prefixMessages(messages: ChatMessage[], segmentIndex: number): ChatMessage[] {
  if (segmentIndex <= 0) return messages;
  return tagSegment(messages, segmentIndex);
}

function interleaveNotices(messages: ChatMessage[], notices: ThreadNotice[] | undefined): ChatMessage[] {
  if (!notices?.length) return messages;
  const sorted = [...notices].sort((a, b) => a.at - b.at);
  const out: ChatMessage[] = [];
  let ni = 0;
  for (const m of messages) {
    const mAt = "at" in m ? m.at : 0;
    while (ni < sorted.length && mAt > 0 && sorted[ni].at <= mAt) {
      const n = sorted[ni++];
      out.push({ id: n.id, at: n.at, role: "notice", kind: "switch", text: n.text, inPlace: true });
    }
    out.push(m);
  }
  while (ni < sorted.length) {
    const n = sorted[ni++];
    out.push({ id: n.id, at: n.at, role: "notice", kind: "switch", text: n.text, inPlace: true });
  }
  return out;
}

export async function readThreadHistory(
  name: string,
  liveMessages: ChatMessage[],
  dir: string,
  limit = 200,
  file = threadsFile(),
  stop?: () => boolean,
): Promise<ChatMessage[]> {
  const rec = readThreads(file)[name];
  if (!rec) return liveMessages.slice(-limit);

  const segCount = rec.segments.length;
  const livePrefixed = prefixMessages(liveMessages, segCount);
  const chunks: ChatMessage[][] = [livePrefixed];
  let total = livePrefixed.length;

  for (let i = segCount - 1; i >= 0 && total < limit; i--) {
    const seg = rec.segments[i];
    const divider: ChatMessage = {
      id: `seg-${i}-switch`,
      at: seg.endedAt,
      role: "notice",
      kind: "switch",
      text: `Switched to ${seg.switchedTo}`,
      ...(seg.handoffFile && { file: seg.handoffFile }),
    };
    chunks.unshift([divider]);
    total += 1;
    if (total >= limit) break;

    if (seg.logFile && existsSync(seg.logFile)) {
      const budget = limit - total;
      try {
        const scan =
          seg.harness === "codex"
            ? newCodexScan(dir)
            : seg.harness === "antigravity"
              ? newAgyScan(dir)
              : newScan(dir);
        const segMsgs = await readLast(seg.logFile, scan, budget, undefined, stop);
        const prefixed = tagSegment(segMsgs, i);
        if (prefixed.length) {
          chunks.unshift(prefixed);
          total += prefixed.length;
        }
      } catch {}
    }
  }

  const combined = interleaveNotices(chunks.flat(), rec.notices);
  return combined.length > limit ? combined.slice(-limit) : combined;
}
