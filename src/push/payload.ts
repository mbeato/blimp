// What a notification says (docs/superpowers/specs/2026-10-20-phone-push-design.md, section 4), as Apple's JSON: the
// alert, the session as its thread (iOS groups them), and for the app `session`, `kind` and, for a permission, the
// wait's `at` and the pick and label that Yes and No answer with: the first option, and the last one that starts
// with "No" (else the last), as on the phone. A plan or a risky command comes without buttons: the app never answers
// those in one tap, so a tap opens the chat, where its review and confirm apply.
// Text goes through Apple's servers, so secrets come out first (activity.ts redact).

import { createHash } from "node:crypto";
import { basename } from "node:path";
import { redact } from "../activity";
import { workspaceHash } from "../coordinator";
import type { BotPost } from "../schedules";
import type { Session } from "../sessions";
import type { PushEvent, PushSession } from "./rule";

export type Shown = PushSession & Pick<Session, "title" | "dir" | "coordinator">;
export type Choice = { pick: number; label: string };
// The category the app gives Yes and No (Yes needs Face ID).
export const PERMISSION_CATEGORY = "permission";

// At most n characters (code points, so never half an emoji), with … when cut.
const cut = (s: string, n: number) => {
  const a = Array.from(s);
  return a.length > n ? a.slice(0, n - 1).join("").trimEnd() + "…" : s;
};

// APNs thread-id and apns-collapse-id must be ASCII and at most 64 bytes.
export const ascii64 = (s: string) => s.replace(/[^\x20-\x7e]/g, "_").slice(0, 64);

// One line of plain text from Markdown: fences, links (their words stay), headings, quotes, list marks, emphasis
// and code marks out. A single underscore stays: it's more often in a name than emphasis.
export function plainText(md: string): string {
  return md
    .replace(/^\s*```.*$/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/\*(\S[^*\n]*?)\*/g, "$1")
    .replace(/`([^`\n]*)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function pushPayload(s: Shown, e: PushEvent, reply?: string, channelName?: string): Record<string, unknown> {
  const coord = s.coordinator;
  const chName = coord ? redact(channelName || (coord.channelId === "general" ? "general" : coord.channelId)) : undefined;
  const title = coord ? cut(redact(`#${chName} coordinator`), 80) : cut(redact(s.title), 80);
  const folder = coord
    ? redact(`${basename(coord.workspace) || coord.workspace} · #${chName}`)
    : basename(s.dir) || s.dir;
  const p = s.prompt;
  const aps: Record<string, unknown> = { alert: {}, sound: "default", "thread-id": ascii64(s.name) };
  const data: Record<string, unknown> = {
    session: s.name,
    kind: e.kind,
    ...(coord && { workspace: coord.workspace, channelId: coord.channelId }),
  };
  if (e.kind === "finish") {
    const text = reply ? cut(redact(plainText(redact(reply))), 150) : "";
    aps.alert = { title: `${title} finished`, body: text || folder };
  } else if (p?.kind === "permission" && p.options.length >= 2) {
    aps.alert = { title: `${title} is waiting`, body: cut(redact(p.summary), 200) };
    if (p.tool !== "ExitPlanMode" && !p.risky) {
      const no = p.options.findLastIndex((o) => o.startsWith("No"));
      const last = no >= 0 ? no : p.options.length - 1;
      aps.category = PERMISSION_CATEGORY;
      const yes: Choice = { pick: 0, label: p.options[0] };
      Object.assign(data, { at: p.at, yes, no: { pick: last, label: p.options[last] } satisfies Choice });
    }
  } else if (p?.kind === "question" && p.questions[0]) {
    aps.alert = { title: `${title} is waiting`, body: cut(redact(p.questions[0].question), 200) };
  } else {
    aps.alert = { title: `${title} is waiting`, body: folder };
  }
  return { aps, ...data };
}

/** Stable, ASCII-only APNs thread-id (<= 64 bytes) grouping bot posts for a channel. */
export function botPostThreadId(workspace: string, channelId: string): string {
  const prefix = `bot-${workspaceHash(workspace)}-`;
  if (/^[\x20-\x7e]+$/.test(channelId) && prefix.length + channelId.length <= 64) {
    return `${prefix}${channelId}`;
  }
  return `${prefix}${createHash("sha256").update(channelId).digest("hex").slice(0, 12)}`;
}

/** Builds a redacted APNs alert payload for an attention or error scheduled bot post. */
export function botPostPushPayload(post: BotPost, channelName?: string): Record<string, unknown> {
  const chName = redact(channelName || (post.channelId === "general" ? "general" : post.channelId));
  const wsName = redact(basename(post.workspace) || post.workspace);
  const job = cut(redact(post.jobName), 60);
  const title = post.status === "error" ? `${job} failed` : `${job} needs a look`;
  const summary = cut(redact(plainText(redact(post.summary || ""))), 140);
  const body = summary ? `${wsName} · #${chName} — ${summary}` : `${wsName} · #${chName}`;
  const aps: Record<string, unknown> = {
    alert: { title, body },
    sound: "default",
    "thread-id": botPostThreadId(post.workspace, post.channelId),
  };
  return {
    aps,
    kind: "bot",
    workspace: post.workspace,
    channelId: post.channelId,
    postId: post.id,
  };
}
