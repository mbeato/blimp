// Disposable rehearsal only. The stand-in receives plain values and has no
// dispatch to a CLI, credentials, external service or project.
import { appendFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { serve } from "../src/server";

const home = homedir();
if (!home.startsWith("/tmp/run-on-") || !existsSync(home + "/daemon/config.json")) throw Error("Disposable profile required");
// The daemon runs this entry again for usage scans. Keep the synthetic usage and never replace its socket.
if (process.argv[2] === "usage-scan") process.exit(0);
if (process.argv[2] !== "serve") throw Error("Unexpected fixture command");
serve(async (model, _effort, input, signal) => {
  appendFileSync(home + "/spec-calls", JSON.stringify({ model, input }) + "\n");
  await Bun.sleep(450);
  signal.throwIfAborted();
  if (input.build) {
    if (input.findings) return { decision: "revised", unresolved: "", edits: [
      { path: "src/total.test.ts", before: "", after: 'import { test, expect } from "bun:test";\nimport { total } from "./total";\n\ntest("adds a negative amount", () => {\n  expect(total(2, -3)).toBe(-1);\n});\n' },
    ] };
    if (input.draft) return { decision: "revise", text: "Add a regression test with a negative amount." };
    return { decision: "draft", edits: [{ path: "src/total.ts", before: "a - b", after: "a + b" }] };
  }
  if (input.findings) return { decision: "revised", text: "# Reading list\n\nOrder books by author, then by title.", unresolved: "Confirm locale for sorting." };
  if (input.draft) return { decision: "revise", text: "Specify a tie-breaker for books by the same author." };
  return { decision: "draft", text: "# Reading list\n\nOrder books by author." };
});
