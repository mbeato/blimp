import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IntegrationTestResult } from "../src/integrations/bridge";
import { type IntegrationCliOptions, runIntegration, runIntegrations } from "../src/integrations/cli";
import { getIntegration, listIntegrations, saveIntegration } from "../src/integrations/store";
import { antigravityPluginDir } from "../src/integrations/sync";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "blimp-integ-cli-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let seq = 0;
function freshDir(): { dir: string; file: string; home: string } {
  const dir = join(root, `c${++seq}`);
  const home = join(dir, "home");
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { dir, file: join(dir, "integrations.json"), home };
}

type Capture = {
  code: number;
  out: string;
  err: string;
  syncCalls: Array<{ browser?: boolean; home?: string; file?: string } | undefined>;
  stdinCalls: number;
};

async function invoke(
  fn: (opts: IntegrationCliOptions) => number | Promise<number>,
  base: {
    file?: string;
    home?: string;
    stdin?: string;
    testResult?: IntegrationTestResult | Error;
  } = {},
): Promise<Capture> {
  const out: string[] = [];
  const err: string[] = [];
  const syncCalls: Array<{ browser?: boolean; home?: string; file?: string } | undefined> = [];
  let stdinCalls = 0;
  const code = await fn({
    file: base.file,
    home: base.home,
    readStdin: async () => {
      stdinCalls++;
      return base.stdin ?? "";
    },
    test: async () => {
      if (base.testResult instanceof Error) throw base.testResult;
      return base.testResult ?? { ok: true, tools: 0, names: [] };
    },
    sync: (o) => {
      syncCalls.push(o);
    },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  });
  return { code, out: out.join("\n"), err: err.join("\n"), syncCalls, stdinCalls };
}

describe("blimpd integrations & integration list", () => {
  test("empty, populated HTTP + stdio, --json, secret redaction, and unexpected args", async () => {
    const { file, home } = freshDir();

    const empty = await invoke((o) => runIntegrations([], o), { file, home });
    expect(empty.code).toBe(0);
    expect(empty.out).toBe("no integrations configured");
    expect(empty.err).toBe("");

    const emptyList = await invoke((o) => runIntegration(["list"], o), { file, home });
    expect(emptyList).toMatchObject({ code: 0, out: "no integrations configured", err: "" });

    const emptyJson = await invoke((o) => runIntegrations(["--json"], o), { file, home });
    expect(emptyJson.code).toBe(0);
    expect(JSON.parse(emptyJson.out)).toEqual({ integrations: [] });

    saveIntegration(
      "linear",
      {
        kind: "http",
        url: "https://mcp.linear.app/mcp",
        bearerToken: "secret-bearer-token",
        headers: { "X-Team": "secret-team-val", "X-Org": "secret-org-val" },
      },
      file,
    );
    saveIntegration(
      "local-fs",
      {
        kind: "stdio",
        enabled: false,
        command: "npx",
        args: ["-y", "--readonly", "/tmp/work dir"],
        env: { API_KEY: "secret-env-val", MODE: "secret-mode-val" },
      },
      file,
    );

    const listed = await invoke((o) => runIntegrations([], o), { file, home });
    expect(listed.code).toBe(0);
    expect(listed.err).toBe("");
    const lines = listed.out.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("linear");
    expect(lines[0]).toContain("http");
    expect(lines[0]).toContain("enabled");
    expect(lines[0]).toContain("https://mcp.linear.app/mcp");
    expect(lines[0]).toContain("bearer");
    expect(lines[0]).toContain("headers: X-Org, X-Team");
    expect(lines[1]).toContain("local-fs");
    expect(lines[1]).toContain("stdio");
    expect(lines[1]).toContain("disabled");
    expect(lines[1]).toContain('npx -y --readonly "/tmp/work dir"');
    expect(lines[1]).toContain("env: API_KEY, MODE");

    for (const secret of ["secret-bearer-token", "secret-team-val", "secret-org-val", "secret-env-val", "secret-mode-val"]) {
      expect(listed.out).not.toContain(secret);
      expect(listed.err).not.toContain(secret);
    }

    const listJson = await invoke((o) => runIntegration(["list", "--json"], o), { file, home });
    expect(listJson.code).toBe(0);
    const parsed = JSON.parse(listJson.out);
    expect(parsed.integrations).toHaveLength(2);
    expect(parsed.integrations[0]).toMatchObject({
      id: "linear",
      kind: "http",
      enabled: true,
      hasBearerToken: true,
      headerNames: ["X-Org", "X-Team"],
    });
    expect(parsed.integrations[1]).toMatchObject({
      id: "local-fs",
      kind: "stdio",
      enabled: false,
      command: "npx",
      args: ["-y", "--readonly", "/tmp/work dir"],
      envNames: ["API_KEY", "MODE"],
    });
    for (const secret of ["secret-bearer-token", "secret-team-val", "secret-org-val", "secret-env-val", "secret-mode-val"]) {
      expect(listJson.out).not.toContain(secret);
      expect(listJson.err).not.toContain(secret);
    }

    const bad1 = await invoke((o) => runIntegrations(["extra"], o), { file, home });
    expect(bad1.code).toBe(1);
    expect(bad1.err).not.toBe("");

    const bad2 = await invoke((o) => runIntegration(["list", "--bad"], o), { file, home });
    expect(bad2.code).toBe(1);
    expect(bad2.err).not.toBe("");
  });
});

describe("blimpd integration set HTTP", () => {
  test("creates, updates with = flags, stdin, removals, bearer clear, and partial updates", async () => {
    const { file, home } = freshDir();

    // Create with --url, --header (with = and leading -), --bearer, --disabled
    const r1 = await invoke(
      (o) =>
        runIntegration(
          [
            "set",
            "acme",
            "--url",
            "https://mcp.acme.test/v1",
            "--header",
            "Authorization=Basic abc==",
            "--header",
            "X-Neg=-value",
            "--bearer",
            "-tok-with-dash",
            "--disabled",
          ],
          o,
        ),
      { file, home },
    );
    expect(r1.code).toBe(0);
    expect(r1.syncCalls).toEqual([{ file, home }]);
    expect(r1.out).toContain("saved acme (http, disabled) https://mcp.acme.test/v1");
    expect(r1.out).toContain("synced harness configs");
    expect(r1.out).not.toContain("-tok-with-dash");
    expect(r1.out).not.toContain("Basic abc==");
    expect(r1.out).not.toContain("-value");
    expect(getIntegration("acme", file)).toMatchObject({
      kind: "http",
      enabled: false,
      url: "https://mcp.acme.test/v1",
      bearerToken: "-tok-with-dash",
      headers: { Authorization: "Basic abc==", "X-Neg": "-value" },
    });

    // Partial update: rotate header via --header-stdin and --enabled without repeating --url, preserving bearer & untouched headers
    const r2 = await invoke(
      (o) => runIntegration(["set", "acme", "--header-stdin=X-Api-Key", "--remove-header=X-Neg", "--enabled", "--json"], o),
      { file, home, stdin: "super-key-from-stdin\r\n" },
    );
    expect(r2.code).toBe(0);
    expect(r2.stdinCalls).toBe(1);
    expect(r2.syncCalls).toEqual([{ file, home }]);
    const view2 = JSON.parse(r2.out);
    expect(view2).toMatchObject({
      id: "acme",
      kind: "http",
      enabled: true,
      url: "https://mcp.acme.test/v1",
      hasBearerToken: true,
      headerNames: ["Authorization", "X-Api-Key"],
    });
    expect(r2.out).not.toContain("super-key-from-stdin");
    expect(getIntegration("acme", file)).toMatchObject({
      enabled: true,
      bearerToken: "-tok-with-dash",
      headers: { Authorization: "Basic abc==", "X-Api-Key": "super-key-from-stdin" },
    });

    // Rotate bearer via --bearer-stdin, then update --url= and --clear-bearer
    const r3 = await invoke((o) => runIntegration(["set", "acme", "--bearer-stdin"], o), {
      file,
      home,
      stdin: "new-bearer-tok\n",
    });
    expect(r3.code).toBe(0);
    expect(r3.out).not.toContain("new-bearer-tok");
    expect(getIntegration("acme", file)).toMatchObject({ bearerToken: "new-bearer-tok" });

    const r4 = await invoke(
      (o) =>
        runIntegration(
          ["set", "acme", "--url=https://mcp.acme.test/v2", "--clear-bearer", "--remove-header", "Authorization", "--header=X-Extra=ok"],
          o,
        ),
      { file, home },
    );
    expect(r4.code).toBe(0);
    const rec4 = getIntegration("acme", file);
    expect(rec4).toMatchObject({
      kind: "http",
      enabled: true,
      url: "https://mcp.acme.test/v2",
      headers: { "X-Api-Key": "super-key-from-stdin", "X-Extra": "ok" },
    });
    expect(rec4?.kind === "http" ? rec4.bearerToken : undefined).toBeUndefined();

    // Disable only via set <id> --disabled
    const r5 = await invoke((o) => runIntegration(["set", "acme", "--disabled"], o), { file, home });
    expect(r5.code).toBe(0);
    expect(getIntegration("acme", file)).toMatchObject({
      enabled: false,
      url: "https://mcp.acme.test/v2",
      headers: { "X-Api-Key": "super-key-from-stdin", "X-Extra": "ok" },
    });
  });
});

describe("blimpd integration set stdio", () => {
  test("creates with dash args, preserves command/args on partial env updates, replaces args, and clears args", async () => {
    const { file, home } = freshDir();

    const r1 = await invoke(
      (o) =>
        runIntegration(
          [
            "set",
            "fs",
            "--command",
            "npx",
            "--arg",
            "-y",
            "--arg",
            "--readonly",
            "--arg=-v",
            "--env",
            "API_KEY=k=1",
            "--env=NEG=-x",
          ],
          o,
        ),
      { file, home },
    );
    expect(r1.code).toBe(0);
    expect(r1.syncCalls).toEqual([{ file, home }]);
    expect(r1.out).toContain("npx -y --readonly -v");
    expect(r1.out).not.toContain("k=1");
    expect(r1.out).not.toContain("-x");
    expect(getIntegration("fs", file)).toMatchObject({
      kind: "stdio",
      enabled: true,
      command: "npx",
      args: ["-y", "--readonly", "-v"],
      env: { API_KEY: "k=1", NEG: "-x" },
    });

    // Partial update via --env-stdin + --remove-env preserves command + args
    const r2 = await invoke((o) => runIntegration(["set", "fs", "--env-stdin", "TOKEN", "--remove-env=NEG"], o), {
      file,
      home,
      stdin: "tok-val\n",
    });
    expect(r2.code).toBe(0);
    expect(r2.stdinCalls).toBe(1);
    expect(r2.out).not.toContain("tok-val");
    expect(getIntegration("fs", file)).toMatchObject({
      command: "npx",
      args: ["-y", "--readonly", "-v"],
      env: { API_KEY: "k=1", TOKEN: "tok-val" },
    });

    // Replace args without repeating --command
    const r3 = await invoke((o) => runIntegration(["set", "fs", "--arg", "--port", "--arg", "0"], o), { file, home });
    expect(r3.code).toBe(0);
    expect(getIntegration("fs", file)).toMatchObject({
      command: "npx",
      args: ["--port", "0"],
      env: { API_KEY: "k=1", TOKEN: "tok-val" },
    });

    // Clear args without repeating --command
    const r4 = await invoke((o) => runIntegration(["set", "fs", "--clear-args"], o), { file, home });
    expect(r4.code).toBe(0);
    expect(getIntegration("fs", file)).toMatchObject({ command: "npx", args: [] });

    // Repeating --command without --arg resets args to []
    await invoke((o) => runIntegration(["set", "fs", "--arg", "keep-before"], o), { file, home });
    const r5 = await invoke((o) => runIntegration(["set", "fs", "--command=node"], o), { file, home });
    expect(r5.code).toBe(0);
    expect(getIntegration("fs", file)).toMatchObject({ command: "node", args: [] });
  });
});

describe("blimpd integration set validation errors", () => {
  test("rejects all invalid invocations without reading stdin or calling sync", async () => {
    const { file, home } = freshDir();
    saveIntegration("existing-http", { kind: "http", url: "https://mcp.example.com" }, file);
    saveIntegration("existing-stdio", { kind: "stdio", command: "node", args: ["srv.js"] }, file);

    const cases: string[][] = [
      // invalid / reserved / missing id
      ["set"],
      ["set", ""],
      ["set", "--url", "https://x.test"],
      ["set", "-bad", "--url", "https://x.test", "--bearer-stdin"],
      ["set", "Upper", "--url", "https://x.test", "--bearer-stdin"],
      ["set", "blimp", "--url", "https://x.test", "--bearer-stdin"],
      ["set", "blimp-browser", "--url", "https://x.test", "--bearer-stdin"],
      // missing url / command / no-op
      ["set", "new-one", "--bearer", "tok"],
      ["set", "new-one", "--env", "A=1"],
      ["set", "new-one", "--enabled"],
      ["set", "existing-http"],
      ["set", "existing-http", "--json"],
      // cross-kind partial update without --url / --command
      ["set", "existing-http", "--env-stdin", "TOKEN"],
      ["set", "existing-stdio", "--bearer-stdin"],
      // mixing HTTP and stdio flags
      ["set", "mix1", "--url", "https://x.test", "--command", "node"],
      ["set", "mix2", "--url", "https://x.test", "--arg", "-y"],
      ["set", "mix3", "--command", "node", "--header-stdin", "X-Key"],
      ["set", "mix4", "--clear-bearer", "--remove-env", "FOO"],
      // multiple stdin flags
      ["set", "ms1", "--url", "https://x.test", "--bearer-stdin", "--header-stdin", "X-Key"],
      ["set", "ms2", "--url", "https://x.test", "--header-stdin", "X-A", "--header-stdin", "X-B"],
      ["set", "ms3", "--command", "node", "--env-stdin", "A", "--env-stdin", "B"],
      // conflicting bearer flags
      ["set", "b1", "--url", "https://x.test", "--bearer", "t", "--bearer-stdin"],
      ["set", "b2", "--url", "https://x.test", "--bearer", "t", "--clear-bearer"],
      ["set", "b3", "--url", "https://x.test", "--bearer-stdin", "--clear-bearer"],
      // enabled + disabled / arg + clear-args
      ["set", "c1", "--url", "https://x.test", "--enabled", "--disabled", "--bearer-stdin"],
      ["set", "c2", "--command", "node", "--arg", "a", "--clear-args", "--env-stdin", "KEY"],
      // duplicate url / command / bearer
      ["set", "d1", "--url", "https://a.test", "--url", "https://b.test"],
      ["set", "d2", "--command", "node", "--command=bun"],
      ["set", "d3", "--url", "https://a.test", "--bearer", "1", "--bearer=2"],
      // malformed header / env / remove
      ["set", "m1", "--url", "https://a.test", "--header", "NOEQUALS", "--bearer-stdin"],
      ["set", "m2", "--url", "https://a.test", "--header", "=val"],
      ["set", "m3", "--url", "https://a.test", "--header-stdin", ""],
      ["set", "m4", "--url", "https://a.test", "--header-stdin", "X=Y"],
      ["set", "m5", "--url", "https://a.test", "--remove-header", ""],
      ["set", "m6", "--command", "node", "--env", "NOEQUALS", "--env-stdin", "KEY"],
      ["set", "m7", "--command", "node", "--env", "=val"],
      ["set", "m8", "--command", "node", "--env-stdin", ""],
      ["set", "m9", "--command", "node", "--env-stdin", "A=B"],
      ["set", "m10", "--command", "node", "--remove-env", ""],
      // same-key conflicts (including case-insensitive HTTP headers)
      ["set", "k1", "--url", "https://a.test", "--header", "X-Key=1", "--header-stdin", "X-Key"],
      ["set", "k1b", "--url", "https://a.test", "--header", "X-Key=1", "--header-stdin", "x-key"],
      ["set", "k2", "--url", "https://a.test", "--header", "X-Key=1", "--remove-header", "X-Key"],
      ["set", "k2b", "--url", "https://a.test", "--header", "X-Key=1", "--remove-header", "x-key"],
      ["set", "k3", "--url", "https://a.test", "--header-stdin", "X-Key", "--remove-header", "X-Key"],
      ["set", "k3b", "--url", "https://a.test", "--header-stdin", "X-Key", "--remove-header", "x-key"],
      ["set", "k4", "--command", "node", "--env", "API_KEY=1", "--env-stdin", "API_KEY"],
      ["set", "k5", "--command", "node", "--env", "API_KEY=1", "--remove-env", "API_KEY"],
      ["set", "k6", "--command", "node", "--env-stdin", "API_KEY", "--remove-env", "API_KEY"],
      // malformed --remove-header / --remove-env & flag-swallowing
      ["set", "r1", "--url", "https://a.test", "--remove-header", "X-Key=old", "--bearer-stdin"],
      ["set", "r2", "--url", "https://a.test", "--remove-header", "--disabled", "--bearer-stdin"],
      ["set", "r3", "--url", "https://a.test", "--header-stdin", "--test"],
      ["set", "r4", "--command", "node", "--remove-env", "API_KEY=old", "--env-stdin", "K"],
      ["set", "r5", "--command", "node", "--remove-env", "--disabled", "--env-stdin", "K"],
      ["set", "r6", "--command", "node", "--env-stdin", "--disabled"],
      // pre-stdin URL, bearer, header/command/arg/env value validation
      ["set", "v1", "--url", "http://example.com/mcp", "--bearer-stdin"],
      ["set", "v2", "--url", "not-a-url", "--bearer-stdin"],
      ["set", "v3", "--url", "https://a.test", "--bearer", "", "--header-stdin", "x-k"],
      ["set", "v4", "--url", "https://a.test", "--bearer", "   ", "--header-stdin", "x-k"],
      ["set", "v5", "--url", "https://a.test", "--bearer", "a\nb", "--header-stdin", "x-k"],
      ["set", "v6", "--url", "https://a.test", "--header", "X-A=a\nb", "--bearer-stdin"],
      ["set", "v7", "--command", "node\nid", "--env-stdin", "K"],
      ["set", "v8", "--command", "node", "--arg", "bad\0arg", "--env-stdin", "K"],
      ["set", "v9", "--command", "node", "--env", "A=bad\0val", "--env-stdin", "K"],
      // unknown flags, extra positional args, missing values
      ["set", "u1", "--url", "https://a.test", "--unknown", "--bearer-stdin"],
      ["set", "u2", "--url", "https://a.test", "--json=true"],
      ["set", "u3", "--url", "https://a.test", "extra-arg", "--bearer-stdin"],
      ["set", "u4", "--url"],
      ["set", "u5", "--command", "node", "--arg"],
      ["set", "u6", "--url", "https://a.test", "--header"],
      // prototype keys
      ["set", "p1", "--url", "https://a.test", "--header", "__proto__=polluted", "--bearer-stdin"],
      ["set", "p2", "--url", "https://a.test", "--header-stdin", "__proto__"],
      ["set", "p3", "--url", "https://a.test", "--remove-header", "__proto__", "--bearer-stdin"],
      ["set", "p4", "--command", "node", "--env", "__proto__=polluted", "--env-stdin", "OK"],
      ["set", "p5", "--command", "node", "--env-stdin", "__proto__"],
      ["set", "p6", "--command", "node", "--remove-env", "__proto__", "--env-stdin", "OK"],
    ];

    for (const argv of cases) {
      const res = await invoke((o) => runIntegration(argv, o), { file, home, stdin: "should-not-be-read\n" });
      expect(res.code, `expected exit 1 for ${JSON.stringify(argv)}`).toBe(1);
      expect(res.err, `expected error text for ${JSON.stringify(argv)}`).not.toBe("");
      expect(res.stdinCalls, `stdin should not be read for ${JSON.stringify(argv)}`).toBe(0);
      expect(res.syncCalls, `sync should not run for ${JSON.stringify(argv)}`).toEqual([]);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // Empty / whitespace-only bearer stdin fails without saving or syncing
    for (const emptyStdin of ["", "\n", "\r\n", "   \n"]) {
      const r = await invoke((o) => runIntegration(["set", "empty-in", "--url", "https://a.test", "--bearer-stdin"], o), {
        file,
        home,
        stdin: emptyStdin,
      });
      expect(r.code).toBe(1);
      expect(r.err).toContain("stdin was empty");
      expect(r.stdinCalls).toBe(1);
      expect(r.syncCalls).toEqual([]);
      expect(getIntegration("empty-in", file)).toBeUndefined();
    }
  });

  test("never leaks secrets to stderr on bad flags, curl-style headers, or misplaced positional tokens", async () => {
    const { file, home } = freshDir();
    const leakCases: Array<{ argv: string[]; secret: string }> = [
      { argv: ["set", "s1", "--url", "https://a.test", "--bearer-stdin=sk-live-secret-1"], secret: "sk-live-secret-1" },
      { argv: ["set", "s2", "--url", "https://a.test", "--token=sk-live-secret-2"], secret: "sk-live-secret-2" },
      { argv: ["set", "s3", "--url", "https://a.test", "--header", "Authorization: Bearer dG9rZW4="], secret: "dG9rZW4" },
      { argv: ["set", "s4", "--url", "https://a.test", "--header-stdin", "Authorization: Bearer sk-live-secret-4"], secret: "sk-live-secret-4" },
      { argv: ["set", "s5", "--url", "https://a.test", "--bearer-stdin", "sk-live-secret-5"], secret: "sk-live-secret-5" },
    ];
    for (const { argv, secret } of leakCases) {
      const r = await invoke((o) => runIntegration(argv, o), { file, home, stdin: "unused\n" });
      expect(r.code).toBe(1);
      expect(r.stdinCalls).toBe(0);
      expect(r.err).not.toContain(secret);
      expect(r.out).not.toContain(secret);
    }
  });

  test("case-insensitive HTTP headers, multi-line stdin, kind switching, and store-vs-sync error reporting", async () => {
    const { file, home } = freshDir();

    // Case-insensitive dedupe within one invocation, replacement across updates, and removal
    const h1 = await invoke(
      (o) => runIntegration(["set", "ci", "--url", "https://a.test", "--header", "X-Api-Key=first", "--header", "x-api-key=second"], o),
      { file, home },
    );
    expect(h1.code).toBe(0);
    expect(getIntegration("ci", file)).toMatchObject({ headers: { "x-api-key": "second" } });

    const h2 = await invoke((o) => runIntegration(["set", "ci", "--header-stdin", "X-API-KEY"], o), {
      file,
      home,
      stdin: "third\n",
    });
    expect(h2.code).toBe(0);
    const rec2 = getIntegration("ci", file);
    expect(rec2?.kind === "http" ? rec2.headers : undefined).toEqual({ "X-API-KEY": "third" });

    const h3 = await invoke((o) => runIntegration(["set", "ci", "--remove-header", "x-api-key"], o), { file, home });
    expect(h3.code).toBe(0);
    const rec3 = getIntegration("ci", file);
    expect(rec3?.kind === "http" ? rec3.headers : undefined).toBeUndefined();

    // Multi-line stdin: allowed for --env-stdin, rejected for --bearer-stdin and --header-stdin
    const mlEnv = await invoke((o) => runIntegration(["set", "pem", "--command", "node", "--env-stdin", "CERT"], o), {
      file,
      home,
      stdin: "line1\nline2\n",
    });
    expect(mlEnv.code).toBe(0);
    expect(getIntegration("pem", file)).toMatchObject({ env: { CERT: "line1\nline2" } });

    const mlBearer = await invoke((o) => runIntegration(["set", "mlb", "--url", "https://a.test", "--bearer-stdin"], o), {
      file,
      home,
      stdin: "tok1\ntok2\n",
    });
    expect(mlBearer.code).toBe(1);
    expect(getIntegration("mlb", file)).toBeUndefined();

    const mlHdr = await invoke((o) => runIntegration(["set", "mlh", "--url", "https://a.test", "--header-stdin", "X-Key"], o), {
      file,
      home,
      stdin: "val1\nval2\n",
    });
    expect(mlHdr.code).toBe(1);
    expect(getIntegration("mlh", file)).toBeUndefined();

    // Kind switching preserves enabled state and clears previous kind's secrets
    saveIntegration(
      "morph",
      { kind: "http", enabled: false, url: "https://a.test", bearerToken: "old-tok", headers: { "X-Old": "1" } },
      file,
    );
    const toStdio = await invoke((o) => runIntegration(["set", "morph", "--command", "node", "--arg", "srv.js"], o), { file, home });
    expect(toStdio.code).toBe(0);
    expect(getIntegration("morph", file)).toMatchObject({ kind: "stdio", enabled: false, command: "node", args: ["srv.js"] });

    const toHttp = await invoke((o) => runIntegration(["set", "morph", "--url", "https://b.test"], o), { file, home });
    expect(toHttp.code).toBe(0);
    const recHttp = getIntegration("morph", file);
    expect(recHttp).toMatchObject({ kind: "http", enabled: false, url: "https://b.test" });
    expect(recHttp?.kind === "http" ? recHttp.bearerToken : undefined).toBeUndefined();
    expect(recHttp?.kind === "http" ? recHttp.headers : undefined).toBeUndefined();

    // Separate store commit vs sync failure reporting
    const failingSync = () => {
      throw new Error("disk full");
    };
    const out: string[] = [];
    const err: string[] = [];
    const syncFailSet = await runIntegration(["set", "sf", "--url", "https://sf.test"], {
      file,
      home,
      sync: failingSync,
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    });
    expect(syncFailSet).toBe(1);
    expect(err.join("\n")).toContain('saved "sf", but failed to sync harness configs: disk full');
    expect(getIntegration("sf", file)).toMatchObject({ url: "https://sf.test" });

    err.length = 0;
    const syncFailDis = await runIntegration(["disable", "sf"], {
      file,
      home,
      sync: failingSync,
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    });
    expect(syncFailDis).toBe(1);
    expect(err.join("\n")).toContain('disabled "sf", but failed to sync harness configs: disk full');
    expect(getIntegration("sf", file)?.enabled).toBe(false);

    err.length = 0;
    const syncFailRem = await runIntegration(["remove", "sf"], {
      file,
      home,
      sync: failingSync,
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    });
    expect(syncFailRem).toBe(1);
    expect(err.join("\n")).toContain('removed "sf", but failed to sync harness configs: disk full');
    expect(getIntegration("sf", file)).toBeUndefined();
  });
});

describe("enable, disable, remove, test, set --test, and help", () => {
  test("enable, disable, remove, and help behave properly", async () => {
    const { file, home } = freshDir();
    saveIntegration("linear", { kind: "http", url: "https://mcp.linear.app/mcp" }, file);

    for (const helpArg of ["help", "-h", "--help"]) {
      const h = await invoke((o) => runIntegration([helpArg], o), { file, home });
      expect(h.code).toBe(0);
      expect(h.out).toContain("usage: blimpd integration");
      expect(h.out).toContain("examples:");
      expect(h.err).toBe("");
    }

    const noSub = await invoke((o) => runIntegration([], o), { file, home });
    expect(noSub.code).toBe(1);
    expect(noSub.err).toContain("usage: blimpd integration");

    const badSub = await invoke((o) => runIntegration(["bogus"], o), { file, home });
    expect(badSub.code).toBe(1);
    expect(badSub.err).toContain('unknown command "bogus"');

    const dis = await invoke((o) => runIntegration(["disable", "linear"], o), { file, home });
    expect(dis.code).toBe(0);
    expect(dis.out).toContain("disabled linear (http, disabled)");
    expect(dis.syncCalls).toEqual([{ file, home }]);
    expect(getIntegration("linear", file)?.enabled).toBe(false);

    const en = await invoke((o) => runIntegration(["enable", "linear", "--json"], o), { file, home });
    expect(en.code).toBe(0);
    expect(JSON.parse(en.out)).toMatchObject({ id: "linear", enabled: true });
    expect(en.syncCalls).toEqual([{ file, home }]);
    expect(getIntegration("linear", file)?.enabled).toBe(true);

    // Argument validation + 404 on enable/disable/remove
    for (const bad of [
      ["enable"],
      ["enable", "--bad"],
      ["enable", "linear", "extra"],
      ["disable", "missing"],
      ["remove", "missing"],
      ["remove", "linear", "--bad"],
    ]) {
      const r = await invoke((o) => runIntegration(bad, o), { file, home });
      expect(r.code).toBe(1);
      expect(r.syncCalls).toEqual([]);
    }

    const rem = await invoke((o) => runIntegration(["remove", "linear", "--json"], o), { file, home });
    expect(rem.code).toBe(0);
    expect(JSON.parse(rem.out)).toEqual({ removed: "linear" });
    expect(rem.syncCalls).toEqual([{ file, home }]);
    expect(listIntegrations(file)).toEqual([]);

    saveIntegration("temp", { kind: "http", url: "https://mcp.example.com" }, file);
    const remPlain = await invoke((o) => runIntegration(["remove", "temp"], o), { file, home });
    expect(remPlain.code).toBe(0);
    expect(remPlain.out).toBe("removed temp");
  });

  test("test and set --test handle 0, 2, >20 tools, failures, --json, and 404", async () => {
    const { file, home } = freshDir();
    saveIntegration("linear", { kind: "http", url: "https://mcp.linear.app/mcp" }, file);

    const t0 = await invoke((o) => runIntegration(["test", "linear"], o), {
      file,
      home,
      testResult: { ok: true, tools: 0, names: [] },
    });
    expect(t0.code).toBe(0);
    expect(t0.out).toBe("linear: ok (0 tools)");

    const t1 = await invoke((o) => runIntegration(["test", "linear"], o), {
      file,
      home,
      testResult: { ok: true, tools: 1, names: ["solo"] },
    });
    expect(t1.code).toBe(0);
    expect(t1.out).toBe("linear: ok (1 tool: solo)");

    const t2 = await invoke((o) => runIntegration(["test", "linear"], o), {
      file,
      home,
      testResult: { ok: true, tools: 2, names: ["create_issue", "search_issues"] },
    });
    expect(t2.code).toBe(0);
    expect(t2.out).toBe("linear: ok (2 tools: create_issue, search_issues)");

    const twenty = Array.from({ length: 20 }, (_, i) => `tool_${i + 1}`);
    const t25 = await invoke((o) => runIntegration(["test", "linear"], o), {
      file,
      home,
      testResult: { ok: true, tools: 25, names: twenty },
    });
    expect(t25.code).toBe(0);
    expect(t25.out).toContain("25 tools");
    expect(t25.out).toContain("tool_1");
    expect(t25.out).toContain("tool_20");
    expect(t25.out).toContain(", +5 more");

    const tFail = await invoke((o) => runIntegration(["test", "linear"], o), {
      file,
      home,
      testResult: { ok: false, error: "HTTP 401 Unauthorized" },
    });
    expect(tFail.code).toBe(1);
    expect(tFail.err).toContain("linear: HTTP 401 Unauthorized");

    const tFailJson = await invoke((o) => runIntegration(["test", "linear", "--json"], o), {
      file,
      home,
      testResult: { ok: false, error: "boom" },
    });
    expect(tFailJson.code).toBe(1);
    expect(JSON.parse(tFailJson.out)).toEqual({ ok: false, error: "boom" });

    // Real 404 when using default testIntegration on missing id
    const t404 = await invoke(
      (o) =>
        runIntegration(["test", "missing-id"], {
          file: o.file,
          home: o.home,
          out: o.out,
          err: o.err,
        }),
      { file, home },
    );
    expect(t404.code).toBe(1);
    expect(t404.err).toContain("no integration named missing-id");

    // set --test passing + failing (both default and --json)
    const setOk = await invoke((o) => runIntegration(["set", "linear", "--url", "https://mcp.linear.app/v2", "--test"], o), {
      file,
      home,
      testResult: { ok: true, tools: 2, names: ["a", "b"] },
    });
    expect(setOk.code).toBe(0);
    expect(setOk.out).toContain("saved linear (http, enabled)");
    expect(setOk.out).toContain("linear: ok (2 tools: a, b)");

    const setFail = await invoke((o) => runIntegration(["set", "linear", "--url", "https://mcp.linear.app/v3", "--test"], o), {
      file,
      home,
      testResult: { ok: false, error: "connection refused" },
    });
    expect(setFail.code).toBe(1);
    expect(setFail.out).toContain("saved linear (http, enabled)");
    expect(setFail.err).toContain("test failed for linear: connection refused");
    expect(getIntegration("linear", file)).toMatchObject({ url: "https://mcp.linear.app/v3" });

    const setFailJson = await invoke(
      (o) => runIntegration(["set", "linear", "--url", "https://mcp.linear.app/v4", "--test", "--json"], o),
      {
        file,
        home,
        testResult: { ok: false, error: "timed out" },
      },
    );
    expect(setFailJson.code).toBe(1);
    expect(JSON.parse(setFailJson.out)).toMatchObject({
      integration: { id: "linear", url: "https://mcp.linear.app/v4" },
      test: { ok: false, error: "timed out" },
    });
  });
});

describe("end-to-end subprocess CLI against Streamable HTTP MCP", () => {
  test("stdin key, --test, synced mcp.json + Antigravity config, integrations --json, disable, and remove", async () => {
    const e2eDir = join(root, "e2e");
    const e2eHome = join(e2eDir, "home");
    const blimpDir = join(e2eDir, "blimp");
    const sock = join(blimpDir, "blimpd.sock");
    mkdirSync(join(e2eHome, ".gemini", "config"), { recursive: true });
    mkdirSync(blimpDir, { recursive: true });

    const seenHeaders: Record<string, string>[] = [];
    const secretKey = "e2e-super-secret-api-key";
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const hdrs: Record<string, string> = {};
        req.headers.forEach((v, k) => (hdrs[k] = v));
        seenHeaders.push(hdrs);
        const body = await req.json();
        if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "e2e-fake", version: "1" } },
          });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "find_records" }, { name: "write_record" }] },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "method not found" } });
      },
    });

    const runCli = async (args: string[], stdinText?: string) => {
      const p = Bun.spawn([process.execPath, MAIN, ...args], {
        env: { ...process.env, HOME: e2eHome, BLIMPD_SOCKET: sock },
        stdin: stdinText !== undefined ? new Blob([stdinText]) : "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        p.exited,
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
      ]);
      return { code, stdout, stderr };
    };

    try {
      const url = `http://127.0.0.1:${server.port}/mcp`;
      const setRes = await runCli(["integration", "set", "crm", "--url", url, "--header-stdin", "x-api-key", "--test"], `${secretKey}\n`);
      expect(setRes.code).toBe(0);
      expect(setRes.stderr).toBe("");
      expect(setRes.stdout).toContain("saved crm (http, enabled)");
      expect(setRes.stdout).toContain("crm: ok (2 tools: find_records, write_record)");
      expect(setRes.stdout).not.toContain(secretKey);

      expect(seenHeaders.length).toBeGreaterThanOrEqual(3);
      for (const h of seenHeaders) {
        expect(h["x-api-key"]).toBe(secretKey);
      }

      const mcpJsonText = readFileSync(join(blimpDir, "mcp.json"), "utf8");
      expect(mcpJsonText).not.toContain(secretKey);
      expect(JSON.parse(mcpJsonText).mcpServers.crm.args).toEqual([MAIN, "integration-mcp", "crm"]);

      const agyJsonPath = join(antigravityPluginDir(e2eHome), "mcp_config.json");
      expect(existsSync(agyJsonPath)).toBe(true);
      const agyJsonText = readFileSync(agyJsonPath, "utf8");
      expect(agyJsonText).not.toContain(secretKey);
      expect(JSON.parse(agyJsonText).mcpServers.crm.args).toEqual([MAIN, "integration-mcp", "crm"]);

      const listRes = await runCli(["integrations", "--json"]);
      expect(listRes.code).toBe(0);
      expect(listRes.stdout).not.toContain(secretKey);
      expect(JSON.parse(listRes.stdout).integrations).toEqual([
        expect.objectContaining({
          id: "crm",
          kind: "http",
          enabled: true,
          url,
          hasBearerToken: false,
          headerNames: ["x-api-key"],
        }),
      ]);

      const disRes = await runCli(["integration", "disable", "crm"]);
      expect(disRes.code).toBe(0);
      expect(JSON.parse(readFileSync(join(blimpDir, "mcp.json"), "utf8")).mcpServers.crm).toBeUndefined();
      expect(JSON.parse(readFileSync(agyJsonPath, "utf8")).mcpServers.crm).toBeUndefined();

      const remRes = await runCli(["integration", "remove", "crm"]);
      expect(remRes.code).toBe(0);
      expect(remRes.stdout.trim()).toBe("removed crm");
      expect(JSON.parse(readFileSync(join(blimpDir, "mcp.json"), "utf8")).mcpServers.crm).toBeUndefined();
      expect(JSON.parse(readFileSync(agyJsonPath, "utf8")).mcpServers.crm).toBeUndefined();

      const afterRem = await runCli(["integrations"]);
      expect(afterRem.code).toBe(0);
      expect(afterRem.stdout.trim()).toBe("no integrations configured");
    } finally {
      server.stop(true);
    }
  });
});
