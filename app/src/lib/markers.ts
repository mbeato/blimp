// Manual color dots and icons on running sessions and Earlier conversations:
// palette constants, marker keys, filter chips, and marker clustering.

import type { Conversation, Marker, MarkerColor, MarkerIcon, Session } from "./api";

export const MARKER_COLORS: readonly MarkerColor[] = ["red", "orange", "yellow", "green", "blue", "purple"] as const;
export const MARKER_ICONS: readonly MarkerIcon[] = ["star", "bolt", "bug", "lock", "flask", "palette", "rocket", "pin"] as const;

export const ICON_GLYPH: Record<MarkerIcon, string> = {
  star: "★",
  bolt: "⚡",
  bug: "🐛",
  lock: "🔒",
  flask: "🧪",
  palette: "🎨",
  rocket: "🚀",
  pin: "📌",
};

export const ICON_LABEL: Record<MarkerIcon, string> = {
  star: "Star",
  bolt: "Bolt",
  bug: "Bug",
  lock: "Lock",
  flask: "Flask",
  palette: "Palette",
  rocket: "Rocket",
  pin: "Pin",
};

export type UsedMarker = { id: string; marker: Marker; count: number };

// Key sent to PUT/DELETE /markers/:key: conversation UUID when present, else "name:<zmxName>".
export function markerKey(item: { sessionId?: string; name?: string }): string {
  if (item.sessionId) return item.sessionId;
  if (item.name) return `name:${item.name}`;
  return "";
}

export const markerId = (m: Marker): string => `${m.kind}:${m.value}`;

// Distinct markers present across running sessions and Earlier rows, in stable palette order (colors first, then
// icons). count: how many running sessions carry it, so it goes down when one ends; a marker only Earlier rows
// carry is listed with 0 (its chip filters Earlier, with no number).
export function usedMarkers(
  running: Pick<Session, "marker">[],
  past: Pick<Conversation, "marker">[] = [],
): UsedMarker[] {
  const counts = new Map<string, number>();
  for (const s of running) {
    if (!s.marker) continue;
    const id = markerId(s.marker);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  for (const c of past) {
    if (!c.marker) continue;
    const id = markerId(c.marker);
    if (!counts.has(id)) counts.set(id, 0);
  }
  const out: UsedMarker[] = [];
  for (const value of MARKER_COLORS) {
    const marker: Marker = { kind: "color", value };
    const id = markerId(marker);
    const count = counts.get(id);
    if (count !== undefined) out.push({ id, marker, count });
  }
  for (const value of MARKER_ICONS) {
    const marker: Marker = { kind: "icon", value };
    const id = markerId(marker);
    const count = counts.get(id);
    if (count !== undefined) out.push({ id, marker, count });
  }
  return out;
}

const toFilterId = (filter: string | Marker | null | undefined): string | null =>
  !filter ? null : typeof filter === "string" ? filter : markerId(filter);

// Keeps matching single sessions and split groups where at least one member matches.
export function filterItemsByMarker<T extends Session | Session[]>(
  items: T[],
  filter: string | Marker | null | undefined,
): T[] {
  const id = toFilterId(filter);
  if (!id) return items;
  return items.filter((item) =>
    Array.isArray(item)
      ? item.some((s) => !!s.marker && markerId(s.marker) === id)
      : !!item.marker && markerId(item.marker) === id,
  );
}

export function filterConvsByMarker<T extends Pick<Conversation, "marker">>(
  convs: T[],
  filter: string | Marker | null | undefined,
): T[] {
  const id = toFilterId(filter);
  if (!id) return convs;
  return convs.filter((c) => !!c.marker && markerId(c.marker) === id);
}

// Reorders items into clusters by marker (in order of first appearance), preserving relative order
// within each cluster and placing unmarked items last. A split group takes its first marked member's marker.
export function groupItemsByMarker<T extends Session | Session[]>(items: T[]): T[] {
  const clusters = new Map<string, T[]>();
  const unmarked: T[] = [];
  for (const item of items) {
    const marker = Array.isArray(item) ? item.find((s) => s.marker)?.marker : item.marker;
    if (!marker) {
      unmarked.push(item);
      continue;
    }
    const id = markerId(marker);
    let bucket = clusters.get(id);
    if (!bucket) {
      bucket = [];
      clusters.set(id, bucket);
    }
    bucket.push(item);
  }
  return [...clusters.values()].flat().concat(unmarked);
}
