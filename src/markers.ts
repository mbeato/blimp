// Manual color dots and icons on sessions and past conversations: stored in <socket dir>/markers.json,
// keyed by conversation UUID or "name:<zmx name>" before a session has a conversationId, and capped at
// 1000 newest entries.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HttpError } from "./files";
import { blimpDir, isSafeName } from "./sessions";

export const MARKER_COLORS = ["red", "orange", "yellow", "green", "blue", "purple"] as const;
export const MARKER_ICONS = ["star", "bolt", "bug", "lock", "flask", "palette", "rocket", "pin"] as const;

export type MarkerColor = (typeof MARKER_COLORS)[number];
export type MarkerIcon = (typeof MARKER_ICONS)[number];
export type Marker = { kind: "color"; value: MarkerColor } | { kind: "icon"; value: MarkerIcon };
export type StoredMarker = Marker & { at: number };
export type Markers = Record<string, StoredMarker>;

const KEEP = 1000;
const UUID_RE = /^[0-9a-f-]{36}$/;

export const markersFile = () => join(blimpDir(), "markers.json");

export function isValidMarkerKey(key: string): boolean {
  if (typeof key !== "string") return false;
  if (UUID_RE.test(key)) return true;
  return key.startsWith("name:") && isSafeName(key.slice(5));
}

export function parseMarker(v: unknown): Marker {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    throw new HttpError(400, "marker must be an object with kind and value");
  }
  const { kind, value } = v as Record<string, unknown>;
  if (kind === "color" && typeof value === "string" && (MARKER_COLORS as readonly string[]).includes(value)) {
    return { kind: "color", value: value as MarkerColor };
  }
  if (kind === "icon" && typeof value === "string" && (MARKER_ICONS as readonly string[]).includes(value)) {
    return { kind: "icon", value: value as MarkerIcon };
  }
  throw new HttpError(400, "marker must have kind color or icon with an allowlisted value");
}

export function shownMarker(m: StoredMarker | undefined): Marker | undefined {
  return m && ({ kind: m.kind, value: m.value } as Marker);
}

export function readMarkers(file = markersFile()): Markers {
  const out: Markers = {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const [key, val] of Object.entries(raw)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const at = (val as Record<string, unknown>).at;
      if (typeof at !== "number" || !Number.isFinite(at)) continue;
      try {
        out[key] = { ...parseMarker(val), at };
      } catch {}
    }
  } catch {}
  return out;
}

function writeMarkers(file: string, all: Markers): void {
  const keep = Object.entries(all)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, KEEP);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + ".tmp";
  writeFileSync(tmp, JSON.stringify(Object.fromEntries(keep)), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function setMarker(key: string, marker: Marker, file = markersFile(), now = Date.now()): void {
  const all = readMarkers(file);
  all[key] = { kind: marker.kind, value: marker.value, at: now } as StoredMarker;
  writeMarkers(file, all);
}

export function removeMarker(key: string, file = markersFile()): void {
  const all = readMarkers(file);
  if (!Object.hasOwn(all, key)) return;
  delete all[key];
  writeMarkers(file, all);
}

export function promoteMarker(zmxName: string, sessionId: string, file = markersFile()): boolean {
  if (!zmxName || !sessionId) return false;
  const all = readMarkers(file);
  const nameKey = `name:${zmxName}`;
  if (!Object.hasOwn(all, nameKey) || Object.hasOwn(all, sessionId)) return false;
  all[sessionId] = all[nameKey];
  delete all[nameKey];
  writeMarkers(file, all);
  return true;
}
