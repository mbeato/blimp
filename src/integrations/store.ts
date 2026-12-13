// Private store for shared MCP integrations: <socket dir>/integrations.json (600 in a 700 folder).
// Never readable via /fs routes or assistant/worker Read rules, and secrets (bearer tokens, custom
// header values, env values) are write-only — listIntegrations and HTTP routes return IntegrationView only.

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HttpError } from "../files";
import { blimpDir } from "../sessions";

export type IntegrationKind = "http" | "stdio";

export type IntegrationRecord =
  | {
      id: string;
      kind: "http";
      enabled: boolean;
      url: string;
      bearerToken?: string;
      headers?: Record<string, string>;
      updatedAt: number;
    }
  | {
      id: string;
      kind: "stdio";
      enabled: boolean;
      command: string;
      args: string[];
      env?: Record<string, string>;
      updatedAt: number;
    };

export type IntegrationView =
  | {
      id: string;
      kind: "http";
      enabled: boolean;
      url: string;
      hasBearerToken: boolean;
      headerNames: string[];
      updatedAt: number;
    }
  | {
      id: string;
      kind: "stdio";
      enabled: boolean;
      command: string;
      args: string[];
      envNames: string[];
      updatedAt: number;
    };

export type IntegrationInput =
  | {
      kind: "http";
      enabled?: boolean;
      url: string;
      bearerToken?: string;
      clearBearerToken?: boolean;
      headers?: Record<string, string>;
      removeHeaders?: string[];
    }
  | {
      kind: "stdio";
      enabled?: boolean;
      command: string;
      args?: string[];
      env?: Record<string, string>;
      removeEnv?: string[];
    };

export const integrationsFile = () => join(blimpDir(), "integrations.json");

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const RESERVED_IDS = new Set(["blimp", "blimp-browser"]);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function checkIntegrationId(id: unknown): string {
  if (typeof id !== "string" || !ID_RE.test(id)) {
    throw new HttpError(400, "integration id must be 1 to 48 lowercase letters, digits, _ or -, starting with a letter or digit");
  }
  if (RESERVED_IDS.has(id)) {
    throw new HttpError(400, `integration id "${id}" is reserved`);
  }
  return id;
}

export function validateUrl(raw: unknown): string {
  if (typeof raw !== "string" || /[\0\r\n]/.test(raw)) {
    throw new HttpError(400, "url must be a valid https:// or localhost http:// URL");
  }
  const trimmed = raw.trim();
  if (!trimmed) throw new HttpError(400, "url is required");
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new HttpError(400, "url must be a valid URL");
  }
  if (u.protocol === "https:") {
    if (!u.hostname) throw new HttpError(400, "url must include a host");
    return trimmed;
  }
  if (u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname.toLowerCase())) {
    return trimmed;
  }
  throw new HttpError(400, "url must use https://, or http:// only for localhost, 127.0.0.1, or [::1]");
}

function mergeKeyValues(
  existing: Record<string, string> | undefined,
  updates: unknown,
  removals: unknown,
  keyRe: RegExp,
  label: string,
  allowNewlines: boolean,
): Record<string, string> | undefined {
  const map = new Map<string, string>(Object.entries(existing ?? {}));
  if (updates !== undefined) {
    if (!isPlainObject(updates)) throw new HttpError(400, `${label} must be an object of strings`);
    for (const [k, v] of Object.entries(updates)) {
      if (!keyRe.test(k) || PROTO_KEYS.has(k)) throw new HttpError(400, `invalid ${label} name: ${k}`);
      if (typeof v !== "string" || (allowNewlines ? v.includes("\0") : /[\0\r\n]/.test(v))) {
        throw new HttpError(400, `invalid value for ${label} "${k}"`);
      }
      if (v === "") map.delete(k);
      else map.set(k, v);
    }
  }
  if (removals !== undefined) {
    if (!Array.isArray(removals) || !removals.every((x) => typeof x === "string")) {
      throw new HttpError(400, `removals for ${label} must be an array of strings`);
    }
    for (const k of removals) map.delete(k);
  }
  return map.size > 0 ? Object.fromEntries(map) : undefined;
}

function readRecords(file = integrationsFile()): IntegrationRecord[] {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
  const parsed = JSON.parse(raw) as { integrations?: unknown };
  if (!parsed || !Array.isArray(parsed.integrations)) return [];
  const out: IntegrationRecord[] = [];
  for (const item of parsed.integrations) {
    if (!isPlainObject(item) || typeof item.id !== "string" || !ID_RE.test(item.id) || RESERVED_IDS.has(item.id)) continue;
    if (typeof item.enabled !== "boolean" || typeof item.updatedAt !== "number") continue;
    if (item.kind === "http" && typeof item.url === "string") {
      out.push({
        id: item.id,
        kind: "http",
        enabled: item.enabled,
        url: item.url,
        ...(typeof item.bearerToken === "string" && item.bearerToken ? { bearerToken: item.bearerToken } : {}),
        ...(isPlainObject(item.headers) ? { headers: Object.fromEntries(Object.entries(item.headers).filter(([, v]) => typeof v === "string") as [string, string][]) } : {}),
        updatedAt: item.updatedAt,
      });
    } else if (item.kind === "stdio" && typeof item.command === "string" && Array.isArray(item.args)) {
      out.push({
        id: item.id,
        kind: "stdio",
        enabled: item.enabled,
        command: item.command,
        args: item.args.filter((a): a is string => typeof a === "string"),
        ...(isPlainObject(item.env) ? { env: Object.fromEntries(Object.entries(item.env).filter(([, v]) => typeof v === "string") as [string, string][]) } : {}),
        updatedAt: item.updatedAt,
      });
    }
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function writeRecords(records: IntegrationRecord[], file = integrationsFile()) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const sorted = [...records].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const payload = JSON.stringify({ integrations: sorted }, null, 2) + "\n";
  const tmp = join(dir, `.tmp-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmp, payload, { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export function toIntegrationView(rec: IntegrationRecord): IntegrationView {
  if (rec.kind === "http") {
    return {
      id: rec.id,
      kind: "http",
      enabled: rec.enabled,
      url: rec.url,
      hasBearerToken: !!rec.bearerToken,
      headerNames: Object.keys(rec.headers ?? {}).sort(),
      updatedAt: rec.updatedAt,
    };
  }
  return {
    id: rec.id,
    kind: "stdio",
    enabled: rec.enabled,
    command: rec.command,
    args: [...rec.args],
    envNames: Object.keys(rec.env ?? {}).sort(),
    updatedAt: rec.updatedAt,
  };
}

export function listIntegrations(file = integrationsFile()): IntegrationView[] {
  return readRecords(file).map(toIntegrationView);
}

export function getIntegration(id: string, file = integrationsFile()): IntegrationRecord | undefined {
  if (typeof id !== "string" || !ID_RE.test(id) || RESERVED_IDS.has(id)) return undefined;
  return readRecords(file).find((r) => r.id === id);
}

export function enabledIntegrations(file = integrationsFile()): IntegrationRecord[] {
  return readRecords(file).filter((r) => r.enabled);
}

export function saveIntegration(id: string, input: IntegrationInput, file = integrationsFile()): IntegrationView {
  const validId = checkIntegrationId(id);
  if (!isPlainObject(input)) throw new HttpError(400, "integration body must be a JSON object");
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    throw new HttpError(400, "enabled must be true or false");
  }
  if (input.kind !== "http" && input.kind !== "stdio") {
    throw new HttpError(400, 'kind must be "http" or "stdio"');
  }

  const records = readRecords(file);
  const existing = records.find((r) => r.id === validId);
  const enabled = input.enabled ?? existing?.enabled ?? true;
  const updatedAt = Date.now();
  let next: IntegrationRecord;

  if (input.kind === "http") {
    const url = validateUrl(input.url);
    if (input.clearBearerToken !== undefined && typeof input.clearBearerToken !== "boolean") {
      throw new HttpError(400, "clearBearerToken must be true or false");
    }
    if (input.bearerToken !== undefined) {
      if (typeof input.bearerToken !== "string" || /[\0\r\n]/.test(input.bearerToken)) {
        throw new HttpError(400, "bearerToken must be a single-line string");
      }
    }
    const prev = existing?.kind === "http" ? existing : undefined;
    let bearerToken: string | undefined;
    if (input.clearBearerToken === true || input.bearerToken === "") {
      bearerToken = undefined;
    } else if (typeof input.bearerToken === "string") {
      bearerToken = input.bearerToken;
    } else {
      bearerToken = prev?.bearerToken;
    }
    const headers = mergeKeyValues(prev?.headers, input.headers, input.removeHeaders, HEADER_NAME_RE, "header", false);
    next = {
      id: validId,
      kind: "http",
      enabled,
      url,
      ...(bearerToken ? { bearerToken } : {}),
      ...(headers ? { headers } : {}),
      updatedAt,
    };
  } else {
    if (typeof input.command !== "string" || /[\0\r\n]/.test(input.command)) {
      throw new HttpError(400, "command must be a single-line string");
    }
    const command = input.command.trim();
    if (!command) throw new HttpError(400, "command is required");
    let args: string[] = [];
    if (input.args !== undefined) {
      if (!Array.isArray(input.args) || !input.args.every((a) => typeof a === "string" && !a.includes("\0"))) {
        throw new HttpError(400, "args must be an array of strings");
      }
      args = [...input.args];
    }
    const prev = existing?.kind === "stdio" ? existing : undefined;
    const env = mergeKeyValues(prev?.env, input.env, input.removeEnv, ENV_NAME_RE, "env", true);
    next = {
      id: validId,
      kind: "stdio",
      enabled,
      command,
      args,
      ...(env ? { env } : {}),
      updatedAt,
    };
  }

  const nextRecords = records.filter((r) => r.id !== validId);
  nextRecords.push(next);
  writeRecords(nextRecords, file);
  return toIntegrationView(next);
}

export function toggleIntegration(id: string, enabled: boolean, file = integrationsFile()): IntegrationView {
  if (typeof enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
  const records = readRecords(file);
  const existing = typeof id === "string" && ID_RE.test(id) && !RESERVED_IDS.has(id) ? records.find((r) => r.id === id) : undefined;
  if (!existing) throw new HttpError(404, `no integration named ${id}`);
  const updated: IntegrationRecord = { ...existing, enabled, updatedAt: Date.now() };
  writeRecords(
    records.map((r) => (r.id === id ? updated : r)),
    file,
  );
  return toIntegrationView(updated);
}

export function removeIntegration(id: string, file = integrationsFile()): void {
  const records = readRecords(file);
  const exists = typeof id === "string" && ID_RE.test(id) && !RESERVED_IDS.has(id) && records.some((r) => r.id === id);
  if (!exists) throw new HttpError(404, `no integration named ${id}`);
  writeRecords(
    records.filter((r) => r.id !== id),
    file,
  );
}
