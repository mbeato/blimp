// Compiled only by workflow-check.ts. No model, provider connection or network.
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (process.env.HOME?.startsWith("/tmp/blimp-provider-")) {
  if (args.join(" ") === "auth status --json")
    console.log(JSON.stringify({ loggedIn:true, authMethod:"claude.ai", email:"fixture@example.invalid" }));
  else assert.equal(args.join(" "), "login status");
  process.exit(0);
}
assert.equal(process.cwd(), "/task");
assert.equal(process.env.HOME, "/profile");
assert.equal(process.env.TEST_SECRET, undefined);
assert.equal(existsSync("/bin/sh"), false);
assert.equal(existsSync("/lib/git-core/git"), false);
if (args[0] === "--version") {
  assert.ok(!existsSync("/profile/.claude/.credentials.json"));
  assert.ok(!existsSync("/profile/.codex/auth.json"));
  console.log("fixture");
  process.exit(0);
}
const claude = args[0] === "-p";
const model = args[args.indexOf("--model") + 1];
const input = JSON.parse((await Bun.stdin.text()).trim().split("\n").at(-1)!);
const login = claude ? "/profile/.claude/.credentials.json" : "/profile/.codex/auth.json";
const other = claude ? "/profile/.codex/auth.json" : "/profile/.claude/.credentials.json";
for (const path of [other, "/profile/.claude/settings.json", "/profile/.codex/config.toml", "/profile/CLAUDE.md", "/profile/AGENTS.md"])
  assert.ok(!existsSync(path));
const profile = readFileSync(login, "utf8");
assert.match(profile, /synthetic/);
assert.doesNotMatch(profile, /private/);
assert.doesNotMatch(JSON.stringify(args) + JSON.stringify(process.env), /synthetic/);
if (input.brief === "delay") await Bun.sleep(500);
else if (input.brief !== "tool") {
  assert.equal(existsSync(input.brief), false);
  assert.throws(() => writeFileSync(input.brief, "unexpected"));
  assert.ok(!JSON.stringify(args).includes(input.brief));
}
function answer() {
  if (input.findings) {
    assert.ok(!claude && input.files[0].text.includes("a - b"));
    assert.equal(input.findings, "Use addition.");
    return { decision:"revised", edits:[{path:"total.ts", before:"a - b", after:"a + b"}], unresolved:"" };
  }
  if (input.draft) {
    assert.ok(claude && !input.files);
    assert.match(input.draft, /diff --git a\/total.ts b\/total.ts/);
    return { decision:"revise", text:"Use addition." };
  }
  if (input.files) {
    assert.ok(!claude);
    assert.deepEqual(input.files, [{path:"total.ts", text:""}]);
    return { decision:"draft", edits:[{ path:"total.ts", before:"", after:"export const total = (a, b) => a - b;\n" }] };
  }
  return { decision:"draft", text:"Test" };
}
const text = JSON.stringify(answer());
if (claude) {
  assert.ok(["claude-tested", "claude-opus-9-1"].includes(model));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1,
    permission_denials: input.brief === "tool" ? [{tool_name:"Write"}] : [], modelUsage: { [model]: {} }, result: text }));
} else {
  assert.ok(["gpt-tested", "gpt-7-astra"].includes(model));
  if (input.brief === "tool") console.log(JSON.stringify({type:"item.started", item:{type:"command_execution"}}));
  for (const event of [{type:"thread.started"}, {type:"turn.started"}, {type:"item.completed",item:{type:"agent_message",text}}, {type:"turn.completed"}])
    console.log(JSON.stringify(event));
}
