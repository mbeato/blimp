import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  forgetThread,
  prefixMessages,
  pruneThreads,
  readThreadHistory,
  readThreads,
  recordInPlaceNotice,
  recordInPlaceSwitch,
  recordSegment,
  setThreadEffort,
  threadEffort,
  threadTitle,
} from "../src/threads";

describe("threads persistence and stitching", () => {
  test("saves segments and preserved title atomically with mode 0600", () => {
    const dir = mkdtempSync(join(tmpdir(), "blimp-threads-"));
    const file = join(dir, "threads.json");
    try {
      recordSegment(
        "sess-1",
        { kind: "claude", harness: "claude", model: "claude-opus-5-5", label: "Claude · Opus", endedAt: 1000, switchedTo: "AGY · Neon", handoffFile: "notes/2026-12-11/HANDOFF-a.md" },
        "Original title",
        file,
      );
      // A second segment does not overwrite the original title
      recordSegment(
        "sess-1",
        { kind: "antigravity", harness: "antigravity", model: "gemini-4-neon", label: "AGY · Neon", endedAt: 2000, switchedTo: "Claude · Sonnet" },
        "Read notes/2026-12-11/HANDOFF-a.md and do it",
        file,
      );
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(threadTitle("sess-1", file)).toBe("Original title");
      expect(readThreads(file)["sess-1"].segments).toHaveLength(2);

      pruneThreads(new Set(["other"]), file);
      expect(readThreads(file)["sess-1"]).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stitches Claude and Antigravity logs with dividers, ID prefixes, in-place notices, and 200-cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blimp-stitch-"));
    const file = join(dir, "threads.json");
    const claudeLog = join(dir, "claude.jsonl");
    const agyLog = join(dir, "agy.jsonl");
    writeFileSync(
      claudeLog,
      [
        JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-11T10:00:00Z", message: { content: "hi claude" } }),
        JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-12-11T10:00:05Z", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "hello from claude" }] } }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      agyLog,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: "2026-12-11T10:02:00Z", content: "continue neon" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-12-11T10:02:05Z", model: "gemini-4-neon-high", content: "hello from neon" }),
      ].join("\n") + "\n",
    );
    try {
      recordSegment(
        "s1",
        { kind: "claude", harness: "claude", label: "Claude · Opus", logFile: claudeLog, endedAt: Date.parse("2026-12-11T10:01:00Z"), switchedTo: "AGY · Neon", handoffFile: "notes/2026-12-11/HANDOFF-x.md" },
        "My task",
        file,
      );
      recordSegment(
        "s1",
        { kind: "antigravity", harness: "antigravity", label: "AGY · Neon", logFile: agyLog, endedAt: Date.parse("2026-12-11T10:03:00Z"), switchedTo: "Claude · Sonnet" },
        undefined,
        file,
      );
      recordInPlaceSwitch("s1", "Claude · Opus", Date.parse("2026-12-11T10:04:30Z"), undefined, file);

      const live = [
        { id: "u2", at: Date.parse("2026-12-11T10:04:00Z"), role: "user" as const, text: "back on claude" },
        { id: "a2", at: Date.parse("2026-12-11T10:05:00Z"), role: "assistant" as const, text: "hello again" },
      ];
      const combined = await readThreadHistory("s1", live, dir, 200, file);
      expect(combined.map((m) => `${m.role}:${m.id}`)).toEqual([
        "user:s0:u1",
        "assistant:s0:a1#0",
        "notice:seg-0-switch",
        "user:s1:s1",
        "assistant:s1:s2",
        "notice:seg-1-switch",
        "user:s2:u2",
        expect.stringMatching(/^notice:sw-/),
        "assistant:s2:a2",
      ]);
      const div0 = combined.find((m) => m.id === "seg-0-switch") as any;
      expect(div0.kind).toBe("switch");
      expect(div0.file).toBe("notes/2026-12-11/HANDOFF-x.md");

      const capped = await readThreadHistory("s1", live, dir, 4, file);
      expect(capped).toHaveLength(4);
      expect(capped[capped.length - 1].id).toBe("s2:a2");

      forgetThread("s1", file);
      expect(prefixMessages(live, 0)[0].id).toBe("u2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skips missing prior log file gracefully while preserving the switch divider", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blimp-missing-"));
    const file = join(dir, "threads.json");
    try {
      recordSegment(
        "s2",
        { kind: "claude", harness: "claude", label: "Claude · Opus", logFile: join(dir, "gone.jsonl"), endedAt: 1000, switchedTo: "AGY · Neon" },
        "Title",
        file,
      );
      const out = await readThreadHistory("s2", [{ id: "m1", at: 2000, role: "user", text: "hi" }], dir, 200, file);
      expect(out.map((m) => m.id)).toEqual(["seg-0-switch", "s1:m1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persists, validates, preserves, and clears threadEffort and supports effort inline notices", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blimp-effort-"));
    const file = join(dir, "threads.json");
    try {
      // Clearing when no record exists is a no-op and creates no entry.
      setThreadEffort("s-none", undefined, "Title", file);
      expect(threadEffort("s-none", file)).toBeUndefined();
      expect(readThreads(file)["s-none"]).toBeUndefined();

      // Persists effort with timestamp and title.
      setThreadEffort("s1", { level: "high", at: 1000 }, "Task 1", file);
      expect(threadEffort("s1", file)).toEqual({ level: "high", at: 1000 });
      expect(threadTitle("s1", file)).toBe("Task 1");

      // Preserves effort across recordInPlaceNotice / recordInPlaceSwitch / recordSegment.
      recordInPlaceNotice("s1", "Effort set to High", 1000, undefined, file);
      recordInPlaceSwitch("s1", "Claude · Sonnet", 1500, undefined, file);
      expect(threadEffort("s1", file)).toEqual({ level: "high", at: 1000 });
      expect(readThreads(file)["s1"].notices?.map((n) => n.text)).toEqual(["Effort set to High", "Switched to Claude · Sonnet"]);

      recordSegment("s1", { kind: "claude", harness: "claude", label: "Claude · Sonnet", endedAt: 2000, switchedTo: "AGY · Neon" }, undefined, file);
      expect(threadEffort("s1", file)).toEqual({ level: "high", at: 1000 });

      // Clears effort while preserving title, segments, and notices.
      setThreadEffort("s1", undefined, undefined, file);
      expect(threadEffort("s1", file)).toBeUndefined();
      expect(readThreads(file)["s1"].title).toBe("Task 1");
      expect(readThreads(file)["s1"].segments).toHaveLength(1);
      expect(readThreads(file)["s1"].notices).toHaveLength(2);

      // readThreads ignores malformed effort entries when reading from disk.
      writeFileSync(
        file,
        JSON.stringify({
          bad1: { segments: [], effort: "high" },
          bad2: { segments: [], effort: { level: "", at: 1000 } },
          bad3: { segments: [], effort: { level: "high", at: "not-a-number" } },
          bad4: { segments: [], effort: { level: 123, at: 1000 } },
          good: { segments: [], effort: { level: "xhigh", at: 5000 } },
        }),
      );
      const loaded = readThreads(file);
      expect(loaded.bad1.effort).toBeUndefined();
      expect(loaded.bad2.effort).toBeUndefined();
      expect(loaded.bad3.effort).toBeUndefined();
      expect(loaded.bad4.effort).toBeUndefined();
      expect(loaded.good.effort).toEqual({ level: "xhigh", at: 5000 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
