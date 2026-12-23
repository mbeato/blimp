// Disposable rehearsal only. The stand-in receives plain values and has no
// dispatch to a CLI, credentials, external service or project.
import { appendFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { serve } from "../src/server";

const home = homedir();
if (!home.startsWith("/tmp/run-on-") || !existsSync(home + "/daemon/config.json")) throw Error("Disposable profile required");
serve(async (model, _effort, input, signal) => {
  appendFileSync(home + "/spec-calls", JSON.stringify({ model, input }) + "\n");
  await Bun.sleep(450);
  signal.throwIfAborted();
  if (input.findings) return { decision: "revised", text: "# Reading list\n\nOrder books by author, then by title.", unresolved: "Confirm locale for sorting." };
  if (input.draft) return { decision: "revise", text: "Specify a tie-breaker for books by the same author." };
  return { decision: "draft", text: "# Reading list\n\nOrder books by author." };
});
