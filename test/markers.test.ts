import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpError } from "../src/files";
import { closeEvents, eventsData, openEvents, publishSessionsNow } from "../src/events";
import {
  isValidMarkerKey,
  MARKER_COLORS,
  MARKER_ICONS,
  markersFile,
  parseMarker,
  promoteMarker,
  readMarkers,
  removeMarker,
  setMarker,
  shownMarker,
  type Marker,
} from "../src/markers";

const root = mkdtempSync(join(tmpdir(), "blimp-markers-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("markers constants and file path", () => {
  test("exports allowlisted colors, icons, and markersFile under blimpDir", () => {
    expect(MARKER_COLORS).toEqual(["red", "orange", "yellow", "green", "blue", "purple"]);
    expect(MARKER_ICONS).toEqual(["star", "bolt", "bug", "lock", "flask", "palette", "rocket", "pin"]);

    const prev = process.env.BLIMPD_SOCKET;
    try {
      process.env.BLIMPD_SOCKET = join(root, "sock-dir", "blimpd.sock");
      expect(markersFile()).toBe(join(root, "sock-dir", "markers.json"));
    } finally {
      if (prev === undefined) delete process.env.BLIMPD_SOCKET;
      else process.env.BLIMPD_SOCKET = prev;
    }
  });
});

describe("isValidMarkerKey", () => {
  test("accepts UUIDs and name:<safeName>", () => {
    expect(isValidMarkerKey("0505a17a-ca61-499f-92c7-2b0bbef7682e")).toBe(true);
    expect(isValidMarkerKey("00000000-0000-0000-0000-000000000000")).toBe(true);
    expect(isValidMarkerKey("name:blimp-123456")).toBe(true);
    expect(isValidMarkerKey("name:work_1.main")).toBe(true);
  });

  test("rejects empty, traversal, unsafe names, and arbitrary strings", () => {
    for (const bad of [
      "",
      "../etc",
      "name:../bad",
      "name:",
      "name:.",
      "name:..",
      "name:a/b",
      "name:a b",
      "random-string",
      "0505a17a-ca61-499f-92c7-2b0bbef7682",
      "0505a17a-ca61-499f-92c7-2b0bbef7682e1",
      "0505A17A-CA61-499F-92C7-2B0BBEF7682E",
      "__proto__",
    ]) {
      expect(isValidMarkerKey(bad)).toBe(false);
    }
  });
});

describe("parseMarker", () => {
  test("accepts every valid color and icon and strips extra properties", () => {
    for (const value of MARKER_COLORS) {
      expect(parseMarker({ kind: "color", value })).toEqual({ kind: "color", value });
    }
    for (const value of MARKER_ICONS) {
      expect(parseMarker({ kind: "icon", value })).toEqual({ kind: "icon", value });
    }
    expect(parseMarker({ kind: "color", value: "red", at: 1234, extra: true })).toEqual({ kind: "color", value: "red" });
  });

  test("throws HttpError 400 for invalid kind, value, or non-object", () => {
    const badInputs: unknown[] = [
      undefined,
      null,
      "red",
      42,
      true,
      [],
      {},
      { kind: "color" },
      { kind: "icon" },
      { kind: "color", value: "pink" },
      { kind: "color", value: "star" },
      { kind: "color", value: 123 },
      { kind: "icon", value: "skull" },
      { kind: "icon", value: "red" },
      { kind: "icon", value: "" },
      { kind: "emoji", value: "red" },
    ];
    for (const bad of badInputs) {
      let err: unknown;
      try {
        parseMarker(bad);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(400);
    }
  });
});

describe("shownMarker", () => {
  test("returns undefined for undefined and strips at from StoredMarker", () => {
    expect(shownMarker(undefined)).toBeUndefined();
    expect(shownMarker({ kind: "color", value: "green", at: 999 })).toEqual({ kind: "color", value: "green" });
    expect(shownMarker({ kind: "icon", value: "bolt", at: 1234 })).toEqual({ kind: "icon", value: "bolt" });
  });
});

describe("markers.json persistence", () => {
  test("missing or corrupt file reads as {}; setMarker writes atomically with mode 0600 and removes leave no temp file", () => {
    const dir = join(root, "persist");
    const file = join(dir, "markers.json");
    expect(readMarkers(file)).toEqual({});

    // Removing from missing file is a no-op and does not create the file
    removeMarker("name:missing", file);
    expect(existsSync(file)).toBe(false);

    const id1 = "11111111-1111-1111-1111-111111111111";
    const id2 = "name:blimp-123";
    setMarker(id1, { kind: "color", value: "blue" }, file, 100);
    setMarker(id2, { kind: "icon", value: "flask" }, file, 200);

    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["markers.json"]);
    expect(readMarkers(file)).toEqual({
      [id1]: { kind: "color", value: "blue", at: 100 },
      [id2]: { kind: "icon", value: "flask", at: 200 },
    });

    // Update existing key
    setMarker(id1, { kind: "icon", value: "pin" }, file, 300);
    expect(readMarkers(file)[id1]).toEqual({ kind: "icon", value: "pin", at: 300 });

    // Remove one key, other remains
    removeMarker(id2, file);
    expect(readMarkers(file)).toEqual({
      [id1]: { kind: "icon", value: "pin", at: 300 },
    });

    // Corrupt JSON returns {}
    writeFileSync(file, "{ bad json");
    expect(readMarkers(file)).toEqual({});

    // Invalid entries inside valid JSON object are skipped
    writeFileSync(
      file,
      JSON.stringify({
        [id1]: { kind: "color", value: "purple", at: 500 },
        bad1: { kind: "color", value: "invalid", at: 500 },
        bad2: { kind: "icon", value: "bolt", at: "nope" },
        bad3: null,
      }),
    );
    expect(readMarkers(file)).toEqual({
      [id1]: { kind: "color", value: "purple", at: 500 },
    });
  });

  test("caps at 1000 newest entries", () => {
    const dir = join(root, "cap");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "markers.json");

    // Seed 1000 entries directly to keep test fast, then add 5 more via setMarker
    const seed: Record<string, Marker & { at: number }> = {};
    for (let i = 0; i < 1000; i++) {
      seed[`name:s-${i}`] = { kind: "color", value: "red", at: 1000 + i };
    }
    writeFileSync(file, JSON.stringify(seed), { mode: 0o600 });

    for (let i = 1000; i < 1005; i++) {
      setMarker(`name:s-${i}`, { kind: "icon", value: "star" }, file, 1000 + i);
    }

    const all = readMarkers(file);
    expect(Object.keys(all).length).toBe(1000);
    for (let i = 0; i < 5; i++) expect(all[`name:s-${i}`]).toBeUndefined();
    expect(all["name:s-5"]).toEqual({ kind: "color", value: "red", at: 1005 });
    expect(all["name:s-1004"]).toEqual({ kind: "icon", value: "star", at: 2004 });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("promoteMarker", () => {
  test("moves name:<zmx> to <sessionId> when <sessionId> has no marker and deletes name:<zmx>", () => {
    const dir = join(root, "promote-move");
    const file = join(dir, "markers.json");
    const sid = "22222222-2222-2222-2222-222222222222";

    expect(promoteMarker("blimp-1", sid, file)).toBe(false);
    expect(existsSync(file)).toBe(false);

    setMarker("name:blimp-1", { kind: "icon", value: "rocket" }, file, 555);
    expect(promoteMarker("blimp-1", sid, file)).toBe(true);

    const all = readMarkers(file);
    expect(all["name:blimp-1"]).toBeUndefined();
    expect(all[sid]).toEqual({ kind: "icon", value: "rocket", at: 555 });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("does not overwrite an existing <sessionId> marker and returns false", () => {
    const dir = join(root, "promote-keep");
    const file = join(dir, "markers.json");
    const sid = "33333333-3333-3333-3333-333333333333";

    setMarker(sid, { kind: "color", value: "green" }, file, 100);
    setMarker("name:blimp-2", { kind: "color", value: "red" }, file, 200);

    expect(promoteMarker("blimp-2", sid, file)).toBe(false);
    expect(readMarkers(file)[sid]).toEqual({ kind: "color", value: "green", at: 100 });
  });
});

describe("publishSessionsNow", () => {
  test("no-ops when there are no listeners and publishes immediately when a listener is connected", async () => {
    const dir = join(root, "events-pub");
    mkdirSync(dir, { recursive: true });
    const prevSock = process.env.BLIMPD_SOCKET;
    process.env.BLIMPD_SOCKET = join(dir, "blimpd.sock");

    const published: { topic: string; data: string }[] = [];
    const fakeServer = {
      publish(topic: string, data: string) {
        published.push({ topic, data });
        return 1;
      },
    } as any;

    try {
      // No listeners: should not publish
      publishSessionsNow(fakeServer);
      await Bun.sleep(50);
      expect(published.length).toBe(0);

      // Connect a listener
      const ws = {
        data: eventsData(),
        subscribe() {},
        send() {},
      } as any;
      await openEvents(ws, fakeServer);
      try {
        const before = published.length;
        publishSessionsNow(fakeServer);
        // Should publish immediately without waiting for the 1000ms interval
        const deadline = Date.now() + 500;
        while (published.length === before && Date.now() < deadline) {
          await Bun.sleep(10);
        }
        expect(published.length).toBeGreaterThan(before);
        expect(published.some((p) => p.topic === "sessions" && JSON.parse(p.data).type === "sessions")).toBe(true);
      } finally {
        closeEvents(ws);
      }
    } finally {
      if (prevSock === undefined) delete process.env.BLIMPD_SOCKET;
      else process.env.BLIMPD_SOCKET = prevSock;
    }
  });
});
