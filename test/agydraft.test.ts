import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agyBoxText, agyDraftFrom, agyQueuedFrom } from "../src/agydraft";
import { sameStart } from "../src/draft";

const screen = (f: string) => readFileSync(join(import.meta.dir, "fixtures", "agydraft", f), "utf8");
const approval = readFileSync(join(import.meta.dir, "fixtures", "agyprompt", "approval.txt"), "utf8");
const question = readFileSync(join(import.meta.dir, "fixtures", "agyprompt", "question-single.txt"), "utf8");

describe("agyDraftFrom", () => {
  test("the reply being written: under its thinking line, the indent off, wrapped lines joined", () => {
    expect(agyDraftFrom(screen("writing.txt"))).toBe(
      [
        "Why Bread Rises",
        "",
        "Bread rises because yeast eats the sugars in the dough, and breathes out carbon dioxide gas. The gas is caught in a web of gluten, which stretches like a balloon as the bubbles grow.",
        "",
        "• Warmth: yeast works faster in a warm room.",
        "• Time: a slow rise gives more flavour.",
        "• Kneading: it builds the gluten that holds the",
      ].join("\n"),
    );
  });

  test("the thinking's summary under its line is not the reply", () => {
    expect(agyDraftFrom(screen("writing-summary.txt"))).toBe("The recipe uses a slow overnight rise, which is why the dough needs no extra sugar.");
  });

  test("a queued message under the reply is not part of it", () => {
    expect(agyDraftFrom(screen("queued-one.txt"))).toBe("Bread rises because yeast eats the sugars in the dough.");
  });

  test("no draft while agy only thinks, runs a tool, asks, or is done", () => {
    for (const s of [screen("thinking.txt"), screen("tool-running.txt"), screen("done.txt"), screen("queued-two.txt"), approval, question]) expect(agyDraftFrom(s)).toBeUndefined();
  });

  test("a draft agy renders (heading without #, • bullets) has the same start as the reply it logs", () => {
    const logged = "## Why Bread Rises\n\nBread rises because yeast eats the sugars in the dough and breathes out carbon dioxide.";
    expect(sameStart(agyDraftFrom(screen("writing.txt"))!, logged)).toBe(true);
    expect(sameStart(agyDraftFrom(screen("writing.txt"))!, "Something else entirely.")).toBe(false);
  });

  const makeScreen = (bodyLines: string[], cols = 60) => {
    const rule = "─".repeat(cols);
    return [...bodyLines, rule, ">", rule, "esc to cancel"].join("\n");
  };

  test("a reply with no 'Thought for' line right after the prompt is still read (single-line and wrapped)", () => {
    const single = makeScreen(["> Say hi", "", "  Hello there.", "⡿  Generating..."]);
    expect(agyDraftFrom(single)).toBe("Hello there.");

    const wrapped = makeScreen(
      [
        "> Explain bread",
        "",
        "  Bread rises because yeast eats the sugars in the dough and",
        "  breathes out carbon dioxide gas.",
        "⡿  Generating...",
      ],
      60,
    );
    expect(agyDraftFrom(wrapped)).toBe("Bread rises because yeast eats the sugars in the dough and breathes out carbon dioxide gas.");
  });

  test("a reply with no 'Thought for' line after a finished tool row is still read", () => {
    const afterTool = makeScreen([
      "> Check recipe.txt",
      "",
      "● Ran (cat recipe.txt) (ctrl+o to expand)",
      "",
      "  The recipe uses a slow overnight rise.",
      "⡿  Generating...",
    ]);
    expect(agyDraftFrom(afterTool)).toBe("The recipe uses a slow overnight rise.");

    // Even when an earlier Thought for line preceded the tool row, with no second Thought for line after the tool.
    const afterThoughtAndTool = makeScreen([
      "> Check recipe.txt",
      "",
      "▸ Thought for 3s, 120 tokens",
      "  Reading the recipe first...",
      "",
      "● Ran (cat recipe.txt) (ctrl+o to expand)",
      "",
      "  The recipe uses a slow overnight rise.",
      "⡿  Generating...",
    ]);
    expect(agyDraftFrom(afterThoughtAndTool)).toBe("The recipe uses a slow overnight rise.");
  });

  test("prompt plus spinner with no reply text yet (including a wrapped multi-line prompt) returns undefined", () => {
    const bare = makeScreen(["> Say hi", "⣾  Thinking..."]);
    expect(agyDraftFrom(bare)).toBeUndefined();

    const multiline = makeScreen([
      "> First line of a longer prompt that wraps onto the next",
      "  second line indented by two spaces",
      "⣾  Thinking...",
    ]);
    expect(agyDraftFrom(multiline)).toBeUndefined();
  });
});

describe("agyQueuedFrom", () => {
  test("each queued line above the box, the send-now hint off", () => {
    expect(agyQueuedFrom(screen("queued-one.txt"))).toEqual(["Also say how long to knead it."]);
    // agy shows a message of several lines by its first line and "...".
    expect(agyQueuedFrom(screen("queued-two.txt"))).toEqual(["First queued message.", "Second queued, its first line..."]);
  });

  test("none queued", () => {
    for (const s of [screen("writing.txt"), screen("done.txt"), screen("box-text.txt"), approval]) expect(agyQueuedFrom(s)).toEqual([]);
  });
});

describe("agyBoxText", () => {
  test("the input box's text, its lines kept", () => {
    expect(agyBoxText(screen("box-text.txt"))).toBe("First queued message.\nSecond queued, its first line\nand its second line.");
  });

  test("empty, or only agy's placeholder", () => {
    expect(agyBoxText(screen("writing.txt"))).toBe("");
    expect(agyBoxText(screen("box-placeholder.txt"))).toBe("");
    expect(agyBoxText(approval)).toBe("");
  });
});

test("an approval or a question on screen has no input box: nothing in it, nothing queued", () => {
  // The rule between two past prompts is shorter than the screen; the one over the dialog has no box under it.
  const past = ["> An earlier message", "", "  An earlier reply.", "", "─".repeat(60), "> Make a file called out.txt that says hello", ""].join("\n");
  for (const s of [past + approval, past + question]) {
    expect(agyBoxText(s)).toBe("");
    expect(agyQueuedFrom(s)).toEqual([]);
    expect(agyDraftFrom(s)).toBeUndefined();
  }
});
