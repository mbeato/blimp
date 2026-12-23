#!/usr/bin/env bun
// blimpd: the server half of blimp.
//   blimpd sessions [--json]   list live sessions (same columns as `claude1 ls`)
//   blimpd serve               serve the API on a unix socket only you can open
//   blimpd install-hooks       add blimp's status hooks to Claude Code's settings.json (and Codex's hooks.json)
//   blimpd uninstall-hooks     take them out again
//   blimpd hook [codex]        what those hooks run (reads Claude's or Codex's hook JSON on stdin)
//   blimpd pair [--url <url>]  make the phone's token and show the link for the iPhone app as a QR code
//   blimpd pair --revoke       delete the phone's token (the Mac keeps working)
//   blimpd push-key <file.p8> --key-id <id> --team-id <id>  the push key from Apple, for the phone's notifications
//   blimpd push-test           a test notification to every phone that asked for them
//   blimpd reddit-key <client id> <secret>  your Reddit app's key, for the phone's feed (feed/reddit.ts)
//   blimpd browser             which Chrome the server browser runs, if any
//   blimpd browser-mcp         the browser MCP a session runs (browser/mcp.ts)
//   blimpd visuals-mcp         blimp's own MCP a session runs: the show tool (visuals/mcp.ts)
//   blimpd integrations [--json]  configured shared MCP integrations, without secrets (integrations/cli.ts)
//   blimpd integration list|set|auth|enable|disable|test|remove ...  manage shared MCP integrations (integrations/cli.ts)
//   blimpd integration-mcp <id>  shared MCP bridge for a configured integration (integrations/bridge.ts)
//   blimpd send <session> <message>  type a message into another session's Claude (send.ts)
//   blimpd assistant on|off|status  the assistant: one Claude session blimpd keeps running (assistant.ts)
//   blimpd messages on|off|status|revoke  texting the assistant through a relay on a Mac (messages/cli.ts)
//   blimpd overview [--dir <folder>] [--channel <channelId>]  every project's sessions and unread past conversations, for the assistant (overview.ts)
//   blimpd siblings [session] [--json]  active sibling sessions in the same git repo and any file/branch overlaps (siblings.ts)
//   blimpd eval-siblings fixtures [--live-llm] [--json] | report [--days N] [--grade] [--limit N] [--recense-home PATH] [--json]  evaluate sibling noise filters, relevance pings, and live telemetry (eval-siblings.ts)
//   blimpd read <session or conversation id> [--last N]  its latest messages (overview.ts)
//   blimpd start <folder> [--channel <id>] [--kind <k>] [--worker] [--worktree <name>] [--model <m>] [--effort <e>] <message>  a new agent session there with that first message, a worker with --worker (act.ts, worker.ts)
//   blimpd handoff <session> [--kind <k>] [--model <m>] [--effort <e>]  have <session> write a handoff and continue in a new (optionally cross-model) session (act.ts, handoff.ts)
//   blimpd answer <session> <n>      pick option n of what a session asks (act.ts)
//   blimpd schedule list|add|run|pause|resume|delete ...  manage workspace scheduled jobs (schedule-cli.ts)
//   blimpd accounts            the saved Claude logins: which is in use, which is out (accounts/cli.ts)
//   blimpd account use|forget <email>  put a saved login in place now, or remove one (accounts/cli.ts)
//   blimpd usage [--days N | --from D [--to D]]    tokens and cost at API prices, and the limits, from the running blimpd (usage/cli.ts)
//   blimpd install-statusline  put blimpd in front of Claude Code's status line, to read its limit numbers (usage/statusline.ts)
//   blimpd uninstall-statusline  put the status line back as it was
//   blimpd statusline          what that status line runs (reads Claude's status line JSON on stdin)
//   blimpd usage-scan          counts new token usage into the usage database; blimpd runs it (usage/scan.ts)
//   blimpd --version

import pkg from "../package.json";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { runAccount, runAccounts } from "./accounts/cli";
import { runAnswer, runHandoff, runStart } from "./act";
import { runAssistant } from "./assistant";
import { chromeHint, findChrome } from "./browser/chrome";
import { runBrowserMcp } from "./browser/mcp";
import { runCoordinatorHook } from "./coordinator";
import { runCoordinatorMcp } from "./coordinator-mcp";
import { CODEX_HOOKS, codexHooksFile, installHooks, runHook, uninstallHooks } from "./hooks";
import { runIntegrationMcp } from "./integrations/bridge";
import { runIntegration, runIntegrations } from "./integrations/cli";
import { runMessages } from "./messages/cli";
import { runOverview, runRead } from "./overview";
import { runPair } from "./pair";
import { runPushKey, runPushTest } from "./push/cli";
import { runRedditKey } from "./feed/reddit";
import { runXaiKey } from "./feed/x";
import { runSchedule } from "./schedule-cli";
import { runSend } from "./send";
import { serve } from "./server";
import { formatList, listSessions } from "./sessions";
import { pingsOn, readPings } from "./pings";
import { runEvalSiblings } from "./eval-siblings";
import { runSiblings } from "./siblings";
import { runUsage } from "./usage/cli";
import { runUsageScan } from "./usage/scan";
import { installStatusline, runStatusline, uninstallStatusline } from "./usage/statusline";
import { runVisualsMcp } from "./visuals/mcp";
import { withWorkNow } from "./work";

// Codex's part of install-hooks and uninstall-hooks. A hooks.json that isn't strict JSON (comments,
// say) is left as it is, and Claude Code's hooks still count as done.
function codexHooks(f: () => void) {
  try {
    f();
  } catch (e) {
    console.log(`codex hooks: skipped (${(e as Error).message})`);
  }
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "sessions") {
  const json = args.includes("--json");
  const listed = listSessions(undefined, undefined, undefined, undefined, undefined, undefined, undefined, json, false);
  const rows = json ? await withWorkNow(listed) : listed;
  if (json) console.log(JSON.stringify(rows, null, 2));
  else console.log(rows.length ? formatList(rows) : "no running sessions");
} else if (cmd === "serve") {
  try {
    serve();
  } catch (e) {
    console.error(`blimpd: ${(e as Error).message}`);
    process.exit(1);
  }
} else if (cmd === "install-hooks") {
  // The hooks run this exact binary, so it has to be the installed one, not `bun src/main.ts`.
  if (!Bun.main.startsWith("/$bunfs/")) {
    console.error("blimpd: install-hooks has to run from the built blimpd binary");
    process.exit(1);
  }
  const added = installHooks(process.execPath);
  console.log(added.length ? `hooks: added ${added.join(", ")}` : "hooks: already installed");
  // Codex only where it has been used (it makes ~/.codex). It runs new hooks only once you trust them.
  if (existsSync(dirname(codexHooksFile())))
    codexHooks(() => {
      const codex = installHooks(process.execPath, codexHooksFile(), CODEX_HOOKS);
      console.log(codex.length ? `codex hooks: added ${codex.join(", ")} (trust them once in Codex: /hooks)` : "codex hooks: already installed");
    });
} else if (cmd === "uninstall-hooks") {
  const removed = uninstallHooks(process.execPath);
  console.log(removed.length ? `hooks: removed ${removed.join(", ")}` : "hooks: none installed");
  codexHooks(() => {
    const codex = uninstallHooks(process.execPath, codexHooksFile(), CODEX_HOOKS);
    if (codex.length) console.log(`codex hooks: removed ${codex.join(", ")}`);
  });
} else if (cmd === "hook") {
  await runHook(args[0] === "codex");
} else if (cmd === "coordinator-hook") {
  process.exit(await runCoordinatorHook(args));
} else if (cmd === "coordinator-mcp") {
  process.exit(await runCoordinatorMcp(args));
} else if (cmd === "pair") {
  process.exit(runPair(args));
} else if (cmd === "push-key") {
  process.exit(runPushKey(args));
} else if (cmd === "push-test") {
  process.exit(await runPushTest());
} else if (cmd === "reddit-key") {
  process.exit(runRedditKey(args));
} else if (cmd === "xai-key") {
  process.exit(runXaiKey(args));
} else if (cmd === "browser") {
  console.log(findChrome() ?? `no Chrome or Chromium found; install one: ${chromeHint()}`);
} else if (cmd === "browser-mcp") {
  process.exit(await runBrowserMcp());
} else if (cmd === "visuals-mcp") {
  process.exit(await runVisualsMcp());
} else if (cmd === "integrations") {
  process.exit(runIntegrations(args));
} else if (cmd === "integration") {
  process.exit(await runIntegration(args));
} else if (cmd === "integration-mcp") {
  process.exit(await runIntegrationMcp(args[0] ?? ""));
} else if (cmd === "send") {
  process.exit(await runSend(args));
} else if (cmd === "assistant") {
  process.exit(await runAssistant(args));
} else if (cmd === "messages") {
  process.exit(runMessages(args));
} else if (cmd === "overview") {
  process.exit(await runOverview(args));
} else if (cmd === "siblings") {
  process.exit(await runSiblings(args, pingsOn() ? readPings().pings : []));
} else if (cmd === "eval-siblings") {
  process.exit(await runEvalSiblings(args));
} else if (cmd === "read") {
  process.exit(await runRead(args));
} else if (cmd === "start") {
  process.exit(await runStart(args));
} else if (cmd === "handoff") {
  process.exit(await runHandoff(args));
} else if (cmd === "answer") {
  process.exit(await runAnswer(args));
} else if (cmd === "schedule") {
  process.exit(await runSchedule(args));
} else if (cmd === "accounts") {
  process.exit(runAccounts());
} else if (cmd === "account") {
  process.exit(await runAccount(args));
} else if (cmd === "usage") {
  process.exit(await runUsage(args));
} else if (cmd === "statusline") {
  process.exit(await runStatusline());
} else if (cmd === "install-statusline") {
  // The status line runs this exact binary, as the hooks do.
  if (!Bun.main.startsWith("/$bunfs/")) {
    console.error("blimpd: install-statusline has to run from the built blimpd binary");
    process.exit(1);
  }
  console.log(installStatusline(process.execPath) ? "status line: blimp now reads the limits, and your own status line still shows" : "status line: already in place");
} else if (cmd === "uninstall-statusline") {
  console.log(uninstallStatusline() ? "status line: put back" : "status line: was not in place");
} else if (cmd === "usage-scan") {
  process.exit(runUsageScan());
} else if (cmd === "--version" || cmd === "version") {
  console.log(pkg.version);
} else {
  console.log("usage: blimpd sessions [--json] | serve | install-hooks | uninstall-hooks | hook [codex] | pair [--url <url> | --revoke] | push-key <file.p8> --key-id <id> --team-id <id> | push-test | reddit-key <client id> <secret> | xai-key <api key> | browser | browser-mcp | visuals-mcp | integrations [--json] | integration list|set|auth|enable|disable|test|remove ... | integration-mcp <id> | send <session> <message> | assistant on|off|status | messages on|off|status|revoke | overview [--dir <folder>] [--channel <channelId>] | siblings [session] [--json] | eval-siblings fixtures [--live-llm] [--json] | eval-siblings report [--days N] [--grade] [--limit N] [--recense-home PATH] [--json] | read <session or conversation id> [--last N] | start <folder> [--channel <id>] [--kind <k>] [--worker] [--worktree <name>] [--model <m>] [--effort <e>] <message> | handoff <session> [--kind <k>] [--model <m>] [--effort <e>] | answer <session> <option number> | schedule list|add|run|pause|resume|delete ... | accounts | account use|forget <email> | usage [--days N | --from YYYY-MM-DD [--to YYYY-MM-DD]] | install-statusline | uninstall-statusline | --version");
  process.exit(cmd ? 1 : 0);
}
