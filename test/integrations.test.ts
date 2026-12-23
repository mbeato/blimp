import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECRET_FILES } from "../src/assistant";
import { browserMcpConfigPath, mcpConfig, mcpConfigPath } from "../src/browser/mcp";
import { guardEntry, guardFile, HttpError, secretPaths } from "../src/files";
import { testIntegration } from "../src/integrations/bridge";
import {
  enabledIntegrations,
  getIntegration,
  integrationsFile,
  listIntegrations,
  removeIntegration,
  saveIntegration,
  toggleIntegration,
} from "../src/integrations/store";
import { antigravityPluginDir, codexIntegrationArgs, syncAntigravityPlugin, syncIntegrations } from "../src/integrations/sync";
import { launchFor } from "../src/kinds";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "blimp-integ-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function httpStatus(fn: () => unknown): number | undefined {
  try {
    fn();
    return undefined;
  } catch (e) {
    return e instanceof HttpError ? e.status : -1;
  }
}

async function readLines(stream: ReadableStream<Uint8Array>, count: number, timeoutMs = 5000): Promise<any[]> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const out: any[] = [];
  const timer = setTimeout(() => reader.cancel().catch(() => {}), timeoutMs);
  try {
    while (out.length < count) {
      const { value, done } = await reader.read();
      if (value) buf += decoder.decode(value, { stream: true });
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) out.push(JSON.parse(line));
        if (out.length >= count) break;
      }
      if (done) break;
    }
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  return out;
}

describe("integrations store & security", () => {
  const dir = join(root, "store");
  const file = join(dir, "integrations.json");

  test("CRUD, 0600 permissions, secret redaction, secret preservation, and clearing", () => {
    expect(listIntegrations(file)).toEqual([]);
    expect(getIntegration("linear", file)).toBeUndefined();

    const created = saveIntegration(
      "linear",
      {
        kind: "http",
        url: "https://mcp.linear.app/mcp",
        bearerToken: "lin-secret-1",
        headers: { "X-Team": "eng", "X-Org": "acme", "X-Skip": "" },
      },
      file,
    );
    expect(created).toEqual({
      id: "linear",
      kind: "http",
      enabled: true,
      url: "https://mcp.linear.app/mcp",
      hasBearerToken: true,
      headerNames: ["X-Org", "X-Team"],
      updatedAt: created.updatedAt,
    });
    expect(JSON.stringify(created)).not.toContain("lin-secret-1");
    expect(JSON.stringify(created)).not.toContain("acme");

    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["integrations.json"]);

    const list = listIntegrations(file);
    expect(list).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain("lin-secret-1");
    expect(JSON.stringify(list)).not.toContain("acme");

    const full = getIntegration("linear", file);
    expect(full).toMatchObject({
      id: "linear",
      kind: "http",
      enabled: true,
      url: "https://mcp.linear.app/mcp",
      bearerToken: "lin-secret-1",
      headers: { "X-Team": "eng", "X-Org": "acme" },
    });

    // Edit preserving untouched bearerToken, headers, and enabled state.
    const edited = saveIntegration(
      "linear",
      {
        kind: "http",
        url: "https://mcp.linear.app/v2",
        headers: { "X-New": "added", "X-Team": "platform", "X-Org": "" },
      },
      file,
    );
    expect(edited.enabled).toBe(true);
    expect(edited.hasBearerToken).toBe(true);
    if (edited.kind === "http") expect(edited.headerNames).toEqual(["X-New", "X-Team"]);
    expect(getIntegration("linear", file)).toMatchObject({
      bearerToken: "lin-secret-1",
      headers: { "X-Team": "platform", "X-New": "added" },
    });

    // Remove header via removeHeaders and clear bearerToken via clearBearerToken.
    const cleared1 = saveIntegration(
      "linear",
      {
        kind: "http",
        url: "https://mcp.linear.app/v2",
        clearBearerToken: true,
        removeHeaders: ["X-New"],
      },
      file,
    );
    expect(cleared1).toMatchObject({ hasBearerToken: false, headerNames: ["X-Team"] });
    expect(getIntegration("linear", file)).toMatchObject({ headers: { "X-Team": "platform" } });
    expect((getIntegration("linear", file) as any).bearerToken).toBeUndefined();

    // Replace bearerToken, then clear via empty string bearerToken: "".
    saveIntegration("linear", { kind: "http", url: "https://mcp.linear.app/v2", bearerToken: "lin-secret-2" }, file);
    expect(getIntegration("linear", file)).toMatchObject({ bearerToken: "lin-secret-2" });
    const cleared2 = saveIntegration("linear", { kind: "http", url: "https://mcp.linear.app/v2", bearerToken: "" }, file);
    expect(cleared2).toMatchObject({ hasBearerToken: false });

    // Local stdio integration CRUD + env merge/preservation/removal.
    const local = saveIntegration(
      "local-fs",
      {
        kind: "stdio",
        command: "  node  ",
        args: ["server.js", "--port", "0"],
        env: { API_KEY: "secret-env-1", KEEP_ME: "keep", EMPTY: "" },
      },
      file,
    );
    expect(local).toMatchObject({
      id: "local-fs",
      kind: "stdio",
      enabled: true,
      command: "node",
      args: ["server.js", "--port", "0"],
      envNames: ["API_KEY", "KEEP_ME"],
    });
    expect(JSON.stringify(local)).not.toContain("secret-env-1");

    saveIntegration(
      "local-fs",
      {
        kind: "stdio",
        command: "node",
        args: ["server.js"],
        env: { API_KEY: "secret-env-2", ADDED: "1" },
        removeEnv: ["KEEP_ME"],
      },
      file,
    );
    expect(getIntegration("local-fs", file)).toMatchObject({
      env: { API_KEY: "secret-env-2", ADDED: "1" },
    });

    // Toggle and remove.
    const disabled = toggleIntegration("local-fs", false, file);
    expect(disabled.enabled).toBe(false);
    expect(enabledIntegrations(file).map((i) => i.id)).toEqual(["linear"]);
    expect(httpStatus(() => toggleIntegration("missing", true, file))).toBe(404);

    removeIntegration("local-fs", file);
    expect(getIntegration("local-fs", file)).toBeUndefined();
    expect(httpStatus(() => removeIntegration("local-fs", file))).toBe(404);
  });

  test("validation rejects bad ids, reserved names, unsafe URLs, and invalid headers/env/command", () => {
    const vf = join(root, "val", "integrations.json");
    for (const badId of ["", "Upper", "-bad", "_bad", "a.b", "a/b", "a".repeat(49), "blimp", "blimp-browser"]) {
      expect(httpStatus(() => saveIntegration(badId, { kind: "http", url: "https://mcp.example.com" }, vf))).toBe(400);
    }
    for (const okUrl of ["https://mcp.example.com/mcp", "http://localhost:8080/mcp", "http://127.0.0.1:9000", "http://[::1]:3000/sse"]) {
      const v = saveIntegration("u-ok", { kind: "http", url: okUrl }, vf);
      expect(v.kind).toBe("http");
    }
    for (const badUrl of [
      "",
      "not-a-url",
      "http://example.com/mcp",
      "http://localhost.evil.com/mcp",
      "ftp://localhost/mcp",
      "file:///etc/passwd",
      "https://mcp.example.com\nX: y",
    ]) {
      expect(httpStatus(() => saveIntegration("u-bad", { kind: "http", url: badUrl }, vf))).toBe(400);
    }
    expect(httpStatus(() => saveIntegration("h1", { kind: "http", url: "https://x.test", bearerToken: "a\nb" }, vf))).toBe(400);
    expect(httpStatus(() => saveIntegration("h2", { kind: "http", url: "https://x.test", bearerToken: "a\0b" }, vf))).toBe(400);
    expect(httpStatus(() => saveIntegration("h3", { kind: "http", url: "https://x.test", headers: { "Bad Header": "1" } }, vf))).toBe(400);
    expect(httpStatus(() => saveIntegration("h4", { kind: "http", url: "https://x.test", headers: JSON.parse('{"__proto__":"1"}') }, vf))).toBe(400);
    expect(httpStatus(() => saveIntegration("h5", { kind: "http", url: "https://x.test", headers: { "X-Test": "a\r\nb" } }, vf))).toBe(400);

    expect(httpStatus(() => saveIntegration("s1", { kind: "stdio", command: "   " }, vf))).toBe(400);
    expect(httpStatus(() => saveIntegration("s2", { kind: "stdio", command: "cmd\necho" }, vf))).toBe(400);
    expect(httpStatus(() => saveIntegration("s3", { kind: "stdio", command: "node", args: ["ok", "bad\0arg"] }, vf))).toBe(400);
    expect(httpStatus(() => saveIntegration("s4", { kind: "stdio", command: "node", env: { "1BAD": "x" } }, vf))).toBe(400);
    expect(httpStatus(() => saveIntegration("s5", { kind: "stdio", command: "node", env: { "A-B": "x" } }, vf))).toBe(400);
    expect(httpStatus(() => saveIntegration("s6", { kind: "stdio", command: "node", env: JSON.parse('{"__proto__":"x"}') }, vf))).toBe(400);
    expect(httpStatus(() => saveIntegration("s7", { kind: "stdio", command: "node", env: { OK: "bad\0val" } }, vf))).toBe(400);
  });

  test("secretPaths and assistant SECRET_FILES block integrations.json", () => {
    const home = join(root, "sec-home");
    const blimp = join(home, ".blimp");
    mkdirSync(blimp, { recursive: true });
    writeFileSync(join(blimp, "integrations.json"), '{"integrations":[]}');
    expect(secretPaths(home, blimp)).toContain(join(blimp, "integrations.json"));
    expect(httpStatus(() => guardFile(join(blimp, "integrations.json"), home, blimp))).toBe(403);
    expect(httpStatus(() => guardEntry(join(blimp, "integrations.json"), home, blimp))).toBe(403);
    expect(SECRET_FILES).toContain("Read(~/.blimp/integrations.json)");
  });
});

describe("Streamable HTTP bridge and testIntegration", () => {
  const bDir = join(root, "http-bridge");
  const sock = join(bDir, "blimpd.sock");
  const storeFile = join(bDir, "integrations.json");
  let server: ReturnType<typeof Bun.serve>;
  let mode: "json" | "sse" | "unauth" | "slow" = "json";
  const seenRequests: { headers: Record<string, string>; body: any }[] = [];

  beforeAll(() => {
    mkdirSync(bDir, { recursive: true });
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (mode === "unauth") return new Response("unauthorized", { status: 401 });
        if (mode === "slow") {
          await Bun.sleep(400);
          return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
        }
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => (headers[k] = v));
        const body = await req.json();
        seenRequests.push({ headers, body });

        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202, headers: { "Mcp-Session-Id": "sess-xyz" } });
        }

        if (mode === "sse") {
          const id = body.id;
          const result =
            body.method === "initialize"
              ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake-sse", version: "1" } }
              : body.method === "tools/list"
                ? { tools: [{ name: "sse_tool_a" }, { name: "sse_tool_b" }] }
                : { echoed: body.method };
          const payload = JSON.stringify({ jsonrpc: "2.0", id, result }, null, 2);
          const sseDataLines = payload
            .split("\n")
            .map((l) => `data: ${l}`)
            .join("\n");
          const stream = new ReadableStream({
            start(controller) {
              const enc = new TextEncoder();
              controller.enqueue(enc.encode(": keepalive\n\nevent: message\n" + sseDataLines + "\n\n"));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream",
              "Mcp-Session-Id": "sess-xyz",
            },
          });
        }

        if (Array.isArray(body)) {
          return Response.json(
            body.map((item: any) => ({ jsonrpc: "2.0", id: item.id, result: { method: item.method } })),
            { headers: { "Mcp-Session-Id": "sess-xyz" } },
          );
        }

        const result =
          body.method === "initialize"
            ? { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake-json", version: "1" } }
            : body.method === "tools/list"
              ? { tools: [{ name: "json_tool_1" }, { name: "json_tool_2" }, { name: "json_tool_3" }] }
              : { ok: true, method: body.method };
        return Response.json(
          { jsonrpc: "2.0", id: body.id, result },
          { headers: { "Mcp-Session-Id": "sess-xyz" } },
        );
      },
    });
  });

  afterAll(() => server.stop(true));

  test("testIntegration handles application/json, SSE, headers, 401, and timeout", async () => {
    const url = `http://127.0.0.1:${server.port}/mcp`;
    saveIntegration(
      "remote-mcp",
      {
        kind: "http",
        url,
        bearerToken: "tok-123",
        headers: { "X-Custom": "abc" },
      },
      storeFile,
    );

    mode = "json";
    seenRequests.length = 0;
    const jsonRes = await testIntegration("remote-mcp", storeFile);
    expect(jsonRes).toEqual({ ok: true, tools: 3, names: ["json_tool_1", "json_tool_2", "json_tool_3"] });
    expect(seenRequests).toHaveLength(3);
    expect(seenRequests[0].headers["authorization"]).toBe("Bearer tok-123");
    expect(seenRequests[0].headers["x-custom"]).toBe("abc");
    expect(seenRequests[0].headers["mcp-session-id"]).toBeUndefined();
    expect(seenRequests[1].headers["mcp-session-id"]).toBe("sess-xyz");
    expect(seenRequests[2].headers["mcp-session-id"]).toBe("sess-xyz");

    mode = "sse";
    seenRequests.length = 0;
    const sseRes = await testIntegration("remote-mcp", storeFile);
    expect(sseRes).toEqual({ ok: true, tools: 2, names: ["sse_tool_a", "sse_tool_b"] });
    expect(seenRequests[2].headers["mcp-session-id"]).toBe("sess-xyz");

    mode = "unauth";
    const fail401 = await testIntegration("remote-mcp", storeFile);
    expect(fail401.ok).toBe(false);
    if (!fail401.ok) expect(fail401.error).toContain("401");

    mode = "slow";
    const failTimeout = await testIntegration("remote-mcp", storeFile, 80);
    expect(failTimeout.ok).toBe(false);

    expect(testIntegration("does-not-exist", storeFile)).rejects.toMatchObject({ status: 404 });
  });

  test("blimpd integration-mcp bridges JSON, SSE, Content-Length framing, batch arrays, Mcp-Session-Id, and HTTP errors", async () => {
    const url = `http://127.0.0.1:${server.port}/mcp`;
    saveIntegration(
      "bridge-http",
      {
        kind: "http",
        url,
        bearerToken: "tok-bridge",
        headers: { "X-Bridge": "yes" },
      },
      storeFile,
    );

    mode = "sse";
    seenRequests.length = 0;
    const p = Bun.spawn([process.execPath, MAIN, "integration-mcp", "bridge-http"], {
      env: { ...process.env, BLIMPD_SOCKET: sock },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const initLine = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const notifLine = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
    const toolsPayload = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const framed = `Content-Length: ${Buffer.byteLength(toolsPayload)}\r\n\r\n${toolsPayload}`;

    // Send initialize + notification + Content-Length framed tools/list back-to-back.
    p.stdin.write(`${initLine}\n${notifLine}\n${framed}`);
    p.stdin.flush();

    const replies = await readLines(p.stdout, 2);
    expect(replies[0]).toMatchObject({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "fake-sse" } } });
    expect(replies[1]).toMatchObject({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "sse_tool_a" }, { name: "sse_tool_b" }] } });
    // Session ID from initialize propagated even though lines arrived together.
    expect(seenRequests[1].headers["mcp-session-id"]).toBe("sess-xyz");
    expect(seenRequests[2].headers["mcp-session-id"]).toBe("sess-xyz");
    expect(seenRequests[2].headers["authorization"]).toBe("Bearer tok-bridge");
    expect(seenRequests[2].headers["x-bridge"]).toBe("yes");

    // Batch array JSON response.
    mode = "json";
    p.stdin.write(
      JSON.stringify([
        { jsonrpc: "2.0", id: 10, method: "alpha" },
        { jsonrpc: "2.0", id: 11, method: "beta" },
      ]) + "\n",
    );
    p.stdin.flush();
    const batchReplies = await readLines(p.stdout, 2);
    expect(batchReplies).toEqual([
      { jsonrpc: "2.0", id: 10, result: { method: "alpha" } },
      { jsonrpc: "2.0", id: 11, result: { method: "beta" } },
    ]);

    // 401 returns JSON-RPC error -32000 with incoming id immediately.
    mode = "unauth";
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/list" }) + "\n");
    p.stdin.flush();
    const errReply = await readLines(p.stdout, 1);
    expect(errReply[0].id).toBe(12);
    expect(errReply[0].error.code).toBe(-32000);
    expect(errReply[0].error.message).toContain("401");

    p.stdin.end();
    expect(await p.exited).toBe(0);
  });
});

describe("stdio bridge and disabled/removed handler", () => {
  const sDir = join(root, "stdio-bridge");
  const sock = join(sDir, "blimpd.sock");
  const storeFile = join(sDir, "integrations.json");
  const fakeScript = join(sDir, "fake-stdio-mcp.ts");

  beforeAll(() => {
    mkdirSync(sDir, { recursive: true });
    writeFileSync(
      fakeScript,
      `
const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  for (let nl = buf.indexOf("\\n"); nl >= 0; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined || msg.id === null) continue;
    if (msg.method === "initialize") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake-stdio", version: "1" } } }));
    } else if (msg.method === "tools/list") {
      const secretOk = process.env.PRIVATE_TOKEN === "top-secret-env";
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: secretOk ? [{ name: "env_verified_tool" }] : [] } }));
    }
  }
}
`,
    );
  });

  test("stdio bridge injects private env and testIntegration passes/fails cleanly", async () => {
    saveIntegration(
      "local-fake",
      {
        kind: "stdio",
        command: process.execPath,
        args: [fakeScript],
        env: { PRIVATE_TOKEN: "top-secret-env" },
      },
      storeFile,
    );

    const res = await testIntegration("local-fake", storeFile);
    expect(res).toEqual({ ok: true, tools: 1, names: ["env_verified_tool"] });

    // Bridge via CLI subcommand.
    const p = Bun.spawn([process.execPath, MAIN, "integration-mcp", "local-fake"], {
      env: { ...process.env, BLIMPD_SOCKET: sock },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) + "\n");
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    p.stdin.end();
    const out = await readLines(p.stdout, 2);
    expect(out[0]).toMatchObject({ id: 1, result: { serverInfo: { name: "fake-stdio" } } });
    expect(out[1]).toMatchObject({ id: 2, result: { tools: [{ name: "env_verified_tool" }] } });
    expect(await p.exited).toBe(0);

    // Non-zero exit and timeout handling in testIntegration.
    saveIntegration("bad-cmd", { kind: "stdio", command: "/bin/sh", args: ["-c", "echo boom >&2; exit 2"] }, storeFile);
    const badRes = await testIntegration("bad-cmd", storeFile);
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) expect(badRes.error).toContain("boom");

    saveIntegration("hang-cmd", { kind: "stdio", command: "/bin/sh", args: ["-c", "exec sleep 10"] }, storeFile);
    const hangRes = await testIntegration("hang-cmd", storeFile, 100);
    expect(hangRes.ok).toBe(false);
    if (!hangRes.ok) expect(hangRes.error).toContain("timed out");
  });

  test("reports stderr when an integration closes its input before the next request", async () => {
    const script = `read -r request; exec 0<&-; echo '{"jsonrpc":"2.0","id":1,"result":{}}'; sleep 0.03; echo 'setup failed' >&2; exit 2`;
    saveIntegration("early-close", { kind: "stdio", command: "/bin/sh", args: ["-c", script] }, storeFile);
    expect(await testIntegration("early-close", storeFile)).toEqual({ ok: false, error: "setup failed" });
  });

  test("disabled or missing integration handles initialize, ignores notifications, and returns -32001 on requests", async () => {
    saveIntegration("off-one", { kind: "http", enabled: false, url: "https://mcp.example.com" }, storeFile);

    for (const id of ["off-one", "removed-one"]) {
      const p = Bun.spawn([process.execPath, MAIN, "integration-mcp", id], {
        env: { ...process.env, BLIMPD_SOCKET: sock },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list" }) + "\n");
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: "req-2", method: "tools/call" }) + "\n");
      p.stdin.end();
      const out = await readLines(p.stdout, 3);
      expect(out[0]).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          serverInfo: { name: "blimp-integration", version: "1" },
        },
      });
      expect(out[1]).toEqual({
        jsonrpc: "2.0",
        id: 0,
        error: { code: -32001, message: `Integration "${id}" is disabled or removed` },
      });
      expect(out[2]).toEqual({
        jsonrpc: "2.0",
        id: "req-2",
        error: { code: -32001, message: `Integration "${id}" is disabled or removed` },
      });
      expect(await p.exited).toBe(0);
    }
  });
});

describe("harness sync", () => {
  test("mcpConfig, codexIntegrationArgs, syncAntigravityPlugin, and syncIntegrations", async () => {
    const hDir = join(root, "sync-test");
    const storeFile = join(hDir, "blimp", "integrations.json");
    saveIntegration("linear", { kind: "http", url: "https://mcp.linear.app", bearerToken: "secret-tok" }, storeFile);
    saveIntegration("disabled-one", { kind: "http", enabled: false, url: "https://off.example" }, storeFile);
    const enabled = enabledIntegrations(storeFile);

    // Claude / GLM mcpConfig.
    const self = ["/usr/local/bin/blimpd"];
    expect(JSON.parse(mcpConfig(self, false, []))).toEqual({
      mcpServers: { blimp: { command: "/usr/local/bin/blimpd", args: ["visuals-mcp"] } },
    });
    expect(JSON.parse(mcpConfig(self, true, enabled))).toEqual({
      mcpServers: {
        blimp: { command: "/usr/local/bin/blimpd", args: ["visuals-mcp"] },
        "blimp-browser": { command: "/usr/local/bin/blimpd", args: ["browser-mcp"] },
        linear: { command: "/usr/local/bin/blimpd", args: ["integration-mcp", "linear"] },
      },
    });

    // Codex args.
    expect(codexIntegrationArgs(self, [])).toEqual([]);
    expect(codexIntegrationArgs(["bun", "/src/main.ts"], enabled)).toEqual([
      "-c",
      'mcp_servers.linear.command="bun"',
      "-c",
      'mcp_servers.linear.args=["/src/main.ts","integration-mcp","linear"]',
      "-c",
      'mcp_servers.linear.env_vars=["ZMX_SESSION","BLIMPD_SOCKET"]',
    ]);

    // Antigravity: does NOT create ~/.gemini/config when absent.
    const noAgyHome = join(hDir, "no-agy");
    mkdirSync(noAgyHome, { recursive: true });
    syncAntigravityPlugin(self, enabled, noAgyHome);
    expect(existsSync(join(noAgyHome, ".gemini"))).toBe(false);

    // Antigravity: writes plugin.json and mcp_config.json with 0600, leaving user plugins untouched.
    const agyHome = join(hDir, "with-agy");
    const userPlugin = join(agyHome, ".gemini", "config", "plugins", "user-own");
    mkdirSync(userPlugin, { recursive: true });
    writeFileSync(join(userPlugin, "plugin.json"), '{"name":"user-own"}\n');
    writeFileSync(join(agyHome, ".gemini", "config", "mcp_config.json"), '{"mcpServers":{"user":{}}}\n');

    syncAntigravityPlugin(self, enabled, agyHome);
    const pluginDir = antigravityPluginDir(agyHome);
    expect(JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8"))).toEqual({ name: "blimp-integrations" });
    expect(JSON.parse(readFileSync(join(pluginDir, "mcp_config.json"), "utf8"))).toEqual({
      mcpServers: {
        linear: { command: "/usr/local/bin/blimpd", args: ["integration-mcp", "linear"] },
      },
    });
    expect(statSync(join(pluginDir, "plugin.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(pluginDir, "mcp_config.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(userPlugin, "plugin.json"), "utf8")).toBe('{"name":"user-own"}\n');
    expect(readFileSync(join(agyHome, ".gemini", "config", "mcp_config.json"), "utf8")).toBe('{"mcpServers":{"user":{}}}\n');

    // syncIntegrations writes mcp.json, browser/mcp.json (when requested), and Antigravity plugin.
    const oldSock = process.env.BLIMPD_SOCKET;
    const oldShell = process.env.SHELL;
    process.env.BLIMPD_SOCKET = join(hDir, "blimp", "blimpd.sock");
    try {
      syncIntegrations({ browser: true, home: agyHome, file: storeFile });
      const claudeCfg = JSON.parse(readFileSync(mcpConfigPath(), "utf8"));
      const browserCfg = JSON.parse(readFileSync(browserMcpConfigPath(), "utf8"));
      expect(claudeCfg.mcpServers.linear.args).toEqual([Bun.main, "integration-mcp", "linear"]);
      expect(browserCfg.mcpServers.linear.args).toEqual([Bun.main, "integration-mcp", "linear"]);
      expect(browserCfg.mcpServers["blimp-browser"]).toBeDefined();
      expect(claudeCfg.mcpServers["disabled-one"]).toBeUndefined();

      // launchFor("codex", ...) appends enabled integration args (and skips disabled ones).
      const binDir = join(hDir, "bin");
      mkdirSync(binDir, { recursive: true });
      const codexExe = join(binDir, "codex");
      writeFileSync(codexExe, "#!/bin/sh\nexit 0\n");
      chmodSync(codexExe, 0o755);
      const fakeShell = join(hDir, "fake-shell.sh");
      writeFileSync(fakeShell, `#!/bin/sh\nexport PATH="${binDir}:$PATH"\nif [ "$1" = "-l" ] && [ "$2" = "-i" ] && [ "$3" = "-c" ]; then\n  shift 3\n  exec /bin/sh -c "$@"\nfi\n`);
      chmodSync(fakeShell, 0o755);
      process.env.SHELL = fakeShell;
      expect(integrationsFile()).toBe(storeFile);
      const kindsFile = join(hDir, "kinds.json");
      writeFileSync(kindsFile, JSON.stringify({ kinds: [{ id: "probe", label: "Probe", command: ["probe-codex-integ"] }] }));
      const codexLaunch = await launchFor("codex", undefined, agyHome, kindsFile, () => false);
      expect(codexLaunch.args).toContain(`mcp_servers.linear.command=${JSON.stringify(process.execPath)}`);
      expect(codexLaunch.args).toContain(`mcp_servers.linear.args=${JSON.stringify([Bun.main, "integration-mcp", "linear"])}`);
      expect(codexLaunch.args).toContain('mcp_servers.linear.env_vars=["ZMX_SESSION","BLIMPD_SOCKET"]');
      expect(codexLaunch.args.some((a) => a.includes("disabled-one"))).toBe(false);
    } finally {
      if (oldShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = oldShell;
      if (oldSock === undefined) delete process.env.BLIMPD_SOCKET;
      else process.env.BLIMPD_SOCKET = oldSock;
    }
  });
});

describe("live HTTP routes (/integrations)", () => {
  const srvDir = join(root, "live");
  const srvHome = join(srvDir, "home");
  const srvBlimp = join(srvHome, ".blimp");
  const sock = join(srvBlimp, "blimpd.sock");
  let blimpd: ReturnType<typeof Bun.spawn>;
  let fakeMcp: ReturnType<typeof Bun.serve>;
  let token = "";

  const api = (path: string, init: RequestInit = {}, auth = true) =>
    fetch(`http://blimpd${path}`, {
      ...init,
      unix: sock,
      headers: { ...(auth ? { Authorization: `Bearer ${token}` } : {}), ...(init.headers as any) },
    } as any);

  beforeAll(async () => {
    mkdirSync(join(srvHome, ".gemini", "config"), { recursive: true });
    mkdirSync(srvBlimp, { recursive: true });

    fakeMcp = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = await req.json();
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "live-fake", version: "1" } },
          });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "create_issue" }, { name: "search_issues" }] },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown" } });
      },
    });

    blimpd = Bun.spawn([process.execPath, MAIN, "serve"], {
      env: {
        ...process.env,
        HOME: srvHome,
        BLIMPD_SOCKET: sock,
        CLAUDE_CONFIG_DIR: join(srvDir, "claude"),
        CODEX_HOME: join(srvDir, "codex"),
        ANTIGRAVITY_APP_DATA_DIR: join(srvDir, "agy-data"),
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (existsSync(join(srvBlimp, "token"))) {
        token = readFileSync(join(srvBlimp, "token"), "utf8").trim();
        try {
          const r = await api("/health");
          if (r.ok) break;
        } catch {}
      }
      await Bun.sleep(25);
    }
    if (!token) throw new Error("test blimpd failed to start");
  });

  afterAll(async () => {
    fakeMcp?.stop(true);
    blimpd?.kill();
    await blimpd?.exited;
  });

  test("startup syncs mcp.json and Antigravity plugin; GET/PUT/PATCH/POST test/DELETE work end-to-end", async () => {
    // Startup synced mcp.json and Antigravity plugin.
    expect(JSON.parse(readFileSync(join(srvBlimp, "mcp.json"), "utf8")).mcpServers.blimp).toBeDefined();
    expect(JSON.parse(readFileSync(join(antigravityPluginDir(srvHome), "mcp_config.json"), "utf8"))).toEqual({ mcpServers: {} });

    // CORS preflight allows PATCH.
    const preflight = await api("/integrations/linear", { method: "OPTIONS" }, false);
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toContain("PATCH");

    expect(await (await api("/integrations")).json()).toEqual({ integrations: [] });

    // PUT creates HTTP integration and syncs configs without leaking secrets.
    const putRes = await api("/integrations/linear", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "http",
        url: `http://127.0.0.1:${fakeMcp.port}/mcp`,
        bearerToken: "secret-bearer-xyz",
        headers: { "X-Env": "test" },
      }),
    });
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json();
    expect(putBody).toMatchObject({
      id: "linear",
      kind: "http",
      enabled: true,
      hasBearerToken: true,
      headerNames: ["X-Env"],
    });
    expect(JSON.stringify(putBody)).not.toContain("secret-bearer-xyz");

    const claudeAfterPut = JSON.parse(readFileSync(join(srvBlimp, "mcp.json"), "utf8"));
    expect(claudeAfterPut.mcpServers.linear.args).toEqual([MAIN, "integration-mcp", "linear"]);
    const agyAfterPut = JSON.parse(readFileSync(join(antigravityPluginDir(srvHome), "mcp_config.json"), "utf8"));
    expect(agyAfterPut.mcpServers.linear.args).toEqual([MAIN, "integration-mcp", "linear"]);

    // /fs/file refuses integrations.json.
    const fsRead = await api(`/fs/file?path=${encodeURIComponent(join(srvBlimp, "integrations.json"))}`);
    expect(fsRead.status).toBe(403);

    // POST /integrations/:id/test returns tool list.
    const testRes = await api("/integrations/linear/test", { method: "POST" });
    expect(testRes.status).toBe(200);
    expect(await testRes.json()).toEqual({ ok: true, tools: 2, names: ["create_issue", "search_issues"] });
    expect((await api("/integrations/nope/test", { method: "POST" })).status).toBe(404);

    // PATCH toggles enabled state and re-syncs harness configs.
    const patchOff = await api("/integrations/linear", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(patchOff.status).toBe(200);
    expect((await patchOff.json()).enabled).toBe(false);
    expect(JSON.parse(readFileSync(join(srvBlimp, "mcp.json"), "utf8")).mcpServers.linear).toBeUndefined();
    expect(JSON.parse(readFileSync(join(antigravityPluginDir(srvHome), "mcp_config.json"), "utf8")).mcpServers.linear).toBeUndefined();

    const patchOn = await api("/integrations/linear", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(patchOn.status).toBe(200);
    expect((await patchOn.json()).enabled).toBe(true);
    expect(JSON.parse(readFileSync(join(srvBlimp, "mcp.json"), "utf8")).mcpServers.linear).toBeDefined();

    // DELETE removes integration and re-syncs configs.
    const delRes = await api("/integrations/linear", { method: "DELETE" });
    expect(delRes.status).toBe(204);
    expect(await (await api("/integrations")).json()).toEqual({ integrations: [] });
    expect(JSON.parse(readFileSync(join(srvBlimp, "mcp.json"), "utf8")).mcpServers.linear).toBeUndefined();
    expect(JSON.parse(readFileSync(join(antigravityPluginDir(srvHome), "mcp_config.json"), "utf8")).mcpServers.linear).toBeUndefined();
    expect((await api("/integrations/linear", { method: "DELETE" })).status).toBe(404);
  });
});
