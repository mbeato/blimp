import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleCoordinatorMcp, parseCoordinatorMcpArgs, type CoordinatorMcpDeps } from "../src/coordinator-mcp";
import { realDir } from "../src/sessions";

const tmp = mkdtempSync(join(tmpdir(), "blimp-coord-mcp-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const baseDeps = (overrides: Partial<CoordinatorMcpDeps> = {}): CoordinatorMcpDeps => ({
  workspace: "/u/repo",
  channelId: "ch_1234abcd",
  overview: async () => "ok overview",
  readThread: async () => "ok thread",
  runSchedule: async (_argv, deps) => {
    deps?.out?.("No scheduled jobs.");
    return 0;
  },
  ...overrides,
});

describe("handleCoordinatorMcp", () => {
  test("initialize, notifications, and ping", async () => {
    const deps = baseDeps();
    const init: any = await handleCoordinatorMcp(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agy" } },
      },
      deps,
    );
    expect(init).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "blimp-coordinator", version: expect.any(String) },
      },
    });

    const initDefault: any = await handleCoordinatorMcp({ jsonrpc: "2.0", id: "i2", method: "initialize" }, deps);
    expect(initDefault.result.protocolVersion).toBe("2025-06-18");

    expect(await handleCoordinatorMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, deps)).toBeUndefined();
    expect(await handleCoordinatorMcp({ jsonrpc: "2.0", id: null, method: "ping" }, deps)).toBeUndefined();
    expect(await handleCoordinatorMcp(null, deps)).toBeUndefined();

    expect(await handleCoordinatorMcp({ jsonrpc: "2.0", id: "p", method: "ping" }, deps)).toEqual({
      jsonrpc: "2.0",
      id: "p",
      result: {},
    });
  });

  test("tools/list exposes only overview, read_thread, and list_schedules", async () => {
    const res: any = await handleCoordinatorMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" }, baseDeps());
    expect(res.result.tools.map((t: any) => t.name)).toEqual(["overview", "read_thread", "list_schedules"]);
    const [ov, rt, ls] = res.result.tools;
    expect(ov.inputSchema).toEqual({
      type: "object",
      properties: { all_channels: { type: "boolean", description: expect.any(String) } },
      additionalProperties: false,
    });
    expect(rt.inputSchema).toEqual({
      type: "object",
      properties: {
        session: { type: "string", description: expect.any(String) },
        last: { type: "integer", description: expect.any(String), minimum: 1, maximum: 200 },
      },
      required: ["session"],
      additionalProperties: false,
    });
    expect(ls.inputSchema).toEqual({
      type: "object",
      properties: { all_channels: { type: "boolean", description: expect.any(String) } },
      additionalProperties: false,
    });
  });

  test("overview scopes to channel by default, supports all_channels, and surfaces errors", async () => {
    const calls: { dir?: string; channel?: string }[] = [];
    const deps = baseDeps({
      overview: async (opts) => {
        calls.push(opts);
        return opts.channel ? `scoped:${opts.channel}` : "all-channels";
      },
    });

    const r1: any = await handleCoordinatorMcp(
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "overview", arguments: {} } },
      deps,
    );
    expect(r1).toEqual({ jsonrpc: "2.0", id: 10, result: { content: [{ type: "text", text: "scoped:ch_1234abcd" }] } });

    const r2: any = await handleCoordinatorMcp(
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "overview", arguments: { all_channels: true } } },
      deps,
    );
    expect(r2).toEqual({ jsonrpc: "2.0", id: 11, result: { content: [{ type: "text", text: "all-channels" }] } });
    expect(calls).toEqual([{ dir: "/u/repo", channel: "ch_1234abcd" }, { dir: "/u/repo" }]);

    const badArg: any = await handleCoordinatorMcp(
      { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "overview", arguments: { all_channels: "yes" } } },
      deps,
    );
    expect(badArg.result.isError).toBe(true);
    expect(badArg.result.content[0].text).toContain("all_channels");
    expect(calls).toHaveLength(2);

    const fail: any = await handleCoordinatorMcp(
      { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "overview" } },
      baseDeps({
        overview: async () => {
          throw new Error("blimpd isn't running");
        },
      }),
    );
    expect(fail.result).toEqual({
      content: [{ type: "text", text: "blimpd isn't running" }],
      isError: true,
    });
  });

  test("read_thread passes session and last (default 20), validates args, and handles missing targets", async () => {
    const calls: [string, number | undefined][] = [];
    const deps = baseDeps({
      readThread: async (session, last) => {
        calls.push([session, last]);
        return `messages:${session}:${last}`;
      },
    });

    const r1: any = await handleCoordinatorMcp(
      { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "read_thread", arguments: { session: "repo-120000" } } },
      deps,
    );
    expect(r1.result).toEqual({ content: [{ type: "text", text: "messages:repo-120000:20" }] });

    const r2: any = await handleCoordinatorMcp(
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "read_thread", arguments: { session: " 11111111-1111-4111-8111-111111111111 ", last: 50 } },
      },
      deps,
    );
    expect(r2.result).toEqual({
      content: [{ type: "text", text: "messages:11111111-1111-4111-8111-111111111111:50" }],
    });
    expect(calls).toEqual([
      ["repo-120000", 20],
      ["11111111-1111-4111-8111-111111111111", 50],
    ]);

    for (const badArgs of [
      {},
      { session: "" },
      { session: "   " },
      { session: 42 },
      { session: "repo-1", last: 0 },
      { session: "repo-1", last: 201 },
      { session: "repo-1", last: 1.5 },
      { session: "repo-1", last: "10" },
      { session: "repo-1", last: null },
      ["bad"],
    ]) {
      const errRes: any = await handleCoordinatorMcp(
        { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "read_thread", arguments: badArgs } },
        deps,
      );
      expect(errRes.result.isError).toBe(true);
    }
    expect(calls).toHaveLength(2);

    const missing: any = await handleCoordinatorMcp(
      { jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "read_thread", arguments: { session: "missing" } } },
      baseDeps({
        readThread: async (s) => {
          throw new Error(`no session named ${s}`);
        },
      }),
    );
    expect(missing.result).toEqual({
      content: [{ type: "text", text: "no session named missing" }],
      isError: true,
    });
  });

  test("list_schedules captures runSchedule out/err without touching stdout", async () => {
    const invocations: string[][] = [];
    const deps = baseDeps({
      runSchedule: async (argv, io) => {
        invocations.push(argv);
        io?.out?.('job_1  "nightly"  [enabled]  |  ~/repo #backend  |  every 60m  |  shell: bun test');
        return 0;
      },
    });

    const r1: any = await handleCoordinatorMcp(
      { jsonrpc: "2.0", id: 30, method: "tools/call", params: { name: "list_schedules", arguments: {} } },
      deps,
    );
    expect(r1.result).toEqual({
      content: [{ type: "text", text: 'job_1  "nightly"  [enabled]  |  ~/repo #backend  |  every 60m  |  shell: bun test' }],
    });

    const r2: any = await handleCoordinatorMcp(
      { jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "list_schedules", arguments: { all_channels: true } } },
      deps,
    );
    expect(r2.result.isError).toBeUndefined();
    expect(invocations).toEqual([
      ["list", "--dir", "/u/repo", "--channel", "ch_1234abcd"],
      ["list", "--dir", "/u/repo"],
    ]);

    const badArg: any = await handleCoordinatorMcp(
      { jsonrpc: "2.0", id: 32, method: "tools/call", params: { name: "list_schedules", arguments: { all_channels: 1 } } },
      deps,
    );
    expect(badArg.result.isError).toBe(true);

    const errRes: any = await handleCoordinatorMcp(
      { jsonrpc: "2.0", id: 33, method: "tools/call", params: { name: "list_schedules" } },
      baseDeps({
        runSchedule: async (_argv, io) => {
          io?.err?.("blimpd schedule: daemon offline");
          return 1;
        },
      }),
    );
    expect(errRes.result).toEqual({
      content: [{ type: "text", text: "blimpd schedule: daemon offline" }],
      isError: true,
    });
  });

  test("unknown tools and methods return JSON-RPC errors", async () => {
    const deps = baseDeps();
    const unknownTool: any = await handleCoordinatorMcp(
      { jsonrpc: "2.0", id: 40, method: "tools/call", params: { name: "start", arguments: {} } },
      deps,
    );
    expect(unknownTool).toEqual({
      jsonrpc: "2.0",
      id: 40,
      error: { code: -32602, message: "no tool called start" },
    });

    const unknownMethod: any = await handleCoordinatorMcp(
      { jsonrpc: "2.0", id: 41, method: "resources/list" },
      deps,
    );
    expect(unknownMethod).toEqual({
      jsonrpc: "2.0",
      id: 41,
      error: { code: -32601, message: "no method resources/list" },
    });
  });
});

describe("parseCoordinatorMcpArgs & CLI stdio transport", () => {
  test("parseCoordinatorMcpArgs validates flags and resolves workspace realpath", () => {
    const dir = mkdtempSync(join(tmp, "args-"));
    const realWs = realDir(join(dir, "real-repo"));
    const linkWs = join(dir, "link-repo");
    mkdirSync(realWs, { recursive: true });
    symlinkSync(realWs, linkWs);

    expect(parseCoordinatorMcpArgs(["--workspace", linkWs, "--channel", "ch_deadbeef"])).toEqual({
      workspace: realWs,
      channelId: "ch_deadbeef",
    });
    expect(parseCoordinatorMcpArgs([`--workspace=${linkWs}`, "--channel=general"])).toEqual({
      workspace: realWs,
      channelId: "general",
    });

    for (const bad of [
      [],
      ["--workspace", realWs],
      ["--channel", "general"],
      ["--workspace", "", "--channel", "general"],
      ["--workspace", realWs, "--channel", ""],
      ["--workspace", realWs, "--workspace", realWs, "--channel", "general"],
      ["--workspace", realWs, "--channel", "general", "--extra"],
    ]) {
      expect(() => parseCoordinatorMcpArgs(bad)).toThrow();
    }
  });

  test("blimpd coordinator-mcp fails cleanly on missing flags and serves JSON-RPC over stdio without stdout leaks", async () => {
    const mainTs = join(import.meta.dir, "..", "src", "main.ts");
    const badProc = Bun.spawnSync([process.execPath, mainTs, "coordinator-mcp"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(badProc.exitCode).toBe(1);
    expect(badProc.stdout.toString()).toBe("");
    expect(badProc.stderr.toString()).toContain("usage:");

    const dir = mkdtempSync(join(tmp, "stdio-"));
    const ws = realDir(join(dir, "repo"));
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(dir, "token"), "tok\n");

    const requests: string[] = [];
    const fake = Bun.serve({
      unix: join(dir, "blimpd.sock"),
      fetch(req) {
        const u = new URL(req.url);
        requests.push(u.pathname + u.search);
        if (u.pathname === "/sessions") {
          return Response.json([
            {
              name: "repo-111111",
              pid: 100,
              clients: 0,
              created: 1000,
              dir: ws,
              cmd: "claude",
              kind: "claude",
              title: "Fix latency",
              status: "idle",
              state: "done",
              unread: false,
              channelId: "ch_deadbeef",
            },
            {
              name: "repo-other",
              pid: 101,
              clients: 0,
              created: 1000,
              dir: ws,
              cmd: "claude",
              kind: "claude",
              title: "Other channel",
              status: "idle",
              state: "done",
              unread: false,
              channelId: "general",
            },
          ]);
        }
        if (u.pathname === "/folders/recent") return Response.json([{ dir: ws }]);
        if (u.pathname === "/folders/hidden") return Response.json([]);
        if (u.pathname === "/conversations") return Response.json([]);
        if (u.pathname === "/schedules") {
          return Response.json({
            schedules: [
              {
                id: "job_1",
                workspace: ws,
                channelId: u.searchParams.get("channelId") ?? "ch_deadbeef",
                name: "ci-watch",
                enabled: true,
                schedule: { kind: "every", minutes: 15 },
                action: { kind: "shell", command: "bun test" },
                createdAt: 1000,
                updatedAt: 1000,
              },
            ],
            runningIds: [],
          });
        }
        if (u.pathname === "/channels") {
          return Response.json({
            workspaces: {
              [ws]: { channels: [{ id: "ch_deadbeef", name: "speed", createdAt: 1000 }] },
            },
            bindings: {},
          });
        }
        return Response.json({ error: "not found" }, { status: 404 });
      },
    });

    try {
      const p = Bun.spawn(
        [process.execPath, mainTs, "coordinator-mcp", "--workspace", ws, "--channel", "ch_deadbeef"],
        {
          env: { ...process.env, BLIMPD_SOCKET: join(dir, "blimpd.sock") },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      // Send chunked / mixed messages including a notification and an invalid JSON line
      const initLine = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
      p.stdin.write(initLine.slice(0, 20));
      await p.stdin.flush();
      p.stdin.write(initLine.slice(20) + "\n");
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      p.stdin.write("not valid json\n");
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "overview", arguments: {} } }) + "\n");
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_schedules", arguments: {} } }) + "\n");
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read_thread", arguments: { session: "" } } }) + "\n");
      await p.stdin.flush();
      p.stdin.end();

      const code = await p.exited;
      expect(code).toBe(0);
      const stderrText = await new Response(p.stderr).text();
      expect(stderrText).toBe("");

      const stdoutText = await new Response(p.stdout).text();
      const lines = stdoutText
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      const byId = Object.fromEntries(lines.map((m: any) => [String(m.id), m]));

      expect(byId["1"].result.serverInfo.name).toBe("blimp-coordinator");
      expect(byId["null"].error.code).toBe(-32700);
      expect(byId["2"].result.content[0].text).toContain("repo-111111");
      expect(byId["2"].result.content[0].text).not.toContain("repo-other");
      expect(byId["3"].result.content[0].text).toContain('job_1  "ci-watch"');
      expect(byId["4"].result.isError).toBe(true);
      expect(requests.some((r) => r.startsWith("/schedules?dir="))).toBe(true);
    } finally {
      fake.stop(true);
    }
  });
});
