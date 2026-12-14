// CLI commands for shared MCP integrations (`blimpd integrations` and `blimpd integration ...`).
// Validates flags and IDs before touching stdin, stores secrets via integrations/store.ts, syncs
// harness configs via integrations/sync.ts, and never prints bearer tokens, header values, or env values.

import { type IntegrationTestResult, testIntegration } from "./bridge";
import { checkIntegrationId, getIntegration, type IntegrationInput, type IntegrationView, listIntegrations, removeIntegration, saveIntegration, toggleIntegration, validateUrl } from "./store";
import { syncIntegrations } from "./sync";

export type IntegrationCliOptions = {
  file?: string;
  home?: string;
  readStdin?: () => Promise<string>;
  test?: (id: string, file?: string) => Promise<IntegrationTestResult>;
  sync?: (opts?: { browser?: boolean; home?: string; file?: string }) => void;
  out?: (s: string) => void;
  err?: (s: string) => void;
};

const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const VALUE_FLAGS = new Set([
  "--url",
  "--header",
  "--header-stdin",
  "--bearer",
  "--remove-header",
  "--command",
  "--arg",
  "--env",
  "--env-stdin",
  "--remove-env",
]);

const BOOL_FLAGS = new Set([
  "--bearer-stdin",
  "--clear-bearer",
  "--clear-args",
  "--enabled",
  "--disabled",
  "--test",
  "--json",
]);

const HELP = `usage: blimpd integration <command> [options]
       blimpd integrations [--json]

commands:
  list [--json]
  set <id> [options] [--enabled|--disabled] [--test] [--json]
  enable <id> [--json]
  disable <id> [--json]
  test <id> [--json]
  remove <id> [--json]

http options (for set):
  --url <url>               MCP Streamable HTTP endpoint (https:// or localhost http://)
  --bearer <token>          Authorization: Bearer token
  --bearer-stdin            read Bearer token from stdin
  --clear-bearer            remove stored Bearer token
  --header <NAME=VALUE>     set a custom HTTP header (repeatable)
  --header-stdin <NAME>     read a custom HTTP header value from stdin
  --remove-header <NAME>    remove a custom HTTP header (repeatable)

stdio options (for set):
  --command <cmd>           executable to run
  --arg <val>               command argument (repeatable; replaces existing args)
  --clear-args              clear existing args
  --env <NAME=VALUE>        set a private env var (repeatable)
  --env-stdin <NAME>        read a private env var value from stdin
  --remove-env <NAME>       remove a private env var (repeatable)

examples:
  printf '%s\\n' "$TOKEN" | blimpd integration set linear --url https://mcp.linear.app/mcp --bearer-stdin --test
  printf '%s\\n' "$KEY" | blimpd integration set api --url https://mcp.example.com/mcp --header-stdin x-api-key
  blimpd integration set fs --command npx --arg -y --arg @modelcontextprotocol/server-filesystem --arg /tmp
  blimpd integrations --json
  blimpd integration test linear
  blimpd integration disable linear`;

const formatArg = (arg: string) => (arg === "" || /\s/.test(arg) ? JSON.stringify(arg) : arg);

function formatView(view: IntegrationView): string {
  const status = view.enabled ? "enabled" : "disabled";
  const meta: string[] = [];
  let target: string;
  if (view.kind === "http") {
    target = view.url;
    if (view.hasBearerToken) meta.push("bearer");
    if (view.headerNames.length) meta.push(`headers: ${view.headerNames.join(", ")}`);
  } else {
    target = [view.command, ...view.args].map(formatArg).join(" ");
    if (view.envNames.length) meta.push(`env: ${view.envNames.join(", ")}`);
  }
  const suffix = meta.length ? ` (${meta.join(", ")})` : "";
  return `${view.id} (${view.kind}, ${status}) ${target}${suffix}`;
}

function formatTestOk(id: string, result: Extract<IntegrationTestResult, { ok: true }>): string {
  const count = `${result.tools} ${result.tools === 1 ? "tool" : "tools"}`;
  const extra = result.tools > result.names.length ? result.tools - result.names.length : 0;
  if (!result.names.length) {
    return extra > 0 ? `${id}: ok (${count}, +${extra} more)` : `${id}: ok (${count})`;
  }
  const more = extra > 0 ? `, +${extra} more` : "";
  return `${id}: ok (${count}: ${result.names.join(", ")}${more})`;
}

function parseListArgs(args: string[], usage: string): { json: boolean } | { error: string } {
  let json = false;
  for (const arg of args) {
    if (arg === "--json") json = true;
    else return { error: usage };
  }
  return { json };
}

function parseIdAndJson(args: string[], usage: string): { id: string; json: boolean } | { error: string } {
  let id: string | undefined;
  let json = false;
  for (const arg of args) {
    if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("-")) {
      return { error: `blimpd integration: unknown option ${arg}` };
    } else if (id === undefined) {
      id = arg;
    } else {
      return { error: `blimpd integration: unexpected argument ${arg}` };
    }
  }
  if (!id) return { error: usage };
  return { id, json };
}

function isValidKeyName(name: string, kind: "header" | "env"): boolean {
  return !PROTO_KEYS.has(name) && (kind === "header" ? HEADER_NAME_RE : ENV_NAME_RE).test(name);
}

function splitKeyValue(raw: string, flag: string, kind: "header" | "env"): { name: string; value: string } | { error: string } {
  const idx = raw.indexOf("=");
  if (idx <= 0) return { error: `blimpd integration: ${flag} expects NAME=VALUE` };
  const name = raw.slice(0, idx);
  if (!isValidKeyName(name, kind)) return { error: `blimpd integration: invalid ${kind} name for ${flag}` };
  return { name, value: raw.slice(idx + 1) };
}

function validateKeyName(raw: string, flag: string, kind: "header" | "env"): string | { error: string } {
  if (!raw || raw.includes("=")) return { error: `blimpd integration: ${flag} requires a non-empty name without "="` };
  if (!isValidKeyName(raw, kind)) return { error: `blimpd integration: invalid ${kind} name for ${flag}` };
  return raw;
}

function setHeaderCaseInsensitive(headers: Map<string, string>, name: string, value: string) {
  const lower = name.toLowerCase();
  for (const existingKey of headers.keys()) {
    if (existingKey !== name && existingKey.toLowerCase() === lower) {
      headers.delete(existingKey);
    }
  }
  headers.set(name, value);
}

function resolveKeyValueConflict(
  kind: "header" | "env",
  entries: Map<string, string>,
  stdinName: string | undefined,
  removals: Set<string>,
): string | undefined {
  const norm = (k: string) => (kind === "header" ? k.toLowerCase() : k);
  const entryNorms = new Map<string, string>();
  for (const key of entries.keys()) entryNorms.set(norm(key), key);
  const removalNorms = new Set<string>();
  for (const key of removals) removalNorms.add(norm(key));

  if (stdinName !== undefined && entryNorms.has(norm(stdinName))) {
    return `cannot pass both --${kind} and --${kind}-stdin for "${stdinName}"`;
  }
  if (stdinName !== undefined && removalNorms.has(norm(stdinName))) {
    return `cannot both set and remove ${kind} "${stdinName}"`;
  }
  for (const [n, key] of entryNorms) {
    if (removalNorms.has(n)) return `cannot both set and remove ${kind} "${key}"`;
  }
  return undefined;
}

function runSync(
  syncFn: NonNullable<IntegrationCliOptions["sync"]>,
  opts: IntegrationCliOptions | undefined,
  action: string,
  id: string,
): string | undefined {
  try {
    syncFn({ file: opts?.file, home: opts?.home });
    return undefined;
  } catch (e) {
    return `blimpd: ${action} "${id}", but failed to sync harness configs: ${(e as Error).message}`;
  }
}

function runList(args: string[], opts: IntegrationCliOptions | undefined, usage: string): number {
  const out = opts?.out ?? console.log;
  const err = opts?.err ?? console.error;
  const parsed = parseListArgs(args, usage);
  if ("error" in parsed) {
    err(parsed.error);
    return 1;
  }
  try {
    const integrations = listIntegrations(opts?.file);
    if (parsed.json) {
      out(JSON.stringify({ integrations }, null, 2));
    } else if (!integrations.length) {
      out("no integrations configured");
    } else {
      for (const view of integrations) out(formatView(view));
    }
    return 0;
  } catch (e) {
    err(`blimpd: ${(e as Error).message}`);
    return 1;
  }
}

export function runIntegrations(args: string[], opts?: IntegrationCliOptions): number {
  return runList(args, opts, "usage: blimpd integrations [--json]");
}

async function runSet(args: string[], opts?: IntegrationCliOptions): Promise<number> {
  const out = opts?.out ?? console.log;
  const err = opts?.err ?? console.error;
  const fail = (msg: string) => {
    err(msg);
    return 1;
  };

  const [rawId, ...flagArgs] = args;
  if (!rawId || rawId.startsWith("-")) {
    return fail("usage: blimpd integration set <id> [--url <url> | --command <cmd>] [options]");
  }
  let validId: string;
  try {
    validId = checkIntegrationId(rawId);
  } catch (e) {
    return fail(`blimpd: ${(e as Error).message}`);
  }

  let url: string | undefined;
  const headers = new Map<string, string>();
  let headerStdin: string | undefined;
  let bearer: string | undefined;
  let bearerStdin = false;
  let clearBearer = false;
  const removeHeaders = new Set<string>();

  let command: string | undefined;
  const argsList: string[] = [];
  let hasArgs = false;
  let clearArgs = false;
  const env = new Map<string, string>();
  let envStdin: string | undefined;
  const removeEnv = new Set<string>();

  let enabledFlag = false;
  let disabledFlag = false;
  let runTest = false;
  let json = false;
  let stdinFlags = 0;

  for (let i = 0; i < flagArgs.length; i++) {
    const tok = flagArgs[i];
    if (!tok.startsWith("-")) {
      return fail('blimpd integration: unexpected positional argument (options must start with "-")');
    }
    const eq = tok.indexOf("=");
    const flag = eq >= 0 ? tok.slice(0, eq) : tok;
    let val: string | undefined;

    if (eq >= 0) {
      if (!VALUE_FLAGS.has(flag)) {
        return fail(BOOL_FLAGS.has(flag) ? `blimpd integration: ${flag} does not take a value` : `blimpd integration: unknown option ${flag}`);
      }
      val = tok.slice(eq + 1);
    } else if (VALUE_FLAGS.has(flag)) {
      if (i + 1 >= flagArgs.length) return fail(`blimpd integration: missing value for ${flag}`);
      val = flagArgs[++i];
      if (
        (flag === "--header-stdin" || flag === "--remove-header" || flag === "--env-stdin" || flag === "--remove-env") &&
        (VALUE_FLAGS.has(val) || BOOL_FLAGS.has(val))
      ) {
        return fail(`blimpd integration: missing value for ${flag}`);
      }
    } else if (!BOOL_FLAGS.has(flag)) {
      return fail(`blimpd integration: unknown option ${flag}`);
    }

    switch (flag) {
      case "--url":
        if (url !== undefined) return fail("blimpd integration: duplicate --url");
        url = val!;
        break;
      case "--header": {
        const kv = splitKeyValue(val!, "--header", "header");
        if ("error" in kv) return fail(kv.error);
        setHeaderCaseInsensitive(headers, kv.name, kv.value);
        break;
      }
      case "--header-stdin": {
        const name = validateKeyName(val!, "--header-stdin", "header");
        if (typeof name !== "string") return fail(name.error);
        headerStdin = name;
        stdinFlags++;
        break;
      }
      case "--bearer":
        if (bearer !== undefined) return fail("blimpd integration: duplicate --bearer");
        bearer = val!;
        break;
      case "--bearer-stdin":
        bearerStdin = true;
        stdinFlags++;
        break;
      case "--clear-bearer":
        clearBearer = true;
        break;
      case "--remove-header": {
        const name = validateKeyName(val!, "--remove-header", "header");
        if (typeof name !== "string") return fail(name.error);
        removeHeaders.add(name);
        break;
      }
      case "--command":
        if (command !== undefined) return fail("blimpd integration: duplicate --command");
        command = val!;
        break;
      case "--arg":
        hasArgs = true;
        argsList.push(val!);
        break;
      case "--clear-args":
        clearArgs = true;
        break;
      case "--env": {
        const kv = splitKeyValue(val!, "--env", "env");
        if ("error" in kv) return fail(kv.error);
        env.set(kv.name, kv.value);
        break;
      }
      case "--env-stdin": {
        const name = validateKeyName(val!, "--env-stdin", "env");
        if (typeof name !== "string") return fail(name.error);
        envStdin = name;
        stdinFlags++;
        break;
      }
      case "--remove-env": {
        const name = validateKeyName(val!, "--remove-env", "env");
        if (typeof name !== "string") return fail(name.error);
        removeEnv.add(name);
        break;
      }
      case "--enabled":
        enabledFlag = true;
        break;
      case "--disabled":
        disabledFlag = true;
        break;
      case "--test":
        runTest = true;
        break;
      case "--json":
        json = true;
        break;
    }
  }

  if (enabledFlag && disabledFlag) return fail("blimpd integration: cannot pass both --enabled and --disabled");
  if (hasArgs && clearArgs) return fail("blimpd integration: cannot pass both --arg and --clear-args");

  const bearerOps = (bearer !== undefined ? 1 : 0) + (bearerStdin ? 1 : 0) + (clearBearer ? 1 : 0);
  if (bearerOps > 1) return fail("blimpd integration: pass at most one of --bearer, --bearer-stdin, --clear-bearer");
  if (stdinFlags > 1) return fail("blimpd integration: at most one stdin flag (--bearer-stdin, --header-stdin, --env-stdin) is allowed");

  const hasHttpFlag = url !== undefined || headers.size > 0 || headerStdin !== undefined || bearer !== undefined || bearerStdin || clearBearer || removeHeaders.size > 0;
  const hasStdioFlag = command !== undefined || hasArgs || clearArgs || env.size > 0 || envStdin !== undefined || removeEnv.size > 0;
  if (hasHttpFlag && hasStdioFlag) return fail("blimpd integration: cannot mix HTTP and stdio options");

  const headerConflict = resolveKeyValueConflict("header", headers, headerStdin, removeHeaders);
  if (headerConflict) return fail(`blimpd integration: ${headerConflict}`);
  const envConflict = resolveKeyValueConflict("env", env, envStdin, removeEnv);
  if (envConflict) return fail(`blimpd integration: ${envConflict}`);

  if (url !== undefined) {
    try {
      url = validateUrl(url);
    } catch (e) {
      return fail(`blimpd: ${(e as Error).message}`);
    }
  }
  if (bearer !== undefined) {
    if (!bearer.trim()) return fail("blimpd integration: --bearer cannot be empty (use --clear-bearer to remove it)");
    if (/[\0\r\n]/.test(bearer)) return fail("blimpd: bearerToken must be a single-line string");
  }
  for (const [k, v] of headers) {
    if (/[\0\r\n]/.test(v)) return fail(`blimpd: invalid value for header "${k}"`);
  }
  if (command !== undefined) {
    if (/[\0\r\n]/.test(command)) return fail("blimpd: command must be a single-line string");
    if (!command.trim()) return fail("blimpd: command is required");
  }
  for (const a of argsList) {
    if (a.includes("\0")) return fail("blimpd: args must be an array of strings");
  }
  for (const [k, v] of env) {
    if (v.includes("\0")) return fail(`blimpd: invalid value for env "${k}"`);
  }

  const enabled = enabledFlag ? true : disabledFlag ? false : undefined;
  let existing: ReturnType<typeof getIntegration>;
  try {
    existing = getIntegration(validId, opts?.file);
  } catch (e) {
    return fail(`blimpd: ${(e as Error).message}`);
  }

  let kind: "http" | "stdio";
  let resolvedUrl = "";
  let resolvedCommand = "";
  let resolvedArgs: string[] = [];

  if (url !== undefined) {
    kind = "http";
    resolvedUrl = url;
  } else if (command !== undefined) {
    kind = "stdio";
    resolvedCommand = command;
    resolvedArgs = hasArgs ? argsList : [];
  } else if (hasHttpFlag) {
    if (existing?.kind !== "http") return fail("blimpd integration: --url is required");
    kind = "http";
    resolvedUrl = existing.url;
  } else if (hasStdioFlag) {
    if (existing?.kind !== "stdio") return fail("blimpd integration: --command is required");
    kind = "stdio";
    resolvedCommand = existing.command;
    resolvedArgs = hasArgs ? argsList : clearArgs ? [] : existing.args;
  } else {
    if (!existing) return fail("blimpd integration: --url or --command is required");
    if (enabled === undefined) return fail("blimpd integration: nothing to update (pass --url, --command, headers/env/bearer, or --enabled/--disabled)");
    kind = existing.kind;
    if (existing.kind === "http") {
      resolvedUrl = existing.url;
    } else {
      resolvedCommand = existing.command;
      resolvedArgs = existing.args;
    }
  }

  if (stdinFlags === 1) {
    let raw: string;
    try {
      raw = await (opts?.readStdin ?? (() => Bun.stdin.text()))();
    } catch (e) {
      return fail(`blimpd: ${(e as Error).message}`);
    }
    const secret = raw.replace(/\r?\n$/, "");
    if (secret === "" || (bearerStdin && !secret.trim())) return fail("blimpd integration: stdin was empty");
    if (bearerStdin) bearer = secret;
    else if (headerStdin !== undefined) setHeaderCaseInsensitive(headers, headerStdin, secret);
    else if (envStdin !== undefined) env.set(envStdin, secret);
  }

  // Case-insensitive HTTP header replacement/removal against previously saved headers so
  // changing casing (e.g. X-Api-Key -> x-api-key) never leaves duplicate headers on the wire.
  if (kind === "http" && existing?.kind === "http" && existing.headers) {
    const existingKeys = Object.keys(existing.headers);
    for (const newKey of headers.keys()) {
      const lower = newKey.toLowerCase();
      for (const oldKey of existingKeys) {
        if (oldKey !== newKey && oldKey.toLowerCase() === lower) removeHeaders.add(oldKey);
      }
    }
    for (const remKey of [...removeHeaders]) {
      const lower = remKey.toLowerCase();
      for (const oldKey of existingKeys) {
        if (oldKey.toLowerCase() === lower) removeHeaders.add(oldKey);
      }
    }
  }

  const input: IntegrationInput =
    kind === "http"
      ? {
          kind: "http",
          ...(enabled !== undefined ? { enabled } : {}),
          url: resolvedUrl,
          ...(bearer !== undefined ? { bearerToken: bearer } : {}),
          ...(clearBearer ? { clearBearerToken: true } : {}),
          ...(headers.size > 0 ? { headers: Object.fromEntries(headers) } : {}),
          ...(removeHeaders.size > 0 ? { removeHeaders: [...removeHeaders] } : {}),
        }
      : {
          kind: "stdio",
          ...(enabled !== undefined ? { enabled } : {}),
          command: resolvedCommand,
          args: resolvedArgs,
          ...(env.size > 0 ? { env: Object.fromEntries(env) } : {}),
          ...(removeEnv.size > 0 ? { removeEnv: [...removeEnv] } : {}),
        };

  let view: IntegrationView;
  try {
    view = saveIntegration(validId, input, opts?.file);
  } catch (e) {
    return fail(`blimpd: ${(e as Error).message}`);
  }
  const syncErr = runSync(opts?.sync ?? syncIntegrations, opts, "saved", view.id);
  if (syncErr) return fail(syncErr);

  if (!runTest) {
    if (json) {
      out(JSON.stringify(view, null, 2));
    } else {
      out(`saved ${formatView(view)}`);
      out("synced harness configs (new sessions pick it up automatically)");
    }
    return 0;
  }

  let result: IntegrationTestResult;
  try {
    result = await (opts?.test ?? ((id, file) => testIntegration(id, file)))(view.id, opts?.file);
  } catch (e) {
    result = { ok: false, error: (e as Error).message };
  }

  if (json) {
    out(JSON.stringify({ integration: view, test: result }, null, 2));
    return result.ok ? 0 : 1;
  }
  out(`saved ${formatView(view)}`);
  if (result.ok) {
    out(formatTestOk(view.id, result));
    return 0;
  }
  err(`blimpd: test failed for ${view.id}: ${result.error}`);
  return 1;
}

export async function runIntegration(args: string[], opts?: IntegrationCliOptions): Promise<number> {
  const out = opts?.out ?? console.log;
  const err = opts?.err ?? console.error;
  const [sub, ...rest] = args;

  if (!sub) {
    err(HELP);
    return 1;
  }
  if (sub === "help" || sub === "-h" || sub === "--help") {
    out(HELP);
    return 0;
  }
  if (sub === "list") {
    return runList(rest, opts, "usage: blimpd integration list [--json]");
  }
  if (sub === "set") {
    return await runSet(rest, opts);
  }
  if (sub === "enable" || sub === "disable") {
    const parsed = parseIdAndJson(rest, `usage: blimpd integration ${sub} <id> [--json]`);
    if ("error" in parsed) {
      err(parsed.error);
      return 1;
    }
    let view: IntegrationView;
    try {
      view = toggleIntegration(parsed.id, sub === "enable", opts?.file);
    } catch (e) {
      err(`blimpd: ${(e as Error).message}`);
      return 1;
    }
    const action = sub === "enable" ? "enabled" : "disabled";
    const syncErr = runSync(opts?.sync ?? syncIntegrations, opts, action, view.id);
    if (syncErr) {
      err(syncErr);
      return 1;
    }
    if (parsed.json) out(JSON.stringify(view, null, 2));
    else out(`${action} ${formatView(view)}`);
    return 0;
  }
  if (sub === "test") {
    const parsed = parseIdAndJson(rest, "usage: blimpd integration test <id> [--json]");
    if ("error" in parsed) {
      err(parsed.error);
      return 1;
    }
    let result: IntegrationTestResult;
    try {
      result = await (opts?.test ?? ((id, file) => testIntegration(id, file)))(parsed.id, opts?.file);
    } catch (e) {
      err(`blimpd: ${(e as Error).message}`);
      return 1;
    }
    if (parsed.json) {
      out(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }
    if (result.ok) {
      out(formatTestOk(parsed.id, result));
      return 0;
    }
    err(`blimpd: ${parsed.id}: ${result.error}`);
    return 1;
  }
  if (sub === "remove") {
    const parsed = parseIdAndJson(rest, "usage: blimpd integration remove <id> [--json]");
    if ("error" in parsed) {
      err(parsed.error);
      return 1;
    }
    try {
      removeIntegration(parsed.id, opts?.file);
    } catch (e) {
      err(`blimpd: ${(e as Error).message}`);
      return 1;
    }
    const syncErr = runSync(opts?.sync ?? syncIntegrations, opts, "removed", parsed.id);
    if (syncErr) {
      err(syncErr);
      return 1;
    }
    if (parsed.json) out(JSON.stringify({ removed: parsed.id }, null, 2));
    else out(`removed ${parsed.id}`);
    return 0;
  }

  err(`blimpd integration: unknown command "${sub}"\n${HELP}`);
  return 1;
}
