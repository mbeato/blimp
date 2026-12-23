// Linux-only rehearsal of the real process boundary with two stand-in executables.
// The temporary profile never contains a real login. No external model is called.
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexAccount } from "../src/usage/scan";
import { privateWorker } from "../src/workflowProvider";
import { workflowProviders } from "../src/modelAdvice";
import { SpecRuns } from "../src/specRuns";
import { buildTarget } from "../src/buildRun";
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
  const repo = home + "/repo";
  mkdirSync(repo);
  const git = (...args: string[]) => {
    const p = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture",
      "-c", "user.email=test@example.invalid", ...args], { cwd:repo });
    assert.equal(p.exitCode, 0, p.stderr.toString());
  };
  git("init", "-q", "--template=");
  git("commit", "-qm", "Empty base", "--allow-empty");
  const parent = crypto.randomUUID();
  const runs = new SpecRuns(home + "/daemon", workflowProviders, 0);
  const build = { ...buildTarget(repo), paths: ["+total.ts"] };
  await runs.start(parent, { id:crypto.randomUUID(), pair:pair.id, brief, build }, repo);
  const [result] = runs.list(parent);
  assert.equal(result.state, "revised", result.reason);
  assert.deepEqual(result.results.map(r => r.decision), ["draft", "revise", "revised"]);
  assert.match(result.results[2].text, /a \+ b/);
  assert.ok(!existsSync(repo + "/total.ts"));
  assert.doesNotMatch(JSON.stringify(result), /synthetic|access_token|refresh_token/);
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
    symlinkSync(Bun.which("git")!, home + "/git");
    const child = Bun.spawn([process.execPath, import.meta.path, "test"], {
      cwd: home, stdout: "inherit", stderr: "inherit",
      env: { PATH: home, HOME: home, SHELL: home + "/login", BLIMPD_SOCKET: home + "/daemon/blimpd.sock", TEST_SECRET: "private" },
    });
    assert.equal(await child.exited, 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
}
