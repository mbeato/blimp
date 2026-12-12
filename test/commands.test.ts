import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearCommandsCache, commandsForHarness, sessionCommands } from "../src/commands";

const tmp = mkdtempSync(join(tmpdir(), "blimp-commands-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function write(path: string, content: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

describe("commandsForHarness", () => {
  test("non-chat harnesses return slash: false, bang: false, commands: []", () => {
    for (const h of ["shell", "run", "custom", undefined]) {
      expect(commandsForHarness(h, tmp, { home: tmp })).toEqual({ slash: false, bang: false, commands: [] });
    }
  });

  test("claude and glm discover built-ins, project/user/plugin commands & skills with precedence and frontmatter rules", () => {
    const root = mkdtempSync(join(tmp, "claude-"));
    const home = join(root, "home");
    const claudeDir = join(home, ".claude");
    const project = join(root, "proj");
    const pluginA = join(root, "plugin-a");
    const pluginB = join(root, "plugin-b");

    // Project commands (root, nested, fallback heading, depth bound, disabled)
    write(
      join(project, ".claude/commands/deploy.md"),
      "---\ndescription: \"Deploy &amp; verify &lt;prod&gt;\"\n---\nBody text\n",
    );
    write(
      join(project, ".claude/commands/team/code-review.md"),
      "# Team Review\n\nReview the staged diff carefully.\n",
    );
    write(join(project, ".claude/commands/heading-only.md"), "## Just a Heading\n");
    write(join(project, ".claude/commands/a/b/c/depth3.md"), "Depth 3 command.\n");
    write(join(project, ".claude/commands/a/b/c/d/too-deep.md"), "Depth 4 should be skipped.\n");
    write(
      join(project, ".claude/commands/hidden-cmd.md"),
      "---\ndisable-slash-command: true\ndescription: Hidden\n---\n",
    );
    // Project skill overriding user & plugin skill of same name (case-insensitive)
    write(
      join(project, ".claude/skills/shared-skill/SKILL.md"),
      "---\nname: Shared-Skill\ndescription: >-\n  Project wins over user and plugin\n  second line ignored\n---\n",
    );
    // Project skill without frontmatter name -> defaults to folder name, long description truncated
    write(
      join(project, ".claude/skills/folder-named/SKILL.md"),
      `---\ndescription: |\n  ${"x".repeat(150)}\n---\n`,
    );
    // Non-invocable skill skipped
    write(
      join(project, ".claude/skills/internal/SKILL.md"),
      "---\nname: internal\nuser-invocable: false\ndescription: Internal only\n---\n",
    );

    // User commands & skills
    write(join(claudeDir, "commands/shared-skill.md"), "User version should lose to project\n");
    write(join(claudeDir, "skills/user-only/SKILL.md"), "---\nname: user-only\ndescription: 'User skill''s desc'\n---\n");
    // Collides with built-in "compact" -> built-in preserved without duplicate
    write(join(claudeDir, "skills/compact/SKILL.md"), "---\nname: compact\ndescription: Custom compact\n---\n");

    // Plugin A & B via installed_plugins.json (including duplicate installPath & missing path)
    write(join(pluginA, "commands/plugin-cmd.md"), "Plugin command body.\n");
    write(join(pluginA, "skills/user-only/SKILL.md"), "---\nname: user-only\ndescription: Plugin loses to user\n---\n");
    write(join(pluginA, "skills/plugin-skill/SKILL.md"), "---\nname: plugin-skill\ndescription: From plugin A\n---\n");
    write(join(pluginB, "skills/plugin-b-skill/SKILL.md"), "---\ndescription: From plugin B\n---\n");
    write(
      join(claudeDir, "plugins/installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "a@local": [{ installPath: pluginA }, { installPath: pluginA }],
          "b@local": [{ installPath: pluginB }],
          "gone@local": [{ installPath: join(root, "does-not-exist") }],
        },
      }),
    );

    const res = commandsForHarness("claude", project, { home, claudeDir });
    expect(res.slash).toBe(true);
    expect(res.bang).toBe(true);

    const byName = new Map(res.commands.map((c) => [c.name.toLowerCase(), c]));
    // Curated built-ins present
    for (const expected of ["compact", "clear", "plan", "model", "effort", "cost", "context", "btw", "add-dir", "fork"]) {
      expect(byName.get(expected)?.group).toBe("command");
    }
    // No duplicate "compact"
    expect(res.commands.filter((c) => c.name.toLowerCase() === "compact")).toHaveLength(1);

    // Project commands & skills
    expect(byName.get("deploy")).toEqual({
      name: "deploy",
      description: "Deploy & verify <prod>",
      group: "skill",
      source: "project",
    });
    expect(byName.get("team:code-review")).toEqual({
      name: "team:code-review",
      description: "Review the staged diff carefully.",
      group: "skill",
      source: "project",
    });
    expect(byName.get("heading-only")).toEqual({
      name: "heading-only",
      description: "Just a Heading",
      group: "skill",
      source: "project",
    });
    expect(byName.get("a:b:c:depth3")?.source).toBe("project");
    expect(byName.has("a:b:c:d:too-deep")).toBe(false);
    expect(byName.has("hidden-cmd")).toBe(false);
    expect(byName.has("internal")).toBe(false);

    expect(byName.get("shared-skill")).toEqual({
      name: "Shared-Skill",
      description: "Project wins over user and plugin",
      group: "skill",
      source: "project",
    });
    const folderNamed = byName.get("folder-named")!;
    expect(folderNamed.name).toBe("folder-named");
    expect(folderNamed.description.length).toBeLessThanOrEqual(120);
    expect(folderNamed.description.endsWith("…")).toBe(true);

    // User & plugin precedence
    expect(byName.get("user-only")).toEqual({
      name: "user-only",
      description: "User skill's desc",
      group: "skill",
      source: "user",
    });
    expect(byName.get("plugin-cmd")).toEqual({
      name: "plugin-cmd",
      description: "Plugin command body.",
      group: "skill",
      source: "plugin",
    });
    expect(byName.get("plugin-skill")?.source).toBe("plugin");
    expect(byName.get("plugin-b-skill")?.source).toBe("plugin");

    // GLM uses the Claude family rules
    const glm = commandsForHarness("glm", project, { home, claudeDir });
    expect(glm.slash).toBe(true);
    expect(glm.bang).toBe(true);
    expect(glm.commands.some((c) => c.name === "deploy")).toBe(true);
  });

  test("invalid installed_plugins.json is skipped silently", () => {
    const root = mkdtempSync(join(tmp, "badjson-"));
    const claudeDir = join(root, ".claude");
    write(join(claudeDir, "plugins/installed_plugins.json"), "{not valid json");
    const res = commandsForHarness("claude", root, { home: root, claudeDir });
    expect(res.slash).toBe(true);
    expect(res.commands.some((c) => c.name === "compact")).toBe(true);
  });

  test("codex discovers built-ins, project skills, user skills, .system skills, and prompts", () => {
    const root = mkdtempSync(join(tmp, "codex-"));
    const codexDir = join(root, ".codex");
    const project = join(root, "proj");

    write(join(project, ".agents/skills/agent-skill/SKILL.md"), "---\ndescription: From .agents\n---\n");
    write(join(project, ".codex/skills/codex-proj/SKILL.md"), "---\ndescription: From .codex\n---\n");
    write(join(codexDir, "skills/user-skill/SKILL.md"), "---\ndescription: User codex skill\n---\n");
    write(join(codexDir, "skills/.system/sys-skill/SKILL.md"), "---\ndescription: System codex skill\n---\n");
    write(join(codexDir, "prompts/quick-fix.md"), "Apply a quick targeted fix.\n");
    // Precedence: project overrides user
    write(join(codexDir, "skills/agent-skill/SKILL.md"), "---\ndescription: User version loses\n---\n");

    const res = commandsForHarness("codex", project, { home: root, codexDir });
    expect(res.slash).toBe(true);
    expect(res.bang).toBe(true);
    const byName = new Map(res.commands.map((c) => [c.name.toLowerCase(), c]));
    for (const expected of ["compact", "new", "approvals", "plugins", "ps", "clean", "side", "statusline"]) {
      expect(byName.get(expected)?.group).toBe("command");
    }
    expect(byName.get("agent-skill")).toEqual({
      name: "agent-skill",
      description: "From .agents",
      group: "skill",
      source: "project",
    });
    expect(byName.get("codex-proj")?.source).toBe("project");
    expect(byName.get("user-skill")?.source).toBe("user");
    expect(byName.get("sys-skill")?.source).toBe("user");
    expect(byName.get("quick-fix")).toEqual({
      name: "quick-fix",
      description: "Apply a quick targeted fix.",
      group: "skill",
      source: "user",
    });
  });

  test("antigravity discovers built-ins, project skills, global skills, skills.json, enabled plugins, and builtin skills", () => {
    const root = mkdtempSync(join(tmp, "agy-"));
    const geminiDir = join(root, ".gemini");
    const agyDir = join(geminiDir, "antigravity-cli");
    const extraSkills = join(root, "extra-skills");
    const project = join(root, "proj");

    write(join(project, ".agents/skills/p1/SKILL.md"), "---\ndescription: Project agents skill\n---\n");
    write(join(project, ".agent/skills/p2/SKILL.md"), "---\ndescription: Project agent skill\n---\n");
    write(join(project, ".claude/skills/p3/SKILL.md"), "---\ndescription: Project claude skill\n---\n");

    write(join(geminiDir, "config/skills/global-user/SKILL.md"), "---\ndescription: Global user skill\n---\n");
    write(join(extraSkills, "from-json/SKILL.md"), "---\ndescription: From skills.json\n---\n");
    write(join(geminiDir, "config/skills.json"), JSON.stringify({ entries: [{ path: extraSkills }] }));

    // Enabled plugin
    write(join(geminiDir, "config/plugins/enabled-plug/plugin.json"), JSON.stringify({ name: "enabled-plug" }));
    write(join(geminiDir, "config/plugins/enabled-plug/skills/plug-ok/SKILL.md"), "---\ndescription: Enabled plugin skill\n---\n");

    // Disabled plugin (skipped)
    write(join(geminiDir, "config/plugins/off-plug/plugin.json"), JSON.stringify({ name: "off-plug", disabled: true }));
    write(join(geminiDir, "config/plugins/off-plug/skills/plug-off/SKILL.md"), "---\ndescription: Should be skipped\n---\n");

    // Disabled in plugin.json, but re-enabled in config.json
    write(join(geminiDir, "config/plugins/re-enabled/plugin.json"), JSON.stringify({ name: "re-enabled", disabled: true }));
    write(join(geminiDir, "config/plugins/re-enabled/skills/plug-on/SKILL.md"), "---\ndescription: Re-enabled in config\n---\n");
    write(join(geminiDir, "config/config.json"), JSON.stringify({ plugins: { "re-enabled": { enabled: true } } }));

    // Builtin agy skills
    write(join(agyDir, "builtin/skills/agy-builtin/SKILL.md"), "---\ndescription: Builtin skill\n---\n");

    const res = commandsForHarness("antigravity", project, { home: root, geminiDir, agyDir });
    expect(res.slash).toBe(true);
    expect(res.bang).toBe(true);
    const byName = new Map(res.commands.map((c) => [c.name.toLowerCase(), c]));
    for (const expected of ["plan", "goal", "schedule", "browser", "grill-me", "teamwork", "learn", "boost", "swarm", "artifact"]) {
      expect(byName.get(expected)?.group).toBe("command");
    }
    expect(byName.get("p1")?.source).toBe("project");
    expect(byName.get("p2")?.source).toBe("project");
    expect(byName.get("p3")?.source).toBe("project");
    expect(byName.get("global-user")?.source).toBe("user");
    expect(byName.get("from-json")?.source).toBe("user");
    expect(byName.get("plug-ok")?.source).toBe("plugin");
    expect(byName.has("plug-off")).toBe(false);
    expect(byName.get("plug-on")?.source).toBe("plugin");
    expect(byName.get("agy-builtin")?.group).toBe("skill");
  });

  test("sessionCommands uses cwd over dir and caches results until cleared", () => {
    const root = mkdtempSync(join(tmp, "cache-"));
    const dirA = join(root, "dirA");
    const dirB = join(root, "dirB");
    mkdirSync(dirA, { recursive: true });
    write(join(dirB, ".claude/commands/in-cwd.md"), "Command in cwd\n");

    clearCommandsCache();
    const first = sessionCommands({ harness: "claude", dir: dirA, cwd: dirB });
    expect(first.commands.some((c) => c.name === "in-cwd")).toBe(true);

    // Add another command — cached result still returned before TTL expires
    write(join(dirB, ".claude/commands/added-later.md"), "Added after cache\n");
    const cached = sessionCommands({ harness: "claude", dir: dirA, cwd: dirB });
    expect(cached.commands.some((c) => c.name === "added-later")).toBe(false);

    // Clearing cache picks up the new command
    clearCommandsCache();
    const fresh = sessionCommands({ harness: "claude", dir: dirA, cwd: dirB });
    expect(fresh.commands.some((c) => c.name === "added-later")).toBe(true);
  });
});
