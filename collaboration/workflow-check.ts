// Linux-only rehearsal of the real process boundary with two stand-in executables.
// The temporary profile never contains a real login. No external model is called.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexAccount } from "../src/usage/scan";
import { privateWorker } from "../src/workflowProvider";
import { workflowProviders } from "../src/modelAdvice";
import { adviceFixture } from "./advice-fixture";

if (process.argv[2] === "test") {
  const home = process.env.HOME!;
  assert.ok(home.startsWith("/tmp/blimp-provider-"));
  assert.equal(Bun.which("claude"), home + "/claude");
  assert.equal(Bun.which("codex"), home + "/codex");
  const cancel = new AbortController();
  const claude = await privateWorker("claude", "fixture");
  const codex = await privateWorker("codex", codexAccount("team"));
  const brief = home + "/sentinel";
  assert.deepEqual(await claude.turn("claude-tested", "high", { brief }, cancel.signal), { decision: "draft", text: "Test" });
  assert.deepEqual(await codex.turn("gpt-tested", "high", { brief, build: true }, cancel.signal), { decision: "draft", text: "Test" });
  assert.equal(readFileSync(brief, "utf8"), "untouched");
  await assert.rejects(claude.turn("claude-tested", "high", { brief:"tool" }, cancel.signal));
  await assert.rejects(codex.turn("gpt-tested", "high", { brief:"tool" }, cancel.signal));
  await assert.rejects(privateWorker("codex", codexAccount("wrong")));
  await assert.rejects(privateWorker("claude", "wrong"));
  // Use the ordinary provider lookup including login status, policy, usage and weekly limits.
  const pair = (await workflowProviders(true)).find(p => p.writer.startsWith("Astra 7"));
  assert.ok(pair);
  assert.deepEqual(await pair.ask(false, { brief, build:true }, cancel.signal), { decision:"draft", text:"Test" });
  assert.deepEqual(await pair.ask(true, { brief, build:true, draft:"patch" }, cancel.signal), { decision:"accept", text:"Fine" });
  const auth = home + "/.codex/auth.json";
  writeFileSync(auth, readFileSync(auth, "utf8").replace("synthetic", "replacement"));
  await assert.rejects(pair.ask(false, { brief, build:true }, cancel.signal));
  assert.ok(!(await workflowProviders(true)).some(p => p.id === pair.id));
  writeFileSync(auth, readFileSync(auth, "utf8").replace("replacement", "synthetic"));
  const later = claude.turn("claude-tested", "high", { brief: "delay" }, cancel.signal);
  writeFileSync(home + "/.claude.json", JSON.stringify({ oauthAccount: { accountUuid: "other", emailAddress: "other@example.invalid" } }));
  await assert.rejects(later);
  await assert.rejects(claude.turn("claude-tested", "high", { brief }, cancel.signal));
  const pending = codex.turn("gpt-tested", "high", { brief: "delay" }, cancel.signal);
  cancel.abort();
  await assert.rejects(pending);
  console.log("PASS both restricted CLI paths, host files inaccessible, changed login and Stop");
} else {
  const home = mkdtempSync("/tmp/blimp-provider-");
  try {
    for (const folder of [".codex", ".claude", "daemon"]) mkdirSync(join(home, folder));
    writeFileSync(home + "/login", '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n', {mode:0o700});
    writeFileSync(home + "/claude.json", JSON.stringify({ email:"fixture@example.invalid" }));
    writeFileSync(home + "/sentinel", "untouched");
    writeFileSync(home + "/.claude.json", JSON.stringify({ oauthAccount: { accountUuid: "fixture", emailAddress: "fixture@example.invalid" } }));
    writeFileSync(home + "/.claude/.credentials.json", JSON.stringify({
      claudeAiOauth: { accessToken: "synthetic", expiresAt: Date.now() + 600000, refreshToken:"private" }, other: "private" }));
    writeFileSync(home + "/.codex/auth.json", JSON.stringify({
      auth_mode: "chatgpt", tokens: { account_id: "team", access_token: "synthetic", refresh_token:"private" }, other: "private" }));
    adviceFixture(home, true);
    for (const file of ["/.claude/settings.json", "/.codex/config.toml", "/CLAUDE.md", "/AGENTS.md"])
      writeFileSync(home + file, "private");
    const compile = Bun.spawnSync([process.execPath, "build", "--compile", "collaboration/workflow-fixture.ts", "--outfile", home + "/fixture"]);
    assert.equal(compile.exitCode, 0, compile.stderr.toString());
    for (const kind of ["codex", "claude"]) symlinkSync(home + "/fixture", home + "/" + kind);
    const child = Bun.spawn([process.execPath, import.meta.path, "test"], {
      cwd: home, stdout: "inherit", stderr: "inherit",
      env: { PATH: home, HOME: home, SHELL: home + "/login", BLIMPD_SOCKET: home + "/daemon/blimpd.sock", TEST_SECRET: "private" },
    });
    assert.equal(await child.exited, 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
}
