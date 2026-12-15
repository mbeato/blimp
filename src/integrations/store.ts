// Private store for shared MCP integrations: <socket dir>/integrations.json (600 in a 700 folder).
// Never readable via /fs routes or assistant/worker Read rules, and secrets (bearer tokens, custom
// header values, env values) are write-only — listIntegrations and HTTP routes return IntegrationView only.

import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { HttpError } from "../files";
import { blimpDir } from "../sessions";

export type IntegrationKind = "http" | "stdio";

export type OAuthTokenAuthMethod = "client_secret_post" | "client_secret_basic" | "none";

export type IntegrationOAuth = {
  clientId?: string;
  clientSecret?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  tokenAuthMethod?: OAuthTokenAuthMethod;
  scopes?: string[];
  redirectUri?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  extraAuthParams?: Record<string, string>;
};

export type IntegrationOAuthInput = {
  clientId?: string;
  clientSecret?: string;
  clearClientSecret?: boolean;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  tokenAuthMethod?: OAuthTokenAuthMethod;
  scopes?: string[];
  redirectUri?: string;
  extraAuthParams?: Record<string, string>;
};

export type IntegrationOAuthView = {
  configured: boolean;
  authorized: boolean;
  hasClientSecret: boolean;
  hasRefreshToken: boolean;
  expiresAt?: number;
  scopes: string[];
  clientId?: string;
  redirectUri?: string;
};

export type IntegrationRecord =
  | {
      id: string;
      kind: "http";
      enabled: boolean;
      url: string;
      bearerToken?: string;
      headers?: Record<string, string>;
      oauth?: IntegrationOAuth;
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
      oauth?: IntegrationOAuthView;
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
      oauth?: IntegrationOAuthInput;
      clearOAuth?: boolean;
    }
  | {
      kind: "stdio";
      enabled?: boolean;
      command: string;
      args?: string[];
      env?: Record<string, string>;
      removeEnv?: string[];
    };

export const integrationsFile = (dir = blimpDir()) => join(dir, "integrations.json");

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

const OAUTH_AUTH_METHODS = new Set<OAuthTokenAuthMethod>(["client_secret_post", "client_secret_basic", "none"]);

function sanitizeOAuthString(v: unknown, label: string): string | undefined {
  if (typeof v !== "string" || /[\0\r\n]/.test(v)) {
    throw new HttpError(400, `${label} must be a single-line string`);
  }
  return v === "" ? undefined : v;
}

function validateOAuthScopes(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || !raw.every((s) => typeof s === "string" && !/[\0\r\n]/.test(s))) {
    throw new HttpError(400, "oauth.scopes must be an array of single-line strings");
  }
  const cleaned = [...new Set(raw.map((s) => s.trim()).filter(Boolean))];
  return cleaned.length > 0 ? cleaned : undefined;
}

function validateOAuthExtraParams(raw: unknown): Record<string, string> | undefined {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, "oauth.extraAuthParams must be an object of strings");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!k || PROTO_KEYS.has(k) || /[\0\r\n]/.test(k)) {
      throw new HttpError(400, `invalid oauth.extraAuthParams key: ${k}`);
    }
    if (typeof v !== "string" || /[\0\r\n]/.test(v)) {
      throw new HttpError(400, `invalid value for oauth.extraAuthParams "${k}"`);
    }
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function pruneOAuth(o: IntegrationOAuth): IntegrationOAuth | undefined {
  const out: IntegrationOAuth = {};
  if (o.clientId) out.clientId = o.clientId;
  if (o.clientSecret) out.clientSecret = o.clientSecret;
  if (o.authorizationEndpoint) out.authorizationEndpoint = o.authorizationEndpoint;
  if (o.tokenEndpoint) out.tokenEndpoint = o.tokenEndpoint;
  if (o.tokenAuthMethod) out.tokenAuthMethod = o.tokenAuthMethod;
  if (o.scopes && o.scopes.length > 0) out.scopes = [...o.scopes];
  if (o.redirectUri) out.redirectUri = o.redirectUri;
  if (o.accessToken) out.accessToken = o.accessToken;
  if (o.refreshToken) out.refreshToken = o.refreshToken;
  if (o.expiresAt !== undefined && Number.isFinite(o.expiresAt)) out.expiresAt = o.expiresAt;
  if (o.extraAuthParams && Object.keys(o.extraAuthParams).length > 0) out.extraAuthParams = { ...o.extraAuthParams };
  return Object.keys(out).length > 0 ? out : undefined;
}

const LOCK_WAIT_ARR = new Int32Array(new SharedArrayBuffer(4));
const DEFAULT_STALE_LOCK_MS = 30_000;
const STALE_REAP_LOCK_MS = 5_000;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;

function ensureSecureDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

export function unlinkIfExists(path: string) {
  try {
    unlinkSync(path);
  } catch (e: any) {
    if (e?.code !== "ENOENT") throw e;
  }
}

export function writeProtectedAtomic(file: string, payload: string) {
  ensureSecureDir(dirname(file));
  const tmp = `${file}.tmp`;
  unlinkIfExists(tmp);
  try {
    writeFileSync(tmp, payload, { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkIfExists(tmp);
    } catch {}
    throw e;
  }
}

function readLockToken(lockPath: string): string | undefined {
  try {
    const raw = readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return isPlainObject(parsed) && typeof parsed.token === "string" ? parsed.token : undefined;
  } catch {
    return undefined;
  }
}

function reclaimStaleLock(lockPath: string, staleMs: number): boolean {
  const reapPath = `${lockPath}.reap`;
  let rfd: number;
  try {
    rfd = openSync(reapPath, "wx", 0o600);
  } catch (e: any) {
    if (e?.code !== "EEXIST") throw e;
    try {
      const rst = statSync(reapPath);
      if (Date.now() - rst.mtimeMs > STALE_REAP_LOCK_MS) {
        unlinkIfExists(reapPath);
      }
    } catch (se: any) {
      if (se?.code !== "ENOENT") throw se;
      return true;
    }
    return false;
  }

  try {
    closeSync(rfd);
    let st;
    try {
      st = statSync(lockPath);
    } catch (e: any) {
      if (e?.code === "ENOENT") return true;
      throw e;
    }
    if (Date.now() - st.mtimeMs > staleMs) {
      unlinkIfExists(lockPath);
      return true;
    }
    return false;
  } finally {
    try {
      unlinkIfExists(reapPath);
    } catch {}
  }
}

export function tryAcquireLockOnce(lockPath: string, payload: string, staleMs = DEFAULT_STALE_LOCK_MS): "acquired" | "retry" | "wait" {
  ensureSecureDir(dirname(lockPath));
  try {
    const fd = openSync(lockPath, "wx", 0o600);
    try {
      writeSync(fd, payload);
    } finally {
      closeSync(fd);
    }
    return "acquired";
  } catch (e: any) {
    if (e?.code !== "EEXIST") throw e;
  }

  let st;
  try {
    st = statSync(lockPath);
  } catch (e: any) {
    if (e?.code === "ENOENT") return "retry";
    throw e;
  }
  if (Date.now() - st.mtimeMs > staleMs) {
    return reclaimStaleLock(lockPath, staleMs) ? "retry" : "wait";
  }
  return "wait";
}

export function makeLockPayload(): { token: string; payload: string } {
  const token = randomBytes(16).toString("hex");
  const payload = JSON.stringify({ token, pid: process.pid, createdAt: Date.now() }) + "\n";
  return { token, payload };
}

export function releaseLockIfOwned(lockPath: string, token: string) {
  if (readLockToken(lockPath) === token) {
    try {
      unlinkIfExists(lockPath);
    } catch {}
  }
}

export function withFileLockSync<T>(
  lockPath: string,
  fn: () => T,
  opts?: { staleMs?: number; timeoutMs?: number },
): T {
  const staleMs = opts?.staleMs ?? DEFAULT_STALE_LOCK_MS;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const { token, payload } = makeLockPayload();
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const res = tryAcquireLockOnce(lockPath, payload, staleMs);
    if (res === "acquired") break;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for lock ${basename(lockPath)}`);
    }
    if (res === "wait") {
      Atomics.wait(LOCK_WAIT_ARR, 0, 0, 15);
    }
  }

  try {
    return fn();
  } finally {
    releaseLockIfOwned(lockPath, token);
  }
}

export function withStoreLock<T>(file: string, fn: () => T): T {
  return withFileLockSync(join(dirname(file), ".integrations.lock"), fn);
}

function mergeOAuthInput(prev: IntegrationOAuth | undefined, input: unknown): IntegrationOAuth | undefined {
  if (!isPlainObject(input)) throw new HttpError(400, "oauth must be an object");
  if (input.clearClientSecret !== undefined && typeof input.clearClientSecret !== "boolean") {
    throw new HttpError(400, "oauth.clearClientSecret must be true or false");
  }
  const next: IntegrationOAuth = { ...(prev ? pruneOAuth(prev) : undefined) };
  if (input.clientId !== undefined) {
    next.clientId = sanitizeOAuthString(input.clientId, "oauth.clientId");
  }
  const clearedSecret = input.clearClientSecret === true || input.clientSecret === "";
  if (clearedSecret) {
    next.clientSecret = undefined;
    if (input.tokenAuthMethod === undefined && (next.tokenAuthMethod === "client_secret_post" || next.tokenAuthMethod === "client_secret_basic")) {
      next.tokenAuthMethod = undefined;
    }
  } else if (input.clientSecret !== undefined) {
    next.clientSecret = sanitizeOAuthString(input.clientSecret, "oauth.clientSecret");
  }
  if (input.authorizationEndpoint !== undefined) {
    next.authorizationEndpoint = validateUrl(input.authorizationEndpoint);
  }
  if (input.tokenEndpoint !== undefined) {
    next.tokenEndpoint = validateUrl(input.tokenEndpoint);
  }
  if (input.redirectUri !== undefined) {
    next.redirectUri = validateUrl(input.redirectUri);
  }
  if (input.tokenAuthMethod !== undefined) {
    if (typeof input.tokenAuthMethod !== "string" || !OAUTH_AUTH_METHODS.has(input.tokenAuthMethod as OAuthTokenAuthMethod)) {
      throw new HttpError(400, 'oauth.tokenAuthMethod must be "client_secret_post", "client_secret_basic", or "none"');
    }
    next.tokenAuthMethod = input.tokenAuthMethod as OAuthTokenAuthMethod;
  }
  if (input.scopes !== undefined) {
    next.scopes = validateOAuthScopes(input.scopes);
  }
  if (input.extraAuthParams !== undefined) {
    next.extraAuthParams = validateOAuthExtraParams(input.extraAuthParams);
  }
  if (prev && (next.clientId !== prev.clientId || next.tokenEndpoint !== prev.tokenEndpoint)) {
    next.accessToken = undefined;
    next.refreshToken = undefined;
    next.expiresAt = undefined;
    if (input.tokenAuthMethod === undefined) {
      next.tokenAuthMethod = undefined;
    }
  }
  return pruneOAuth(next);
}

function readOAuthRecord(raw: unknown): IntegrationOAuth | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: IntegrationOAuth = {};
  if (typeof raw.clientId === "string" && raw.clientId && !/[\0\r\n]/.test(raw.clientId)) out.clientId = raw.clientId;
  if (typeof raw.clientSecret === "string" && raw.clientSecret && !/[\0\r\n]/.test(raw.clientSecret)) out.clientSecret = raw.clientSecret;
  if (typeof raw.authorizationEndpoint === "string") {
    try {
      out.authorizationEndpoint = validateUrl(raw.authorizationEndpoint);
    } catch {}
  }
  if (typeof raw.tokenEndpoint === "string") {
    try {
      out.tokenEndpoint = validateUrl(raw.tokenEndpoint);
    } catch {}
  }
  if (typeof raw.tokenAuthMethod === "string" && OAUTH_AUTH_METHODS.has(raw.tokenAuthMethod as OAuthTokenAuthMethod)) {
    out.tokenAuthMethod = raw.tokenAuthMethod as OAuthTokenAuthMethod;
  }
  if (Array.isArray(raw.scopes)) {
    const scopes = raw.scopes.filter((s): s is string => typeof s === "string" && s.trim() !== "" && !/[\0\r\n]/.test(s)).map((s) => s.trim());
    if (scopes.length > 0) out.scopes = scopes;
  }
  if (typeof raw.redirectUri === "string") {
    try {
      out.redirectUri = validateUrl(raw.redirectUri);
    } catch {}
  }
  if (typeof raw.accessToken === "string" && raw.accessToken && !/[\0\r\n]/.test(raw.accessToken)) out.accessToken = raw.accessToken;
  if (typeof raw.refreshToken === "string" && raw.refreshToken && !/[\0\r\n]/.test(raw.refreshToken)) out.refreshToken = raw.refreshToken;
  if (typeof raw.expiresAt === "number" && Number.isFinite(raw.expiresAt)) out.expiresAt = raw.expiresAt;
  if (isPlainObject(raw.extraAuthParams)) {
    const extra: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.extraAuthParams)) {
      if (k && !PROTO_KEYS.has(k) && !/[\0\r\n]/.test(k) && typeof v === "string" && !/[\0\r\n]/.test(v)) {
        extra[k] = v;
      }
    }
    if (Object.keys(extra).length > 0) out.extraAuthParams = extra;
  }
  return Object.keys(out).length > 0 ? out : undefined;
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
      const oauth = readOAuthRecord(item.oauth);
      out.push({
        id: item.id,
        kind: "http",
        enabled: item.enabled,
        url: item.url,
        ...(typeof item.bearerToken === "string" && item.bearerToken ? { bearerToken: item.bearerToken } : {}),
        ...(isPlainObject(item.headers) ? { headers: Object.fromEntries(Object.entries(item.headers).filter(([, v]) => typeof v === "string") as [string, string][]) } : {}),
        ...(oauth ? { oauth } : {}),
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
  const sorted = [...records].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const payload = JSON.stringify({ integrations: sorted }, null, 2) + "\n";
  writeProtectedAtomic(file, payload);
}

export function toIntegrationView(rec: IntegrationRecord): IntegrationView {
  if (rec.kind === "http") {
    let oauthView: IntegrationOAuthView | undefined;
    if (rec.oauth) {
      const o = rec.oauth;
      oauthView = {
        configured: Boolean(
          o.clientId ||
            o.clientSecret ||
            o.authorizationEndpoint ||
            o.tokenEndpoint ||
            o.tokenAuthMethod ||
            (o.scopes && o.scopes.length > 0) ||
            o.redirectUri ||
            o.accessToken ||
            o.refreshToken ||
            (o.extraAuthParams && Object.keys(o.extraAuthParams).length > 0),
        ),
        authorized: Boolean(o.accessToken),
        hasClientSecret: Boolean(o.clientSecret),
        hasRefreshToken: Boolean(o.refreshToken),
        ...(o.expiresAt !== undefined ? { expiresAt: o.expiresAt } : {}),
        scopes: [...(o.scopes ?? [])],
        ...(o.clientId ? { clientId: o.clientId } : {}),
        ...(o.redirectUri ? { redirectUri: o.redirectUri } : {}),
      };
    }
    return {
      id: rec.id,
      kind: "http",
      enabled: rec.enabled,
      url: rec.url,
      hasBearerToken: !!rec.bearerToken,
      headerNames: Object.keys(rec.headers ?? {}).sort(),
      ...(oauthView ? { oauth: oauthView } : {}),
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

  return withStoreLock(file, () => {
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
      if (input.clearOAuth !== undefined && typeof input.clearOAuth !== "boolean") {
        throw new HttpError(400, "clearOAuth must be true or false");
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
      let oauth: IntegrationOAuth | undefined;
      if (input.clearOAuth === true) {
        oauth = undefined;
      } else if (input.oauth !== undefined) {
        oauth = mergeOAuthInput(prev?.oauth, input.oauth);
      } else {
        oauth = prev?.oauth;
      }
      next = {
        id: validId,
        kind: "http",
        enabled,
        url,
        ...(bearerToken ? { bearerToken } : {}),
        ...(headers ? { headers } : {}),
        ...(oauth ? { oauth } : {}),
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
  });
}

export function updateIntegrationOAuth(id: string, patch: Partial<IntegrationOAuth>, file = integrationsFile()): IntegrationRecord {
  if (!isPlainObject(patch)) throw new HttpError(400, "oauth patch must be an object");
  return withStoreLock(file, () => {
    const records = readRecords(file);
    const existing = typeof id === "string" && ID_RE.test(id) && !RESERVED_IDS.has(id) ? records.find((r) => r.id === id) : undefined;
    if (!existing) throw new HttpError(404, `no integration named ${id}`);
    if (existing.kind !== "http") throw new HttpError(400, `integration "${id}" is not an http integration`);

    const nextOAuth: IntegrationOAuth = { ...(existing.oauth ? pruneOAuth(existing.oauth) : undefined) };
    if (Object.hasOwn(patch, "clientId")) {
      nextOAuth.clientId = patch.clientId === undefined ? undefined : sanitizeOAuthString(patch.clientId, "oauth.clientId");
    }
    if (Object.hasOwn(patch, "clientSecret")) {
      nextOAuth.clientSecret = patch.clientSecret === undefined ? undefined : sanitizeOAuthString(patch.clientSecret, "oauth.clientSecret");
    }
    if (Object.hasOwn(patch, "authorizationEndpoint")) {
      nextOAuth.authorizationEndpoint = patch.authorizationEndpoint === undefined ? undefined : validateUrl(patch.authorizationEndpoint);
    }
    if (Object.hasOwn(patch, "tokenEndpoint")) {
      nextOAuth.tokenEndpoint = patch.tokenEndpoint === undefined ? undefined : validateUrl(patch.tokenEndpoint);
    }
    if (Object.hasOwn(patch, "redirectUri")) {
      nextOAuth.redirectUri = patch.redirectUri === undefined ? undefined : validateUrl(patch.redirectUri);
    }
    if (Object.hasOwn(patch, "tokenAuthMethod")) {
      if (patch.tokenAuthMethod === undefined) {
        nextOAuth.tokenAuthMethod = undefined;
      } else {
        if (typeof patch.tokenAuthMethod !== "string" || !OAUTH_AUTH_METHODS.has(patch.tokenAuthMethod)) {
          throw new HttpError(400, 'oauth.tokenAuthMethod must be "client_secret_post", "client_secret_basic", or "none"');
        }
        nextOAuth.tokenAuthMethod = patch.tokenAuthMethod;
      }
    }
    if (Object.hasOwn(patch, "scopes")) {
      nextOAuth.scopes = patch.scopes === undefined ? undefined : validateOAuthScopes(patch.scopes);
    }
    if (Object.hasOwn(patch, "accessToken")) {
      nextOAuth.accessToken = patch.accessToken === undefined ? undefined : sanitizeOAuthString(patch.accessToken, "oauth.accessToken");
    }
    if (Object.hasOwn(patch, "refreshToken")) {
      nextOAuth.refreshToken = patch.refreshToken === undefined ? undefined : sanitizeOAuthString(patch.refreshToken, "oauth.refreshToken");
    }
    if (Object.hasOwn(patch, "expiresAt")) {
      if (patch.expiresAt === undefined) {
        nextOAuth.expiresAt = undefined;
      } else {
        if (typeof patch.expiresAt !== "number" || !Number.isFinite(patch.expiresAt)) {
          throw new HttpError(400, "oauth.expiresAt must be a finite number");
        }
        nextOAuth.expiresAt = patch.expiresAt;
      }
    }
    if (Object.hasOwn(patch, "extraAuthParams")) {
      nextOAuth.extraAuthParams = patch.extraAuthParams === undefined ? undefined : validateOAuthExtraParams(patch.extraAuthParams);
    }

    const cleaned = pruneOAuth(nextOAuth);
    const { oauth: _prevOAuth, ...rest } = existing;
    const updated: IntegrationRecord = {
      ...rest,
      ...(cleaned ? { oauth: cleaned } : {}),
      updatedAt: Date.now(),
    };
    writeRecords(
      records.map((r) => (r.id === id ? updated : r)),
      file,
    );
    return updated;
  });
}

export function toggleIntegration(id: string, enabled: boolean, file = integrationsFile()): IntegrationView {
  if (typeof enabled !== "boolean") throw new HttpError(400, "enabled must be true or false");
  return withStoreLock(file, () => {
    const records = readRecords(file);
    const existing = typeof id === "string" && ID_RE.test(id) && !RESERVED_IDS.has(id) ? records.find((r) => r.id === id) : undefined;
    if (!existing) throw new HttpError(404, `no integration named ${id}`);
    const updated: IntegrationRecord = { ...existing, enabled, updatedAt: Date.now() };
    writeRecords(
      records.map((r) => (r.id === id ? updated : r)),
      file,
    );
    return toIntegrationView(updated);
  });
}

export function removeIntegration(id: string, file = integrationsFile()): void {
  withStoreLock(file, () => {
    const records = readRecords(file);
    const exists = typeof id === "string" && ID_RE.test(id) && !RESERVED_IDS.has(id) && records.some((r) => r.id === id);
    if (!exists) throw new HttpError(404, `no integration named ${id}`);
    writeRecords(
      records.filter((r) => r.id !== id),
      file,
    );
  });
}
