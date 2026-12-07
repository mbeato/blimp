// Workers: Claude Code sessions blimpd starts to build one thing on their own, each in its own git worktree,
// under a fixed profile blimpd writes itself (<socket dir>/worker-settings.json, given with --settings). The
// profile is a deny list on top of the user's own settings (their hooks still run): no push, tag, merge or
// release, no blimpd command, no reading keys and saved logins, no changes to blimp's folder. In auto mode the
// session asks nothing else before it edits or runs a command.
//
// The honest limit: every session runs as the same Unix user as blimpd and the user's other sessions, so these
// rules are guard rails Claude Code keeps, not walls. A command that gets around them (a script that pushes)
// isn't stopped by the system. The Bash sandbox and a key per session come later.

import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SECRET_FILES } from "./assistant";
import { selfCommand } from "./browser/mcp";
import { blimpDir } from "./sessions";

// cmd: this blimpd, as a session runs it. Its commands are denied under the bare name (blimpd on PATH) and
// under that command, since Claude matches the text it runs (as assistantSettings does).
export function workerSettings(cmd: string) {
  return {
    permissions: {
      deny: [
        "Bash(git push:*)",
        "Bash(git tag:*)",
        "Bash(gh pr merge:*)",
        "Bash(gh release:*)",
        ...new Set(["Bash(blimpd:*)", `Bash(${cmd}:*)`]),
        ...SECRET_FILES,
        "Read(~/.blimp/**)",
        "Read(~/.config/gh/**)",
        "Read(~/.gnupg/**)",
        "Edit(~/.blimp/**)",
        "Write(~/.blimp/**)",
      ],
    },
  };
}

export const workerSettingsPath = () => join(blimpDir(), "worker-settings.json");

// Written when blimpd starts and again before each worker starts, so a changed or deleted file is put back.
export function writeWorkerSettings(file = workerSettingsPath(), cmd = selfCommand().join(" ")) {
  writeFileSync(file + ".tmp", JSON.stringify(workerSettings(cmd), null, 2) + "\n", { mode: 0o600 });
  chmodSync(file + ".tmp", 0o600);
  renameSync(file + ".tmp", file);
}

// Claude Code's flags for a session: its own worktree (Claude makes <folder>/.claude/worktrees/<name> on the
// branch worktree-<name>), and the worker profile in auto mode.
export function workerArgs(o: { worker?: boolean; worktree?: string }): string[] {
  return [...(o.worktree ? ["--worktree", o.worktree] : []), ...(o.worker ? ["--permission-mode", "auto", "--settings", workerSettingsPath()] : [])];
}
