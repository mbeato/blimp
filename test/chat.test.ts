import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeById, messagesFromLine, newScan, readAppended, readLast, toolSummary } from "../src/chat";
import { uploadsDir } from "../src/uploads";

const tmp = mkdtempSync(join(tmpdir(), "blimp-chat-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const T = "2026-10-19T12:00:00.000Z";
const at = Date.parse(T);
const line = (o: object) => JSON.stringify({ timestamp: T, ...o });
const user = (uuid: string, content: unknown, extra = {}) => line({ type: "user", uuid, message: { role: "user", content }, ...extra });
const assistant = (uuid: string, content: unknown[]) => line({ type: "assistant", uuid, message: { role: "assistant", content } });

describe("messagesFromLine", () => {
  test("typed prompts and assistant text become bubbles; thinking, meta and wrappers are skipped", () => {
    const s = newScan("/home/u/p");
    expect(messagesFromLine(user("u1", "fix the bug"), s)).toEqual([{ id: "u1", at, role: "user", text: "fix the bug" }]);
    expect(messagesFromLine(user("u2", "<command-name>/clear</command-name>"), s)).toEqual([]);
    expect(messagesFromLine(user("u3", "caveat", { isMeta: true }), s)).toEqual([]);
    expect(messagesFromLine(user("u4", [{ type: "text", text: "<system-reminder>x</system-reminder>" }]), s)).toEqual([]);
    expect(messagesFromLine(assistant("a1", [{ type: "thinking", thinking: "hmm" }]), s)).toEqual([]);
    expect(messagesFromLine(assistant("a2", [{ type: "text", text: "Done. **All** green." }]), s)).toEqual([
      { id: "a2#0", at, role: "assistant", text: "Done. **All** green." },
    ]);
    expect(messagesFromLine("not json", s)).toEqual([]);
    expect(messagesFromLine(line({ type: "ai-title", aiTitle: "x" }), s)).toEqual([]);
  });

  test("a compaction is one line, not the summary Claude Code writes as a prompt", () => {
    const s = newScan("/home/u/p");
    const summary = "This session is being continued from a previous conversation that ran out of context. The summary below…";
    expect(messagesFromLine(line({ type: "system", subtype: "compact_boundary", uuid: "b1", content: "Conversation compacted" }), s)).toEqual([]);
    expect(messagesFromLine(user("u1", summary, { isCompactSummary: true, isVisibleInTranscriptOnly: true }), s)).toEqual([
      { id: "u1", at, role: "compacted" },
    ]);
  });

  test("a tool call is one line, and its result fills it in under the same id", () => {
    const s = newScan("/home/u/p");
    const call = messagesFromLine(assistant("a1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test\necho more" } }]), s);
    expect(call).toEqual([{ id: "a1#0", at, role: "tool", name: "Bash", summary: "Ran `bun test`", input: "bun test\necho more" }]);
    const result = messagesFromLine(user("u9", [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "3 pass" }], is_error: true }]), s);
    expect(result).toEqual([{ ...call[0], output: "3 pass", error: true }]);
  });

  test("a command's description goes with it as its title, trimmed and cut; other tools have none", () => {
    const s = newScan("/home/u/p");
    const [m] = messagesFromLine(assistant("a1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test", description: "  Run the server tests " } }]), s);
    expect(m).toEqual({ id: "a1#0", at, role: "tool", name: "Bash", summary: "Ran `bun test`", title: "Run the server tests", input: "bun test" });
    const [long] = messagesFromLine(assistant("a2", [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "x", description: "d".repeat(79) + "😀" } }]), s);
    expect((long as any).title).toBe("d".repeat(79));
    const [blank] = messagesFromLine(assistant("a3", [{ type: "tool_use", id: "t3", name: "Bash", input: { command: "x", description: "  " } }]), s);
    expect("title" in blank).toBe(false);
    const [read] = messagesFromLine(assistant("a4", [{ type: "tool_use", id: "t4", name: "Read", input: { file_path: "/home/u/p/a.ts", description: "no" } }]), s);
    expect("title" in read).toBe(false);
  });

  test("a ! command you ran is one message, and its output fills it in under the same id", () => {
    const s = newScan("/home/u/p");
    const run = messagesFromLine(user("u1", "<bash-input> ls -a</bash-input>"), s);
    expect(run).toEqual([{ id: "u1", at, role: "shell", input: "ls -a" }]);
    const out = messagesFromLine(user("u2", "<bash-stdout>a <b>\n</bash-stdout><bash-stderr>warn</bash-stderr>", { parentUuid: "u1" }), s);
    expect(out).toEqual([{ ...run[0], output: "a <b>\nwarn" }]);
    // Nothing printed: an empty output, so the phone knows it finished.
    messagesFromLine(user("u3", "<bash-input>true</bash-input>"), s);
    expect(messagesFromLine(user("u4", "<bash-stdout></bash-stdout><bash-stderr></bash-stderr>", { parentUuid: "u3" }), s)).toEqual([
      { id: "u3", at, role: "shell", input: "true", output: "" },
    ]);
    // Output whose command came before what was read: skipped, as a tool result is.
    expect(messagesFromLine(user("u5", "<bash-stdout>x</bash-stdout><bash-stderr></bash-stderr>", { parentUuid: "gone" }), s)).toEqual([]);
  });

  test("files you sent from the uploads folder are cards: a picture Claude Code attached, and a path typed with the words", () => {
    const s = newScan("/home/u/p");
    const dir = uploadsDir();
    mkdirSync(dir, { recursive: true });
    const kept = join(dir, `blimptest-chat-${process.pid}.jpg`);
    writeFileSync(kept, "x");
    try {
      // The prompt as Claude Code writes it with a picture attached: its mark in the words, the picture itself,
      // and the paste's id beside them. The mark isn't shown.
      const prompt = user("u1", [{ type: "text", text: "[Image #1]what is this" }, { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } }], { imagePasteIds: [1] });
      expect(messagesFromLine(prompt, s)).toEqual([{ id: "u1#0", at, role: "user", text: "what is this" }]);
      // Then its note of where each picture came from: the card. One that is no longer there is gone.
      const from = user("m1", [{ type: "text", text: `[Image: source: ${kept}]` }, { type: "text", text: `[Image: source: ${dir}/blimptest-chat-missing.png]` }], { isMeta: true });
      expect(messagesFromLine(from, s)).toEqual([
        { id: "m1#0", at, role: "file", file: kept, name: `blimptest-chat-${process.pid}.jpg`, image: true, summary: `Sent blimptest-chat-${process.pid}.jpg` },
        { id: "m1#1", at, role: "file", file: `${dir}/blimptest-chat-missing.png`, name: "blimptest-chat-missing.png", image: true, summary: "Sent blimptest-chat-missing.png", gone: true },
      ]);
      // Pictures alone, with no words: only the cards.
      expect(messagesFromLine(user("u2", [{ type: "text", text: "[Image #2][Image #3]" }], { imagePasteIds: [2, 3] }), s)).toEqual([]);
      // A picture from anywhere else (pasted on the Mac, or a path Claude Code read) isn't blimp's to show.
      expect(messagesFromLine(user("m2", [{ type: "text", text: "[Image: source: /home/u/p/shot.png]" }], { isMeta: true }), s)).toEqual([]);
      expect(messagesFromLine(user("m3", [{ type: "text", text: `[Image: source: ${dir}/../token]` }], { isMeta: true }), s)).toEqual([]);
      expect(messagesFromLine(user("m4", [{ type: "text", text: `see ${kept}` }], { isMeta: true }), s)).toEqual([]);
      // Words that only look like a mark stay, when no picture came with them.
      expect(messagesFromLine(user("u3", "what does [Image #1] mean"), s)).toEqual([{ id: "u3", at, role: "user", text: "what does [Image #1] mean" }]);

      // A file that isn't a picture (a video): its path is in the words, as typed. It becomes a card after them.
      expect(messagesFromLine(user("u4", `${kept} ${dir}/clip.mp4 watch these`), s)).toEqual([
        { id: "u4", at, role: "user", text: "watch these" },
        { id: "u4f0", at, role: "file", file: kept, name: `blimptest-chat-${process.pid}.jpg`, summary: `Sent blimptest-chat-${process.pid}.jpg` },
        { id: "u4f1", at, role: "file", file: `${dir}/clip.mp4`, name: "clip.mp4", summary: "Sent clip.mp4", gone: true },
      ]);
      expect(messagesFromLine(user("u5", [{ type: "text", text: `${dir}/clip.mp4 ` }]), s)).toEqual([
        { id: "u5#0f0", at, role: "file", file: `${dir}/clip.mp4`, name: "clip.mp4", summary: "Sent clip.mp4", gone: true },
      ]);
      // Only a file in the folder itself, as a word of its own.
      const not = `look in ${dir}/ and ${dir}/a/b.png and x${dir}/c.png`;
      expect(messagesFromLine(user("u6", not), s)).toEqual([{ id: "u6", at, role: "user", text: not }]);
    } finally {
      rmSync(kept, { force: true });
    }
  });

  test("a show call (blimp's tool) becomes a visual, under the call's id, once its result says which", () => {
    const sock = mkdtempSync(join(tmp, "sock-"));
    const before = process.env.BLIMPD_SOCKET;
    process.env.BLIMPD_SOCKET = join(sock, "blimpd.sock");
    try {
      mkdirSync(join(sock, "visuals"));
      writeFileSync(join(sock, "visuals", "0123456789ab.html"), "<h1>x</h1>");
      const s = newScan("/home/u/p");
      const call = (tid: string, title: string) =>
        messagesFromLine(assistant(`a-${tid}`, [{ type: "tool_use", id: tid, name: "mcp__blimp__show", input: { path: "chart.html", title } }]), s);
      const result = (tid: string, text: string, is_error = false) =>
        messagesFromLine(user(`r-${tid}`, [{ type: "tool_result", tool_use_id: tid, content: [{ type: "text", text }], is_error }]), s);

      // While it runs, a tool step like any other (hidden on the phone; the working row says its summary).
      expect(call("t1", "Test results")[0]).toMatchObject({ id: "a-t1#0", role: "tool", name: "mcp__blimp__show", summary: "Showing Test results" });
      expect(result("t1", "Shown on the phone and the Mac. visual: 0123456789ab")).toEqual([
        { id: "a-t1#0", at, role: "visual", title: "Test results", visual: "0123456789ab", summary: "Showed Test results" },
      ]);
      // A copy no longer kept: gone.
      call("t2", "Old one");
      expect(result("t2", "Shown on the phone and the Mac. visual: 00000000ffff")).toEqual([
        { id: "a-t2#0", at, role: "visual", title: "Old one", visual: "00000000ffff", summary: "Showed Old one", gone: true },
      ]);
      // Refused, or a result with no id: it stays a tool step.
      call("t3", "Nope");
      expect(result("t3", "Not shown: no such file: chart.html", true)[0]).toMatchObject({ role: "tool", error: true });
      call("t4", "Odd");
      expect(result("t4", "something else")[0]).toMatchObject({ role: "tool" });
      // Another server's tool named show isn't blimp's.
      messagesFromLine(assistant("a-t5", [{ type: "tool_use", id: "t5", name: "mcp__other__show", input: { title: "X" } }]), s);
      expect(result("t5", "Shown on the phone and the Mac. visual: 0123456789ab")[0]).toMatchObject({ role: "tool" });
    } finally {
      if (before === undefined) delete process.env.BLIMPD_SOCKET;
      else process.env.BLIMPD_SOCKET = before;
    }
  });

  test("tool input and output are capped at 20 000 characters", () => {
    const s = newScan("/");
    const [m] = messagesFromLine(assistant("a1", [{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "/x", content: "y".repeat(30000) } }]), s);
    expect((m as any).input.length).toBeLessThan(20100);
    const [r] = messagesFromLine(user("u1", [{ type: "tool_result", tool_use_id: "t1", content: "z".repeat(30000) }]), s);
    expect((r as any).output.length).toBeLessThan(20100);
  });

  test("a cut never splits an emoji in two", () => {
    const s = newScan("/");
    const [m] = messagesFromLine(assistant("a1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "x".repeat(19_999) + "😀" + "y".repeat(100) } }]), s);
    const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    expect((m as any).input.startsWith("x".repeat(19_999) + "\n… (cut)")).toBe(true);
    expect(lone.test((m as any).input)).toBe(false);
    expect(lone.test((m as any).summary)).toBe(false);
    expect(toolSummary("Bash", { command: "x".repeat(79) + "😀" }, "/")).toBe("Ran `" + "x".repeat(79) + "`");
    expect(toolSummary("Bash", { command: "x".repeat(78) + "😀" }, "/")).toBe("Ran `" + "x".repeat(78) + "😀`");
  });
});

test("toolSummary", () => {
  const d = "/home/u/p";
  expect(toolSummary("Edit", { file_path: "/home/u/p/src/a.ts" }, d)).toBe("Edited src/a.ts");
  expect(toolSummary("Write", { file_path: "/etc/x" }, d)).toBe("Wrote /etc/x");
  expect(toolSummary("Read", { file_path: "/home/u/p/README.md" }, d)).toBe("Read README.md");
  expect(toolSummary("Grep", { pattern: "TODO" }, d)).toBe("Searched for TODO");
  expect(toolSummary("Glob", { pattern: "**/*.ts" }, d)).toBe("Searched for **/*.ts");
  expect(toolSummary("Task", { description: "find callers" }, d)).toBe("Agent: find callers");
  expect(toolSummary("Agent", { description: "review" }, d)).toBe("Agent: review");
  expect(toolSummary("Bash", { command: "x".repeat(200) }, d)).toBe("Ran `" + "x".repeat(80) + "`");
  expect(toolSummary("WebFetch", {}, d)).toBe("WebFetch");
  // The sign-in tool: which site, so an approval from the phone or a notification says it.
  expect(toolSummary("mcp__signin__fill_login", { site: "github" }, d)).toBe("Sign in to github");
});

test("readAppended reads only complete lines added since the last read", () => {
  const file = join(tmp, "t.jsonl");
  writeFileSync(file, user("u1", "one") + "\n" + user("u2", "tw"));
  const s = newScan("/");
  expect(readAppended(file, s).map((m) => m.id)).toEqual(["u1"]); // u2's line isn't finished
  // Claude finishes writing the line.
  writeFileSync(file, user("u1", "one") + "\n" + user("u2", "two") + "\n");
  expect(readAppended(file, s).map((m) => m.id)).toEqual(["u2"]);
  expect(readAppended(file, s)).toEqual([]);
});

test("readLast reads a whole transcript a chunk at a time: the same last messages as reading it at once", async () => {
  const file = join(tmp, "long.jsonl");
  const lines: string[] = [];
  for (let i = 0; i < 1500; i++) {
    lines.push(user(`u${i}`, `prompt ${i}`));
    lines.push(assistant(`a${i}`, [{ type: "text", text: `answer ${i}` }, { type: "tool_use", id: `t${i}`, name: "Bash", input: { command: `echo ${i}` } }]));
    // One result far longer than a chunk.
    lines.push(user(`r${i}`, [{ type: "tool_result", tool_use_id: `t${i}`, content: i === 1400 ? "z".repeat(5000) : `${i}` }]));
  }
  writeFileSync(file, lines.join("\n") + "\n" + user("half", "not finished"));
  const whole = mergeById([], readAppended(file, newScan("/"))).slice(-200);
  const s = newScan("/");
  const last = await readLast(file, s, 200, 1000);
  expect(last).toEqual(whole);
  expect(last.length).toBe(200);
  expect(last.at(-1)).toMatchObject({ id: "a1499#1", output: "1499" });
  expect(s.tools.size).toBe(0); // every call got its result, so none is kept
  // It stops at the unfinished line, which the next read picks up once it ends.
  appendFileSync(file, "\n");
  expect(readAppended(file, s).map((m) => m.id)).toEqual(["half"]);
});

test("mergeById replaces by id and appends new ones", () => {
  const a = { id: "1", at: 0, role: "user" as const, text: "a" };
  const b = { id: "2", at: 0, role: "user" as const, text: "b" };
  expect(mergeById([a, b], [{ ...a, text: "A" }, { id: "3", at: 0, role: "user", text: "c" }]).map((m: any) => m.text)).toEqual(["A", "b", "c"]);
});
