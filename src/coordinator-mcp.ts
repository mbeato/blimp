// `blimpd coordinator-mcp`: lightweight read-only stdio MCP server for channel coordinators.
// Exposes overview, read_thread, and list_schedules over JSON-RPC 2.0 (one message per line, no
// MCP library), matching src/visuals/mcp.ts so Antigravity coordinators can inspect channel state
// directly without hitting the terminal sandbox.

import { resolve } from "node:path";
import pkg from "../package.json";
import { overviewReport, readThreadReport } from "./overview";
import { runSchedule } from "./schedule-cli";
import { realDir } from "./sessions";

export const COORDINATOR_MCP_TOOLS = [
  {
    name: "overview",
    description:
      "List running threads and unread past threads (names, titles, state, notes, branches, PRs, overlaps, and waiting options) for this channel, or across all channels in the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        all_channels: {
          type: "boolean",
          description: "If true, include threads across all channels in this workspace instead of only the current channel.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_thread",
    description: "Read the latest messages of a thread by session name or conversation UUID.",
    inputSchema: {
      type: "object",
      properties: {
        session: {
          type: "string",
          description: "The thread's session name or conversation UUID.",
        },
        last: {
          type: "integer",
          description: "Number of latest messages to return (1 to 200, default 20).",
          minimum: 1,
          maximum: 200,
        },
      },
      required: ["session"],
      additionalProperties: false,
    },
  },
  {
    name: "list_schedules",
    description: "List scheduled jobs (schedule, status, and next run) for this channel, or across all channels in the workspace.",
    inputSchema: {
      type: "object",
      properties: {
        all_channels: {
          type: "boolean",
          description: "If true, list scheduled jobs across all channels in this workspace instead of only the current channel.",
        },
      },
      additionalProperties: false,
    },
  },
];

export type CoordinatorMcpDeps = {
  workspace: string;
  channelId: string;
  overview?: (opts: { dir?: string; channel?: string }) => Promise<string>;
  readThread?: (target: string, last?: number) => Promise<string>;
  runSchedule?: typeof runSchedule;
};

function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("arguments must be an object");
  }
  return raw as Record<string, unknown>;
}

function parseAllChannels(args: Record<string, unknown>): boolean {
  if (args.all_channels === undefined) return false;
  if (typeof args.all_channels !== "boolean") throw new Error("all_channels must be a boolean");
  return args.all_channels;
}

/** Handle one JSON-RPC 2.0 MCP message for coordinator tools; returns undefined for notifications. */
export async function handleCoordinatorMcp(msg: unknown, deps: CoordinatorMcpDeps): Promise<object | undefined> {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
  const { id, method, params } = msg as { id?: string | number | null; method?: string; params?: any };
  if (typeof id !== "string" && typeof id !== "number") return;

  const result = (r: object) => ({ jsonrpc: "2.0", id, result: r });
  const failure = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

  switch (method) {
    case "initialize":
      return result({
        protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "blimp-coordinator", version: pkg.version },
      });
    case "ping":
      return result({});
    case "tools/list":
      return result({ tools: COORDINATOR_MCP_TOOLS });
    case "tools/call": {
      const name = params?.name;
      if (name !== "overview" && name !== "read_thread" && name !== "list_schedules") {
        return failure(-32602, `no tool called ${name}`);
      }
      try {
        const args = parseToolArgs(params?.arguments);
        if (name === "overview") {
          const allChannels = parseAllChannels(args);
          const getOverview = deps.overview ?? overviewReport;
          const text = await getOverview({
            dir: deps.workspace,
            ...(!allChannels && deps.channelId ? { channel: deps.channelId } : {}),
          });
          return result({ content: [{ type: "text", text }] });
        }
        if (name === "read_thread") {
          if (typeof args.session !== "string" || !args.session.trim()) {
            throw new Error("session is required");
          }
          const last = args.last === undefined ? 20 : args.last;
          if (typeof last !== "number" || !Number.isInteger(last) || last < 1 || last > 200) {
            throw new Error("last must be an integer from 1 to 200");
          }
          const readThread = deps.readThread ?? readThreadReport;
          const text = await readThread(args.session.trim(), last);
          return result({ content: [{ type: "text", text }] });
        }
        const allChannels = parseAllChannels(args);
        const runSched = deps.runSchedule ?? runSchedule;
        const outLines: string[] = [];
        const errLines: string[] = [];
        const argv = ["list", "--dir", deps.workspace, ...(!allChannels && deps.channelId ? ["--channel", deps.channelId] : [])];
        const code = await runSched(argv, {
          out: (line) => outLines.push(line),
          err: (line) => errLines.push(line),
        });
        if (code !== 0) {
          throw new Error(errLines.join("\n").trim() || `schedule list failed (exit ${code})`);
        }
        const text = outLines.join("\n") || "No scheduled jobs.";
        return result({ content: [{ type: "text", text }] });
      } catch (e) {
        return result({ content: [{ type: "text", text: (e as Error).message }], isError: true });
      }
    }
    default:
      return failure(-32601, `no method ${method}`);
  }
}

export function parseCoordinatorMcpArgs(args: string[]): { workspace: string; channelId: string } {
  let workspace: string | undefined;
  let channelId: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--workspace") {
      if (workspace !== undefined) throw new Error("duplicate --workspace flag");
      const val = args[i + 1];
      if (!val || !val.trim()) throw new Error("missing value for --workspace");
      workspace = val.trim();
      i++;
    } else if (arg.startsWith("--workspace=")) {
      if (workspace !== undefined) throw new Error("duplicate --workspace flag");
      const val = arg.slice("--workspace=".length).trim();
      if (!val) throw new Error("missing value for --workspace");
      workspace = val;
    } else if (arg === "--channel") {
      if (channelId !== undefined) throw new Error("duplicate --channel flag");
      const val = args[i + 1];
      if (!val || !val.trim()) throw new Error("missing value for --channel");
      channelId = val.trim();
      i++;
    } else if (arg.startsWith("--channel=")) {
      if (channelId !== undefined) throw new Error("duplicate --channel flag");
      const val = arg.slice("--channel=".length).trim();
      if (!val) throw new Error("missing value for --channel");
      channelId = val;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!workspace || !channelId) {
    throw new Error("usage: blimpd coordinator-mcp --workspace <dir> --channel <channelId>");
  }
  return { workspace: realDir(resolve(workspace)), channelId };
}

/** Run the coordinator MCP server over stdio until stdin closes. */
export async function runCoordinatorMcp(args: string[]): Promise<number> {
  let parsed: { workspace: string; channelId: string };
  try {
    parsed = parseCoordinatorMcpArgs(args);
  } catch (e) {
    console.error(`blimpd coordinator-mcp: ${(e as Error).message}`);
    return 1;
  }

  const deps: CoordinatorMcpDeps = {
    workspace: parsed.workspace,
    channelId: parsed.channelId,
  };

  // One line at a time, in order: an answer longer than a pipe's buffer must not be cut into by another.
  let out = Promise.resolve(0);
  const write = (m: object) => (out = out.then(() => Bun.write(Bun.stdout, JSON.stringify(m) + "\n")));
  const pending = new Set<Promise<unknown>>();
  const decoder = new TextDecoder();
  let buf = "";

  const dispatchLine = (raw: string) => {
    const line = raw.trim();
    if (!line) return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "not JSON" } });
      return;
    }
    const p = handleCoordinatorMcp(msg, deps).then((r) => r && write(r));
    pending.add(p);
    p.finally(() => pending.delete(p));
  };

  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      dispatchLine(line);
    }
  }
  buf += decoder.decode();
  if (buf.trim()) dispatchLine(buf);
  await Promise.all(pending);
  await out;
  return 0;
}
