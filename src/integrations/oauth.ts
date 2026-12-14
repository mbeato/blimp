// OAuth 2.1 + PKCE S256, RFC 9728/8414/7591 discovery, loopback callback, and lock-guarded
// token refresh for shared HTTP MCP integrations.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HttpError } from "../files";
import {
  getIntegration,
  integrationsFile,
  type IntegrationOAuth,
  type IntegrationRecord,
  type IntegrationView,
  makeLockPayload,
  type OAuthTokenAuthMethod,
  releaseLockIfOwned,
  toIntegrationView,
  tryAcquireLockOnce,
  updateIntegrationOAuth,
  validateUrl,
  withFileLockSync,
  writeProtectedAtomic,
} from "./store";

export type DiscoveredOAuthMetadata = {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  tokenAuthMethods?: string[];
  scopesSupported: string[];
  extraAuthParams?: Record<string, string>;
};

export type DynamicClientRegistration = {
  clientId: string;
  clientSecret?: string;
  tokenAuthMethod: OAuthTokenAuthMethod;
};

export type StartedOAuthFlow = {
  authorizeUrl: string;
  redirectUri: string;
  state: string;
  scopes: string[];
  expiresAt: number;
};

export type OAuthTokenResult = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
};

type PendingOAuthRecord = {
  id: string;
  codeVerifier: string;
  state: string;
  redirectUri: string;
  createdAt: number;
  expiresAt: number;
};

type PendingOAuthStore = {
  pending: Record<string, PendingOAuthRecord>;
};

const PENDING_TTL_MS = 15 * 60_000;
const REFRESH_SKEW_MS = 60_000;
const STALE_LOCK_MS = 30_000;
const DEFAULT_REDIRECT_URI = "http://127.0.0.1:8765/callback";
const DEFAULT_LOOPBACK_TIMEOUT_MS = 300_000;

export const oauthPendingFile = (integrationsPath = integrationsFile()) => join(dirname(integrationsPath), "oauth-pending.json");

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function cleanStringArray(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const cleaned = v.filter((x): x is string => typeof x === "string" && x.trim() !== "" && !/[\0\r\n]/.test(x)).map((x) => x.trim());
  return cleaned.length > 0 ? cleaned : undefined;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

const LOCAL_DISCOVERY_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function isLoopbackHost(rawUrl: string): boolean {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    return LOCAL_DISCOVERY_HOSTS.has(h) || /^127\.\d+\.\d+\.\d+$/.test(h);
  } catch {
    return false;
  }
}

function isBlockedMetadataHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    h === "0.0.0.0" ||
    h === "::" ||
    h === "::0" ||
    h.startsWith("169.254.") ||
    /^fe[89ab][0-9a-f]:/i.test(h) ||
    h === "metadata.google.internal"
  );
}

export function validateDiscoveryUrl(raw: unknown, allowLoopback: boolean): string {
  const validated = validateUrl(raw);
  const u = new URL(validated);
  if (isBlockedMetadataHost(u.hostname)) {
    throw new HttpError(400, "discovery url host is not allowed");
  }
  if (!allowLoopback && (u.protocol !== "https:" || isLoopbackHost(validated))) {
    throw new HttpError(400, "remote discovery url must use https:// and cannot target loopback");
  }
  return validated;
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

function isRedirectError(e: unknown): boolean {
  if (e instanceof HttpError && e.status === 400 && /redirect/i.test(e.message)) return true;
  const msg = (e as Error)?.message ?? "";
  return e instanceof TypeError && /redirect/i.test(msg);
}

async function fetchJsonCandidate(url: string, fetchFn: typeof fetch): Promise<Record<string, unknown> | undefined> {
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
    });
    if (isRedirectStatus(res.status)) {
      throw new HttpError(400, `Unexpected HTTP ${res.status} redirect from ${url}`);
    }
    if (!res.ok) return undefined;
    const parsed = (await res.json()) as unknown;
    return isPlainObject(parsed) ? parsed : undefined;
  } catch (e) {
    if (isRedirectError(e)) throw e;
    return undefined;
  }
}

function parseResourceMetadataHeader(header: string | null): string | undefined {
  if (!header) return undefined;
  const match = header.match(/(?:^|[\s,;])resource_metadata\s*=\s*(?:"([^"]+)"|([^\s,;]+))/i);
  const raw = (match?.[1] ?? match?.[2] ?? "").trim();
  return raw || undefined;
}

export async function discoverOAuthMetadata(mcpUrl: string, opts?: { fetchFn?: typeof fetch }): Promise<DiscoveredOAuthMetadata> {
  const fetchFn = opts?.fetchFn ?? fetch;
  const validatedMcp = validateUrl(mcpUrl);
  const u = new URL(validatedMcp);
  const allowLoopback = isLoopbackHost(validatedMcp);
  const cleanPath = u.pathname.replace(/\/+$/, "");

  const prmCandidates: string[] = [];
  if (cleanPath) prmCandidates.push(`${u.origin}/.well-known/oauth-protected-resource${cleanPath}`);
  prmCandidates.push(`${u.origin}/.well-known/oauth-protected-resource`);

  let authServer: string | undefined;
  let prmScopes: string[] | undefined;

  const tryPrm = (doc: Record<string, unknown> | undefined): boolean => {
    if (!doc) return false;
    const servers = cleanStringArray(doc.authorization_servers);
    if (!servers?.length) return false;
    authServer = servers[0];
    prmScopes = cleanStringArray(doc.scopes_supported);
    return true;
  };

  for (const candidate of prmCandidates) {
    if (tryPrm(await fetchJsonCandidate(candidate, fetchFn))) break;
  }

  if (!authServer) {
    let wwwAuth: string | null = null;
    try {
      const probe = await fetchFn(u.toString(), {
        method: "GET",
        headers: { Accept: "application/json, text/event-stream" },
        redirect: "error",
      });
      if (isRedirectStatus(probe.status)) {
        throw new HttpError(400, `Unexpected HTTP ${probe.status} redirect from ${u.toString()}`);
      }
      wwwAuth = probe.headers.get("www-authenticate");
      await probe.body?.cancel().catch(() => {});
    } catch (e) {
      if (isRedirectError(e)) throw e;
      wwwAuth = null;
    }
    const rawMetaUrl = parseResourceMetadataHeader(wwwAuth);
    if (rawMetaUrl) {
      const validatedMetaUrl = validateDiscoveryUrl(rawMetaUrl, allowLoopback);
      tryPrm(await fetchJsonCandidate(validatedMetaUrl, fetchFn));
    }
  }

  if (!authServer) {
    throw new Error(`Could not discover OAuth protected resource metadata for ${mcpUrl}`);
  }

  const validatedAuthServer = validateDiscoveryUrl(authServer, allowLoopback);
  const asUrl = new URL(validatedAuthServer);
  const asPath = asUrl.pathname.replace(/\/+$/, "");
  const asCandidates: string[] = [];
  if (asPath) {
    asCandidates.push(`${asUrl.origin}/.well-known/oauth-authorization-server${asPath}`);
    asCandidates.push(`${asUrl.origin}/.well-known/openid-configuration${asPath}`);
    asCandidates.push(`${asUrl.origin}${asPath}/.well-known/openid-configuration`);
  }
  asCandidates.push(`${asUrl.origin}/.well-known/oauth-authorization-server`);
  asCandidates.push(`${asUrl.origin}/.well-known/openid-configuration`);

  for (const candidate of asCandidates) {
    const doc = await fetchJsonCandidate(candidate, fetchFn);
    if (!doc) continue;
    if (typeof doc.authorization_endpoint !== "string" || typeof doc.token_endpoint !== "string") continue;

    if (typeof doc.issuer === "string" && doc.issuer.trim()) {
      if (doc.issuer.replace(/\/+$/, "") !== validatedAuthServer.replace(/\/+$/, "")) {
        throw new HttpError(400, `OAuth metadata issuer mismatch: expected ${validatedAuthServer}`);
      }
    }

    const authorizationEndpoint = validateDiscoveryUrl(doc.authorization_endpoint, allowLoopback);
    const tokenEndpoint = validateDiscoveryUrl(doc.token_endpoint, allowLoopback);
    const registrationEndpoint =
      typeof doc.registration_endpoint === "string" && doc.registration_endpoint.trim()
        ? validateDiscoveryUrl(doc.registration_endpoint, allowLoopback)
        : undefined;
    const tokenAuthMethods = cleanStringArray(doc.token_endpoint_auth_methods_supported);
    const asScopes = cleanStringArray(doc.scopes_supported);
    const scopesSupported = prmScopes?.length ? prmScopes : (asScopes ?? []);
    const isGoogle = new URL(authorizationEndpoint).hostname === "accounts.google.com";
    const extraAuthParams = isGoogle ? { access_type: "offline", prompt: "consent" } : undefined;

    return {
      authorizationEndpoint,
      tokenEndpoint,
      ...(registrationEndpoint ? { registrationEndpoint } : {}),
      ...(tokenAuthMethods ? { tokenAuthMethods } : {}),
      scopesSupported,
      ...(extraAuthParams ? { extraAuthParams } : {}),
    };
  }

  throw new Error(`Could not discover OAuth authorization server metadata from ${authServer}`);
}

export async function registerDynamicClient(
  registrationEndpoint: string,
  redirectUri: string,
  opts?: { fetchFn?: typeof fetch; clientName?: string },
): Promise<DynamicClientRegistration> {
  const fetchFn = opts?.fetchFn ?? fetch;
  const endpoint = validateUrl(registrationEndpoint);
  const validRedirect = validateUrl(redirectUri);

  const res = await fetchFn(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    redirect: "error",
    body: JSON.stringify({
      client_name: opts?.clientName ?? "blimp",
      redirect_uris: [validRedirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });

  if (isRedirectStatus(res.status)) {
    throw new Error(`Dynamic client registration failed: unexpected HTTP ${res.status} redirect`);
  }

  let data: Record<string, unknown> | undefined;
  try {
    const parsed = (await res.json()) as unknown;
    if (isPlainObject(parsed)) data = parsed;
  } catch {
    data = undefined;
  }

  if (!res.ok) {
    const msg =
      (typeof data?.error_description === "string" && data.error_description) ||
      (typeof data?.error === "string" && data.error) ||
      `Dynamic client registration failed (HTTP ${res.status})`;
    throw new Error(msg);
  }

  const clientId = typeof data?.client_id === "string" ? data.client_id : "";
  if (!clientId || /[\0\r\n]/.test(clientId)) {
    throw new Error("Dynamic client registration response missing valid client_id");
  }

  const clientSecret =
    typeof data?.client_secret === "string" && data.client_secret && !/[\0\r\n]/.test(data.client_secret) ? data.client_secret : undefined;

  let tokenAuthMethod: OAuthTokenAuthMethod;
  const rawMethod = data?.token_endpoint_auth_method;
  if (rawMethod === "client_secret_post" || rawMethod === "client_secret_basic" || rawMethod === "none") {
    tokenAuthMethod = rawMethod;
  } else {
    tokenAuthMethod = clientSecret ? "client_secret_post" : "none";
  }

  return {
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    tokenAuthMethod,
  };
}

function parseCallbackParams(
  params: URLSearchParams,
  isUrl: boolean,
): { code: string; state?: string; isUrl: boolean; hasParams: boolean } {
  const err = params.get("error");
  if (err) {
    const desc = params.get("error_description");
    throw new Error(desc ? `OAuth authorization failed: ${err} (${desc})` : `OAuth authorization failed: ${err}`);
  }
  const code = params.get("code")?.trim() ?? "";
  if (!code || /[\0\r\n]/.test(code)) {
    throw new Error("OAuth callback input is missing a valid authorization code");
  }
  const hasState = params.has("state");
  const state = hasState ? (params.get("state") ?? "") : undefined;
  return { code, ...(state !== undefined ? { state } : {}), isUrl, hasParams: true };
}

export function parseAuthCallbackInput(raw: string): { code: string; state?: string; isUrl: boolean; hasParams: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("OAuth callback input is empty");

  if (/^https?:\/\//i.test(trimmed)) {
    let u: URL;
    try {
      u = new URL(trimmed);
    } catch {
      throw new Error("Invalid OAuth callback URL");
    }
    return parseCallbackParams(u.searchParams, true);
  }

  if (/^\?|(?:^|&)code=|(?:^|&)error=/.test(trimmed)) {
    const qs = trimmed.startsWith("?") ? trimmed.slice(1) : trimmed;
    return parseCallbackParams(new URLSearchParams(qs), false);
  }

  if (/[\0\r\n]/.test(trimmed)) {
    throw new Error("OAuth authorization code contains invalid characters");
  }
  return { code: trimmed, isUrl: false, hasParams: false };
}

function withPendingLock<T>(pendingFile: string, fn: () => T): T {
  return withFileLockSync(join(dirname(pendingFile), ".oauth-pending.lock"), fn);
}

function readPendingStore(pendingFile: string, nowMs: number): Record<string, PendingOAuthRecord> {
  let raw: string;
  try {
    raw = readFileSync(pendingFile, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT") return {};
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.pending)) return {};
  const out: Record<string, PendingOAuthRecord> = {};
  for (const [k, v] of Object.entries(parsed.pending)) {
    if (!isPlainObject(v)) continue;
    if (
      typeof v.id === "string" &&
      typeof v.codeVerifier === "string" &&
      typeof v.state === "string" &&
      typeof v.redirectUri === "string" &&
      typeof v.createdAt === "number" &&
      typeof v.expiresAt === "number" &&
      v.expiresAt > nowMs
    ) {
      out[k] = {
        id: v.id,
        codeVerifier: v.codeVerifier,
        state: v.state,
        redirectUri: v.redirectUri,
        createdAt: v.createdAt,
        expiresAt: v.expiresAt,
      };
    }
  }
  return out;
}

function writePendingStore(pendingFile: string, pending: Record<string, PendingOAuthRecord>) {
  const payload: PendingOAuthStore = { pending };
  writeProtectedAtomic(pendingFile, JSON.stringify(payload, null, 2) + "\n");
}

export function hasActivePendingOAuthFlow(id: string, opts?: { file?: string; now?: () => number }): boolean {
  const file = opts?.file ?? integrationsFile();
  const now = opts?.now ?? Date.now;
  const pendingFile = oauthPendingFile(file);
  if (!existsSync(pendingFile)) return false;
  return withPendingLock(pendingFile, () => {
    const nowMs = now();
    const pending = readPendingStore(pendingFile, nowMs)[id];
    return Boolean(pending && pending.expiresAt > nowMs);
  });
}

function pickTokenAuthMethod(
  saved: OAuthTokenAuthMethod | undefined,
  hasSecret: boolean,
  asMethods: string[] | undefined,
): OAuthTokenAuthMethod {
  if (!hasSecret) return "none";
  if (saved === "client_secret_post" || saved === "client_secret_basic") return saved;
  if (!asMethods || asMethods.length === 0) return "client_secret_post";
  if (asMethods.includes("client_secret_post") || !asMethods.includes("client_secret_basic")) {
    return "client_secret_post";
  }
  return "client_secret_basic";
}

export async function startOAuthFlow(
  id: string,
  opts?: {
    file?: string;
    redirectUri?: string;
    ephemeralRedirectUri?: boolean;
    scopes?: string[];
    fetchFn?: typeof fetch;
    now?: () => number;
  },
): Promise<StartedOAuthFlow> {
  const file = opts?.file ?? integrationsFile();
  const now = opts?.now ?? Date.now;
  const rec = getIntegration(id, file);
  if (!rec) throw new HttpError(404, `no integration named ${id}`);
  if (rec.kind !== "http") throw new HttpError(400, `integration "${id}" is not an http integration`);

  const hasSavedEndpoints = Boolean(rec.oauth?.authorizationEndpoint && rec.oauth?.tokenEndpoint);
  const discovered = hasSavedEndpoints ? undefined : await discoverOAuthMetadata(rec.url, { fetchFn: opts?.fetchFn });

  const authorizationEndpoint = validateUrl(rec.oauth?.authorizationEndpoint ?? discovered?.authorizationEndpoint);
  const tokenEndpoint = validateUrl(rec.oauth?.tokenEndpoint ?? discovered?.tokenEndpoint);
  const explicitRedirectUri = opts?.redirectUri ?? rec.oauth?.redirectUri;
  const redirectUri = validateUrl(explicitRedirectUri ?? DEFAULT_REDIRECT_URI);

  let clientId = rec.oauth?.clientId;
  let clientSecret = rec.oauth?.clientSecret;
  let dcrAuthMethod: OAuthTokenAuthMethod | undefined;

  if (!clientId) {
    if (discovered?.registrationEndpoint) {
      const dcr = await registerDynamicClient(discovered.registrationEndpoint, redirectUri, { fetchFn: opts?.fetchFn });
      clientId = dcr.clientId;
      if (dcr.clientSecret) clientSecret = dcr.clientSecret;
      dcrAuthMethod = dcr.tokenAuthMethod;
    } else {
      throw new Error(
        `OAuth server requires a client ID — configure it with: blimpd integration set ${id} --oauth-client-id <id> --oauth-client-secret-stdin`,
      );
    }
  }

  const tokenAuthMethod = pickTokenAuthMethod(rec.oauth?.tokenAuthMethod ?? dcrAuthMethod, Boolean(clientSecret), discovered?.tokenAuthMethods);
  const scopes = opts?.scopes?.length
    ? [...opts.scopes]
    : rec.oauth?.scopes?.length
      ? [...rec.oauth.scopes]
      : [...(discovered?.scopesSupported ?? [])];

  const isGoogle = new URL(authorizationEndpoint).hostname === "accounts.google.com";
  const defaultExtra = discovered?.extraAuthParams ?? (isGoogle ? { access_type: "offline", prompt: "consent" } : undefined);
  const mergedExtra =
    defaultExtra || rec.oauth?.extraAuthParams
      ? {
          ...(defaultExtra ?? {}),
          ...(rec.oauth?.extraAuthParams ?? {}),
        }
      : undefined;

  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const state = randomBytes(24).toString("base64url");
  const createdAt = now();
  const expiresAt = createdAt + PENDING_TTL_MS;

  updateIntegrationOAuth(
    id,
    {
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      authorizationEndpoint,
      tokenEndpoint,
      tokenAuthMethod,
      ...(scopes.length > 0 ? { scopes } : {}),
      ...(!opts?.ephemeralRedirectUri && explicitRedirectUri !== undefined ? { redirectUri } : {}),
      ...(mergedExtra ? { extraAuthParams: mergedExtra } : {}),
    },
    file,
  );

  const pendingFile = oauthPendingFile(file);
  withPendingLock(pendingFile, () => {
    const pending = readPendingStore(pendingFile, createdAt);
    pending[id] = { id, codeVerifier, state, redirectUri, createdAt, expiresAt };
    writePendingStore(pendingFile, pending);
  });

  const authU = new URL(authorizationEndpoint);
  if (mergedExtra) {
    for (const [k, v] of Object.entries(mergedExtra)) {
      authU.searchParams.set(k, v);
    }
  }
  authU.searchParams.set("response_type", "code");
  authU.searchParams.set("client_id", clientId);
  authU.searchParams.set("redirect_uri", redirectUri);
  authU.searchParams.set("code_challenge", codeChallenge);
  authU.searchParams.set("code_challenge_method", "S256");
  authU.searchParams.set("state", state);
  if (scopes.length > 0) authU.searchParams.set("scope", scopes.join(" "));

  return {
    authorizeUrl: authU.toString(),
    redirectUri,
    state,
    scopes,
    expiresAt,
  };
}

export async function exchangeOAuthToken(opts: {
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  tokenAuthMethod?: OAuthTokenAuthMethod;
  params: Record<string, string>;
  fetchFn?: typeof fetch;
  now?: () => number;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<OAuthTokenResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const now = opts.now ?? Date.now;
  const endpoint = validateUrl(opts.tokenEndpoint);
  const authMethod = opts.tokenAuthMethod ?? (opts.clientSecret ? "client_secret_post" : "none");

  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(opts.params)) {
    form.set(k, v);
  }
  const headers = new Headers({
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  });

  if (authMethod === "client_secret_basic") {
    const basic = Buffer.from(`${encodeURIComponent(opts.clientId)}:${encodeURIComponent(opts.clientSecret ?? "")}`, "utf8").toString("base64");
    headers.set("Authorization", `Basic ${basic}`);
  } else if (authMethod === "client_secret_post") {
    form.set("client_id", opts.clientId);
    if (opts.clientSecret !== undefined) form.set("client_secret", opts.clientSecret);
  } else {
    form.set("client_id", opts.clientId);
  }

  const ac = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const timer = setTimeout(() => ac.abort(new Error(`OAuth token request timed out after ${timeoutMs}ms`)), timeoutMs);
  const onCallerAbort = () => ac.abort(opts.signal?.reason ?? new Error("Aborted"));
  if (opts.signal) {
    if (opts.signal.aborted) onCallerAbort();
    else opts.signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  let res: Response;
  try {
    res = await fetchFn(endpoint, {
      method: "POST",
      headers,
      body: form.toString(),
      signal: ac.signal,
      redirect: "error",
    });
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onCallerAbort);
  }

  if (isRedirectStatus(res.status)) {
    throw new Error(`OAuth token request failed: unexpected HTTP ${res.status} redirect`);
  }

  let data: Record<string, unknown> | undefined;
  try {
    const parsed = (await res.json()) as unknown;
    if (isPlainObject(parsed)) data = parsed;
  } catch {
    data = undefined;
  }

  if (!res.ok || data?.ok === false || data?.error) {
    const msg =
      (typeof data?.error_description === "string" && data.error_description) ||
      (typeof data?.error === "string" && data.error) ||
      `OAuth token request failed (HTTP ${res.status})`;
    throw new Error(msg);
  }

  const authedUser = isPlainObject(data?.authed_user) ? data.authed_user : undefined;
  const accessToken =
    (typeof data?.access_token === "string" && data.access_token) ||
    (typeof authedUser?.access_token === "string" && authedUser.access_token) ||
    "";
  if (!accessToken || /[\0\r\n]/.test(accessToken)) {
    throw new Error("OAuth token response missing access_token");
  }

  const rawRefresh =
    (typeof data?.refresh_token === "string" && data.refresh_token) ||
    (typeof authedUser?.refresh_token === "string" && authedUser.refresh_token) ||
    "";
  if (rawRefresh && /[\0\r\n]/.test(rawRefresh)) {
    throw new Error("OAuth token response contained invalid refresh_token");
  }
  const refreshToken = rawRefresh || undefined;

  const rawExpiresIn = data?.expires_in ?? authedUser?.expires_in;
  const expiresIn = rawExpiresIn !== undefined && rawExpiresIn !== null && rawExpiresIn !== "" ? Number(rawExpiresIn) : NaN;
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? now() + expiresIn * 1000 : undefined;

  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

export async function finishOAuthFlow(
  id: string,
  callbackInput: string,
  opts?: { file?: string; expectedState?: string; fetchFn?: typeof fetch; now?: () => number },
): Promise<IntegrationView> {
  const file = opts?.file ?? integrationsFile();
  const now = opts?.now ?? Date.now;
  const rec = getIntegration(id, file);
  if (!rec) throw new HttpError(404, `no integration named ${id}`);
  if (rec.kind !== "http") throw new HttpError(400, `integration "${id}" is not an http integration`);
  if (!rec.oauth?.tokenEndpoint || !rec.oauth?.clientId) {
    throw new Error(`OAuth is not configured for "${id}" — start with: blimpd integration auth ${id}`);
  }

  const pendingFile = oauthPendingFile(file);
  const nowMs = now();
  const pending = withPendingLock(pendingFile, () => {
    const pendingMap = readPendingStore(pendingFile, nowMs);
    const entry = pendingMap[id];
    if (!entry || entry.expiresAt <= nowMs) {
      if (Object.keys(pendingMap).length === 0) {
        if (existsSync(pendingFile)) writePendingStore(pendingFile, {});
      } else {
        writePendingStore(pendingFile, pendingMap);
      }
      throw new Error(`No active pending OAuth flow for "${id}" (missing or expired) — start again with: blimpd integration auth ${id}`);
    }
    return entry;
  });

  const parsed = parseAuthCallbackInput(callbackInput);
  const needStateCheck = parsed.hasParams || parsed.state !== undefined || opts?.expectedState !== undefined;
  if (needStateCheck) {
    if (parsed.hasParams && !parsed.state) {
      throw new Error("OAuth state mismatch");
    }
    const provided = parsed.state !== undefined ? parsed.state : opts?.expectedState;
    if (!provided || !safeEqual(provided, pending.state)) {
      throw new Error("OAuth state mismatch");
    }
    if (opts?.expectedState !== undefined && !safeEqual(opts.expectedState, pending.state)) {
      throw new Error("OAuth state mismatch");
    }
  }

  const tokens = await exchangeOAuthToken({
    tokenEndpoint: rec.oauth.tokenEndpoint,
    clientId: rec.oauth.clientId,
    clientSecret: rec.oauth.clientSecret,
    tokenAuthMethod: rec.oauth.tokenAuthMethod,
    params: {
      grant_type: "authorization_code",
      code: parsed.code,
      redirect_uri: pending.redirectUri,
      code_verifier: pending.codeVerifier,
    },
    fetchFn: opts?.fetchFn,
    now,
  });

  const updated = updateIntegrationOAuth(
    id,
    {
      accessToken: tokens.accessToken,
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : { expiresAt: undefined }),
    },
    file,
  );

  withPendingLock(pendingFile, () => {
    const remaining = readPendingStore(pendingFile, now());
    delete remaining[id];
    writePendingStore(pendingFile, remaining);
  });

  return toIntegrationView(updated);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function htmlPage(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,sans-serif;padding:2rem;max-width:34rem;margin:auto"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(body)}</p></body></html>`;
}

export async function runLoopbackOAuth(
  id: string,
  opts?: {
    file?: string;
    redirectUri?: string;
    scopes?: string[];
    timeoutMs?: number;
    onAuthorizeUrl?: (url: string, redirectUri: string) => void;
    fetchFn?: typeof fetch;
    now?: () => number;
  },
): Promise<IntegrationView> {
  const file = opts?.file ?? integrationsFile();
  const rec = getIntegration(id, file);
  if (!rec) throw new HttpError(404, `no integration named ${id}`);
  if (rec.kind !== "http") throw new HttpError(400, `integration "${id}" is not an http integration`);

  const effectiveRedirect = opts?.redirectUri ?? rec.oauth?.redirectUri;
  let requestedPort = 0;
  let callbackPath = "/callback";
  let redirectHost = "127.0.0.1";
  let ephemeralRedirectUri = true;

  if (effectiveRedirect !== undefined) {
    const parsed = new URL(validateUrl(effectiveRedirect));
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== "http:" || (host !== "127.0.0.1" && host !== "localhost")) {
      throw new HttpError(
        400,
        `Integration "${id}" uses a non-loopback redirectUri (${effectiveRedirect}) — use: blimpd integration auth ${id} --start and --finish-stdin`,
      );
    }
    redirectHost = host;
    requestedPort = parsed.port ? Number(parsed.port) : 0;
    callbackPath = parsed.pathname || "/callback";
    ephemeralRedirectUri = requestedPort === 0;
  }

  let started: StartedOAuthFlow | undefined;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveDone!: (v: IntegrationView) => void;
  let rejectDone!: (e: unknown) => void;
  const donePromise = new Promise<IntegrationView>((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });
  donePromise.catch(() => {});

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: requestedPort,
    async fetch(req) {
      const reqUrl = new URL(req.url);
      if (req.method !== "GET" || reqUrl.pathname !== callbackPath) {
        return new Response("Not Found", { status: 404 });
      }
      if (!started) {
        return new Response(htmlPage("Starting authorization", "Please retry in a moment."), {
          status: 503,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      const incomingState = reqUrl.searchParams.get("state") ?? "";
      const stateMatches = Boolean(incomingState && safeEqual(incomingState, started.state));
      if (!stateMatches) {
        return new Response(htmlPage("Authorization failed", "Invalid or missing OAuth state"), {
          status: 400,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      if (settled) {
        return new Response(htmlPage("OAuth already handled", "You can close this tab."), {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      settled = true;
      clearTimeout(timer);

      try {
        const view = await finishOAuthFlow(id, reqUrl.toString(), {
          file,
          expectedState: started.state,
          fetchFn: opts?.fetchFn,
          now: opts?.now,
        });
        setTimeout(() => resolveDone(view), 15);
        return new Response(htmlPage("Connected!", "Connected! You can close this tab."), {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      } catch (e) {
        const msg = (e as Error)?.message ?? "OAuth authorization failed";
        setTimeout(() => rejectDone(e), 15);
        return new Response(htmlPage("Authorization failed", msg), {
          status: 400,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
    },
  });

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_LOOPBACK_TIMEOUT_MS;

  try {
    const actualRedirectUri = `http://${redirectHost}:${server.port}${callbackPath}`;
    started = await startOAuthFlow(id, {
      file,
      redirectUri: actualRedirectUri,
      ephemeralRedirectUri,
      scopes: opts?.scopes,
      fetchFn: opts?.fetchFn,
      now: opts?.now,
    });
    opts?.onAuthorizeUrl?.(started.authorizeUrl, started.redirectUri);

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`Timed out waiting for OAuth callback after ${timeoutMs}ms`));
        }
      }, timeoutMs);
    });

    return await Promise.race([donePromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
    server.stop(true);
  }
}

function isAccessTokenValid(oauth: IntegrationOAuth, nowMs: number): boolean {
  return Boolean(oauth.accessToken && (oauth.expiresAt === undefined || oauth.expiresAt > nowMs + REFRESH_SKEW_MS));
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "Aborted"));
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  if (!signal) return Bun.sleep(ms);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "Aborted")));
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function withRefreshLock<T>(
  id: string,
  file: string,
  lockTimeoutMs: number,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  throwIfAborted(signal);
  const lockPath = join(dirname(file), `.oauth-refresh-${id}.lock`);
  const { token, payload } = makeLockPayload();
  const deadline = Date.now() + lockTimeoutMs;

  for (;;) {
    throwIfAborted(signal);
    const res = tryAcquireLockOnce(lockPath, payload, STALE_LOCK_MS);
    if (res === "acquired") break;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for OAuth refresh lock for "${id}"`);
    }
    if (res === "wait") {
      await sleepAbortable(20, signal);
    }
  }

  try {
    throwIfAborted(signal);
    return await fn();
  } finally {
    releaseLockIfOwned(lockPath, token);
  }
}

export async function ensureFreshAccessToken(
  rec: Extract<IntegrationRecord, { kind: "http" }>,
  opts?: {
    file?: string;
    forceRefresh?: boolean;
    failedToken?: string;
    fetchFn?: typeof fetch;
    now?: () => number;
    lockTimeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<string | undefined> {
  throwIfAborted(opts?.signal);
  if (!rec.oauth) return rec.bearerToken;

  const now = opts?.now ?? Date.now;
  const file = opts?.file ?? integrationsFile();
  if (!opts?.forceRefresh && isAccessTokenValid(rec.oauth, now())) {
    return rec.oauth.accessToken;
  }

  return await withRefreshLock(rec.id, file, opts?.lockTimeoutMs ?? 10_000, opts?.signal, async () => {
    const fresh = getIntegration(rec.id, file);
    const oauth = fresh?.kind === "http" && fresh.oauth ? fresh.oauth : rec.oauth!;

    if (fresh?.kind === "http" && fresh.oauth) {
      if (!opts?.forceRefresh && isAccessTokenValid(fresh.oauth, now())) {
        return fresh.oauth.accessToken;
      }
      if (
        opts?.forceRefresh &&
        fresh.oauth.accessToken &&
        opts?.failedToken &&
        fresh.oauth.accessToken !== opts.failedToken &&
        isAccessTokenValid(fresh.oauth, now())
      ) {
        return fresh.oauth.accessToken;
      }
    }

    if (!oauth.refreshToken || !oauth.tokenEndpoint || !oauth.clientId) {
      throw new Error(`OAuth token for "${rec.id}" is missing or expired; run: blimpd integration auth ${rec.id}`);
    }

    const tokens = await exchangeOAuthToken({
      tokenEndpoint: oauth.tokenEndpoint,
      clientId: oauth.clientId,
      clientSecret: oauth.clientSecret,
      tokenAuthMethod: oauth.tokenAuthMethod,
      params: {
        grant_type: "refresh_token",
        refresh_token: oauth.refreshToken,
      },
      fetchFn: opts?.fetchFn,
      now,
      signal: opts?.signal,
    });

    updateIntegrationOAuth(
      rec.id,
      {
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
        ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : { expiresAt: undefined }),
      },
      file,
    );

    return tokens.accessToken;
  });
}
