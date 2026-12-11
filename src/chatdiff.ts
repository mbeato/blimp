// Compact diff previews for file-editing tool calls (chat.ts and agychat.ts).
// Keeps at most MAX_DIFF_LINES lines (each capped at MAX_LINE_CHARS), while counting added/removed
// lines across the full diff before truncation.

import { isAbsolute, resolve } from "node:path";
import { cut, type DiffPreview, rel, str } from "./chat";

export const MAX_DIFF_LINES = 40;
const MAX_LINE_CHARS = 300;
const CONTEXT_LINES = 2;

function buildPreview(rawPath: string, dir: string, allLines: string[]): DiffPreview | undefined {
  if (!rawPath || allLines.length === 0) return;
  const fullPath = isAbsolute(rawPath) ? rawPath : dir ? resolve(dir, rawPath) : rawPath;
  let added = 0;
  let removed = 0;
  for (const l of allLines) {
    if (l.startsWith("+")) added++;
    else if (l.startsWith("-")) removed++;
  }
  const lines = allLines.slice(0, MAX_DIFF_LINES).map((l) => (l.length > MAX_LINE_CHARS ? cut(l, MAX_LINE_CHARS) : l));
  const more = allLines.length > MAX_DIFF_LINES ? allLines.length - MAX_DIFF_LINES : undefined;
  return {
    file: rel(fullPath, dir),
    path: fullPath,
    added,
    removed,
    lines,
    ...(more !== undefined && { more }),
  };
}

// Diff lines for one old -> new replacement, trimming common prefix/suffix into at most CONTEXT_LINES
// lines of context around the change.
function diffEditHunk(oldStr: string, newStr: string): string[] {
  const oldLines = oldStr === "" ? [] : oldStr.split("\n");
  const newLines = newStr === "" ? [] : newStr.split("\n");
  let pre = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (pre < minLen && oldLines[pre] === newLines[pre]) pre++;
  let suf = 0;
  while (suf < minLen - pre && oldLines[oldLines.length - 1 - suf] === newLines[newLines.length - 1 - suf]) suf++;
  const removed = oldLines.slice(pre, oldLines.length - suf).map((l) => `-${l}`);
  const added = newLines.slice(pre, newLines.length - suf).map((l) => `+${l}`);
  if (removed.length === 0 && added.length === 0) return [];
  const before = oldLines.slice(Math.max(0, pre - CONTEXT_LINES), pre).map((l) => ` ${l}`);
  const after = oldLines.slice(oldLines.length - suf, oldLines.length - suf + Math.min(CONTEXT_LINES, suf)).map((l) => ` ${l}`);
  return [...before, ...removed, ...added, ...after];
}

function diffMultiEdits(pairs: Array<[string, string]>): string[] {
  const out: string[] = [];
  for (const [oldStr, newStr] of pairs) {
    const hunk = diffEditHunk(oldStr, newStr);
    if (hunk.length === 0) continue;
    if (out.length > 0) out.push("@@ ... @@");
    out.push(...hunk);
  }
  return out;
}

function diffWriteLines(content: string): string[] {
  if (!content) return [];
  const body = content.endsWith("\n") ? content.slice(0, -1) : content;
  return body.split("\n").map((l) => `+${l}`);
}

// Claude Code's structuredPatch from toolUseResult: real file line numbers and context.
export function diffFromStructuredPatch(patch: unknown, filePath: string, dir: string): DiffPreview | undefined {
  if (!Array.isArray(patch) || patch.length === 0 || !filePath) return;
  const allLines: string[] = [];
  for (const h of patch) {
    if (!h || typeof h !== "object" || !Array.isArray((h as any).lines)) continue;
    const oldStart = (h as any).oldStart ?? 0;
    const oldLines = (h as any).oldLines ?? "";
    const newStart = (h as any).newStart ?? 0;
    const newLines = (h as any).newLines ?? "";
    allLines.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`);
    for (const l of (h as any).lines) if (typeof l === "string") allLines.push(l);
  }
  return buildPreview(filePath, dir, allLines);
}

// Fallback diff from a Claude tool_use input (before tool_result arrives, or when structuredPatch is absent).
export function diffFromToolInput(name: string, input: any, dir: string): DiffPreview | undefined {
  if (!input || typeof input !== "object") return;
  switch (name) {
    case "Edit": {
      const path = str(input.file_path);
      if (!path || (typeof input.old_string !== "string" && typeof input.new_string !== "string")) return;
      return buildPreview(path, dir, diffEditHunk(str(input.old_string), str(input.new_string)));
    }
    case "MultiEdit": {
      const path = str(input.file_path);
      if (!path || !Array.isArray(input.edits)) return;
      const pairs: Array<[string, string]> = input.edits
        .filter((e: any) => e && typeof e === "object" && (typeof e.old_string === "string" || typeof e.new_string === "string"))
        .map((e: any) => [str(e.old_string), str(e.new_string)]);
      return buildPreview(path, dir, diffMultiEdits(pairs));
    }
    case "Write": {
      const path = str(input.file_path);
      if (!path || typeof input.content !== "string") return;
      return buildPreview(path, dir, diffWriteLines(input.content));
    }
    case "NotebookEdit": {
      const path = str(input.notebook_path);
      if (!path || input.edit_mode === "delete" || typeof input.new_source !== "string") return;
      return buildPreview(path, dir, diffWriteLines(input.new_source));
    }
    default:
      return;
  }
}

// Diff from an Antigravity edit_file or write_file call's args.
export function diffFromAgyToolInput(name: string, args: any, dir: string): DiffPreview | undefined {
  if (!args || typeof args !== "object") return;
  const path = str(args.Path);
  if (!path) return;
  if (name === "edit_file") {
    if (Array.isArray(args.Edits)) {
      const pairs: Array<[string, string]> = args.Edits
        .filter((e: any) => e && typeof e === "object" && (typeof e.Target === "string" || typeof e.Replacement === "string"))
        .map((e: any) => [str(e.Target), str(e.Replacement)]);
      return buildPreview(path, dir, diffMultiEdits(pairs));
    }
    if (typeof args.Target === "string" || typeof args.Replacement === "string") {
      return buildPreview(path, dir, diffEditHunk(str(args.Target), str(args.Replacement)));
    }
    return;
  }
  if (name === "write_file" && typeof args.Content === "string") {
    return buildPreview(path, dir, diffWriteLines(args.Content));
  }
}
