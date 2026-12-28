import { expect, test } from "bun:test";
import { indexReviewFiles, reviewIntent, reviewPaths } from "./reviewSuggestion";

test("only a private drafting or coding request can offer a paired run", () => {
  for (const text of ["Draft a reading list", "Can you plan the migration?", "write a spec for offline mode",
    "write me a proposal for the new sidebar"])
    expect(reviewIntent(text)).toBe("draft");
  for (const text of ["Implement the channel picker", "Please fix the crash in Sidebar.tsx", "Fix @src/total.ts",
    "Fix ./src/total.ts", "Fix `src/total.ts`", "Create +src/total.ts", "Update the channel picker",
    "Can you change the layout in Sidebar.tsx?"])
    expect(reviewIntent(text)).toBe("build");
  for (const text of ["sure", "thanks\nBuild a feature", "review my patch", "why did total.ts fail?",
    "Plan the release with Opus", "Build it @max", "Draft a plan for ^blimp-123", "Draft using @notes.md",
    "Update the channel picker using Codex", "/build something", "!build app", "Draft " + "x".repeat(4000)])
    expect(reviewIntent(text)).toBeUndefined();
});

const files = indexReviewFiles(["src/total.ts", "src/other.ts", "app/ChannelPicker.tsx", "app/Picker.tsx", "api/Picker.tsx",
  "test/ChannelPicker.test.tsx", "lib/task-list.py", ".env", "src/.hidden.ts", "private.key", "data.json"]);

test("infer a unique source from natural language and show the test file when requested", () => {
  expect(reviewPaths("Fix the total and add a regression test for negative amounts", files))
    .toEqual(["src/total.ts", "+src/total.test.ts"]);
  expect(reviewPaths("Fix the channel picker", files)).toEqual(["app/ChannelPicker.tsx"]);
  expect(reviewPaths("Refactor ChannelPicker and add tests", files))
    .toEqual(["app/ChannelPicker.tsx", "test/ChannelPicker.test.tsx"]);
  expect(reviewPaths("Fix the task list", files)).toEqual(["lib/task-list.py"]);
});

test("ordinary file references take precedence and resolve in the current project", () => {
  expect(reviewPaths("Refactor @src/total.ts and `other.ts`.", files)).toEqual(["src/total.ts", "src/other.ts"]);
  expect(reviewPaths("Fix app/Picker.tsx and app/Picker.tsx", files)).toEqual(["app/Picker.tsx"]);
  expect(reviewPaths("Fix ./src/total.ts and add +src/negative.ts", files)).toEqual(["src/total.ts", "+src/negative.ts"]);
  expect(reviewPaths("Create src/widget.ts", files)).toEqual(["+src/widget.ts"]);
});

test("never guess between files, partial scopes or hidden inputs", () => {
  for (const text of ["Fix the picker", "Implement the missing feature", "Fix Picker.tsx", "Fix total.ts and missing.ts",
    "Fix ../total.ts", "Fix /tmp/total.ts", "Fix ~/src/total.ts", "Fix total.ts/nested", "Fix total.ts and .env",
    "Fix src/.hidden.ts", "Fix private.key", "Fix the data", "Fix both the channel picker and the picker",
    "Build the app", "Fix the total and the task list", "Fix +src/total.ts", "Fix total.ts\n\n```\nother.ts\n```"])
    expect(reviewPaths(text, files)).toBeUndefined();
  const many = Array.from({length:13}, (_, i) => "file" + i + ".ts");
  expect(reviewPaths("Fix " + many.join(" "), indexReviewFiles(many))).toBeUndefined();
});
