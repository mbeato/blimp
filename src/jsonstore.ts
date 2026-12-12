// Small JSON object stores on disk: safe reads (always an object) and atomic 0o600 temp-file writes.

import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";

export function readJsonObject(file: string): Record<string, unknown> {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function readJsonMap<T>(file: string, valid: (v: any) => boolean): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(readJsonObject(file))) if (valid(v)) out[k] = v as T;
  return out;
}

export function writeJsonAtomic(file: string, data: unknown) {
  const tmp = file + ".tmp";
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function saveCappedJson<T extends { at: number }>(file: string, all: Record<string, T>, key: string, value: T, keep: number) {
  all[key] = value;
  const kept = Object.entries(all)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, keep);
  writeJsonAtomic(file, Object.fromEntries(kept));
}
