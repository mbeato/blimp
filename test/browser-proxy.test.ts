import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_PACKAGE, MCP_VERSION, mcpArgs, mcpServerArgs, resolveMcpCommand } from "../src/browser/mcp";
import {
  compactSnapshotIfNeeded,
  filterInteractiveSnapshot,
  HIDDEN_UPSTREAM_TOOLS,
  parseEvaluateResult,
  parsePagesList,
  pickDefaultPageId,
  readSleepingTabsForFolder,
  runBrowserProxy,
} from "../src/browser/proxy";

const tmp = mkdtempSync(join(tmpdir(), "blimp-browser-proxy-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// ---- Stage 1 unit tests ----

test("MCP constants, mcpServerArgs, and mcpArgs match chrome-devtools-mcp@1.16.0", () => {
  expect(MCP_VERSION).toBe("1.16.0");
  expect(MCP_PACKAGE).toBe("chrome-devtools-mcp@1.16.0");

  const args = mcpServerArgs(9222, "my session", "deadbeef");
  expect(args).toEqual([
    "--wsEndpoint",
    "ws://127.0.0.1:9222/s/my%20session?key=deadbeef",
    "--no-usage-statistics",
    "--no-performance-crux",
    "--no-category-performance",
    "--no-category-memory",
    "--no-devtools-comments",
    "--backgroundNewPages",
    "--experimentalVision",
    "--screenshotFormat",
    "jpeg",
    "--screenshotQuality",
    "75",
    "--screenshotMaxWidth",
    "1440",
    "--screenshotMaxHeight",
    "1080",
  ]);
  expect(mcpArgs(9222, "my session", "deadbeef")).toEqual(["-y", "chrome-devtools-mcp@1.16.0", ...args]);
});

test("resolveMcpCommand checks override, browserDir/mcp-bin, ~/.npm/_npx matching version, then npx fallback", () => {
  const root = join(tmp, "resolve");
  const home = join(root, "home");
  const bDir = join(root, "browser");
  const override = join(root, "custom-bin");
  mkdirSync(root, { recursive: true });
  writeFileSync(override, "#!/bin/sh\n");

  const makePkg = (base: string, version: string, withBin = true) => {
    const nm = join(base, "node_modules");
    mkdirSync(join(nm, "chrome-devtools-mcp"), { recursive: true });
    writeFileSync(join(nm, "chrome-devtools-mcp", "package.json"), JSON.stringify({ name: "chrome-devtools-mcp", version }));
    if (withBin) {
      mkdirSync(join(nm, ".bin"), { recursive: true });
      const bin = join(nm, ".bin", "chrome-devtools-mcp");
      writeFileSync(bin, "#!/bin/sh\n");
      return bin;
    }
    return "";
  };

  // Fallback when nothing exists
  expect(resolveMcpCommand(9000, "s1", "k1", { home, browserDir: bDir, binOverride: "" })[0]).toBe("npx");
  expect(resolveMcpCommand(9000, "s1", "k1", { home, browserDir: bDir, binOverride: "" }).slice(0, 3)).toEqual([
    "npx",
    "-y",
    MCP_PACKAGE,
  ]);

  // ~/.npm/_npx mismatch (1.11.0) is ignored; match (1.16.0) is picked
  makePkg(join(home, ".npm", "_npx", "aaa_old"), "1.11.0");
  expect(resolveMcpCommand(9000, "s1", "k1", { home, browserDir: bDir, binOverride: "" })[0]).toBe("npx");

  const npxMatch = makePkg(join(home, ".npm", "_npx", "bbb_new"), MCP_VERSION);
  expect(resolveMcpCommand(9000, "s1", "k1", { home, browserDir: bDir, binOverride: "" })[0]).toBe(npxMatch);

  // <browserDir>/mcp-bin takes precedence over ~/.npm/_npx
  const localMatch = makePkg(join(bDir, "mcp-bin"), MCP_VERSION);
  expect(resolveMcpCommand(9000, "s1", "k1", { home, browserDir: bDir, binOverride: "" })[0]).toBe(localMatch);

  // binOverride takes top precedence when present, ignored if missing
  expect(resolveMcpCommand(9000, "s1", "k1", { home, browserDir: bDir, binOverride: override })[0]).toBe(override);
  expect(resolveMcpCommand(9000, "s1", "k1", { home, browserDir: bDir, binOverride: join(root, "missing") })[0]).toBe(
    localMatch,
  );
});

// ---- Pure helper unit tests ----

test("parseEvaluateResult parses fenced JSON, JSON with backticks, raw JSON, and errors", () => {
  const fenced = {
    content: [
      {
        type: "text",
        text: 'Script ran on page and returned:\n```json\n{"url":"https://x.test","code":"a\\n```b"}\n```',
      },
    ],
  };
  expect(parseEvaluateResult(fenced)).toEqual({
    ok: true,
    value: { url: "https://x.test", code: "a\n```b" },
  });

  // Literal triple backticks inside mock text are safely skipped by lastIndexOf("\n```")
  const literalBackticks = {
    content: [
      {
        type: "text",
        text: 'Script ran on page and returned:\n```json\n{"ok":true,"note":"x\n```"}\n```',
      },
    ],
  };
  // Even though raw newline in mock text makes JSON.parse fail if unescaped, when escaped or when trailing text has ```:
  const validWithInnerFenceText = {
    content: [
      {
        type: "text",
        text: 'Script ran on page and returned:\n```json\n{"ok":true}\n```\n## Console errors',
      },
    ],
  };
  expect(parseEvaluateResult(validWithInnerFenceText)).toEqual({ ok: true, value: { ok: true } });
  expect(parseEvaluateResult(literalBackticks).ok).toBe(false);

  // Raw unfenced JSON
  expect(parseEvaluateResult({ content: [{ type: "text", text: '{"count":3}' }] })).toEqual({
    ok: true,
    value: { count: 3 },
  });

  // undefined fenced
  expect(
    parseEvaluateResult({ content: [{ type: "text", text: "Script ran on page and returned:\n```json\nundefined\n```" }] }),
  ).toEqual({ ok: true, value: undefined });

  // Error responses
  expect(parseEvaluateResult({ isError: true, content: [{ type: "text", text: "Error: No page found" }] })).toEqual({
    ok: false,
    error: "Error: No page found",
  });
  expect(parseEvaluateResult({ error: { message: "RPC failed" } })).toEqual({ ok: false, error: "RPC failed" });
});

test("parsePagesList and pickDefaultPageId handle selected, unselected, and empty lists", () => {
  const withSelected = [
    "## Pages",
    "1: Home (https://a.example/)",
    "2: Dashboard (https://b.example/) [selected]",
    "3: Docs (https://c.example/)",
    "## Sleeping tabs in this folder (inactive >1h; reopen with new_page)",
    "- Old (https://old.example/)",
  ].join("\n");
  expect(parsePagesList(withSelected)).toEqual([
    { id: 1, label: "Home (https://a.example/)", selected: false },
    { id: 2, label: "Dashboard (https://b.example/)", selected: true },
    { id: 3, label: "Docs (https://c.example/)", selected: false },
  ]);
  expect(pickDefaultPageId(withSelected)).toBe(2);

  const withoutSelected = "## Pages\n4: One (https://one.test)\n7: Two (https://two.test)";
  expect(pickDefaultPageId(withoutSelected)).toBe(7);
  expect(pickDefaultPageId("## Pages\n")).toBeUndefined();
});

test("filterInteractiveSnapshot preserves headers, uids, and interactive/heading/landmark roles while dropping noise", () => {
  const raw = [
    "## Latest page snapshot",
    "Note: selected element note",
    'uid=1_0 RootWebArea "Example" url="https://example.com/"',
    "  uid=1_1 generic",
    "    uid=1_2 none",
    "    uid=1_3 ignored",
    "    uid=1_4 presentation",
    '    uid=1_5 StaticText "Decorative wrapper text"',
    '    uid=1_6 "Implicit StaticText"',
    '  uid=1_7 navigation "Main nav"',
    '    uid=1_8 link "Docs" url="https://example.com/docs"',
    '  uid=1_9 main',
    '    uid=1_10 heading "Welcome" level="1"',
    '    uid=1_11 textbox "Email" value=""',
    '    uid=1_12 button "Sign in" focusable',
  ].join("\n");

  const filtered = filterInteractiveSnapshot(raw);
  expect(filtered).toContain("## Latest page snapshot");
  expect(filtered).toContain("Note: selected element note");
  expect(filtered).toContain('uid=1_0 RootWebArea "Example"');
  expect(filtered).toContain('uid=1_7 navigation "Main nav"');
  expect(filtered).toContain('uid=1_8 link "Docs"');
  expect(filtered).toContain("uid=1_9 main");
  expect(filtered).toContain('uid=1_10 heading "Welcome"');
  expect(filtered).toContain('uid=1_11 textbox "Email"');
  expect(filtered).toContain('uid=1_12 button "Sign in"');

  expect(filtered).not.toContain("uid=1_1 generic");
  expect(filtered).not.toContain("uid=1_2 none");
  expect(filtered).not.toContain("uid=1_3 ignored");
  expect(filtered).not.toContain("uid=1_4 presentation");
  expect(filtered).not.toContain("Decorative wrapper text");
  expect(filtered).not.toContain("Implicit StaticText");
});

test("compactSnapshotIfNeeded skips small snapshots and saves oversized snapshots with 0600 mode", () => {
  const snapDir = join(tmp, "snaps");
  const small = compactSnapshotIfNeeded("uid=1_0 RootWebArea\n  uid=1_1 button \"OK\"", { tempDir: snapDir });
  expect(small.compacted).toBe(false);
  expect(small.savedPath).toBeUndefined();

  const lines = ['## Latest page snapshot', 'uid=1_0 RootWebArea "Big"'];
  for (let i = 0; i < 600; i++) {
    lines.push(`  uid=1_${i + 1} generic`);
    lines.push(`    uid=1_${i + 1000} button "Action ${i} with extra padding label text"`);
  }
  const bigRaw = lines.join("\n");
  expect(bigRaw.length).toBeGreaterThan(24_000);

  const res = compactSnapshotIfNeeded(bigRaw, { tempDir: snapDir });
  expect(res.compacted).toBe(true);
  expect(res.savedPath).toBeDefined();
  expect(statSync(res.savedPath!).mode & 0o777).toBe(0o600);
  expect(readFileSync(res.savedPath!, "utf8")).toBe(bigRaw);
  expect(res.text.length).toBeLessThanOrEqual(16_000);
  expect(res.text).toContain(res.savedPath!);
  expect(res.text).toContain("Tip:");
  expect(res.text).not.toContain("generic");
});

test("readSleepingTabsForFolder filters asleep tabs for matching folder and handles invalid/missing files", () => {
  const tabsPath = join(tmp, "tabs.json");
  writeFileSync(
    tabsPath,
    JSON.stringify([
      { folder: "/proj/a", url: "https://a.test/1", title: "Sleep 1", asleep: true },
      { folder: "/proj/a", url: "https://a.test/2", title: "Awake 2" },
      { folder: "/proj/a", url: "https://a.test/3", title: "Not asleep", asleep: false },
      { folder: "/proj/b", url: "https://b.test/1", title: "Other folder", asleep: true },
    ]),
  );
  expect(readSleepingTabsForFolder(tabsPath, "/proj/a")).toEqual([{ title: "Sleep 1", url: "https://a.test/1" }]);
  expect(readSleepingTabsForFolder(tabsPath, "/proj/b")).toEqual([{ title: "Other folder", url: "https://b.test/1" }]);
  expect(readSleepingTabsForFolder(join(tmp, "missing.json"), "/proj/a")).toEqual([]);

  const badPath = join(tmp, "bad-tabs.json");
  writeFileSync(badPath, "{corrupt json");
  expect(readSleepingTabsForFolder(badPath, "/proj/a")).toEqual([]);
});

// ---- Mock-upstream MCP proxy integration tests ----

type MockHandler = (msg: any, ctx: { sendToClient: (m: any) => void }) => any | Promise<any>;

function createProxyHarness(
  onUpstreamRequest: MockHandler,
  opts?: { folder?: string; tabsFile?: string; tempDir?: string; shutdownDrainMs?: number },
) {
  let clientController!: ReadableStreamDefaultController<Uint8Array>;
  let upstreamOutController!: ReadableStreamDefaultController<Uint8Array>;
  const enc = new TextEncoder();

  const clientStdin = new ReadableStream<Uint8Array>({
    start(c) {
      clientController = c;
    },
  });
  const upstreamStdout = new ReadableStream<Uint8Array>({
    start(c) {
      upstreamOutController = c;
    },
  });

  const clientReceived: any[] = [];
  const clientWaiters: Array<() => void> = [];
  const upstreamNotifications: any[] = [];
  const upstreamRequests: any[] = [];
  let upstreamBuf = "";
  let upstreamClosed = false;

  const sendToClient = (m: any) => {
    if (upstreamClosed) return;
    upstreamOutController.enqueue(enc.encode(JSON.stringify(m) + "\n"));
  };

  const clientStdout = {
    write(chunk: string | Uint8Array) {
      const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        clientReceived.push(JSON.parse(line));
      }
      while (clientWaiters.length) clientWaiters.shift()!();
    },
  };

  const upstreamStdin = {
    write(chunk: string | Uint8Array) {
      upstreamBuf += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      for (let nl; (nl = upstreamBuf.indexOf("\n")) >= 0; ) {
        const line = upstreamBuf.slice(0, nl).trim();
        upstreamBuf = upstreamBuf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method !== undefined && msg.id === undefined) {
          upstreamNotifications.push(msg);
          continue;
        }
        if (msg.method !== undefined && msg.id !== undefined) {
          upstreamRequests.push(msg);
          Promise.resolve(onUpstreamRequest(msg, { sendToClient })).then((reply) => {
            if (reply !== undefined) sendToClient({ jsonrpc: "2.0", id: msg.id, ...reply });
          });
        } else {
          upstreamNotifications.push(msg);
        }
      }
    },
    end() {
      if (!upstreamClosed) {
        upstreamClosed = true;
        try {
          upstreamOutController.close();
        } catch {}
      }
    },
  };

  const proxyPromise = runBrowserProxy({
    clientStdin,
    clientStdout,
    upstreamStdin,
    upstreamStdout,
    folder: opts?.folder,
    tabsFile: opts?.tabsFile,
    tempDir: opts?.tempDir ?? join(tmp, "proxy-snaps"),
    shutdownDrainMs: opts?.shutdownDrainMs ?? 1500,
  });

  let seq = 100;
  const sendRaw = (raw: string) => clientController.enqueue(enc.encode(raw));
  const sendClient = (msg: any) => sendRaw(JSON.stringify(msg) + "\n");
  const waitForReply = async (id: string | number): Promise<any> => {
    for (;;) {
      const idx = clientReceived.findIndex((m) => !Array.isArray(m) && m.id === id);
      if (idx >= 0) return clientReceived.splice(idx, 1)[0];
      await new Promise<void>((r) => clientWaiters.push(r));
    }
  };
  const waitForBatch = async (): Promise<any[]> => {
    for (;;) {
      const idx = clientReceived.findIndex((m) => Array.isArray(m));
      if (idx >= 0) return clientReceived.splice(idx, 1)[0];
      await new Promise<void>((r) => clientWaiters.push(r));
    }
  };
  const rpc = async (method: string, params: any = {}, customId?: string | number) => {
    const id = customId ?? ++seq;
    sendClient({ jsonrpc: "2.0", id, method, params });
    return await waitForReply(id);
  };
  const closeClient = async () => {
    clientController.close();
    await proxyPromise;
  };

  return {
    sendRaw,
    sendClient,
    sendToClient,
    waitForReply,
    waitForBatch,
    rpc,
    closeClient,
    clientReceived,
    upstreamNotifications,
    upstreamRequests,
    proxyPromise,
  };
}

function fencedJson(val: unknown) {
  return { content: [{ type: "text", text: `Script ran on page and returned:\n\`\`\`json\n${JSON.stringify(val)}\n\`\`\`` }] };
}

test("proxy curates tools/list and handles read_page, scroll_page, and act_on_element", async () => {
  const calls: Array<{ name: string; args: any }> = [];
  let clickAtEnabled = true;

  const h = createProxyHarness((msg) => {
    if (msg.method === "tools/list") {
      return {
        result: {
          tools: [
            { name: "list_pages", inputSchema: { type: "object", properties: {} } },
            { name: "take_snapshot", inputSchema: { type: "object", properties: { verbose: { type: "boolean" } } } },
            { name: "lighthouse_audit", inputSchema: { type: "object", properties: {} } },
            { name: "screencast_start", inputSchema: { type: "object", properties: {} } },
            { name: "screencast_stop", inputSchema: { type: "object", properties: {} } },
            { name: "set_logpoints", inputSchema: { type: "object", properties: {} } },
          ],
        },
      };
    }
    if (msg.method === "tools/call") {
      const { name, arguments: args } = msg.params;
      calls.push({ name, args });
      if (name === "list_pages") {
        return {
          result: { content: [{ type: "text", text: "## Pages\n1: Home (https://app.test/)\n2: Form (https://app.test/form) [selected]" }] },
        };
      }
      if (name === "click_at") {
        if (!clickAtEnabled) return { result: { isError: true, content: [{ type: "text", text: "click_at disabled" }] } };
        return { result: { content: [{ type: "text", text: `Clicked at (${args.x}, ${args.y})` }] } };
      }
      if (name === "evaluate_script") {
        const fn: string = args.function;
        if (fn === "() => ({ url: location.href, title: document.title })") {
          return { result: fencedJson({ url: "https://app.test/after", title: "After Click" }) };
        }
        if (fn.includes("SKIP_TAGS") && fn.includes("forms.push")) {
          return {
            result: fencedJson({
              ok: true,
              url: "https://app.test/form",
              title: "Login Form",
              viewport: { w: 1280, h: 720 },
              scroll: { y: 0, maxY: 800, pct: 0 },
              text: "Sign in to your account",
              forms: [
                { tag: "input", type: "email", name: "email", label: "Email", value: "user@test.com", disabled: false, required: true },
                { tag: "input", type: "password", name: "pw", label: "Password", value: "[redacted]", disabled: false, required: true },
              ],
              interactive: [{ tag: "button", role: "button", label: "Submit" }],
              interactiveTotal: 1,
            }),
          };
        }
        if (fn.includes("requestAnimationFrame")) {
          return {
            result: fencedJson({
              ok: true,
              title: "Login Form",
              url: "https://app.test/form",
              y: 576,
              maxY: 800,
              pct: 72,
              atTop: false,
              atBottom: false,
            }),
          };
        }
        if (fn.includes("needClickAt")) {
          if (fn.includes('"text":"Missing"')) {
            return {
              result: fencedJson({
                ok: false,
                count: 0,
                sampleInteractive: [{ role: "button", tag: "button", label: "Submit" }],
                url: "https://app.test/form",
                title: "Login Form",
              }),
            };
          }
          if (fn.includes('"action":"click"')) {
            if (fn.includes('"forceDomClick":true')) {
              return {
                result: fencedJson({
                  ok: true,
                  action: "click",
                  needClickAt: false,
                  domClicked: true,
                  count: 2,
                  desc: 'button "Submit"',
                  url: "https://app.test/form",
                  title: "Login Form",
                }),
              };
            }
            return {
              result: fencedJson({
                ok: true,
                action: "click",
                needClickAt: true,
                x: 120.4,
                y: 240.6,
                count: 2,
                desc: 'button "Submit"',
                url: "https://app.test/form",
                title: "Login Form",
              }),
            };
          }
          if (fn.includes('"action":"fill"')) {
            return {
              result: fencedJson({
                ok: true,
                action: "fill",
                count: 1,
                desc: 'textbox "Password"',
                url: "https://app.test/form",
                title: "Login Form",
              }),
            };
          }
          if (fn.includes('"action":"check"')) {
            return {
              result: fencedJson({
                ok: true,
                action: "check",
                checked: true,
                count: 1,
                desc: 'checkbox "Remember me"',
                url: "https://app.test/form",
                title: "Login Form",
              }),
            };
          }
        }
      }
      if (name === "lighthouse_audit") {
        return { result: { content: [{ type: "text", text: "explicit hidden call ok" }] } };
      }
    }
    return { result: {} };
  });

  // 1. tools/list curation
  const listed = await h.rpc("tools/list", {});
  const names = listed.result.tools.map((t: any) => t.name);
  for (const hidden of HIDDEN_UPSTREAM_TOOLS) expect(names).not.toContain(hidden);
  expect(names).toContain("read_page");
  expect(names).toContain("scroll_page");
  expect(names).toContain("act_on_element");
  const snapTool = listed.result.tools.find((t: any) => t.name === "take_snapshot");
  expect(snapTool.inputSchema.properties.interactiveOnly.type).toBe("boolean");

  // Hidden tool still forwards if explicitly invoked
  const explicitHidden = await h.rpc("tools/call", { name: "lighthouse_audit", arguments: { pageId: 2 } });
  expect(explicitHidden.result.content[0].text).toBe("explicit hidden call ok");

  // 2. read_page auto-picks pageId=2 and redacts password
  const readRes = await h.rpc("tools/call", { name: "read_page", arguments: {} });
  expect(readRes.result.isError).toBeUndefined();
  const readText = readRes.result.content[0].text;
  expect(readText).toContain("URL: https://app.test/form");
  expect(readText).toContain("Title: Login Form");
  expect(readText).toContain("[redacted]");
  expect(readText).toContain("Sign in to your account");
  expect(calls.find((c) => c.name === "evaluate_script")?.args.pageId).toBe(2);

  // 3. scroll_page
  const scrollRes = await h.rpc("tools/call", { name: "scroll_page", arguments: { direction: "down", amount: 0.8 } });
  expect(scrollRes.result.content[0].text).toBe(
    "Scrolled on Login Form (https://app.test/form) — scrollY=576/800 (72%), atTop=false, atBottom=false",
  );

  // 4. act_on_element: click -> click_at(120, 241) + multi-match note + updated [page: ...]
  const clickRes = await h.rpc("tools/call", { name: "act_on_element", arguments: { action: "click", text: "Submit" } });
  expect(clickRes.result.isError).toBeUndefined();
  expect(calls.find((c) => c.name === "click_at")?.args).toEqual({ pageId: 2, x: 120, y: 241 });
  expect(clickRes.result.content[0].text).toContain("matched 2 elements; acted on #0");
  expect(clickRes.result.content[0].text).toContain("[page: After Click | https://app.test/after]");

  // 5. act_on_element: click fallback to DOM click when click_at fails
  clickAtEnabled = false;
  const fallbackClick = await h.rpc("tools/call", {
    name: "act_on_element",
    arguments: { action: "click", text: "Submit", index: 0, pageId: 2 },
  });
  expect(fallbackClick.result.isError).toBeUndefined();
  expect(fallbackClick.result.content[0].text).toContain("DOM fallback");
  expect(fallbackClick.result.content[0].text).not.toContain("matched 2 elements");

  // 6. act_on_element: fill never echoes value
  const fillRes = await h.rpc("tools/call", {
    name: "act_on_element",
    arguments: { action: "fill", selector: "input[type=password]", value: "TopSecretValue999", pageId: 2 },
  });
  expect(fillRes.result.isError).toBeUndefined();
  expect(fillRes.result.content[0].text).not.toContain("TopSecretValue999");
  expect(fillRes.result.content[0].text).toContain("[page: Login Form | https://app.test/form]");

  // 7. act_on_element: check, 0-match diagnostic, and validation errors
  const checkRes = await h.rpc("tools/call", {
    name: "act_on_element",
    arguments: { action: "check", text: "Remember me", pageId: 2 },
  });
  expect(checkRes.result.content[0].text).toContain("checked=true");

  const zeroRes = await h.rpc("tools/call", {
    name: "act_on_element",
    arguments: { action: "click", text: "Missing", pageId: 2 },
  });
  expect(zeroRes.result.isError).toBe(true);
  expect(zeroRes.result.content[0].text).toContain("Visible interactive elements on page");
  expect(zeroRes.result.content[0].text).toContain('[button] "Submit"');

  const invalid1 = await h.rpc("tools/call", { name: "act_on_element", arguments: { action: "click" } });
  expect(invalid1.result.isError).toBe(true);
  const invalid2 = await h.rpc("tools/call", { name: "act_on_element", arguments: { action: "fill", selector: "#x" } });
  expect(invalid2.result.isError).toBe(true);

  await h.closeClient();
});

test("proxy auto-heals navigate_page, attaches list_pages on stale errors, and enriches list_pages with sleeping tabs", async () => {
  const tabsFile = join(tmp, "proxy-tabs.json");
  const folder = "/work/my-app";
  writeFileSync(
    tabsFile,
    JSON.stringify([
      { folder, url: "https://sleep.test/1", title: "Slept One", asleep: true },
      { folder: "/work/other", url: "https://other.test/", title: "Other", asleep: true },
    ]),
  );

  let hasOpenPage = false;
  let listCalls = 0;

  const h = createProxyHarness(
    (msg) => {
      if (msg.method === "tools/call") {
        const { name, arguments: args } = msg.params;
        if (name === "navigate_page") {
          return { result: { isError: true, content: [{ type: "text", text: "Error: No page found" }] } };
        }
        if (name === "new_page") {
          hasOpenPage = true;
          return { result: { content: [{ type: "text", text: `## Pages\n1: Loaded (${args.url}) [selected]` }] } };
        }
        if (name === "click") {
          return { result: { isError: true, content: [{ type: "text", text: "Note: browser was restarted; Page ids have changed." }] } };
        }
        if (name === "list_pages") {
          listCalls++;
          return {
            result: {
              content: [{ type: "text", text: hasOpenPage ? "## Pages\n5: Live (https://live.test/) [selected]" : "## Pages\n" }],
            },
          };
        }
      }
      return { result: {} };
    },
    { folder, tabsFile },
  );

  // navigate_page auto-heals No page found -> new_page (without duplicating list_pages!)
  const navRes = await h.rpc("tools/call", {
    name: "navigate_page",
    arguments: { pageId: 1, url: "https://first.test/", timeout: 5000 },
  });
  expect(navRes.result.isError).toBeUndefined();
  expect(navRes.result.content[0].text).toContain("https://first.test/");
  expect(navRes.result.content[0].text).toContain("Note: no tab was open yet, so opened a new page instead.");
  expect(listCalls).toBe(0);

  // Stale pageId / browser restarted error auto-attaches live list_pages (+ sleeping tabs!)
  const staleRes = await h.rpc("tools/call", { name: "click", arguments: { pageId: 1, uid: "1_1" } });
  expect(staleRes.result.isError).toBe(true);
  expect(staleRes.result.content[0].text).toContain("Page ids have changed");
  expect(staleRes.result.content[0].text).toContain("5: Live (https://live.test/) [selected]");
  expect(staleRes.result.content[0].text).toContain("## Sleeping tabs in this folder");
  expect(staleRes.result.content[0].text).toContain("Slept One (https://sleep.test/1)");
  expect(staleRes.result.content[0].text).not.toContain("https://other.test/");
  expect(listCalls).toBe(1);

  // Explicit list_pages includes sleeping tabs for this folder only
  const listRes = await h.rpc("tools/call", { name: "list_pages", arguments: {} });
  expect(listRes.result.content[0].text).toContain("## Sleeping tabs in this folder");
  expect(listRes.result.content[0].text).toContain("Slept One (https://sleep.test/1)");

  await h.closeClient();
});

test("proxy handles take_snapshot interactiveOnly/filePath/cap, wait_for cap, and post-action click footers", async () => {
  const snapDir = join(tmp, "proxy-snap-test");
  mkdirSync(snapDir, { recursive: true });
  const forwardedSnapArgs: any[] = [];
  let evalMode: "ok" | "fail" | "slow" = "ok";

  const bigLines = ['## Latest page snapshot', 'uid=1_0 RootWebArea "Big"'];
  for (let i = 0; i < 650; i++) {
    bigLines.push(`  uid=1_${i + 1} generic`);
    bigLines.push(`    uid=1_${i + 2000} button "Btn ${i} padded description text"`);
  }
  const bigSnap = bigLines.join("\n");

  const h = createProxyHarness(
    async (msg) => {
      if (msg.method !== "tools/call") return { result: {} };
      const { name, arguments: args } = msg.params;
      if (name === "take_snapshot") {
        forwardedSnapArgs.push(args);
        if (args.filePath) {
          return { result: { content: [{ type: "text", text: `Saved snapshot to ${args.filePath}.` }] } };
        }
        return { result: { content: [{ type: "text", text: bigSnap }] } };
      }
      if (name === "wait_for") {
        return { result: { content: [{ type: "text", text: `Element matching ["Done"] found.\n${bigSnap}` }] } };
      }
      if (name === "click") {
        if (args.uid === "nav") {
          return { result: { content: [{ type: "text", text: "Page navigated to https://nav.test/next." }] } };
        }
        return { result: { content: [{ type: "text", text: "Successfully clicked on the element" }] } };
      }
      if (name === "evaluate_script") {
        if (evalMode === "fail") return { result: { isError: true, content: [{ type: "text", text: "Execution context was destroyed" }] } };
        if (evalMode === "slow") {
          await Bun.sleep(700);
          return { result: fencedJson({ url: "https://too-late.test/", title: "Late" }) };
        }
        return { result: fencedJson({ url: "https://page.test/done", title: "Done Page" }) };
      }
      return { result: {} };
    },
    { tempDir: snapDir },
  );

  // take_snapshot strips interactiveOnly before forwarding and compacts >24KB inline snapshot
  const snap1 = await h.rpc("tools/call", {
    name: "take_snapshot",
    arguments: { pageId: 1, interactiveOnly: true, verbose: false },
  });
  expect(forwardedSnapArgs[0]).toEqual({ pageId: 1, verbose: false });
  expect("interactiveOnly" in forwardedSnapArgs[0]).toBe(false);
  expect(snap1.result.content[0].text).toContain("[Snapshot compacted from");
  expect(snap1.result.content[0].text.length).toBeLessThanOrEqual(16_000);

  // take_snapshot with filePath does not cap
  const snapFile = await h.rpc("tools/call", {
    name: "take_snapshot",
    arguments: { pageId: 1, filePath: "/tmp/out.txt" },
  });
  expect(snapFile.result.content[0].text).toBe("Saved snapshot to /tmp/out.txt.");

  // wait_for compacts >24KB inline snapshot too
  const waitRes = await h.rpc("tools/call", { name: "wait_for", arguments: { pageId: 1, text: ["Done"] } });
  expect(waitRes.result.content[0].text).toContain('Element matching ["Done"] found.');
  expect(waitRes.result.content[0].text).toContain("[Snapshot compacted from");

  // Upstream click appends [page: title | url] when fast eval succeeds
  evalMode = "ok";
  const clickOk = await h.rpc("tools/call", { name: "click", arguments: { pageId: 1, uid: "1_1" } });
  expect(clickOk.result.content[0].text).toContain("[page: Done Page | https://page.test/done]");

  // Upstream click skips eval if response already contains URL
  evalMode = "fail";
  const clickNav = await h.rpc("tools/call", { name: "click", arguments: { pageId: 1, uid: "nav" } });
  expect(clickNav.result.content[0].text).toBe("Page navigated to https://nav.test/next.");

  // Upstream click silently skips footer when eval errors
  evalMode = "fail";
  const clickFailEval = await h.rpc("tools/call", { name: "click", arguments: { pageId: 1, uid: "1_1" } });
  expect(clickFailEval.result.isError).toBeUndefined();
  expect(clickFailEval.result.content[0].text).toBe("Successfully clicked on the element");

  // Upstream click silently skips footer when eval exceeds 500ms cap
  evalMode = "slow";
  const clickSlowEval = await h.rpc("tools/call", { name: "click", arguments: { pageId: 1, uid: "1_1" } });
  expect(clickSlowEval.result.isError).toBeUndefined();
  expect(clickSlowEval.result.content[0].text).toBe("Successfully clicked on the element");

  await h.closeClient();
});

test("proxy handles notifications, Content-Length framing, batches, internal ID non-collision, and EOF drain", async () => {
  const h = createProxyHarness(async (msg) => {
    if (msg.method === "initialize") return { result: { protocolVersion: "2025-06-18", capabilities: {} } };
    if (msg.method === "tools/list") return { result: { tools: [{ name: "list_pages", inputSchema: {} }] } };
    if (msg.method === "tools/call" && msg.params.name === "list_pages") {
      await Bun.sleep(20);
      return { result: { content: [{ type: "text", text: "## Pages\n9: Page9 (https://p9.test/) [selected]" }] } };
    }
    if (msg.method === "ping") return { result: { pong: true } };
    return { result: {} };
  });

  // Content-Length framed initialize
  const initMsg = JSON.stringify({ jsonrpc: "2.0", id: "__blimp_proxy_client_collision_1", method: "initialize", params: {} });
  h.sendRaw(`Content-Length: ${Buffer.byteLength(initMsg)}\r\n\r\n${initMsg}`);
  const initReply = await h.waitForReply("__blimp_proxy_client_collision_1");
  expect(initReply.result.protocolVersion).toBe("2025-06-18");

  // Client notifications pass through to upstream
  h.sendClient({ jsonrpc: "2.0", method: "notifications/initialized" });
  await Bun.sleep(10);
  expect(h.upstreamNotifications.some((n) => n.method === "notifications/initialized")).toBe(true);

  // Upstream notifications pass through to client
  h.sendToClient({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  await Bun.sleep(10);
  expect(h.clientReceived.some((m) => m.method === "notifications/tools/list_changed")).toBe(true);

  // Batch array request works cleanly
  h.sendClient([
    { jsonrpc: "2.0", id: "b1", method: "ping", params: {} },
    { jsonrpc: "2.0", id: "b2", method: "tools/list", params: {} },
  ]);
  const batchReply = await h.waitForBatch();
  expect(batchReply).toHaveLength(2);
  expect(batchReply[0]).toEqual({ jsonrpc: "2.0", id: "b1", result: { pong: true } });
  expect(batchReply[1].id).toBe("b2");
  expect(batchReply[1].result.tools.some((t: any) => t.name === "read_page")).toBe(true);

  // Client stdin EOF drains in-flight request before returning
  h.sendClient({ jsonrpc: "2.0", id: "drain-1", method: "tools/call", params: { name: "list_pages", arguments: {} } });
  await h.closeClient();
  expect(h.clientReceived.some((m) => m.id === "drain-1" && m.result?.content?.[0]?.text?.includes("Page9"))).toBe(true);
});

test("proxy passes server-to-client requests (roots/list) and client responses through cleanly", async () => {
  const h = createProxyHarness(async (msg, { sendToClient }) => {
    if (msg.method === "initialize") {
      setTimeout(() => {
        sendToClient({ jsonrpc: "2.0", id: 777, method: "roots/list", params: {} });
      }, 5);
      return { result: { protocolVersion: "2025-06-18", capabilities: {} } };
    }
    return { result: {} };
  });

  const init = await h.rpc("initialize", {});
  expect(init.result.protocolVersion).toBe("2025-06-18");
  for (let i = 0; i < 40; i++) {
    if (h.clientReceived.some((m) => m.id === 777 && m.method === "roots/list")) break;
    await Bun.sleep(5);
  }
  const serverReq = h.clientReceived.find((m) => m.id === 777 && m.method === "roots/list");
  expect(serverReq).toBeDefined();

  h.sendClient({ jsonrpc: "2.0", id: 777, result: { roots: [{ uri: "file:///tmp" }] } });
  await Bun.sleep(10);
  expect(h.upstreamNotifications.some((m) => m.id === 777 && m.result?.roots?.[0]?.uri === "file:///tmp")).toBe(true);
  await h.closeClient();
});
