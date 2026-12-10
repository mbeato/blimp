import { describe, expect, test } from "bun:test";
import type { Conversation, Marker, Session } from "./api";
import {
  ICON_GLYPH,
  ICON_LABEL,
  MARKER_COLORS,
  MARKER_ICONS,
  filterConvsByMarker,
  filterItemsByMarker,
  groupItemsByMarker,
  markerId,
  markerKey,
  usedMarkers,
} from "./markers";

const sess = (name: string, extra: Partial<Session> = {}): Session => ({
  name,
  kind: "claude",
  pid: 1,
  clients: 0,
  created: 1,
  dir: "/p",
  cmd: "claude",
  title: name,
  status: "idle",
  state: "done",
  ...extra,
});

const conv = (sessionId: string, marker?: Marker): Conversation => ({
  sessionId,
  title: sessionId,
  updatedAt: 1,
  ...(marker && { marker }),
});

describe("markers helpers", () => {
  test("constants and glyphs match allowlist", () => {
    expect(MARKER_COLORS).toEqual(["red", "orange", "yellow", "green", "blue", "purple"]);
    expect(MARKER_ICONS).toEqual(["star", "bolt", "bug", "lock", "flask", "palette", "rocket", "pin"]);
    for (const ic of MARKER_ICONS) {
      expect(ICON_GLYPH[ic].length).toBeGreaterThan(0);
      expect(ICON_LABEL[ic].length).toBeGreaterThan(0);
    }
  });

  test("markerKey returns sessionId when present and name:<name> when absent", () => {
    expect(markerKey(sess("blimp-1", { sessionId: "0505a17a-ca61-499f-92c7-2b0bbef7682e" }))).toBe(
      "0505a17a-ca61-499f-92c7-2b0bbef7682e",
    );
    expect(markerKey(sess("blimp-1"))).toBe("name:blimp-1");
    expect(markerKey(conv("0505a17a-ca61-499f-92c7-2b0bbef7682e"))).toBe("0505a17a-ca61-499f-92c7-2b0bbef7682e");
  });

  test("markerId formats kind and value", () => {
    expect(markerId({ kind: "color", value: "red" })).toBe("color:red");
    expect(markerId({ kind: "icon", value: "rocket" })).toBe("icon:rocket");
  });

  test("usedMarkers deduplicates across running + Earlier rows, counts running sessions only, and sorts in stable palette order", () => {
    const running = [
      sess("a", { marker: { kind: "icon", value: "rocket" } }),
      sess("b", { marker: { kind: "color", value: "blue" } }),
      sess("c"),
      sess("d", { marker: { kind: "color", value: "red" } }),
    ];
    const past = [
      conv("c1", { kind: "color", value: "red" }),
      conv("c2", { kind: "icon", value: "star" }),
      conv("c3", { kind: "icon", value: "rocket" }),
      conv("c4"),
    ];
    expect(usedMarkers(running, past)).toEqual([
      { id: "color:red", marker: { kind: "color", value: "red" }, count: 1 },
      { id: "color:blue", marker: { kind: "color", value: "blue" }, count: 1 },
      { id: "icon:star", marker: { kind: "icon", value: "star" }, count: 0 },
      { id: "icon:rocket", marker: { kind: "icon", value: "rocket" }, count: 1 },
    ]);
    expect(usedMarkers([], [])).toEqual([]);
  });

  test("usedMarkers: a marker on one running and one Earlier row counts 1; one only on Earlier rows is listed with 0", () => {
    const red = { kind: "color", value: "red" } as const;
    const pin = { kind: "icon", value: "pin" } as const;
    expect(usedMarkers([sess("a", { marker: red })], [conv("c1", red)])).toEqual([{ id: "color:red", marker: red, count: 1 }]);
    expect(usedMarkers([], [conv("c1", pin), conv("c2", pin)])).toEqual([{ id: "icon:pin", marker: pin, count: 0 }]);
    // The session ended (it left the running list and is an Earlier row now): the number goes down.
    expect(usedMarkers([sess("a", { marker: red }), sess("b", { marker: red })], [])[0].count).toBe(2);
    expect(usedMarkers([sess("a", { marker: red })], [conv("b", red)])[0].count).toBe(1);
  });

  test("filterItemsByMarker keeps matching singles and split groups where at least one member matches", () => {
    const a = sess("a", { marker: { kind: "color", value: "red" } });
    const b = sess("b");
    const c = sess("c", { marker: { kind: "color", value: "blue" } });
    const d = sess("d", { marker: { kind: "color", value: "red" } });
    const e = sess("e", { marker: { kind: "icon", value: "bug" } });
    const items: (Session | Session[])[] = [a, [b, c], [d, e], sess("f")];

    expect(filterItemsByMarker(items, null)).toBe(items);
    expect(filterItemsByMarker(items, "color:red")).toEqual([a, [d, e]]);
    expect(filterItemsByMarker(items, "color:blue")).toEqual([[b, c]]);
    expect(filterItemsByMarker(items, "icon:bug")).toEqual([[d, e]]);
  });

  test("filterConvsByMarker filters Earlier rows and returns all when filter is null", () => {
    const convs = [
      conv("1", { kind: "color", value: "green" }),
      conv("2"),
      conv("3", { kind: "color", value: "green" }),
      conv("4", { kind: "icon", value: "pin" }),
    ];
    expect(filterConvsByMarker(convs, null)).toBe(convs);
    expect(filterConvsByMarker(convs, "color:green").map((c) => c.sessionId)).toEqual(["1", "3"]);
    expect(filterConvsByMarker(convs, "icon:pin").map((c) => c.sessionId)).toEqual(["4"]);
  });

  test("groupItemsByMarker clusters by first appearance, preserves relative order, puts unmarked last, uses split group's first marked member", () => {
    const u1 = sess("u1");
    const r1 = sess("r1", { marker: { kind: "color", value: "red" } });
    const b1 = sess("b1", { marker: { kind: "color", value: "blue" } });
    const r2 = sess("r2", { marker: { kind: "color", value: "red" } });
    const gUnmarked = sess("gu");
    const gBlue = sess("gb", { marker: { kind: "color", value: "blue" } });
    const gRed = sess("gr", { marker: { kind: "color", value: "red" } });
    const u2 = sess("u2");
    const ug1 = sess("ug1");
    const ug2 = sess("ug2");
    const s1 = sess("s1", { marker: { kind: "icon", value: "star" } });

    const items: (Session | Session[])[] = [u1, r1, b1, r2, [gUnmarked, gBlue, gRed], u2, [ug1, ug2], s1];
    const grouped = groupItemsByMarker(items);
    const names = grouped.map((it) => (Array.isArray(it) ? it.map((x) => x.name) : it.name));

    expect(names).toEqual([
      "r1",
      "r2",
      "b1",
      ["gu", "gb", "gr"],
      "s1",
      "u1",
      "u2",
      ["ug1", "ug2"],
    ]);
  });
});
