// The live preview's reading of Claude Code's screen, against real screens (captured with `zmx history` from
// Claude Code 2.1.341).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { boxText, draftFrom, queuedFrom, sameStart } from "../src/draft";

const screen = (name: string) => readFileSync(join(import.meta.dir, "fixtures/draft", name), "utf8");

test("the start of a reply, its wrapped paragraph joined", () => {
  expect(draftFrom(screen("stream-start.txt"))).toBe(
    "How Ocean Tides Work\n\nAnyone who has spent a day at the beach has seen the sea creep up the sand, then slowly retreat. These rises and falls",
  );
});

test("a wrapped paragraph and a wrapped list item are one line each", () => {
  const lines = draftFrom(screen("stream-list.txt"))!.split("\n");
  expect(lines.some((l) => l.startsWith("The Sun is far more massive") && l.endsWith("they partly cancel."))).toBe(true);
  expect(lines.some((l) => l.startsWith("- Spring tides: These happen") && l.endsWith("nothing to do with the season."))).toBe(true);
});

test("code keeps its lines and their indent, and the spinner isn't part of the reply", () => {
  const draft = draftFrom(screen("stream-code.txt"))!;
  const lines = draft.split("\n");
  const i = lines.indexOf("def tide_height(hours, lunar=12.42, solar=12.0):");
  expect(i).toBeGreaterThan(-1);
  expect(lines[i + 1]).toBe("    moon = 1.0 * math.cos(2 * math.pi * hours / lunar)");
  expect(lines.some((l) => l.includes("Leavening"))).toBe(false);
});

test("on a 90-column screen, after a file read, a paragraph wider than the screen is one line", () => {
  // Its heading, a blank line, then the first paragraph.
  const [heading, , first] = draftFrom(screen("after-tool-90-cols.txt"))!.split("\n");
  expect(heading).toBe("What blimp is");
  expect(first.startsWith("blimp is a Mac app")).toBe(true);
  expect(first.length).toBeGreaterThan(90);
});

test("no draft while thinking, right after a message, during a tool call, or once Claude is done", () => {
  for (const f of ["thinking.txt", "next-turn.txt", "tool.txt", "tool-blink-off.txt", "done.txt", "text-then-tool.txt"]) {
    expect([f, draftFrom(screen(f))]).toEqual([f, undefined]);
  }
});

test("with messages queued under the reply being written, the draft is the reply's text only", () => {
  expect(draftFrom(screen("queued-draft.txt"))).toBe(
    "Why the Moon wins\n\nThe Moon pulls on the near side of Earth more than on the far side, and the Sun does the same, but it is so much heavier, that point lies inside Earth, and so",
  );
  // A new prompt and no reply yet: still none.
  expect(draftFrom(screen("next-turn.txt"))).toBeUndefined();
});

test("sameStart: the same words as Markdown, or a beginning of them", () => {
  const draft = "How Ocean Tides Work\n\nThe bold part comes first.\n\nimport math\nprint(math.pi)";
  expect(sameStart(draft, "# How Ocean Tides Work\n\nThe **bold** part comes first.\n\n```python\nimport math\nprint(math.pi)\n```")).toBe(true);
  expect(sameStart("How Ocean", "How Ocean Tides Work and much more")).toBe(true);
  expect(sameStart("Why tides happen", "How Ocean Tides Work")).toBe(false);
  expect(sameStart("", "How Ocean Tides Work")).toBe(false);
});

// The queued-message screens are built from the layout a probe of Claude Code 2.1.341 showed (60 columns here).
test("queuedFrom: the messages above the Queued line, each wrapped line joined, the reply above never one", () => {
  expect(queuedFrom(screen("queued.txt"))).toEqual(["first queued message", "second one,\nwith two lines"]);
  // The reply's bullet is off the top of the screen: its indented lines are still not a message.
  expect(queuedFrom(screen("queued-wrapped.txt"))).toEqual([
    "please also check whether the tide tables for the harbour are right before you finish, and say which source you used",
  ]);
});

test("queuedFrom: nothing queued without the Queued line", () => {
  for (const f of ["stream-start.txt", "done.txt", "box-text.txt"]) expect([f, queuedFrom(screen(f))]).toEqual([f, []]);
});

test("boxText: the input box's text, unwrapped; empty for its placeholder or a bare ❯", () => {
  expect(boxText(screen("box-text.txt"))).toBe("first queued message\nsecond one,\nwith two lines");
  expect(boxText(screen("box-wrapped.txt"))).toBe(
    "please also check whether the tide tables for the harbour are right before you finish, and say which source you used",
  );
  expect(boxText(screen("queued.txt"))).toBe("");
  expect(boxText(screen("stream-start.txt"))).toBe("");
});
