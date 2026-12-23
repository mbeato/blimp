// Stdio MCP bridge and live tester for shared integrations (http Streamable HTTP + stdio commands).
// `blimpd integration-mcp <id>` speaks JSON-RPC 2.0 on stdin/stdout so every harness sees a plain
// local stdio MCP server without receiving bearer tokens, headers, or private env vars in its config.

import { HttpError } from "../files";
import { ensureFreshAccessToken } from "./oauth";
import { getIntegration, integrationsFile, type IntegrationRecord } from "./store";

export type IntegrationTestResult = { ok: true; tools: number; names: string[] } | { ok: false; error: string };

type JsonRpcMsg = { jsonrpc?: unknown; id?: string | number | null; method?: string; params?: unknown; result?: any; error?: any };

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function hasId(msg: unknown): msg is { id: string | number } {
  return isRecord(msg) && (typeof msg.id === "string" || typeof msg.id === "number");
}

function requestIds(msg: unknown): (string | number)[] {
  if (Array.isArray(msg)) return msg.filter(hasId).map((m) => m.id);
  return hasId(msg) ? [msg.id] : [];
}

function isInitializeMessage(msg: unknown): boolean {
  if (Array.isArray(msg)) return msg.some((m) => isRecord(m) && m.method === "initialize");
  return isRecord(msg) && msg.method === "initialize";
}

function formatRpcError(err: unknown): string {
  if (isRecord(err) && typeof err.message === "string" && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return JSON.stringify(err ?? "JSON-RPC error");
}

// Reads newline-delimited and optional Content-Length: framed JSON-RPC messages from a byte stream.
async function readJsonRpcStream(
  stream: ReadableStream<Uint8Array>,
  onMessage: (msg: unknown) => void | Promise<void>,
  onParseError?: (message: string) => void | Promise<void>,
  shouldStop?: () => boolean,
  signal?: AbortSignal,
): Promise<void> {
  const reader = stream.getReader();
  const onAbort = () => void reader.cancel().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  let buf = Buffer.alloc(0);

  const tryTake = (): { done: boolean; kind?: "json" | "error"; msg?: unknown; error?: string } => {
    let start = 0;
    while (start < buf.length && (buf[start] === 0x0d || buf[start] === 0x0a || buf[start] === 0x20 || buf[start] === 0x09)) {
      start++;
    }
    if (start > 0) buf = buf.subarray(start);
    if (buf.length === 0) return { done: false };

    const head = buf.subarray(0, Math.min(buf.length, 32)).toString("ascii");
    if (/^content-length\s*:/i.test(head)) {
      const crlf = buf.indexOf("\r\n\r\n");
      const lf = buf.indexOf("\n\n");
      let headerEnd = -1;
      let sepLen = 0;
      if (crlf >= 0 && (lf < 0 || crlf < lf)) {
        headerEnd = crlf;
        sepLen = 4;
      } else if (lf >= 0) {
        headerEnd = lf;
        sepLen = 2;
      }
      if (headerEnd < 0) return { done: false };
      const headers = buf.subarray(0, headerEnd).toString("ascii");
      const m = headers.match(/(?:^|\r?\n)content-length\s*:\s*(\d+)/i);
      if (!m) {
        buf = buf.subarray(headerEnd + sepLen);
        return { done: true, kind: "error", error: "invalid Content-Length header" };
      }
      const len = Number(m[1]);
      if (!Number.isSafeInteger(len) || len < 0 || len > 64 * 1024 * 1024) {
        buf = buf.subarray(headerEnd + sepLen);
        return { done: true, kind: "error", error: "invalid Content-Length value" };
      }
      const bodyStart = headerEnd + sepLen;
      if (buf.length < bodyStart + len) return { done: false };
      const body = buf.subarray(bodyStart, bodyStart + len).toString("utf8");
      buf = buf.subarray(bodyStart + len);
      try {
        return { done: true, kind: "json", msg: JSON.parse(body) };
      } catch {
        return { done: true, kind: "error", error: "not JSON" };
      }
    }

    const nl = buf.indexOf(0x0a);
    if (nl < 0) return { done: false };
    const line = buf.subarray(0, nl).toString("utf8").trim();
    buf = buf.subarray(nl + 1);
    if (!line) return { done: true };
    try {
      return { done: true, kind: "json", msg: JSON.parse(line) };
    } catch {
      return { done: true, kind: "error", error: "not JSON" };
    }
  };

  try {
    for (;;) {
      if (shouldStop?.()) break;
      const { value, done } = await reader.read();
      if (value?.length) {
        buf = buf.length ? Buffer.concat([buf, value]) : Buffer.from(value);
      }
      for (;;) {
        const frame = tryTake();
        if (!frame.done) break;
        if (frame.kind === "json") await onMessage(frame.msg);
        else if (frame.kind === "error") await onParseError?.(frame.error!);
        if (shouldStop?.()) break;
      }
      if (done || shouldStop?.()) break;
    }
    if (!shouldStop?.() && buf.length > 0) {
      const tail = buf.toString("utf8").trim();
      if (tail && !/^content-length\s*:/i.test(tail)) {
        try {
          await onMessage(JSON.parse(tail));
        } catch {
          await onParseError?.("not JSON");
        }
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (shouldStop?.()) await reader.cancel().catch(() => {});
    else reader.releaseLock();
  }
}

// Parses an SSE response stream per WHATWG EventSource framing, joining multi-line data: blocks
// and emitting each valid non-empty JSON payload as it arrives.
async function readSseJsonEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (parsed: unknown) => void | Promise<void>,
  shouldStop?: () => boolean,
  signal?: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const onAbort = () => void reader.cancel().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder();
  let text = "";
  let dataLines: string[] = [];

  const flushEvent = async () => {
    if (!dataLines.length) return;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload) return;
    try {
      const parsed = JSON.parse(payload);
      await onEvent(parsed);
    } catch {
      // Ignore non-JSON SSE events (such as legacy endpoint/keepalive payloads).
    }
  };

  const handleLine = async (line: string) => {
    if (line === "") {
      await flushEvent();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") dataLines.push(value);
  };

  const drainLines = async (eof: boolean) => {
    let i = 0;
    while (i < text.length) {
      let nl = -1;
      let step = 0;
      for (let j = i; j < text.length; j++) {
        const ch = text[j];
        if (ch === "\n") {
          nl = j;
          step = 1;
          break;
        }
        if (ch === "\r") {
          if (j + 1 >= text.length && !eof) break;
          nl = j;
          step = text[j + 1] === "\n" ? 2 : 1;
          break;
        }
      }
      if (nl < 0) break;
      const line = text.slice(i, nl);
      i = nl + step;
      await handleLine(line);
      if (shouldStop?.()) break;
    }
    text = text.slice(i);
    if (eof && !shouldStop?.()) {
      if (text.length > 0) {
        await handleLine(text);
        text = "";
      }
      await flushEvent();
    }
  };

  try {
    for (;;) {
      if (shouldStop?.()) break;
      const { value, done } = await reader.read();
      if (value?.length) {
        text += decoder.decode(value, { stream: true });
        await drainLines(false);
        if (shouldStop?.()) break;
      }
      if (done) {
        text += decoder.decode();
        await drainLines(true);
        break;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (shouldStop?.()) await reader.cancel().catch(() => {});
    else reader.releaseLock();
  }
}

type HttpMcpState = { sessionId?: string };

async function postHttpMcp(
  rec: Extract<IntegrationRecord, { kind: "http" }>,
  body: unknown,
  state: HttpMcpState,
  onMessage: (msg: unknown) => void | Promise<void>,
  signal?: AbortSignal,
  shouldStop?: () => boolean,
  file = integrationsFile(),
): Promise<void> {
  const latest = getIntegration(rec.id, file);
  const activeRec = latest?.kind === "http" ? latest : rec;

  const sendPost = async (authToken: string | undefined) => {
    const headers = new Headers(activeRec.headers ?? {});
    headers.set("Content-Type", "application/json");
    headers.set("Accept", "application/json, text/event-stream");
    if (authToken) headers.set("Authorization", `Bearer ${authToken}`);
    if (state.sessionId) headers.set("Mcp-Session-Id", state.sessionId);

    return await fetch(activeRec.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
  };

  let token = activeRec.oauth ? await ensureFreshAccessToken(activeRec, { file, signal }) : activeRec.bearerToken;
  let res = await sendPost(token);

  if (res.status === 401 && activeRec.oauth?.refreshToken) {
    await res.body?.cancel().catch(() => {});
    token = await ensureFreshAccessToken(activeRec, { file, forceRefresh: true, failedToken: token, signal });
    res = await sendPost(token);
  }

  const sid = res.headers.get("mcp-session-id");
  if (sid) state.sessionId = sid;

  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).trim().slice(0, 500);
    throw new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}${detail ? `: ${detail}` : ""}`);
  }

  if (res.status === 202 || res.status === 204) return;

  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (ct.includes("text/event-stream")) {
    if (!res.body) return;
    await readSseJsonEvents(
      res.body,
      async (parsed) => {
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            await onMessage(item);
            if (shouldStop?.()) break;
          }
        } else {
          await onMessage(parsed);
        }
      },
      shouldStop,
      signal,
    );
    return;
  }

  const text = (await res.text()).trim();
  if (!text) return;
  const parsed = JSON.parse(text);
  if (Array.isArray(parsed)) {
    for (const item of parsed) await onMessage(item);
  } else {
    await onMessage(parsed);
  }
}

function makeStdoutWriter() {
  let out = Promise.resolve(0);
  return {
    write: (m: unknown) => (out = out.then(() => Bun.write(Bun.stdout, JSON.stringify(m) + "\n"))),
    flush: () => out,
  };
}

async function runDisabledMcp(id: string): Promise<number> {
  const { write, flush } = makeStdoutWriter();
  const handleOne = (msg: unknown) => {
    if (!isRecord(msg)) return;
    if (!hasId(msg)) return; // ignore notifications
    if (msg.method === "initialize") {
      return write({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          serverInfo: { name: "blimp-integration", version: "1" },
        },
      });
    }
    return write({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32001, message: `Integration "${id}" is disabled or removed` },
    });
  };

  await readJsonRpcStream(
    Bun.stdin.stream(),
    (msg) => {
      if (Array.isArray(msg)) {
        for (const item of msg) handleOne(item);
      } else {
        handleOne(msg);
      }
    },
    (message) => {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message } });
    },
  );
  await flush();
  return 0;
}

async function runHttpMcp(rec: Extract<IntegrationRecord, { kind: "http" }>, file = integrationsFile()): Promise<number> {
  const { write, flush } = makeStdoutWriter();
  const state: HttpMcpState = {};
  const pending = new Set<Promise<void>>();
  const ac = new AbortController();
  let initInFlight: Promise<void> | undefined;

  const onSig = () => ac.abort(new Error("terminated"));
  const sigs = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  for (const sig of sigs) process.on(sig, onSig);

  const dispatch = async (msg: unknown) => {
    try {
      await postHttpMcp(rec, msg, state, (reply) => write(reply), ac.signal, undefined, file);
    } catch (e) {
      if (ac.signal.aborted) return;
      const message = (e as Error)?.message ?? String(e);
      for (const reqId of requestIds(msg)) {
        write({ jsonrpc: "2.0", id: reqId, error: { code: -32000, message } });
      }
    }
  };

  try {
    await readJsonRpcStream(
      Bun.stdin.stream(),
      (msg) => {
        const isInit = isInitializeMessage(msg);
        const prevInit = initInFlight;
        const p = (async () => {
          if (!isInit && prevInit) await prevInit;
          await dispatch(msg);
        })();
        if (isInit) {
          initInFlight = p.finally(() => {
            if (initInFlight === p) initInFlight = undefined;
          });
        }
        pending.add(p);
        p.finally(() => pending.delete(p));
      },
      (message) => {
        write({ jsonrpc: "2.0", id: null, error: { code: -32700, message } });
      },
      () => ac.signal.aborted,
    );
    await Promise.all(pending);
    await flush();
    return 0;
  } finally {
    for (const sig of sigs) process.off(sig, onSig);
  }
}

async function runStdioMcp(rec: Extract<IntegrationRecord, { kind: "stdio" }>): Promise<number> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([rec.command, ...rec.args], {
      env: { ...process.env, ...(rec.env ?? {}) },
      stdio: ["inherit", "inherit", "inherit"],
    });
  } catch (e) {
    console.error(`blimpd integration-mcp: failed to start "${rec.command}": ${(e as Error).message}`);
    return 1;
  }
  const sigs = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  const listeners = sigs.map((sig) => {
    const fn = () => {
      try {
        proc.kill(sig);
      } catch {}
    };
    process.on(sig, fn);
    return [sig, fn] as const;
  });
  try {
    return await proc.exited;
  } finally {
    for (const [sig, fn] of listeners) process.off(sig, fn);
  }
}

export async function runIntegrationMcp(id: string, file = integrationsFile()): Promise<number> {
  const rec = getIntegration(id, file);
  if (!rec || !rec.enabled) return await runDisabledMcp(id);
  if (rec.kind === "stdio") return await runStdioMcp(rec);
  return await runHttpMcp(rec, file);
}

const INIT_REQ = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "blimp", version: "1" },
  },
};
const INITIALIZED_NOTIF = { jsonrpc: "2.0", method: "notifications/initialized" };
const TOOLS_LIST_REQ = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

function extractTools(result: unknown): { ok: true; tools: number; names: string[] } | { ok: false; error: string } {
  if (!isRecord(result)) return { ok: false, error: "invalid tools/list response" };
  const list = Array.isArray(result.tools) ? result.tools : [];
  const names = list.map((t) => (isRecord(t) && typeof t.name === "string" ? t.name : "")).filter(Boolean);
  return { ok: true, tools: names.length, names: names.slice(0, 20) };
}

async function withHttpTools<T>(
  rec: Extract<IntegrationRecord, { kind: "http" }>,
  timeoutMs: number,
  file: string,
  run: (tools: any, call: (name: string, args: Record<string, unknown>) => Promise<any>) => Promise<T>,
): Promise<T> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
  const state: HttpMcpState = {};

  const rpcCall = async (req: { jsonrpc?: string; id: number; method: string; params?: unknown }): Promise<JsonRpcMsg> => {
    let matched: JsonRpcMsg | undefined;
    await postHttpMcp(
      rec,
      req,
      state,
      (msg) => {
        if (isRecord(msg) && msg.id === req.id) matched = msg as JsonRpcMsg;
      },
      ac.signal,
      () => matched !== undefined,
      file,
    );
    if (!matched) throw new Error(`no JSON-RPC response for ${req.method}`);
    return matched;
  };

  try {
    const init = await rpcCall(INIT_REQ);
    if (init.error !== undefined) throw new Error(formatRpcError(init.error));
    await postHttpMcp(rec, INITIALIZED_NOTIF, state, () => {}, ac.signal, undefined, file);
    const listed = await rpcCall(TOOLS_LIST_REQ);
    if (listed.error !== undefined) throw new Error(formatRpcError(listed.error));
    return await run(listed.result, async (name, args) => {
      const reply = await rpcCall({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } });
      if (reply.error || reply.result?.isError) throw new Error("tool call failed");
      return reply.result;
    });
  } catch (e) {
    throw ac.signal.aborted && ac.signal.reason instanceof Error ? ac.signal.reason : e;
  } finally {
    clearTimeout(timer);
  }
}

async function testHttpIntegration(rec: Extract<IntegrationRecord, { kind: "http" }>, timeoutMs: number, file: string): Promise<IntegrationTestResult> {
  try {
    return await withHttpTools(rec, timeoutMs, file, async tools => extractTools(tools));
  } catch (e) {
    return { ok: false, error: (e as Error)?.message ?? String(e) };
  }
}

export async function searchExa(args: Record<string, unknown>, file = integrationsFile()): Promise<string> {
  const rec = getIntegration("exa", file);
  if (!rec?.enabled || rec.kind !== "http") throw new Error("Exa not connected");
  return withHttpTools(rec, 20000, file, async (tools, call) => {
    const name = "web_search_advanced_exa";
    if (!tools?.tools?.some((t: any) => t?.name === name)) throw new Error("advanced search unavailable");
    const result = await call(name, args);
    return result?.content?.find((part: any) => part.type === "text")?.text ?? "";
  });
}

async function testStdioIntegration(rec: Extract<IntegrationRecord, { kind: "stdio" }>, timeoutMs: number): Promise<IntegrationTestResult> {
  let proc: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>;
  try {
    proc = Bun.spawn([rec.command, ...rec.args], {
      env: { ...process.env, ...(rec.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (e) {
    return { ok: false, error: (e as Error)?.message ?? String(e) };
  }

  const ac = new AbortController();
  let stderr = "";
  const stderrDone = (async () => {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    const onAbort = () => void reader.cancel().catch(() => {});
    ac.signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (value?.length && stderr.length < 2000) {
          stderr += decoder.decode(value, { stream: true });
        }
        if (done || ac.signal.aborted) break;
      }
      stderr = stderr.slice(0, 2000).trim();
    } catch {
      stderr = stderr.slice(0, 2000).trim();
    } finally {
      ac.signal.removeEventListener("abort", onAbort);
      try {
        reader.releaseLock();
      } catch {}
    }
  })();

  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const inbox: JsonRpcMsg[] = [];
  let streamEnded = false;
  let streamErr: string | undefined;
  let wake: (() => void) | undefined;
  const notify = () => {
    const w = wake;
    wake = undefined;
    w?.();
  };

  const stdoutDone = readJsonRpcStream(
    proc.stdout,
    (msg) => {
      const items = Array.isArray(msg) ? msg : [msg];
      for (const item of items) {
        if (isRecord(item)) inbox.push(item as JsonRpcMsg);
      }
      notify();
    },
    undefined,
    () => done,
    ac.signal,
  ).then(
    () => {
      streamEnded = true;
      notify();
    },
    (e) => {
      streamEnded = true;
      streamErr = (e as Error)?.message ?? String(e);
      notify();
    },
  );

  const waitForReply = async (id: number): Promise<JsonRpcMsg> => {
    for (;;) {
      const idx = inbox.findIndex((m) => m.id === id);
      if (idx >= 0) return inbox.splice(idx, 1)[0];
      if (streamEnded) {
        const code = await proc.exited.catch(() => -1);
        await stderrDone;
        throw new Error(streamErr || stderr || `process exited with code ${code} before answering`);
      }
      await new Promise<void>((r) => (wake = r));
    }
  };

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
  });

  const sendLine = (msg: object) => {
    proc.stdin.write(JSON.stringify(msg) + "\n");
    proc.stdin.flush();
  };

  try {
    return await Promise.race([
      (async (): Promise<IntegrationTestResult> => {
        sendLine(INIT_REQ);
        const init = await waitForReply(1);
        if (init.error !== undefined) return { ok: false, error: formatRpcError(init.error) };

        sendLine(INITIALIZED_NOTIF);
        sendLine(TOOLS_LIST_REQ);
        const listed = await waitForReply(2);
        if (listed.error !== undefined) return { ok: false, error: formatRpcError(listed.error) };
        return extractTools(listed.result);
      })().catch(async (error) => {
        // A failed command can close stdin before we read its diagnostic.
        if (error?.code !== "EPIPE") throw error;
        await stderrDone;
        return { ok: false as const, error: stderr || error.message };
      }),
      timeoutPromise,
    ]);
  } catch (e) {
    return { ok: false, error: (e as Error)?.message ?? String(e) };
  } finally {
    done = true;
    clearTimeout(timer);
    ac.abort();
    try {
      proc.stdin.end();
    } catch {}
    try {
      proc.kill("SIGTERM");
    } catch {}
    const exited = await Promise.race([proc.exited.then(() => true).catch(() => true), Bun.sleep(100).then(() => false)]);
    if (!exited) {
      try {
        proc.kill("SIGKILL");
      } catch {}
      await proc.exited.catch(() => {});
    }
    await Promise.race([Promise.allSettled([stdoutDone, stderrDone]), Bun.sleep(50)]);
  }
}

export async function testIntegration(id: string, file = integrationsFile(), timeoutMs = 15_000): Promise<IntegrationTestResult> {
  const rec = getIntegration(id, file);
  if (!rec) throw new HttpError(404, `no integration named ${id}`);
  if (rec.kind === "http") return await testHttpIntegration(rec, timeoutMs, file);
  return await testStdioIntegration(rec, timeoutMs);
}
