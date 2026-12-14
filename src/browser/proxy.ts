// Agent-first stdio JSON-RPC 2.0 MCP proxy for `blimpd browser-mcp`.
// Sits between the harness (stdin/stdout) and upstream `chrome-devtools-mcp`:
// - Curates `tools/list` (hides noisy DevTools tools, adds `interactiveOnly` to `take_snapshot`,
//   and registers `read_page`, `scroll_page`, and `act_on_element`).
// - Auto-heals `navigate_page` when no tab exists, attaches live `list_pages` on stale tab /
//   restart errors, appends sleeping tabs from `tabs.json` to `list_pages`, compacts large
//   snapshots to temp files, and appends `[page: <title> | <url>]` after input actions.

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const HIDDEN_UPSTREAM_TOOLS = new Set([
  "lighthouse_audit",
  "screencast_start",
  "screencast_stop",
  "set_logpoints",
]);

export type ByteSink = {
  write(chunk: string | Uint8Array): unknown;
  flush?(): unknown;
  end?(): unknown;
};

export type BrowserProxyOptions = {
  clientStdin?: ReadableStream<Uint8Array>;
  clientStdout?: ByteSink;
  upstreamStdin: ByteSink;
  upstreamStdout: ReadableStream<Uint8Array>;
  folder?: string;
  tabsFile?: string;
  tempDir?: string;
  signal?: AbortSignal;
  upstreamExited?: Promise<unknown>;
  requestTimeoutMs?: number;
  shutdownDrainMs?: number;
  onTerminateUpstream?: () => void | Promise<void>;
};

type JsonRpcId = string | number;
type JsonRpcMsg = {
  jsonrpc?: unknown;
  id?: JsonRpcId | null;
  method?: unknown;
  params?: any;
  result?: any;
  error?: any;
};

type ToolResult = {
  content?: Array<{ type: string; text?: string; [k: string]: unknown }>;
  isError?: boolean;
  [k: string]: unknown;
};

const DEFAULT_MAX_INLINE_CHARS = 24_000;
const DEFAULT_COMPACT_TARGET_CHARS = 16_000;
const DEFAULT_READ_MAX_CHARS = 12_000;
const MIN_READ_MAX_CHARS = 500;
const MAX_READ_MAX_CHARS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_DRAIN_MS = 3_000;
const ERROR_RECOVERY_LIST_TIMEOUT_MS = 2_000;
const POST_ACTION_EVAL_TIMEOUT_MS = 500;

const STALE_PAGE_ERROR_RE = /No page found|Page ids have changed|browser was restarted|reconnected/i;
const NO_PAGE_FOUND_RE = /No page found/i;
const CLICK_AT_UNAVAILABLE_RE = /unknown tool|tool .* not found|disabled|experimentalVision/i;
const POST_ACTION_FOOTER_TOOLS = new Set(["click", "click_at", "fill_form"]);

class CancelledError extends Error {
  constructor(message = "Request cancelled") {
    super(message);
    this.name = "CancelledError";
  }
}

const INTERACTIVE_OR_LANDMARK_ROLES = new Set([
  "RootWebArea",
  "WebArea",
  "document",
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "menu",
  "menubar",
  "tab",
  "tablist",
  "tabpanel",
  "switch",
  "slider",
  "spinbutton",
  "tree",
  "treeitem",
  "grid",
  "gridcell",
  "scrollbar",
  "textarea",
  "select",
  "heading",
  "banner",
  "complementary",
  "contentinfo",
  "form",
  "main",
  "navigation",
  "region",
  "search",
  "dialog",
  "alertdialog",
  "alert",
  "status",
]);

const NOISE_ROLES = new Set([
  "generic",
  "none",
  "ignored",
  "presentation",
  "StaticText",
  "InlineTextBox",
  "LineBreak",
]);

function isRecord(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function hasId(msg: unknown): msg is { id: JsonRpcId } {
  return isRecord(msg) && (typeof msg.id === "string" || typeof msg.id === "number");
}

function idKey(id: JsonRpcId): string {
  return `${typeof id}:${String(id)}`;
}

function formatRpcError(err: unknown): string {
  if (isRecord(err) && typeof err.message === "string" && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return JSON.stringify(err ?? "JSON-RPC error");
}

function extractResultText(result: unknown): string {
  if (!isRecord(result) || !Array.isArray(result.content)) return "";
  return result.content
    .filter((c) => isRecord(c) && typeof c.text === "string")
    .map((c) => c.text as string)
    .join("\n");
}

function makeToolError(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function makeToolText(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

function appendTextToToolResult(result: ToolResult, addition: string): ToolResult {
  if (!addition) return result;
  const content = Array.isArray(result.content) ? result.content.map((c) => (isRecord(c) ? { ...c } : c)) : [];
  for (let i = content.length - 1; i >= 0; i--) {
    const item = content[i];
    if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
      item.text = item.text ? `${item.text}\n${addition}` : addition;
      return { ...result, content };
    }
  }
  content.push({ type: "text", text: addition });
  return { ...result, content };
}

function replaceTextInToolResult(result: ToolResult, transform: (text: string) => string): ToolResult {
  if (!isRecord(result) || !Array.isArray(result.content)) return result;
  const content = result.content.map((item) => {
    if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
      return { ...item, text: transform(item.text) };
    }
    return item;
  });
  return { ...result, content };
}

// Reads newline-delimited and optional Content-Length: framed JSON-RPC messages from a byte stream.
export async function readJsonRpcStream(
  stream: ReadableStream<Uint8Array>,
  onMessage: (msg: unknown) => void | Promise<void>,
  onParseError?: (message: string) => void | Promise<void>,
  shouldStop?: () => boolean,
  signal?: AbortSignal,
): Promise<void> {
  const isStopped = () => Boolean(shouldStop?.() || signal?.aborted);
  if (isStopped()) return;

  const reader = stream.getReader();
  const onAbort = () => void reader.cancel().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  let buf = Buffer.alloc(0);

  const tryTake = (): { done: boolean; kind?: "json" | "error"; msg?: unknown; error?: string } => {
    let start = 0;
    while (start < buf.length && (buf[start] === 0x0d || buf[start] === 0x0a || buf[start] === 0x20 || buf[start] === 0x09)) {
      start++;
    }
    if (start > 0) buf = buf.subarray(start);
    if (buf.length === 0) return { done: false };

    const head = buf.subarray(0, Math.min(buf.length, 32)).toString("ascii");
    if (/^content-length\s*:/i.test(head)) {
      const crlf = buf.indexOf("\r\n\r\n");
      const lf = buf.indexOf("\n\n");
      let headerEnd = -1;
      let sepLen = 0;
      if (crlf >= 0 && (lf < 0 || crlf < lf)) {
        headerEnd = crlf;
        sepLen = 4;
      } else if (lf >= 0) {
        headerEnd = lf;
        sepLen = 2;
      }
      if (headerEnd < 0) return { done: false };
      const headers = buf.subarray(0, headerEnd).toString("ascii");
      const m = headers.match(/(?:^|\r?\n)content-length\s*:\s*(\d+)/i);
      if (!m) {
        buf = buf.subarray(headerEnd + sepLen);
        return { done: true, kind: "error", error: "invalid Content-Length header" };
      }
      const len = Number(m[1]);
      if (!Number.isSafeInteger(len) || len < 0 || len > 64 * 1024 * 1024) {
        buf = buf.subarray(headerEnd + sepLen);
        return { done: true, kind: "error", error: "invalid Content-Length value" };
      }
      const bodyStart = headerEnd + sepLen;
      if (buf.length < bodyStart + len) return { done: false };
      const body = buf.subarray(bodyStart, bodyStart + len).toString("utf8");
      buf = buf.subarray(bodyStart + len);
      try {
        return { done: true, kind: "json", msg: JSON.parse(body) };
      } catch {
        return { done: true, kind: "error", error: "not JSON" };
      }
    }

    const nl = buf.indexOf(0x0a);
    if (nl < 0) return { done: false };
    const line = buf.subarray(0, nl).toString("utf8").trim();
    buf = buf.subarray(nl + 1);
    if (!line) return { done: true };
    try {
      return { done: true, kind: "json", msg: JSON.parse(line) };
    } catch {
      return { done: true, kind: "error", error: "not JSON" };
    }
  };

  try {
    for (;;) {
      if (isStopped()) break;
      const { value, done } = await reader.read();
      if (value?.length) {
        buf = buf.length ? Buffer.concat([buf, value]) : Buffer.from(value);
      }
      for (;;) {
        const frame = tryTake();
        if (!frame.done) break;
        if (frame.kind === "json") await onMessage(frame.msg);
        else if (frame.kind === "error") await onParseError?.(frame.error!);
        if (isStopped()) break;
      }
      if (done || isStopped()) break;
    }
    if (!isStopped() && buf.length > 0) {
      const tail = buf.toString("utf8").trim();
      if (tail && !/^content-length\s*:/i.test(tail)) {
        try {
          await onMessage(JSON.parse(tail));
        } catch {
          await onParseError?.("not JSON");
        }
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (isStopped()) await reader.cancel().catch(() => {});
    else reader.releaseLock();
  }
}

export function makeSerializedWriter(sink: ByteSink) {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    write: (msg: unknown) => {
      const payload = JSON.stringify(msg) + "\n";
      const next = chain.then(async () => {
        await sink.write(payload);
        await sink.flush?.();
      });
      chain = next.catch(() => {});
      return next;
    },
    flush: () => chain,
  };
}

// ---- Pure exported helpers ----

/** Parses `list_pages` output into page IDs, labels, and selection state. */
export function parsePagesList(text: string): Array<{ id: number; label: string; selected: boolean }> {
  const pages: Array<{ id: number; label: string; selected: boolean }> = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^##\s+Sleeping tabs\b/i.test(line)) break;
    const m = line.match(/^\s*(\d+):\s+(.+?)\s*$/);
    if (!m) continue;
    const id = Number(m[1]);
    if (!Number.isSafeInteger(id)) continue;
    const raw = m[2];
    const selected = /(?:^|\s)\[selected\](?=\s|$)/.test(raw);
    const label = raw.replace(/\s*\[selected\](?=\s|$)/g, "").trim();
    pages.push({ id, label, selected });
  }
  return pages;
}

/** Picks the `[selected]` page ID if present, otherwise the last/highest page ID. */
export function pickDefaultPageId(text: string): number | undefined {
  const pages = parsePagesList(text);
  if (pages.length === 0) return undefined;
  const selected = pages.find((p) => p.selected);
  if (selected) return selected.id;
  return pages.reduce((best, p) => (p.id >= best.id ? p : best), pages[0]).id;
}

/** Extracts the JSON payload from `chrome-devtools-mcp` `evaluate_script` tool results. */
export function parseEvaluateResult(result: any): { ok: true; value: unknown } | { ok: false; error: string } {
  if (!isRecord(result)) return { ok: false, error: "Empty evaluate_script result" };
  if ("error" in result && !("content" in result)) {
    return { ok: false, error: formatRpcError(result.error) };
  }
  const text = extractResultText(result);
  if (result.isError === true) {
    return { ok: false, error: text.trim() || "evaluate_script failed" };
  }
  if (!text.trim()) {
    return { ok: false, error: "Empty evaluate_script result" };
  }

  const fenceMatch = text.match(/```json\r?\n/);
  if (fenceMatch && fenceMatch.index !== undefined) {
    const start = fenceMatch.index + fenceMatch[0].length;
    const rest = text.slice(start);
    const closeMatch = rest.match(/\r?\n```[ \t]*(?=\r?\n|$)/);
    if (closeMatch && closeMatch.index !== undefined) {
      const payload = rest.slice(0, closeMatch.index).trim();
      if (payload === "undefined") return { ok: true, value: undefined };
      try {
        return { ok: true, value: JSON.parse(payload) };
      } catch (e) {
        return { ok: false, error: `Invalid JSON from evaluate_script: ${(e as Error).message}` };
      }
    }
  }

  const trimmed = text.trim();
  if (trimmed === "undefined") return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false, error: trimmed };
  }
}

/** Reads sleeping tabs from `tabs.json` that belong to `folder`. */
export function readSleepingTabsForFolder(tabsFile: string, folder: string): Array<{ title: string; url: string }> {
  if (!tabsFile || !folder) return [];
  try {
    const raw = JSON.parse(readFileSync(tabsFile, "utf8"));
    if (!Array.isArray(raw)) return [];
    const out: Array<{ title: string; url: string }> = [];
    for (const row of raw) {
      if (isRecord(row) && row.asleep === true && row.folder === folder && typeof row.url === "string") {
        out.push({ title: typeof row.title === "string" ? row.title : "", url: row.url });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function isHeaderOrMetadataLine(trimmed: string): boolean {
  if (!trimmed) return true;
  if (/^#{1,6}\s/.test(trimmed)) return true;
  if (/^(?:Note:|Error:|Warning:|Saved snapshot|Element matching|Page navigated|Successfully|Get a verbose|The snapshot|\d+:\s)/.test(trimmed)) {
    return true;
  }
  return false;
}

/** Filters an accessibility snapshot to interactive controls, headings, landmarks, and headers. */
export function filterInteractiveSnapshot(text: string): string {
  const out: string[] = [];
  let prevBlank = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (!prevBlank && out.length > 0) {
        out.push("");
        prevBlank = true;
      }
      continue;
    }

    if (isHeaderOrMetadataLine(trimmed)) {
      out.push(line);
      prevBlank = false;
      continue;
    }

    const hasUid = /^uid=\S+/.test(trimmed);
    const body = hasUid ? trimmed.replace(/^uid=\S+\s*/, "") : trimmed;
    if (!body || body.startsWith('"')) {
      if (trimmed.includes("[selected in the DevTools Elements panel]") || /(?:^|\s)(?:focused|focusable|editable)(?=\s|$)/.test(body)) {
        out.push(line);
        prevBlank = false;
      }
      continue;
    }

    const role = body.split(/\s+/, 1)[0];
    if (trimmed.includes("[selected in the DevTools Elements panel]") || /(?:^|\s)(?:focused|focusable|editable)(?=\s|$)/.test(body)) {
      out.push(line);
      prevBlank = false;
      continue;
    }
    if (NOISE_ROLES.has(role)) {
      continue;
    }
    if (INTERACTIVE_OR_LANDMARK_ROLES.has(role)) {
      out.push(line);
      prevBlank = false;
      continue;
    }
    if (!hasUid && /^[A-Z]/.test(role)) {
      // Unstructured prose/header lines not matching an a11y node role are preserved.
      out.push(line);
      prevBlank = false;
    }
  }
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

function sliceOnLineBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.lastIndexOf("\n", maxChars);
  if (cut > 0) return text.slice(0, cut).trimEnd();
  return text.slice(0, maxChars).trimEnd();
}

/** Saves oversized snapshots to a `0600` temp file and returns a compacted inline view. */
export function compactSnapshotIfNeeded(
  text: string,
  opts?: { maxInlineChars?: number; compactTargetChars?: number; tempDir?: string },
): { text: string; compacted: boolean; savedPath?: string } {
  const maxInlineChars = opts?.maxInlineChars ?? DEFAULT_MAX_INLINE_CHARS;
  const compactTargetChars = opts?.compactTargetChars ?? DEFAULT_COMPACT_TARGET_CHARS;
  if (text.length <= maxInlineChars) {
    return { text, compacted: false };
  }

  let savedPath: string | undefined;
  let saveError: string | undefined;
  try {
    const dir = opts?.tempDir ?? tmpdir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    savedPath = join(dir, `blimp-snapshot-${Date.now()}-${randomBytes(8).toString("hex")}.txt`);
    writeFileSync(savedPath, text, { mode: 0o600, flag: "wx" });
    chmodSync(savedPath, 0o600);
  } catch (e) {
    savedPath = undefined;
    saveError = (e as Error)?.message ?? String(e);
  }

  const footer = savedPath
    ? `[Snapshot compacted from ${text.length} chars; full snapshot saved to ${savedPath}. Tip: use read_page, take_snapshot with selector/interactiveOnly, or read the saved file.]`
    : `[Snapshot compacted from ${text.length} chars (could not save full snapshot: ${saveError}). Tip: use read_page or take_snapshot with selector/interactiveOnly.]`;
  let body = filterInteractiveSnapshot(text).trim();
  if (!body) body = text.trim();

  const maxBodyChars =
    compactTargetChars > footer.length + 200
      ? compactTargetChars - footer.length - 1
      : compactTargetChars;

  if (body.length > maxBodyChars) {
    body = sliceOnLineBoundary(body, maxBodyChars);
  }

  return {
    text: body ? `${body}\n${footer}` : footer,
    compacted: true,
    ...(savedPath ? { savedPath } : {}),
  };
}

// ---- Tool curation definitions ----

const CUSTOM_TOOLS = [
  {
    name: "read_page",
    description:
      "Read page content, forms, and interactive controls in one fast call (walks main document, open shadow roots, and same-origin iframes). Prefer this over take_snapshot when reading content.",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        pageId: {
          type: "number",
          description: "Target page ID (auto-selects active/most recent page if omitted).",
        },
        selector: {
          type: "string",
          description: "Optional CSS selector to scope extraction to a subtree.",
        },
        maxChars: {
          type: "number",
          description: "Maximum characters of body text to return (default 12000, clamped 500..60000).",
        },
        includeLinks: {
          type: "boolean",
          description: "Include links in the interactive controls list (default true).",
        },
        includeForms: {
          type: "boolean",
          description: "Include form fields summary (default true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "scroll_page",
    description:
      "Scroll the page by direction/amount or scroll a matching element into view (pierces open shadow roots and same-origin iframes).",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      properties: {
        pageId: {
          type: "number",
          description: "Target page ID (auto-selects active/most recent page if omitted).",
        },
        direction: {
          type: "string",
          enum: ["down", "up", "top", "bottom"],
          description: 'Scroll direction (default "down").',
        },
        amount: {
          type: "number",
          description: "Distance to scroll: <= 5 is treated as a viewport fraction (e.g. 0.8), > 5 as pixels (default 0.8).",
        },
        selector: {
          type: "string",
          description: "Optional CSS selector of an element to scroll into view.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "act_on_element",
    description:
      "Click, fill, focus, or check an element directly by CSS selector, visible text, or ARIA role without needing a snapshot uid first (pierces open shadow DOM and same-origin iframes).",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["click", "fill", "focus", "check"],
          description: "Action to perform on the matched element.",
        },
        pageId: {
          type: "number",
          description: "Target page ID (auto-selects active/most recent page if omitted).",
        },
        selector: {
          type: "string",
          description: "CSS selector to match elements.",
        },
        text: {
          type: "string",
          description: "Visible text, label, placeholder, or aria-label to match.",
        },
        role: {
          type: "string",
          description: 'Optional ARIA role or tag filter (e.g. "button", "link", "textbox").',
        },
        value: {
          type: "string",
          description: 'Value to set (required for "fill"; optional "true"/"false" for "check").',
        },
        index: {
          type: "number",
          description: "0-based match index when multiple elements match (default 0).",
        },
        exact: {
          type: "boolean",
          description: "Require exact text match instead of substring match (default false).",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
];

function curateToolsListResult(result: unknown): unknown {
  if (!isRecord(result) || !Array.isArray(result.tools)) return result;
  const customNames = new Set(CUSTOM_TOOLS.map((t) => t.name));
  const curated = result.tools
    .filter((t) => isRecord(t) && typeof t.name === "string" && !HIDDEN_UPSTREAM_TOOLS.has(t.name) && !customNames.has(t.name))
    .map((t) => {
      if (t.name !== "take_snapshot") return t;
      const schema = isRecord(t.inputSchema) ? { ...t.inputSchema } : { type: "object" };
      const props = isRecord(schema.properties) ? { ...schema.properties } : {};
      props.interactiveOnly = {
        type: "boolean",
        description:
          "When true, filter the accessibility tree to interactive controls, links, inputs, headings, and landmarks (~60-80% fewer tokens).",
      };
      schema.properties = props;
      return { ...t, inputSchema: schema };
    });

  return {
    ...result,
    tools: [...curated, ...CUSTOM_TOOLS],
  };
}

// ---- Browser-side script builders ----

function buildReadPageFn(args: { selector?: string; includeLinks: boolean; includeForms: boolean }): string {
  const cfg = JSON.stringify(args);
  return `() => {
  const cfg = ${cfg};
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
  const BLOCK_TAGS = new Set([
    "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "BR", "DD", "DIV", "DL", "DT",
    "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "H1", "H2", "H3",
    "H4", "H5", "H6", "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE",
    "SECTION", "TABLE", "TR", "UL"
  ]);
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox",
    "listbox", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "tab",
    "switch", "slider", "spinbutton"
  ]);

  const isVisible = (el, win) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.hasAttribute("hidden")) return false;
    try {
      const cs = win.getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
    } catch {}
    return true;
  };

  const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim();

  const labelFor = (el, doc) => {
    const root = typeof el.getRootNode === "function" ? el.getRootNode() : doc;
    const findById = (idVal) =>
      (root && typeof root.getElementById === "function" ? root.getElementById(idVal) : null) ||
      (doc && typeof doc.getElementById === "function" ? doc.getElementById(idVal) : null);
    const findLabelForId = (idVal) => {
      if (!idVal || typeof CSS === "undefined" || !CSS.escape) return null;
      const sel = 'label[for="' + CSS.escape(idVal) + '"]';
      return (root && typeof root.querySelector === "function" ? root.querySelector(sel) : null) || doc?.querySelector(sel) || null;
    };
    const aria = el.getAttribute("aria-label");
    if (aria && norm(aria)) return norm(aria);
    const lby = el.getAttribute("aria-labelledby");
    if (lby) {
      const parts = lby.split(/\\s+/).map((id) => findById(id)?.textContent || "").map(norm).filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    if (el.labels && el.labels.length) {
      const parts = Array.from(el.labels).map((l) => norm(l.textContent)).filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    const id = el.getAttribute("id");
    const lbl = findLabelForId(id);
    if (lbl && norm(lbl.textContent)) return norm(lbl.textContent);
    const parentLabel = typeof el.closest === "function" ? el.closest("label") : null;
    if (parentLabel && norm(parentLabel.textContent)) return norm(parentLabel.textContent);
    return norm(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || el.getAttribute("name") || el.textContent || "");
  };

  const findScoped = (root, win, sel) => {
    const stack = [{ node: root, win }];
    const seen = new WeakSet();
    while (stack.length) {
      const cur = stack.pop();
      const n = cur.node;
      if (!n) continue;
      if (n.nodeType === 1) {
        if (seen.has(n)) continue;
        seen.add(n);
        if (SKIP_TAGS.has(n.tagName)) continue;
        if (n.hasAttribute("hidden")) continue;
        try {
          if (cur.win.getComputedStyle(n).display === "none") continue;
        } catch {}
        if (n.matches(sel)) return { el: n, win: cur.win };
        if (n.tagName === "IFRAME" || n.tagName === "FRAME") {
          try {
            if (n.contentDocument && n.contentDocument.documentElement) {
              stack.push({ node: n.contentDocument.documentElement, win: n.contentWindow || cur.win });
            }
          } catch {}
          continue;
        }
        if (n.shadowRoot) {
          const srKids = n.shadowRoot.children;
          for (let i = srKids.length - 1; i >= 0; i--) stack.push({ node: srKids[i], win: cur.win });
          continue;
        }
        if (n.tagName === "SLOT" && typeof n.assignedElements === "function") {
          const assigned = n.assignedElements({ flatten: true });
          const list = assigned.length ? assigned : n.children;
          for (let i = list.length - 1; i >= 0; i--) stack.push({ node: list[i], win: cur.win });
          continue;
        }
        const children = n.children;
        for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], win: cur.win });
        continue;
      }
      const fragChildren = n.children || [];
      for (let i = fragChildren.length - 1; i >= 0; i--) stack.push({ node: fragChildren[i], win: cur.win });
    }
    return null;
  };

  let startEl = document.body || document.documentElement;
  let startWin = window;
  if (cfg.selector) {
    try {
      document.createElement("div").matches(cfg.selector);
    } catch (e) {
      return { ok: false, error: "Invalid CSS selector: " + (e?.message || String(e)) };
    }
    const found = findScoped(document.documentElement, window, cfg.selector);
    if (!found) {
      return { ok: false, error: "No element matching selector: " + cfg.selector };
    }
    startEl = found.el;
    startWin = found.win;
  }

  const textParts = [];
  const forms = [];
  const interactive = [];
  let interactiveTotal = 0;
  const seenInteractive = new WeakSet();
  const seenElements = new WeakSet();

  const recordFormAndInteractive = (el, win) => {
    const doc = el.ownerDocument;
    const tag = el.tagName;
    const roleAttr = (el.getAttribute("role") || "").toLowerCase();

    if (cfg.includeForms && (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT")) {
      const inputType = (el.getAttribute("type") || el.type || tag.toLowerCase()).toLowerCase();
      if (inputType !== "hidden") {
        const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
        let textSecurity = false;
        try {
          const wts = win.getComputedStyle(el).webkitTextSecurity;
          textSecurity = Boolean(wts && wts !== "none");
        } catch {}
        const sensitive =
          inputType === "password" ||
          ac.includes("password") ||
          ac.includes("cc-") ||
          ac.includes("one-time-code") ||
          textSecurity;
        let val = "";
        if (sensitive) {
          val = "[redacted]";
        } else if (tag === "INPUT" && (inputType === "checkbox" || inputType === "radio")) {
          val = el.checked ? "checked" : "unchecked";
        } else if (tag === "SELECT") {
          const opt = el.selectedOptions && el.selectedOptions[0];
          val = norm(opt ? opt.textContent || opt.value : el.value || "");
        } else {
          val = String(el.value ?? "").slice(0, 200);
        }
        forms.push({
          tag: tag.toLowerCase(),
          type: inputType,
          name: el.getAttribute("name") || "",
          label: labelFor(el, doc).slice(0, 120),
          value: val,
          disabled: Boolean(el.disabled),
          required: Boolean(el.required),
        });
      }
    }

    const isLink = tag === "A" && el.hasAttribute("href") || roleAttr === "link";
    const isFormCtrl = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    const isBtn = tag === "BUTTON" || tag === "SUMMARY" || (tag === "INPUT" && ["button", "submit", "reset"].includes((el.type || "").toLowerCase()));
    const isRole = INTERACTIVE_ROLES.has(roleAttr);
    const hasTabIndex = el.hasAttribute("tabindex") && el.getAttribute("tabindex") !== "-1";

    if ((isBtn || isLink || isFormCtrl || isRole || hasTabIndex) && !seenInteractive.has(el)) {
      if (isLink && !cfg.includeLinks) return;
      seenInteractive.add(el);
      interactiveTotal++;
      if (interactive.length < 80) {
        const role = roleAttr || (isBtn ? "button" : isLink ? "link" : tag.toLowerCase());
        const lbl = labelFor(el, doc).slice(0, 120);
        const href = isLink ? (el.getAttribute("href") || "").slice(0, 200) : "";
        interactive.push({
          tag: tag.toLowerCase(),
          role,
          label: lbl,
          ...(href ? { href } : {}),
          ...(el.disabled ? { disabled: true } : {}),
        });
      }
    }
  };

  const walk = (node, win) => {
    if (!node) return;
    if (node.nodeType === 3) {
      const t = node.nodeValue || "";
      if (t) textParts.push(t);
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    if (node.nodeType === 1) {
      if (seenElements.has(node)) return;
      seenElements.add(node);
      if (SKIP_TAGS.has(node.tagName)) return;
      if (!isVisible(node, win)) return;
      if (node.tagName === "OPTION") return;

      recordFormAndInteractive(node, win);
      if (node.tagName === "TEXTAREA") return;

      if (node.tagName === "IFRAME" || node.tagName === "FRAME") {
        let doc = null;
        try {
          doc = node.contentDocument;
        } catch {
          doc = null;
        }
        if (doc && doc.documentElement) {
          textParts.push("\\n");
          walk(doc.body || doc.documentElement, node.contentWindow || win);
          textParts.push("\\n");
        } else {
          const rawSrc = node.getAttribute("src") || "";
          let desc = rawSrc;
          try {
            if (rawSrc) {
              const origin = new URL(rawSrc, win.location.href).origin;
              if (origin && origin !== "null") desc = origin;
            }
          } catch {}
          textParts.push("\\n[cross-origin iframe: " + (desc || "unknown") + "]\\n");
        }
        return;
      }

      const isBlock = BLOCK_TAGS.has(node.tagName);
      if (isBlock) textParts.push("\\n");
      if (node.tagName === "TD" || node.tagName === "TH") textParts.push(" ");

      if (node.shadowRoot) {
        const srChildren = node.shadowRoot.childNodes;
        for (let i = 0; i < srChildren.length; i++) walk(srChildren[i], win);
      } else if (node.tagName === "SLOT" && typeof node.assignedNodes === "function") {
        const assigned = node.assignedNodes({ flatten: true });
        const list = assigned.length ? assigned : node.childNodes;
        for (let i = 0; i < list.length; i++) walk(list[i], win);
      } else {
        const children = node.childNodes;
        for (let i = 0; i < children.length; i++) walk(children[i], win);
      }
      if (isBlock) textParts.push("\\n");
      return;
    }
    const fragChildren = node.childNodes;
    for (let i = 0; i < fragChildren.length; i++) walk(fragChildren[i], win);
  };

  if (startEl) walk(startEl, startWin);

  const cleanedText = textParts
    .join("")
    .replace(/[ \\t\\r\\f\\v]+/g, " ")
    .replace(/ *\\n */g, "\\n")
    .replace(/\\n{3,}/g, "\\n\\n")
    .trim();

  const maxY = Math.max(0, Math.round(document.documentElement.scrollHeight - window.innerHeight));
  const y = Math.round(window.scrollY);
  const pct = maxY > 0 ? Math.min(100, Math.max(0, Math.round((y / maxY) * 100))) : 100;

  return {
    ok: true,
    url: location.href,
    title: document.title || "",
    viewport: { w: window.innerWidth, h: window.innerHeight },
    scroll: { y, maxY, pct },
    text: cleanedText,
    forms,
    interactive,
    interactiveTotal,
  };
}`;
}

function buildScrollPageFn(args: { direction: string; amount: number; selector?: string }): string {
  const cfg = JSON.stringify(args);
  return `async () => {
  const cfg = ${cfg};
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
  const findScoped = (root, win, sel) => {
    const stack = [{ node: root, win, frameChain: [] }];
    const seen = new WeakSet();
    while (stack.length) {
      const cur = stack.pop();
      const n = cur.node;
      if (!n) continue;
      if (n.nodeType === 1) {
        if (seen.has(n)) continue;
        seen.add(n);
        if (SKIP_TAGS.has(n.tagName)) continue;
        if (n.hasAttribute("hidden")) continue;
        try {
          if (cur.win.getComputedStyle(n).display === "none") continue;
        } catch {}
        if (n.matches(sel)) return { el: n, frameChain: cur.frameChain };
        if (n.tagName === "IFRAME" || n.tagName === "FRAME") {
          try {
            if (n.contentDocument && n.contentDocument.documentElement) {
              stack.push({
                node: n.contentDocument.documentElement,
                win: n.contentWindow || cur.win,
                frameChain: [...cur.frameChain, n],
              });
            }
          } catch {}
          continue;
        }
        if (n.shadowRoot) {
          const srKids = n.shadowRoot.children;
          for (let i = srKids.length - 1; i >= 0; i--) stack.push({ node: srKids[i], win: cur.win, frameChain: cur.frameChain });
          continue;
        }
        if (n.tagName === "SLOT" && typeof n.assignedElements === "function") {
          const assigned = n.assignedElements({ flatten: true });
          const list = assigned.length ? assigned : n.children;
          for (let i = list.length - 1; i >= 0; i--) stack.push({ node: list[i], win: cur.win, frameChain: cur.frameChain });
          continue;
        }
        const children = n.children;
        for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], win: cur.win, frameChain: cur.frameChain });
        continue;
      }
      const fragKids = n.children || [];
      for (let i = fragKids.length - 1; i >= 0; i--) stack.push({ node: fragKids[i], win: cur.win, frameChain: cur.frameChain });
    }
    return null;
  };

  if (cfg.selector) {
    try {
      document.createElement("div").matches(cfg.selector);
    } catch (e) {
      return { ok: false, error: "Invalid CSS selector: " + (e?.message || String(e)) };
    }
    const found = findScoped(document.documentElement, window, cfg.selector);
    if (!found) {
      return { ok: false, error: "No element matching selector: " + cfg.selector };
    }
    for (const frameEl of found.frameChain) {
      try { frameEl.scrollIntoView({ behavior: "instant", block: "nearest", inline: "nearest" }); } catch {}
    }
    found.el.scrollIntoView({ behavior: "instant", block: "center", inline: "nearest" });
  } else {
    const dist = cfg.amount <= 5 ? Math.round(window.innerHeight * cfg.amount) : Math.round(cfg.amount);
    if (cfg.direction === "top") {
      window.scrollTo({ top: 0, behavior: "instant" });
    } else if (cfg.direction === "bottom") {
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
    } else if (cfg.direction === "up") {
      window.scrollBy({ top: -dist, behavior: "instant" });
    } else {
      window.scrollBy({ top: dist, behavior: "instant" });
    }
  }

  if (!document.hidden) {
    await new Promise((resolve) => {
      let timer;
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(done, 50);
      requestAnimationFrame(done);
    });
  }
  const y = Math.round(window.scrollY);
  const maxY = Math.max(0, Math.round(document.documentElement.scrollHeight - window.innerHeight));
  const pct = maxY > 0 ? Math.min(100, Math.max(0, Math.round((y / maxY) * 100))) : 100;
  return {
    ok: true,
    title: document.title || "(untitled)",
    url: location.href,
    y,
    maxY,
    pct,
    atTop: y <= 1,
    atBottom: maxY === 0 || y >= maxY - 1,
  };
}`;
}

function buildActOnElementFn(args: {
  action: "click" | "fill" | "focus" | "check";
  selector?: string;
  text?: string;
  role?: string;
  value?: string;
  index: number;
  exact: boolean;
  forceDomClick?: boolean;
}): string {
  const cfg = JSON.stringify(args);
  return `() => {
  const cfg = ${cfg};
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox",
    "listbox", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "tab",
    "switch", "slider", "spinbutton"
  ]);
  const norm = (s) => String(s || "").replace(/\\s+/g, " ").trim();

  if (cfg.selector) {
    try {
      document.createElement("div").matches(cfg.selector);
    } catch (e) {
      return { ok: false, error: "Invalid CSS selector: " + (e?.message || String(e)), url: location.href, title: document.title || "" };
    }
  }

  const canDescend = (el, win) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.hasAttribute("hidden")) return false;
    try {
      const cs = win.getComputedStyle(el);
      if (cs.display === "none") return false;
    } catch {}
    return true;
  };

  const isMatchable = (el, win) => {
    try {
      const cs = win.getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
    } catch {
      return false;
    }
    return true;
  };

  const safeFocus = (target) => {
    if (typeof target.focus === "function") target.focus();
  };

  const safeClick = (target, targetWin) => {
    if (typeof target.click === "function") {
      target.click();
    } else {
      target.dispatchEvent(new targetWin.MouseEvent("click", { bubbles: true, cancelable: true, composed: true, view: targetWin }));
    }
  };

  const implicitRole = (el) => {
    const explicit = (el.getAttribute("role") || "").toLowerCase().trim();
    if (explicit) return explicit;
    const tag = el.tagName;
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "A" && el.hasAttribute("href")) return "link";
    if (tag === "SELECT") return "combobox";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "OPTION") return "option";
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "INPUT") {
      const t = (el.getAttribute("type") || el.type || "text").toLowerCase();
      if (t === "button" || t === "submit" || t === "reset") return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "search") return "searchbox";
      return "textbox";
    }
    return "";
  };

  const isInteractive = (el) => {
    const role = implicitRole(el);
    if (INTERACTIVE_ROLES.has(role)) return true;
    const tag = el.tagName;
    if (tag === "BUTTON" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || tag === "SUMMARY" || tag === "OPTION") return true;
    if (tag === "A" && el.hasAttribute("href")) return true;
    if (el.hasAttribute("onclick") || el.isContentEditable) return true;
    const ti = el.getAttribute("tabindex");
    return ti !== null && ti !== "-1";
  };

  const getTexts = (el, doc) => {
    const out = [];
    const push = (v) => {
      const n = norm(v);
      if (n) out.push(n);
    };
    const root = typeof el.getRootNode === "function" ? el.getRootNode() : doc;
    const findById = (idVal) =>
      (root && typeof root.getElementById === "function" ? root.getElementById(idVal) : null) ||
      (doc && typeof doc.getElementById === "function" ? doc.getElementById(idVal) : null);
    const findLabelForId = (idVal) => {
      if (!idVal || typeof CSS === "undefined" || !CSS.escape) return null;
      const sel = 'label[for="' + CSS.escape(idVal) + '"]';
      return (root && typeof root.querySelector === "function" ? root.querySelector(sel) : null) || doc?.querySelector(sel) || null;
    };

    push(el.getAttribute("aria-label"));
    const lby = el.getAttribute("aria-labelledby");
    if (lby) {
      push(lby.split(/\\s+/).map((id) => findById(id)?.textContent || "").join(" "));
    }
    if (el.labels && el.labels.length) {
      for (const lbl of el.labels) push(lbl.textContent);
    }
    const id = el.getAttribute("id");
    const lbl = findLabelForId(id);
    if (lbl) push(lbl.textContent);
    push(el.getAttribute("placeholder"));
    push(el.getAttribute("title"));
    push(el.getAttribute("alt"));
    if (el.tagName === "INPUT" && ["button", "submit", "reset"].includes((el.type || "").toLowerCase())) {
      push(el.value);
    }
    const rendered = typeof el.innerText === "string" ? norm(el.innerText) : "";
    if (rendered) {
      out.push(rendered);
    } else if (el.tagName !== "BODY" && el.tagName !== "HTML" && !el.querySelector("script,style,noscript,template")) {
      push(el.textContent);
    }
    return out;
  };

  const matchesText = (el, doc, needle, exact) => {
    const candidates = getTexts(el, doc);
    if (exact) return candidates.some((c) => c === needle);
    const low = needle.toLowerCase();
    return candidates.some((c) => c.toLowerCase().includes(low));
  };

  const entries = [];
  const visited = new WeakSet();

  const collect = (root, win, doc, frameChain) => {
    if (!root) return;
    if (root.nodeType === 1) {
      if (visited.has(root)) return;
      visited.add(root);
      if (SKIP_TAGS.has(root.tagName)) return;
      if (!canDescend(root, win)) return;

      if (isMatchable(root, win)) {
        entries.push({ el: root, win, doc, frameChain });
      }

      if (root.tagName === "IFRAME" || root.tagName === "FRAME") {
        try {
          const cDoc = root.contentDocument;
          const cWin = root.contentWindow;
          if (cDoc && cDoc.documentElement && cWin) {
            collect(cDoc.documentElement, cWin, cDoc, [...frameChain, { frame: root, win }]);
          }
        } catch {}
        return;
      }

      if (root.shadowRoot) {
        const srKids = root.shadowRoot.children;
        for (let i = 0; i < srKids.length; i++) collect(srKids[i], win, doc, frameChain);
      } else if (root.tagName === "SLOT" && typeof root.assignedElements === "function") {
        const assigned = root.assignedElements({ flatten: true });
        const list = assigned.length ? assigned : root.children;
        for (let i = 0; i < list.length; i++) collect(list[i], win, doc, frameChain);
      } else {
        const kids = root.children;
        for (let i = 0; i < kids.length; i++) collect(kids[i], win, doc, frameChain);
      }
      return;
    }
    const kids = root.children || [];
    for (let i = 0; i < kids.length; i++) collect(kids[i], win, doc, frameChain);
  };

  collect(document.documentElement, window, document, []);

  const roleNeedle = cfg.role ? norm(cfg.role).toLowerCase() : "";
  const textNeedle = cfg.text ? norm(cfg.text) : "";

  let matched = entries.filter((entry) => {
    const el = entry.el;
    if (cfg.selector && !el.matches(cfg.selector)) return false;
    if (roleNeedle) {
      const ir = implicitRole(el);
      if (ir !== roleNeedle && el.tagName.toLowerCase() !== roleNeedle) return false;
    }
    if (textNeedle && !matchesText(el, entry.doc, textNeedle, cfg.exact)) return false;
    return true;
  });

  const strictContains = (a, b) => {
    if (a.el === b.el) return false;
    if (a.doc === b.doc && a.el.getRootNode() === b.el.getRootNode() && a.el.contains(b.el)) return true;
    let root = b.el.getRootNode();
    while (root && root.host) {
      if (root.host === a.el || (a.el.getRootNode() === root.host.getRootNode() && a.el.contains(root.host))) return true;
      root = root.host.getRootNode();
    }
    for (const fc of b.frameChain) {
      if (fc.frame === a.el || (a.el.getRootNode() === fc.frame.getRootNode() && a.el.contains(fc.frame))) return true;
    }
    return false;
  };

  if (textNeedle && !cfg.selector && matched.length > 1) {
    const interactiveOnly = matched.filter((m) => isInteractive(m.el));
    const pool = interactiveOnly.length > 0 ? interactiveOnly : matched;
    matched = pool.filter((a) => !pool.some((b) => strictContains(a, b)));
  }

  const sampleInteractive = () => {
    const out = [];
    for (const entry of entries) {
      if (!isInteractive(entry.el)) continue;
      const role = implicitRole(entry.el) || entry.el.tagName.toLowerCase();
      const texts = getTexts(entry.el, entry.doc);
      const label = texts[0] ? texts[0].slice(0, 80) : "";
      out.push({ role, tag: entry.el.tagName.toLowerCase(), label });
      if (out.length >= 10) break;
    }
    return out;
  };

  if (matched.length === 0) {
    return {
      ok: false,
      count: 0,
      sampleInteractive: sampleInteractive(),
      url: location.href,
      title: document.title || "",
    };
  }

  if (cfg.index >= matched.length) {
    return {
      ok: false,
      error: "Match index " + cfg.index + " out of range (matched " + matched.length + " element(s)).",
      count: matched.length,
      sampleInteractive: sampleInteractive(),
      url: location.href,
      title: document.title || "",
    };
  }

  const chosen = matched[cfg.index];
  const el = chosen.el;
  const win = chosen.win;

  for (const fc of chosen.frameChain) {
    try { fc.frame.scrollIntoView({ behavior: "instant", block: "nearest", inline: "nearest" }); } catch {}
  }
  try { el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" }); } catch {}

  let offsetX = 0;
  let offsetY = 0;
  let clipLeft = 0;
  let clipTop = 0;
  let clipRight = window.innerWidth;
  let clipBottom = window.innerHeight;
  for (const fc of chosen.frameChain) {
    const r = fc.frame.getBoundingClientRect();
    const cs = fc.win.getComputedStyle(fc.frame);
    const bl = parseFloat(cs.borderLeftWidth) || 0;
    const bt = parseFloat(cs.borderTopWidth) || 0;
    const br = parseFloat(cs.borderRightWidth) || 0;
    const bb = parseFloat(cs.borderBottomWidth) || 0;
    const pl = parseFloat(cs.paddingLeft) || 0;
    const pt = parseFloat(cs.paddingTop) || 0;
    const pr = parseFloat(cs.paddingRight) || 0;
    const pb = parseFloat(cs.paddingBottom) || 0;
    const contentLeft = offsetX + r.left + bl + pl;
    const contentTop = offsetY + r.top + bt + pt;
    const contentRight = offsetX + r.right - br - pr;
    const contentBottom = offsetY + r.bottom - bb - pb;
    clipLeft = Math.max(clipLeft, contentLeft);
    clipTop = Math.max(clipTop, contentTop);
    clipRight = Math.min(clipRight, contentRight);
    clipBottom = Math.min(clipBottom, contentBottom);
    offsetX = contentLeft;
    offsetY = contentTop;
  }
  const rect = el.getBoundingClientRect();
  const x = offsetX + rect.left + rect.width / 2;
  const y = offsetY + rect.top + rect.height / 2;
  const inViewport =
    rect.width > 0 &&
    rect.height > 0 &&
    clipRight > clipLeft &&
    clipBottom > clipTop &&
    x >= clipLeft &&
    y >= clipTop &&
    x <= clipRight &&
    y <= clipBottom;
  const desc = (implicitRole(el) || el.tagName.toLowerCase()) + (getTexts(el, chosen.doc)[0] ? ' "' + getTexts(el, chosen.doc)[0].slice(0, 60) + '"' : "");

  if (cfg.action === "click") {
    if (inViewport && !cfg.forceDomClick) {
      return {
        ok: true,
        action: "click",
        needClickAt: true,
        x,
        y,
        count: matched.length,
        desc,
        url: location.href,
        title: document.title || "",
      };
    }
    safeClick(el, win);
    return {
      ok: true,
      action: "click",
      needClickAt: false,
      domClicked: true,
      count: matched.length,
      desc,
      url: location.href,
      title: document.title || "",
    };
  }

  if (cfg.action === "focus") {
    safeFocus(el);
    return {
      ok: true,
      action: "focus",
      count: matched.length,
      desc,
      url: location.href,
      title: document.title || "",
    };
  }

  if (cfg.action === "fill") {
    const val = String(cfg.value ?? "");
    safeFocus(el);
    if (el instanceof win.HTMLInputElement) {
      const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")?.set;
      if (setter) setter.call(el, val);
      else el.value = val;
    } else if (el instanceof win.HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")?.set;
      if (setter) setter.call(el, val);
      else el.value = val;
    } else if (el instanceof win.HTMLSelectElement) {
      const opt = Array.from(el.options).find((o) => o.value === val || norm(o.textContent) === norm(val));
      const targetVal = opt ? opt.value : val;
      const setter = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, "value")?.set;
      if (setter) setter.call(el, targetVal);
      else el.value = targetVal;
    } else if (el.isContentEditable) {
      el.textContent = val;
    } else {
      return {
        ok: false,
        error: "Matched element <" + el.tagName.toLowerCase() + "> is not fillable.",
        count: matched.length,
        url: location.href,
        title: document.title || "",
      };
    }
    el.dispatchEvent(new win.Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new win.Event("change", { bubbles: true }));
    return {
      ok: true,
      action: "fill",
      count: matched.length,
      desc,
      url: location.href,
      title: document.title || "",
    };
  }

  if (cfg.action === "check") {
    const desired = cfg.value === undefined ? true : cfg.value !== "false";
    safeFocus(el);
    if (el instanceof win.HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
      if (el.checked !== desired) {
        safeClick(el, win);
        if (el.checked !== desired) {
          const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "checked")?.set;
          if (setter) setter.call(el, desired);
          else el.checked = desired;
          el.dispatchEvent(new win.Event("input", { bubbles: true, composed: true }));
          el.dispatchEvent(new win.Event("change", { bubbles: true }));
        }
      }
    } else if (["checkbox", "switch", "radio"].includes(implicitRole(el))) {
      const current = el.getAttribute("aria-checked") === "true";
      if (current !== desired) safeClick(el, win);
    } else {
      return {
        ok: false,
        error: "Matched element <" + el.tagName.toLowerCase() + "> is not checkable.",
        count: matched.length,
        url: location.href,
        title: document.title || "",
      };
    }
    return {
      ok: true,
      action: "check",
      checked: desired,
      count: matched.length,
      desc,
      url: location.href,
      title: document.title || "",
    };
  }

  return { ok: false, error: "Unsupported action: " + cfg.action, url: location.href, title: document.title || "" };
}`;
}

function formatReadPageOutput(
  data: Record<string, any>,
  maxChars: number,
  includeLinks: boolean,
  includeForms: boolean,
): string {
  const url = String(data.url ?? "");
  const title = String(data.title || "(untitled)");
  const vw = data.viewport?.w ?? 0;
  const vh = data.viewport?.h ?? 0;
  const sy = data.scroll?.y ?? 0;
  const maxY = data.scroll?.maxY ?? 0;
  const pct = data.scroll?.pct ?? 100;

  const lines: string[] = [
    `URL: ${url}`,
    `Title: ${title}`,
    `Viewport: ${vw}x${vh} | Scroll: ${sy}/${maxY} (${pct}%)`,
  ];

  const forms = Array.isArray(data.forms) ? data.forms : [];
  if (includeForms && forms.length > 0) {
    lines.push("", `## Forms (${forms.length})`);
    for (const f of forms) {
      const flags = [f.required ? "required" : "", f.disabled ? "disabled" : ""].filter(Boolean).join(", ");
      const lbl = f.label || f.name || f.type || "field";
      const val = typeof f.value === "string" ? f.value : "";
      lines.push(`- [${f.type || f.tag}] ${lbl}: ${JSON.stringify(val)}${flags ? ` (${flags})` : ""}`);
    }
  }

  const interactive = Array.isArray(data.interactive) ? data.interactive : [];
  const totalInt = typeof data.interactiveTotal === "number" ? data.interactiveTotal : interactive.length;
  if (interactive.length > 0) {
    lines.push("", `## Interactive (${interactive.length}${totalInt > interactive.length ? ` of ${totalInt}` : ""})`);
    for (const item of interactive) {
      const lbl = item.label ? ` "${item.label}"` : "";
      const href = includeLinks && item.href ? ` -> ${item.href}` : "";
      const dis = item.disabled ? " [disabled]" : "";
      lines.push(`- [${item.role || item.tag}]${lbl}${href}${dis}`);
    }
  }

  let bodyText = String(data.text ?? "");
  if (bodyText.length > maxChars) {
    const total = bodyText.length;
    bodyText = `${bodyText.slice(0, maxChars)}\n...[truncated at ${maxChars}/${total} chars — pass selector or higher maxChars up to ${MAX_READ_MAX_CHARS} to read more]`;
  }
  lines.push("", "## Text", bodyText || "(no visible text)");
  return lines.join("\n");
}

function formatZeroMatchDiagnostic(data: Record<string, any>, args: Record<string, any>): string {
  const targetDesc = [
    args.selector ? `selector=${JSON.stringify(args.selector)}` : "",
    args.text ? `text=${JSON.stringify(args.text)}` : "",
    args.role ? `role=${JSON.stringify(args.role)}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const header = data.error
    ? String(data.error)
    : `No visible element matched (${targetDesc}).`;
  const samples = Array.isArray(data.sampleInteractive) ? data.sampleInteractive : [];
  const lines = [header];
  if (samples.length > 0) {
    lines.push(`Visible interactive elements on page (${samples.length}):`);
    for (const s of samples.slice(0, 10)) {
      lines.push(`- [${s.role || s.tag}]${s.label ? ` "${s.label}"` : ""}`);
    }
  } else {
    lines.push("No visible interactive elements were found on the page.");
  }
  if (data.url) lines.push(`[page: ${data.title || "(untitled)"} | ${data.url}]`);
  return lines.join("\n");
}

function pageFooter(title: unknown, url: unknown): string {
  const t = typeof title === "string" && title ? title : "(untitled)";
  return `[page: ${t} | ${String(url ?? "")}]`;
}

// ---- Main Proxy Entrypoint ----

/** Runs the stdio JSON-RPC 2.0 MCP proxy between client stdin/stdout and upstream chrome-devtools-mcp. */
export async function runBrowserProxy(opts: BrowserProxyOptions): Promise<void> {
  const clientStdin = opts.clientStdin ?? Bun.stdin.stream();
  const clientStdout: ByteSink = opts.clientStdout ?? { write: (s) => Bun.write(Bun.stdout, s) };
  const upstreamStdin = opts.upstreamStdin;
  const upstreamStdout = opts.upstreamStdout;
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const shutdownDrainMs = opts.shutdownDrainMs ?? DEFAULT_SHUTDOWN_DRAIN_MS;

  const clientWriter = makeSerializedWriter(clientStdout);
  const upstreamWriter = makeSerializedWriter(upstreamStdin);

  const nonce = randomBytes(4).toString("hex");
  let internalSeq = 0;
  let stopped = false;

  const ac = new AbortController();
  const onOuterAbort = () => {
    stopped = true;
    ac.abort();
  };
  if (opts.signal) {
    if (opts.signal.aborted) onOuterAbort();
    else opts.signal.addEventListener("abort", onOuterAbort, { once: true });
  }

  type PendingInternal = {
    resolve: (msg: JsonRpcMsg) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  const pendingInternal = new Map<string, PendingInternal>();

  type PendingClient = {
    rawId: JsonRpcId;
    resolve: (msg: JsonRpcMsg) => void;
    reject: (err: Error) => void;
  };
  const pendingClient = new Map<string, PendingClient>();
  const inFlightTasks = new Set<Promise<void>>();
  const activeClientCancels = new Map<string, { abort: AbortController; upstreamIds: Set<JsonRpcId> }>();

  const failAllPending = (reason: string) => {
    const err = new Error(reason);
    for (const [id, p] of pendingInternal) {
      clearTimeout(p.timer);
      pendingInternal.delete(id);
      p.reject(err);
    }
    for (const [key, p] of pendingClient) {
      pendingClient.delete(key);
      p.reject(err);
    }
  };

  const callUpstream = (method: string, params?: unknown, timeoutMs = requestTimeoutMs, cancelKey?: string): Promise<JsonRpcMsg> => {
    if (stopped) return Promise.reject(new Error("Proxy stopped"));
    const cancelSignal = cancelKey ? activeClientCancels.get(cancelKey)?.abort.signal : undefined;
    if (cancelSignal?.aborted) return Promise.reject(new CancelledError());
    const id = `__blimp_proxy_${nonce}_${++internalSeq}`;
    return new Promise<JsonRpcMsg>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        cancelSignal?.removeEventListener("abort", onCancel);
        if (cancelKey) activeClientCancels.get(cancelKey)?.upstreamIds.delete(id);
      };
      const finishResolve = (msg: JsonRpcMsg) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(msg);
      };
      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onCancel = () => {
        pendingInternal.delete(id);
        finishReject(new CancelledError());
      };
      const timer = setTimeout(() => {
        pendingInternal.delete(id);
        finishReject(new Error(`Upstream MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pendingInternal.set(id, { resolve: finishResolve, reject: finishReject, timer });
      if (cancelKey) {
        activeClientCancels.get(cancelKey)?.upstreamIds.add(id);
      }
      cancelSignal?.addEventListener("abort", onCancel, { once: true });
      void upstreamWriter.write({ jsonrpc: "2.0", id, method, ...(params !== undefined && { params }) }).catch((e) => {
        if (pendingInternal.delete(id)) {
          finishReject(e instanceof Error ? e : new Error(String(e)));
        }
      });
    });
  };

  const forwardWithClientId = (msg: JsonRpcMsg, cancelKey?: string): Promise<JsonRpcMsg> => {
    const rawId = msg.id as JsonRpcId;
    const key = idKey(rawId);
    const cKey = cancelKey ?? key;
    if (pendingClient.has(key)) {
      return callUpstream(String(msg.method), msg.params, requestTimeoutMs, cKey).then((res) => ({ ...res, id: rawId }));
    }
    const cancelSignal = activeClientCancels.get(cKey)?.abort.signal;
    if (cancelSignal?.aborted) return Promise.reject(new CancelledError());
    return new Promise<JsonRpcMsg>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        cancelSignal?.removeEventListener("abort", onCancel);
        activeClientCancels.get(cKey)?.upstreamIds.delete(rawId);
      };
      const finishResolve = (replyMsg: JsonRpcMsg) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(replyMsg);
      };
      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onCancel = () => {
        pendingClient.delete(key);
        finishReject(new CancelledError());
      };
      pendingClient.set(key, { rawId, resolve: finishResolve, reject: finishReject });
      activeClientCancels.get(cKey)?.upstreamIds.add(rawId);
      cancelSignal?.addEventListener("abort", onCancel, { once: true });
      void upstreamWriter.write(msg).catch((e) => {
        if (pendingClient.delete(key)) {
          finishReject(e instanceof Error ? e : new Error(String(e)));
        }
      });
    });
  };

  const appendSleepingTabs = (result: ToolResult): ToolResult => {
    if (!opts.folder || !opts.tabsFile) return result;
    const sleeping = readSleepingTabsForFolder(opts.tabsFile, opts.folder);
    if (sleeping.length === 0) return result;
    const block = [
      "## Sleeping tabs in this folder (inactive >1h; reopen with new_page)",
      ...sleeping.map((t) => `- ${t.title ? `${t.title} (${t.url})` : t.url}`),
    ].join("\n");
    return appendTextToToolResult(result, block);
  };

  // Enriches `list_pages` responses with sleeping tabs for the current folder.
  const enrichListPagesResult = (result: ToolResult): ToolResult => {
    if (!isRecord(result) || result.isError) return result;
    return appendSleepingTabs(result);
  };

  // Fetches live `list_pages` (capped at 2s, silent on failure) for stale-tab error recovery.
  const fetchLivePagesText = async (cancelKey?: string): Promise<string> => {
    try {
      const res = await callUpstream("tools/call", { name: "list_pages", arguments: {} }, ERROR_RECOVERY_LIST_TIMEOUT_MS, cancelKey);
      if (res.error || !isRecord(res.result) || res.result.isError) return "";
      const enriched = enrichListPagesResult(res.result as ToolResult);
      return extractResultText(enriched).trim();
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      return "";
    }
  };

  const attachLivePagesOnStaleError = async (res: JsonRpcMsg, cancelKey?: string): Promise<JsonRpcMsg> => {
    const rpcErrMsg = res.error !== undefined ? formatRpcError(res.error) : "";
    const toolErrText = isRecord(res.result) && res.result.isError ? extractResultText(res.result) : "";
    const textToMatch = rpcErrMsg || toolErrText;
    if (!textToMatch || !STALE_PAGE_ERROR_RE.test(textToMatch)) return res;

    const pagesText = await fetchLivePagesText(cancelKey);
    if (!pagesText) return res;

    if (res.error !== undefined) {
      const baseErr = isRecord(res.error) ? { ...res.error } : { code: -32000, message: rpcErrMsg };
      baseErr.message = `${rpcErrMsg}\n\n${pagesText}`;
      return { ...res, error: baseErr };
    }
    return {
      ...res,
      result: appendTextToToolResult(res.result as ToolResult, `\n${pagesText}`),
    };
  };

  const resolveTargetPageId = async (
    explicitPageId: unknown,
    cancelKey?: string,
  ): Promise<{ pageId: number } | { errorResult: ToolResult; empty?: boolean }> => {
    if (typeof explicitPageId === "number" && Number.isFinite(explicitPageId)) {
      return { pageId: explicitPageId };
    }
    const listRes = await callUpstream("tools/call", { name: "list_pages", arguments: {} }, requestTimeoutMs, cancelKey);
    if (listRes.error) {
      return { errorResult: makeToolError(formatRpcError(listRes.error)) };
    }
    const listTool = listRes.result as ToolResult;
    if (listTool?.isError) {
      return { errorResult: listTool };
    }
    const pagesText = extractResultText(listTool);
    const picked = pickDefaultPageId(pagesText);
    if (picked === undefined) {
      const enriched = appendSleepingTabs(makeToolError("No open pages found. Call new_page first."));
      return { errorResult: enriched, empty: true };
    }
    return { pageId: picked };
  };

  const runEvalOnPage = async (
    pageId: number,
    fnSource: string,
    optsEval?: { timeoutMs?: number; waitForStableDom?: boolean; cancelKey?: string },
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: string; rawRes?: JsonRpcMsg }> => {
    const args: Record<string, unknown> = { pageId, function: fnSource };
    if (optsEval?.waitForStableDom !== undefined) args.waitForStableDom = optsEval.waitForStableDom;
    const rpcRes = await callUpstream(
      "tools/call",
      { name: "evaluate_script", arguments: args },
      optsEval?.timeoutMs ?? requestTimeoutMs,
      optsEval?.cancelKey,
    );
    if (rpcRes.error !== undefined) {
      return { ok: false, error: formatRpcError(rpcRes.error), rawRes: rpcRes };
    }
    const parsed = parseEvaluateResult(rpcRes.result);
    if (!parsed.ok) return { ok: false, error: parsed.error, rawRes: rpcRes };
    return parsed;
  };

  const handleReadPage = async (args: Record<string, any>, cancelKey?: string): Promise<ToolResult> => {
    const resolved = await resolveTargetPageId(args.pageId, cancelKey);
    if ("errorResult" in resolved) return resolved.errorResult;

    const rawMax = typeof args.maxChars === "number" && Number.isFinite(args.maxChars) ? Math.floor(args.maxChars) : DEFAULT_READ_MAX_CHARS;
    const maxChars = Math.min(MAX_READ_MAX_CHARS, Math.max(MIN_READ_MAX_CHARS, rawMax));
    const includeLinks = args.includeLinks !== false;
    const includeForms = args.includeForms !== false;
    const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;

    const evalRes = await runEvalOnPage(resolved.pageId, buildReadPageFn({ selector, includeLinks, includeForms }), {
      waitForStableDom: false,
      cancelKey,
    });
    if (!evalRes.ok) {
      if (evalRes.rawRes) {
        const healed = await attachLivePagesOnStaleError(evalRes.rawRes, cancelKey);
        if (isRecord(healed.result) && healed.result.isError) return healed.result as ToolResult;
        if (healed.error !== undefined) return makeToolError(formatRpcError(healed.error));
      }
      return makeToolError(evalRes.error);
    }
    if (!isRecord(evalRes.value) || evalRes.value.ok === false) {
      return makeToolError(String((evalRes.value as any)?.error || "Failed to read page"));
    }
    return makeToolText(formatReadPageOutput(evalRes.value, maxChars, includeLinks, includeForms));
  };

  const handleScrollPage = async (args: Record<string, any>, cancelKey?: string): Promise<ToolResult> => {
    const resolved = await resolveTargetPageId(args.pageId, cancelKey);
    if ("errorResult" in resolved) return resolved.errorResult;

    const direction = typeof args.direction === "string" ? args.direction : "down";
    if (!["down", "up", "top", "bottom"].includes(direction)) {
      return makeToolError(`Invalid direction "${direction}". Expected "down", "up", "top", or "bottom".`);
    }
    const amount = typeof args.amount === "number" && Number.isFinite(args.amount) && args.amount > 0 ? args.amount : 0.8;
    const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;

    const evalRes = await runEvalOnPage(resolved.pageId, buildScrollPageFn({ direction, amount, selector }), {
      waitForStableDom: false,
      cancelKey,
    });
    if (!evalRes.ok) {
      if (evalRes.rawRes) {
        const healed = await attachLivePagesOnStaleError(evalRes.rawRes, cancelKey);
        if (isRecord(healed.result) && healed.result.isError) return healed.result as ToolResult;
        if (healed.error !== undefined) return makeToolError(formatRpcError(healed.error));
      }
      return makeToolError(evalRes.error);
    }
    const v = evalRes.value;
    if (!isRecord(v) || v.ok === false) {
      return makeToolError(String((v as any)?.error || "Failed to scroll page"));
    }
    return makeToolText(
      `Scrolled on ${v.title} (${v.url}) — scrollY=${v.y}/${v.maxY} (${v.pct}%), atTop=${v.atTop}, atBottom=${v.atBottom}`,
    );
  };

  const handleActOnElement = async (args: Record<string, any>, cancelKey?: string): Promise<ToolResult> => {
    const action = args.action;
    if (action !== "click" && action !== "fill" && action !== "focus" && action !== "check") {
      return makeToolError(`Invalid action "${String(action)}". Expected "click", "fill", "focus", or "check".`);
    }
    const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
    const text = typeof args.text === "string" && args.text.trim() ? args.text.trim() : undefined;
    const role = typeof args.role === "string" && args.role.trim() ? args.role.trim() : undefined;
    if (!selector && !text) {
      return makeToolError("act_on_element requires at least one of selector or text.");
    }
    if (action === "fill" && typeof args.value !== "string") {
      return makeToolError('act_on_element with action="fill" requires value to be a string.');
    }
    const explicitIndex = args.index !== undefined;
    const index = explicitIndex ? args.index : 0;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
      return makeToolError("act_on_element index must be a non-negative integer.");
    }
    const exact = args.exact === true;
    const value = typeof args.value === "string" ? args.value : undefined;

    const resolved = await resolveTargetPageId(args.pageId, cancelKey);
    if ("errorResult" in resolved) return resolved.errorResult;
    const pageId = resolved.pageId;

    const evalOpts = {
      waitForStableDom: action === "click" ? false : undefined,
      cancelKey,
    };
    const evalRes = await runEvalOnPage(
      pageId,
      buildActOnElementFn({ action, selector, text, role, value, index, exact }),
      evalOpts,
    );
    if (!evalRes.ok) {
      if (evalRes.rawRes) {
        const healed = await attachLivePagesOnStaleError(evalRes.rawRes, cancelKey);
        if (isRecord(healed.result) && healed.result.isError) return healed.result as ToolResult;
        if (healed.error !== undefined) return makeToolError(formatRpcError(healed.error));
      }
      return makeToolError(evalRes.error);
    }

    const v = evalRes.value;
    if (!isRecord(v) || v.ok === false) {
      return makeToolError(formatZeroMatchDiagnostic(isRecord(v) ? v : {}, args));
    }

    const count = typeof v.count === "number" ? v.count : 1;
    const multiNote = count > 1 && !explicitIndex ? `\n(matched ${count} elements; acted on #0 — pass index or a narrower selector if needed)` : "";
    let pageTitle = v.title;
    let pageUrl = v.url;

    if (action === "click") {
      let summary = `Clicked ${v.desc || "element"}`;
      if (v.needClickAt && typeof v.x === "number" && typeof v.y === "number") {
        const cx = Math.round(v.x);
        const cy = Math.round(v.y);
        let clickedTrusted = false;
        let clickAtUnavailable = false;
        let clickAtError = "";
        let hasNavUrl = false;
        let refreshedUrl = false;
        try {
          const clickRes = await callUpstream(
            "tools/call",
            { name: "click_at", arguments: { pageId, x: cx, y: cy } },
            requestTimeoutMs,
            cancelKey,
          );
          if (clickRes.error !== undefined) {
            clickAtError = formatRpcError(clickRes.error);
            if (CLICK_AT_UNAVAILABLE_RE.test(clickAtError)) clickAtUnavailable = true;
          } else if (isRecord(clickRes.result) && clickRes.result.isError) {
            clickAtError = extractResultText(clickRes.result) || "click_at failed";
            if (CLICK_AT_UNAVAILABLE_RE.test(clickAtError)) clickAtUnavailable = true;
          } else {
            clickedTrusted = true;
            const clickText = extractResultText(clickRes.result);
            hasNavUrl = /https?:\/\//i.test(clickText);
            if (hasNavUrl) summary = clickText.trim() || summary;
            try {
              const post = await runEvalOnPage(pageId, "() => ({ url: location.href, title: document.title })", {
                timeoutMs: POST_ACTION_EVAL_TIMEOUT_MS,
                waitForStableDom: false,
                cancelKey,
              });
              if (post.ok && isRecord(post.value) && typeof post.value.url === "string") {
                pageTitle = post.value.title;
                pageUrl = post.value.url;
                refreshedUrl = true;
              }
            } catch (e) {
              if (e instanceof CancelledError) throw e;
            }
          }
        } catch (e) {
          if (e instanceof CancelledError) throw e;
          clickAtError = (e as Error)?.message ?? String(e);
          if (CLICK_AT_UNAVAILABLE_RE.test(clickAtError)) clickAtUnavailable = true;
        }

        if (!clickedTrusted) {
          if (!clickAtUnavailable) {
            return makeToolError(clickAtError || "click_at failed");
          }
          const domRes = await runEvalOnPage(
            pageId,
            buildActOnElementFn({ action, selector, text, role, value, index, exact, forceDomClick: true }),
            { waitForStableDom: false, cancelKey },
          );
          if (!domRes.ok || !isRecord(domRes.value) || domRes.value.ok === false) {
            return makeToolError(domRes.ok ? formatZeroMatchDiagnostic((domRes.value as any) ?? {}, args) : domRes.error);
          }
          pageTitle = domRes.value.title;
          pageUrl = domRes.value.url;
          summary = `Clicked ${domRes.value.desc || v.desc || "element"} (DOM fallback)`;
        } else if (hasNavUrl && !refreshedUrl) {
          return makeToolText(`${summary}${multiNote}`);
        }
      } else {
        summary = `Clicked ${v.desc || "element"} (DOM fallback)`;
      }
      return makeToolText(`${summary}${multiNote}\n${pageFooter(pageTitle, pageUrl)}`);
    }

    if (action === "fill") {
      return makeToolText(`Filled ${v.desc || "element"}${multiNote}\n${pageFooter(pageTitle, pageUrl)}`);
    }
    if (action === "check") {
      return makeToolText(`Set ${v.desc || "element"} checked=${Boolean(v.checked)}${multiNote}\n${pageFooter(pageTitle, pageUrl)}`);
    }
    return makeToolText(`Focused ${v.desc || "element"}${multiNote}\n${pageFooter(pageTitle, pageUrl)}`);
  };

  const handleToolsCall = async (msg: JsonRpcMsg, useClientId: boolean): Promise<JsonRpcMsg> => {
    const params = isRecord(msg.params) ? msg.params : {};
    const name = typeof params.name === "string" ? params.name : "";
    const rawArgs = isRecord(params.arguments) ? params.arguments : {};
    const cKey = hasId(msg) ? idKey(msg.id) : undefined;

    const reply = (payload: { result?: unknown; error?: unknown }): JsonRpcMsg =>
      hasId(msg) ? { jsonrpc: "2.0", id: msg.id, ...payload } : { jsonrpc: "2.0", ...payload };

    if (name === "read_page") {
      return reply({ result: await handleReadPage(rawArgs, cKey) });
    }
    if (name === "scroll_page") {
      return reply({ result: await handleScrollPage(rawArgs, cKey) });
    }
    if (name === "act_on_element") {
      return reply({ result: await handleActOnElement(rawArgs, cKey) });
    }

    const openViaNewPage = async (url: string, timeout?: number): Promise<JsonRpcMsg> => {
      const newPageArgs: Record<string, unknown> = { url };
      if (typeof timeout === "number") newPageArgs.timeout = timeout;
      const opened = await callUpstream("tools/call", { name: "new_page", arguments: newPageArgs }, requestTimeoutMs, cKey);
      if (opened.error !== undefined) {
        return reply({ error: opened.error });
      }
      const openedResult = isRecord(opened.result) ? (opened.result as ToolResult) : makeToolText("");
      const note = "Note: no tab was open yet, so opened a new page instead.";
      const finalResult = openedResult.isError ? openedResult : appendTextToToolResult(openedResult, note);
      return reply({ result: finalResult });
    };

    let forwardArgs = rawArgs;
    let interactiveOnly = false;
    const hasFilePath = typeof rawArgs.filePath === "string" && rawArgs.filePath.trim().length > 0;
    if (name === "take_snapshot" && "interactiveOnly" in rawArgs) {
      interactiveOnly = rawArgs.interactiveOnly === true;
      const { interactiveOnly: _stripped, ...rest } = rawArgs;
      forwardArgs = rest;
    }

    const isNavigateUrl =
      name === "navigate_page" &&
      typeof rawArgs.url === "string" &&
      rawArgs.url.length > 0 &&
      (rawArgs.type === undefined || rawArgs.type === "url");

    if (isNavigateUrl && rawArgs.pageId === undefined) {
      const resolved = await resolveTargetPageId(undefined, cKey);
      if ("pageId" in resolved) {
        forwardArgs = { ...forwardArgs, pageId: resolved.pageId };
      } else if (resolved.empty) {
        return await openViaNewPage(rawArgs.url, typeof rawArgs.timeout === "number" ? rawArgs.timeout : undefined);
      } else {
        return reply({ result: resolved.errorResult });
      }
    }

    const forwardMsg: JsonRpcMsg = {
      ...msg,
      params: { ...params, arguments: forwardArgs },
    };

    let res = useClientId && hasId(msg)
      ? await forwardWithClientId(forwardMsg, cKey)
      : await callUpstream("tools/call", forwardMsg.params, requestTimeoutMs, cKey);

    // Auto-heal `navigate_page` when no tab exists yet.
    if (isNavigateUrl) {
      const errText = res.error !== undefined
        ? formatRpcError(res.error)
        : isRecord(res.result) && res.result.isError
          ? extractResultText(res.result)
          : "";
      if (NO_PAGE_FOUND_RE.test(errText)) {
        return await openViaNewPage(rawArgs.url, typeof rawArgs.timeout === "number" ? rawArgs.timeout : undefined);
      }
    }

    // Attach live `list_pages` on stale tab / browser restart errors.
    res = await attachLivePagesOnStaleError(res, cKey);

    if (res.error !== undefined) {
      return reply({ error: res.error });
    }

    let result = (isRecord(res.result) ? res.result : {}) as ToolResult;

    if (name === "list_pages" && !result.isError) {
      result = enrichListPagesResult(result);
    }

    if ((name === "take_snapshot" || name === "wait_for") && !result.isError) {
      if (name === "take_snapshot" && interactiveOnly) {
        result = replaceTextInToolResult(result, (t) => filterInteractiveSnapshot(t));
      }
      if (!hasFilePath) {
        result = replaceTextInToolResult(
          result,
          (t) => compactSnapshotIfNeeded(t, { tempDir: opts.tempDir }).text,
        );
      }
    }

    if (POST_ACTION_FOOTER_TOOLS.has(name) && !result.isError && typeof forwardArgs.pageId === "number") {
      const outText = extractResultText(result);
      if (!/https?:\/\//i.test(outText)) {
        try {
          const post = await runEvalOnPage(
            forwardArgs.pageId,
            "() => ({ url: location.href, title: document.title })",
            { timeoutMs: POST_ACTION_EVAL_TIMEOUT_MS, waitForStableDom: false, cancelKey: cKey },
          );
          if (post.ok && isRecord(post.value) && typeof post.value.url === "string") {
            result = appendTextToToolResult(result, pageFooter(post.value.title, post.value.url));
          }
        } catch (e) {
          if (e instanceof CancelledError) throw e;
        }
      }
    }

    return reply({ result });
  };

  const handleCancelledNotification = (msg: Record<string, any>) => {
    if (msg.method === "notifications/cancelled" && isRecord(msg.params) && msg.params.requestId !== undefined) {
      const entry = activeClientCancels.get(idKey(msg.params.requestId));
      if (entry) {
        const upstreamIds = [...entry.upstreamIds];
        entry.abort.abort();
        for (const uid of upstreamIds) {
          void upstreamWriter
            .write({
              jsonrpc: "2.0",
              method: "notifications/cancelled",
              params: { ...msg.params, requestId: uid },
            })
            .catch(() => {});
        }
        return true;
      }
    }
    return false;
  };

  const processBatchItem = async (item: unknown): Promise<JsonRpcMsg | undefined> => {
    if (!isRecord(item)) return undefined;
    if (!hasId(item) || typeof item.method !== "string") {
      if (!handleCancelledNotification(item)) {
        void upstreamWriter.write(item).catch(() => {});
      }
      return undefined;
    }

    const cKey = idKey(item.id);
    const prevCancel = activeClientCancels.get(cKey);
    const cancelEntry = { abort: new AbortController(), upstreamIds: new Set<JsonRpcId>() };
    activeClientCancels.set(cKey, cancelEntry);
    try {
      if (item.method === "tools/list") {
        const res = await callUpstream("tools/list", item.params, requestTimeoutMs, cKey);
        if (res.error !== undefined) return { jsonrpc: "2.0", id: item.id, error: res.error };
        return { jsonrpc: "2.0", id: item.id, result: curateToolsListResult(res.result) };
      }
      if (item.method === "tools/call") {
        return await handleToolsCall(item as JsonRpcMsg, false);
      }
      const res = await callUpstream(item.method, item.params, requestTimeoutMs, cKey);
      if (res.error !== undefined) return { jsonrpc: "2.0", id: item.id, error: res.error };
      return { jsonrpc: "2.0", id: item.id, result: res.result };
    } catch (e) {
      if (e instanceof CancelledError || stopped) return undefined;
      return { jsonrpc: "2.0", id: item.id, error: { code: -32000, message: (e as Error)?.message ?? String(e) } };
    } finally {
      if (activeClientCancels.get(cKey) === cancelEntry) {
        if (prevCancel) activeClientCancels.set(cKey, prevCancel);
        else activeClientCancels.delete(cKey);
      }
    }
  };

  const handleClientFrame = async (msg: unknown, waitInit?: Promise<void>): Promise<void> => {
    if (Array.isArray(msg)) {
      if (waitInit) await waitInit;
      const results = await Promise.all(msg.map((item) => processBatchItem(item)));
      const replies = results.filter((r): r is JsonRpcMsg => r !== undefined);
      if (replies.length > 0 && !stopped) await clientWriter.write(replies).catch(() => {});
      return;
    }

    if (!isRecord(msg)) return;

    // Notifications (no id) or client responses to upstream server requests (no method): forward directly.
    if (!hasId(msg) || typeof msg.method !== "string") {
      if (waitInit && typeof msg.method === "string" && msg.method !== "notifications/cancelled") {
        await waitInit;
      }
      if (!handleCancelledNotification(msg)) {
        await upstreamWriter.write(msg).catch(() => {});
      }
      return;
    }

    const cKey = idKey(msg.id);
    const prevCancel = activeClientCancels.get(cKey);
    const cancelEntry = { abort: new AbortController(), upstreamIds: new Set<JsonRpcId>() };
    activeClientCancels.set(cKey, cancelEntry);
    try {
      if (waitInit) await waitInit;
      if (cancelEntry.abort.signal.aborted) return;

      if (msg.method === "tools/list") {
        const res = await forwardWithClientId(msg as JsonRpcMsg, cKey);
        if (res.error !== undefined) {
          await clientWriter.write({ jsonrpc: "2.0", id: msg.id, error: res.error });
        } else {
          await clientWriter.write({ jsonrpc: "2.0", id: msg.id, result: curateToolsListResult(res.result) });
        }
        return;
      }

      if (msg.method === "tools/call") {
        const reply = await handleToolsCall(msg as JsonRpcMsg, true);
        if (!cancelEntry.abort.signal.aborted) {
          await clientWriter.write(reply);
        }
        return;
      }

      const res = await forwardWithClientId(msg as JsonRpcMsg, cKey);
      if (!cancelEntry.abort.signal.aborted) {
        await clientWriter.write(res);
      }
    } catch (e) {
      if (e instanceof CancelledError || stopped) return;
      await clientWriter.write({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: (e as Error)?.message ?? String(e) },
      }).catch(() => {});
    } finally {
      if (activeClientCancels.get(cKey) === cancelEntry) {
        if (prevCancel) activeClientCancels.set(cKey, prevCancel);
        else activeClientCancels.delete(cKey);
      }
    }
  };

  const handleUpstreamItem = async (item: unknown): Promise<void> => {
    if (!isRecord(item)) return;
    if (typeof item.method !== "string" && hasId(item)) {
      if (typeof item.id === "string") {
        const p = pendingInternal.get(item.id);
        if (p) {
          pendingInternal.delete(item.id);
          clearTimeout(p.timer);
          p.resolve(item as JsonRpcMsg);
          return;
        }
      }
      const c = pendingClient.get(idKey(item.id));
      if (c) {
        pendingClient.delete(idKey(item.id));
        c.resolve(item as JsonRpcMsg);
      }
      return;
    }
    await clientWriter.write(item).catch(() => {});
  };

  let upstreamSettled = false;
  let exitGraceTimer: ReturnType<typeof setTimeout> | undefined;

  const upstreamDone = readJsonRpcStream(
    upstreamStdout,
    async (msg) => {
      if (Array.isArray(msg)) {
        for (const item of msg) await handleUpstreamItem(item);
      } else {
        await handleUpstreamItem(msg);
      }
    },
    undefined,
    () => stopped,
    ac.signal,
  )
    .catch(() => {})
    .finally(() => {
      upstreamSettled = true;
      clearTimeout(exitGraceTimer);
      failAllPending("Upstream MCP closed");
      stopped = true;
      ac.abort();
    });

  if (opts.upstreamExited) {
    void opts.upstreamExited.then(() => {
      if (upstreamSettled) return;
      exitGraceTimer = setTimeout(() => {
        if (upstreamSettled) return;
        stopped = true;
        ac.abort();
        failAllPending("Upstream MCP exited");
      }, 150);
    });
  }

  let initInFlight: Promise<void> | undefined;
  const isInitMsg = (msg: unknown): boolean =>
    Array.isArray(msg) ? msg.some((m) => isRecord(m) && m.method === "initialize") : isRecord(msg) && msg.method === "initialize";
  const isClientReply = (msg: unknown): boolean => isRecord(msg) && hasId(msg) && typeof msg.method !== "string";

  try {
    await readJsonRpcStream(
      clientStdin,
      (msg) => {
        const isInit = isInitMsg(msg);
        const waitInit = !isInit && !isClientReply(msg) ? initInFlight : undefined;
        const task = handleClientFrame(msg, waitInit).catch(() => {});
        if (isInit) {
          const p = task.finally(() => {
            if (initInFlight === p) initInFlight = undefined;
          });
          initInFlight = p;
        }
        inFlightTasks.add(task);
        void task.finally(() => inFlightTasks.delete(task));
      },
      (message) => {
        void clientWriter.write({ jsonrpc: "2.0", id: null, error: { code: -32700, message } }).catch(() => {});
      },
      () => stopped,
      ac.signal,
    );

    if (inFlightTasks.size > 0 && !stopped) {
      await Promise.race([Promise.allSettled([...inFlightTasks]), Bun.sleep(shutdownDrainMs)]);
    }
    await clientWriter.flush().catch(() => {});
  } finally {
    opts.signal?.removeEventListener("abort", onOuterAbort);
    clearTimeout(exitGraceTimer);
    stopped = true;
    ac.abort();
    failAllPending("Proxy closed");
    try {
      await upstreamWriter.flush();
    } catch {}
    try {
      await upstreamStdin.end?.();
    } catch {}
    await opts.onTerminateUpstream?.();
    await Promise.race([upstreamDone.catch(() => {}), Bun.sleep(200)]);
  }
}
