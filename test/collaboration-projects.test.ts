import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { scanProject } from "../src/projects";
import { Store } from "../collaboration/store";

test("only a marked Codex turn can publish and the next user item ends it even without a completion event", () => {
  const dir = mkdtempSync("/tmp/blimp-turn-");
  const file = dir + "/rollout.jsonl";
  const run = { marker: "[blimp-turn:" + crypto.randomUUID() + "]", offset: 0, ticket: "", index: 0 };
  const line = (type: string, payload: object) => appendFileSync(file, JSON.stringify({ type, payload }) + "\n");
  const prompt = (content: string) => line("event_msg", { type: "item_completed", item: { type: "UserMessage", content } });
  const answer = (content: string, phase = "commentary") => line("response_item", { type: "message", role: "assistant", phase, content });
  try {
    prompt("repeat");
    answer("private");
    prompt("repeat " + run.marker);
    line("response_item", { type: "function_call", arguments: "private" });
    answer("internal", "analysis");
    answer("starting");
    expect(scanProject(file, run)).toEqual({ replies: ["starting"], done: false });
    expect(scanProject(file, run)).toEqual({ replies: [], done: false });
    answer("TOKEN=private " + run.marker, "final_answer");
    prompt("repeat");
    answer("private terminal answer");
    expect(scanProject(file, run)).toEqual({ replies: ["TOKEN=… "], done: true });
  } finally { rmSync(dir, { recursive: true }); }
});

test("revoking the submitting device invalidates the daemon ticket without deleting project history", () => {
  const dir = mkdtempSync("/tmp/blimp-device-");
  const store = new Store(dir);
  try {
    const max = store.bootstrap("Max", "Team");
    const owner = store.authenticate(max.token);
    const other = store.authenticate(store.enrollDevice(store.enroll(owner.userId)).token);
    const ws = max.workspace.id;
    const channel = store.channels(owner, ws).channels[0].id;
    const { ticket } = store.threads(owner, ws, "POST", undefined, false, {
      channel, model: "astra", prompt: "hi", requestId: crypto.randomUUID(),
    }, () => {}) as { ticket: string };
    store.project(ticket, { owner: owner.userId, workspace: ws, state: "claim" }, () => {});
    store.revokeDevice(other, owner.deviceId);
    expect(() => store.project(ticket, { owner: owner.userId, workspace: ws, state: "running", index: 1, text: "late" }, () => {})).toThrow();
    const history = store.threads(other, ws, "GET", undefined, false, {}, () => {});
    expect(JSON.stringify(history)).toContain('"text":"hi"');
    expect(JSON.stringify(history)).not.toContain("late");
  } finally {
    store.close();
    rmSync(dir, { recursive: true });
  }
});
