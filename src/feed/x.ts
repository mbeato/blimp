// Live X search for the feed through Grok's Responses API (`x_search` server-side tool).
// Key is stored once via `blimpd xai-key <api key>` in <socket dir>/xai.json (mode 0600) or via XAI_API_KEY;
// no HTTP route ever returns it.

import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clip } from "../names";
import { blimpDir } from "../sessions";
import { FeedError, type Get } from "./net";
import type { Found } from "./store";

export const XAI_RESPONSES = "https://api.grok.com/v1/responses";
export const XAI_MODEL = "grok-4.20-0309-non-reasoning";

const DAY = 24 * 60 * 60_000;
const KEY_USAGE = "usage: blimpd xai-key <api key> | --remove";
const KEY_SHAPE = /^\S{16,256}$/;
const STATUS_PATH = /^\/([A-Za-z0-9_]{1,30})\/status\/(\d+)(?:\/.*)?$/;

export const xaiFile = (dir = blimpDir()) => join(dir, "xai.json");

export function readXaiKey(file = xaiFile()): string | undefined {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    if (typeof v?.key === "string" && KEY_SHAPE.test(v.key.trim())) return v.key.trim();
  } catch {}
  const env = process.env.XAI_API_KEY?.trim();
  return env && KEY_SHAPE.test(env) ? env : undefined;
}

export function saveXaiKey(key: string, file = xaiFile()) {
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify({ key: key.trim() }), { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function removeXaiKey(file = xaiFile()) {
  rmSync(file, { force: true });
}

// `blimpd xai-key <api key>` or `blimpd xai-key --remove`; the key is never printed.
export function runXaiKey(args: string[], dir = blimpDir()): number {
  if (args.length === 1 && args[0] === "--remove") {
    removeXaiKey(xaiFile(dir));
    console.log("xAI key removed.");
    return 0;
  }
  const [key] = args;
  if (args.length !== 1 || !KEY_SHAPE.test(key)) {
    console.error(KEY_USAGE);
    return 1;
  }
  saveXaiKey(key, xaiFile(dir));
  console.log("xAI key saved. Live X search uses it from the next hourly run.");
  return 0;
}

function normalizeStatusUrl(raw: unknown): { url: string; id: string } | undefined {
  if (typeof raw !== "string" || !URL.canParse(raw.trim())) return undefined;
  const u = new URL(raw.trim());
  const host = u.hostname.replace(/^www\./, "").toLowerCase();
  if (u.protocol !== "https:" || (host !== "x.com" && host !== "twitter.com")) return undefined;
  const m = u.pathname.match(STATUS_PATH);
  if (!m) return undefined;
  return { url: `https://x.com/${m[1]}/status/${m[2]}`, id: m[2] };
}

function extractText(data: any): string {
  if (typeof data?.output_text === "string" && data.output_text.trim()) return data.output_text;
  if (!Array.isArray(data?.output)) return "";
  const parts: string[] = [];
  for (const item of data.output) {
    if (!Array.isArray(item?.content)) continue;
    for (const block of item.content) {
      if (block?.type === "output_text" && typeof block.text === "string") parts.push(block.text);
    }
  }
  return parts.join("\n");
}

export function parseXResponse(data: any): Found[] {
  const rawText = extractText(data).trim();
  if (!rawText) throw new FeedError("invalid X search response");
  const cleaned = rawText.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
  let items: unknown;
  try {
    items = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("[");
    const end = cleaned.lastIndexOf("]");
    if (start < 0 || end <= start) throw new FeedError("invalid X search response");
    try {
      items = JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      throw new FeedError("invalid X search response");
    }
  }
  if (!Array.isArray(items)) throw new FeedError("invalid X search response");
  const found: Found[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const parsed = normalizeStatusUrl((item as any)?.url);
    if (!parsed || seen.has(parsed.id)) continue;
    const rawAuthor = typeof (item as any)?.author === "string" ? (item as any).author.trim() : "";
    const author = rawAuthor ? (rawAuthor.startsWith("@") ? rawAuthor : `@${rawAuthor}`) : "";
    const summary = typeof (item as any)?.summary === "string" ? (item as any).summary.replace(/\s+/g, " ").trim() : "";
    const rawTitle = typeof (item as any)?.title === "string" ? (item as any).title.replace(/\s+/g, " ").trim() : "";
    const title = clip(rawTitle || summary, 240);
    if (!title) continue;
    seen.add(parsed.id);
    const text = clip([author && summary ? `${author}: ${summary}` : summary || author].filter(Boolean).join(" "), 900);
    found.push({
      kind: "x",
      source: "X",
      rank: found.length + 1,
      url: parsed.url,
      title,
      ...(text && { text }),
    });
    if (found.length === 10) break;
  }
  return found;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export async function readX(get: Get, key: string, now: number): Promise<Found[]> {
  const from_date = day(now - 2 * DAY);
  // Grok's `to_date` is exclusive (00:00 UTC), so tomorrow includes all of today.
  const to_date = day(now + DAY);
  const prompt = [
    "Run exactly 2 broad semantic X searches (do not use restrictive boolean operators, and do not fetch threads or user profiles):",
    "1) major AI model releases, frontier lab announcements, research papers, and AI industry news",
    "2) coding agents, developer tools, Claude Code, Codex, MCP, local LLMs, and open-source AI tools",
    "From the posts returned, pick up to 8 notable, factual items (prefer primary lab and builder announcements; skip memes, engagement bait, promos, and unverified rumors).",
    "Return JSON only as an array with exact status URLs you actually fetched:",
    '[{"url":"https://x.com/handle/status/1234567890","author":"@handle","title":"concise factual headline","summary":"1-2 factual sentences on what was announced or found"}]',
    "Return [] if nothing notable was found.",
  ].join("\n");
  const r = await get(XAI_RESPONSES, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: XAI_MODEL,
      max_turns: 4,
      input: [{ role: "user", content: prompt }],
      tools: [{ type: "x_search", from_date, to_date }],
    }),
    timeoutMs: 45_000,
  });
  if (r.status === 401 || r.status === 403) throw new FeedError("key rejected");
  if (r.status === 429) throw new FeedError("rate limited");
  if (r.status < 200 || r.status >= 300) throw new FeedError(`answered ${r.status}`);
  let data: any;
  try {
    data = JSON.parse(r.text);
  } catch {
    throw new FeedError("couldn't read it");
  }
  return parseXResponse(data);
}
