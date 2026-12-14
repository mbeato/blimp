import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECRET_FILES } from "../src/assistant";
import { guardEntry, guardFile, HttpError, secretPaths } from "../src/files";
import { testIntegration } from "../src/integrations/bridge";
import { type IntegrationCliOptions, runIntegration, runIntegrations } from "../src/integrations/cli";
import {
  discoverOAuthMetadata,
  ensureFreshAccessToken,
  finishOAuthFlow,
  oauthPendingFile,
  parseAuthCallbackInput,
  registerDynamicClient,
  runLoopbackOAuth,
  startOAuthFlow,
} from "../src/integrations/oauth";
import { getIntegration, listIntegrations, saveIntegration, updateIntegrationOAuth } from "../src/integrations/store";

const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "blimp-oauth-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let seq = 0;
function freshDir() {
  const dir = join(root, `t${++seq}`);
  const home = join(dir, "home");
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { dir, home, file: join(dir, "integrations.json") };
}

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

async function invokeCli(
  args: string[],
  opts: Partial<IntegrationCliOptions> & { stdin?: string; testResult?: any } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const syncCalls: Array<{ browser?: boolean; home?: string; file?: string } | undefined> = [];
  let stdinCalls = 0;
  const code = await runIntegration(args, {
    file: opts.file,
    home: opts.home,
    readStdin: async () => {
      stdinCalls++;
      return opts.stdin ?? "";
    },
    test: async () => opts.testResult ?? { ok: true, tools: 1, names: ["demo_tool"] },
    sync: (o) => syncCalls.push(o),
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    fetchFn: opts.fetchFn,
    now: opts.now,
    onAuthorizeUrl: opts.onAuthorizeUrl,
  });
  return { code, out: out.join("\n"), err: err.join("\n"), syncCalls, stdinCalls };
}

describe("OAuth store CRUD, redaction, validation, and secret protection", () => {
  test("saves, preserves, updates, redacts, and clears OAuth fields with 0600 permissions", () => {
    const { dir, file } = freshDir();

    // Non-OAuth integration omits oauth view property completely.
    const plain = saveIntegration("plain", { kind: "http", url: "https://mcp.example.com/mcp" }, file);
    expect("oauth" in plain).toBe(false);

    const created = saveIntegration(
      "slack",
      {
        kind: "http",
        url: "https://mcp.slack.com/mcp",
        oauth: {
          clientId: "cid-123",
          clientSecret: "csec-super-secret",
          authorizationEndpoint: "https://slack.com/oauth/v2_user/authorize",
          tokenEndpoint: "https://slack.com/api/oauth.v2.user.access",
          tokenAuthMethod: "client_secret_post",
          scopes: ["channels:read", "search:read"],
          redirectUri: "http://127.0.0.1:8765/callback",
          extraAuthParams: { user_scope: "channels:read" },
        },
      },
      file,
    );
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(created.kind).toBe("http");
    if (created.kind === "http") {
      expect(created.oauth).toEqual({
        configured: true,
        authorized: false,
        hasClientSecret: true,
        hasRefreshToken: false,
        scopes: ["channels:read", "search:read"],
        clientId: "cid-123",
        redirectUri: "http://127.0.0.1:8765/callback",
      });
    }
    expect(JSON.stringify(created)).not.toContain("csec-super-secret");

    // Atomic OAuth token patch via updateIntegrationOAuth.
    const updatedRec = updateIntegrationOAuth(
      "slack",
      {
        accessToken: "xoxp-secret-access",
        refreshToken: "xoxe-secret-refresh",
        expiresAt: 1_750_000_000_000,
      },
      file,
    );
    expect(updatedRec.kind === "http" ? updatedRec.oauth : undefined).toMatchObject({
      clientId: "cid-123",
      clientSecret: "csec-super-secret",
      accessToken: "xoxp-secret-access",
      refreshToken: "xoxe-secret-refresh",
      expiresAt: 1_750_000_000_000,
    });

    const listed = listIntegrations(file);
    const slackView = listed.find((v) => v.id === "slack");
    expect(slackView?.kind).toBe("http");
    if (slackView?.kind === "http") {
      expect(slackView.oauth).toEqual({
        configured: true,
        authorized: true,
        hasClientSecret: true,
        hasRefreshToken: true,
        expiresAt: 1_750_000_000_000,
        scopes: ["channels:read", "search:read"],
        clientId: "cid-123",
        redirectUri: "http://127.0.0.1:8765/callback",
      });
    }
    expect(JSON.stringify(listed)).not.toContain("csec-super-secret");
    expect(JSON.stringify(listed)).not.toContain("xoxp-secret-access");
    expect(JSON.stringify(listed)).not.toContain("xoxe-secret-refresh");

    // Partial saveIntegration preserves existing OAuth secrets and tokens.
    const partial = saveIntegration(
      "slack",
      {
        kind: "http",
        url: "https://mcp.slack.com/v2",
        oauth: { scopes: ["channels:read", "users:read"] },
      },
      file,
    );
    expect(JSON.stringify(partial)).not.toContain("csec-super-secret");
    expect(JSON.stringify(partial)).not.toContain("xoxp-secret-access");
    expect(JSON.stringify(partial)).not.toContain("xoxe-secret-refresh");
    const recAfterPartial = getIntegration("slack", file);
    expect(recAfterPartial?.kind === "http" ? recAfterPartial.oauth : undefined).toMatchObject({
      clientId: "cid-123",
      clientSecret: "csec-super-secret",
      accessToken: "xoxp-secret-access",
      refreshToken: "xoxe-secret-refresh",
      expiresAt: 1_750_000_000_000,
      scopes: ["channels:read", "users:read"],
      extraAuthParams: { user_scope: "channels:read" },
    });

    // Clear clientSecret while keeping tokens, and clear expiresAt via updateIntegrationOAuth.
    const clearedSecret = saveIntegration(
      "slack",
      { kind: "http", url: "https://mcp.slack.com/v2", oauth: { clearClientSecret: true } },
      file,
    );
    if (clearedSecret.kind === "http") {
      expect(clearedSecret.oauth?.hasClientSecret).toBe(false);
      expect(clearedSecret.oauth?.authorized).toBe(true);
    }
    const clearedExpiry = updateIntegrationOAuth("slack", { expiresAt: undefined }, file);
    expect(clearedExpiry.kind === "http" ? clearedExpiry.oauth?.expiresAt : "bad").toBeUndefined();

    // Clear OAuth completely.
    const clearedAll = saveIntegration("slack", { kind: "http", url: "https://mcp.slack.com/v2", clearOAuth: true }, file);
    expect(clearedAll.kind === "http" ? clearedAll.oauth : "bad").toBeUndefined();
    expect(getIntegration("slack", file)?.kind === "http" ? getIntegration("slack", file) : undefined).not.toHaveProperty("oauth");

    // updateIntegrationOAuth errors on missing and stdio integrations.
    saveIntegration("local", { kind: "stdio", command: "node" }, file);
    expect(httpStatus(() => updateIntegrationOAuth("missing", { clientId: "x" }, file))).toBe(404);
    expect(httpStatus(() => updateIntegrationOAuth("local", { clientId: "x" }, file))).toBe(400);
  });

  test("validates OAuth URLs, single-line strings, scopes, and prototype keys; blocks oauth-pending.json", () => {
    const { home, file } = freshDir();

    expect(
      httpStatus(() =>
        saveIntegration("bad1", { kind: "http", url: "https://x.test", oauth: { authorizationEndpoint: "http://evil.com/auth" } }, file),
      ),
    ).toBe(400);
    expect(
      httpStatus(() => saveIntegration("bad2", { kind: "http", url: "https://x.test", oauth: { tokenEndpoint: "file:///etc/passwd" } }, file)),
    ).toBe(400);
    expect(
      httpStatus(() => saveIntegration("bad3", { kind: "http", url: "https://x.test", oauth: { redirectUri: "http://remote.test/cb" } }, file)),
    ).toBe(400);
    expect(httpStatus(() => saveIntegration("bad4", { kind: "http", url: "https://x.test", oauth: { clientId: "a\nb" } }, file))).toBe(400);
    expect(httpStatus(() => saveIntegration("bad5", { kind: "http", url: "https://x.test", oauth: { clientSecret: "a\0b" } }, file))).toBe(400);
    expect(httpStatus(() => saveIntegration("bad6", { kind: "http", url: "https://x.test", oauth: { scopes: ["ok", "bad\rscope"] } }, file))).toBe(
      400,
    );
    expect(
      httpStatus(() =>
        saveIntegration("bad7", { kind: "http", url: "https://x.test", oauth: { extraAuthParams: JSON.parse('{"__proto__":"1"}') } }, file),
      ),
    ).toBe(400);
    expect(
      httpStatus(() =>
        saveIntegration("bad8", { kind: "http", url: "https://x.test", oauth: { extraAuthParams: { prompt: "consent\n" } } }, file),
      ),
    ).toBe(400);

    const blimp = join(home, ".blimp");
    mkdirSync(blimp, { recursive: true });
    writeFileSync(join(blimp, "oauth-pending.json"), '{"pending":{}}');
    expect(secretPaths(home, blimp)).toContain(join(blimp, "oauth-pending.json"));
    expect(httpStatus(() => guardFile(join(blimp, "oauth-pending.json"), home, blimp))).toBe(403);
    expect(httpStatus(() => guardEntry(join(blimp, "oauth-pending.json"), home, blimp))).toBe(403);
    expect(SECRET_FILES).toContain("Read(~/.blimp/oauth-pending.json)");
  });
});

describe("OAuth metadata discovery (RFC 9728 / 8414 / OIDC / 7591)", () => {
  test("Google path-scoped RFC 9728 + OIDC discovery sets offline extraAuthParams", async () => {
    const requested: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requested.push(url);
      if (url === "https://mcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1") {
        return Response.json({
          resource: "https://mcp.googleapis.com/mcp/v1",
          authorization_servers: ["https://accounts.google.com/"],
          scopes_supported: ["https://www.googleapis.com/auth/gmail.readonly"],
        });
      }
      if (url === "https://accounts.google.com/.well-known/oauth-authorization-server") {
        return new Response("Not Found", { status: 404 });
      }
      if (url === "https://accounts.google.com/.well-known/openid-configuration") {
        return Response.json({
          issuer: "https://accounts.google.com",
          authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
          token_endpoint: "https://oauth2.googleapis.com/token",
          token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
          scopes_supported: ["openid", "email"],
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const meta = await discoverOAuthMetadata("https://mcp.googleapis.com/mcp/v1", { fetchFn });
    expect(requested).toEqual([
      "https://mcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1",
      "https://accounts.google.com/.well-known/oauth-authorization-server",
      "https://accounts.google.com/.well-known/openid-configuration",
    ]);
    expect(meta).toEqual({
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      tokenAuthMethods: ["client_secret_post", "client_secret_basic"],
      scopesSupported: ["https://www.googleapis.com/auth/gmail.readonly"],
      extraAuthParams: { access_type: "offline", prompt: "consent" },
    });
  });

  test("Slack root RFC 9728 + RFC 8414 discovery + path-scoped AS fallback", async () => {
    const requested: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requested.push(url);
      if (url === "https://mcp.slack.com/.well-known/oauth-protected-resource/mcp") {
        return new Response("Not Found", { status: 404 });
      }
      if (url === "https://mcp.slack.com/.well-known/oauth-protected-resource") {
        return Response.json({
          authorization_servers: ["https://slack.com/oauth"],
        });
      }
      if (url === "https://slack.com/.well-known/oauth-authorization-server/oauth") {
        return Response.json({
          authorization_endpoint: "https://slack.com/oauth/v2_user/authorize",
          token_endpoint: "https://slack.com/api/oauth.v2.user.access",
          token_endpoint_auth_methods_supported: ["client_secret_post"],
          scopes_supported: ["channels:read", "chat:write"],
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const meta = await discoverOAuthMetadata("https://mcp.slack.com/mcp", { fetchFn });
    expect(requested).toEqual([
      "https://mcp.slack.com/.well-known/oauth-protected-resource/mcp",
      "https://mcp.slack.com/.well-known/oauth-protected-resource",
      "https://slack.com/.well-known/oauth-authorization-server/oauth",
    ]);
    expect(meta).toEqual({
      authorizationEndpoint: "https://slack.com/oauth/v2_user/authorize",
      tokenEndpoint: "https://slack.com/api/oauth.v2.user.access",
      tokenAuthMethods: ["client_secret_post"],
      scopesSupported: ["channels:read", "chat:write"],
    });
  });

  test("WWW-Authenticate resource_metadata fallback and RFC 7591 DCR against local server", async () => {
    let base = "";
    let dcrBody: any;
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/mcp") {
          return new Response("Unauthorized", {
            status: 401,
            headers: { "WWW-Authenticate": `Bearer realm="mcp", resource_metadata="${base}/custom/prm.json"` },
          });
        }
        if (u.pathname === "/custom/prm.json") {
          return Response.json({
            authorization_servers: [`${base}/auth`],
            scopes_supported: ["mcp:tools"],
          });
        }
        if (u.pathname === "/auth/.well-known/openid-configuration") {
          return Response.json({
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            registration_endpoint: `${base}/register`,
          });
        }
        if (u.pathname === "/register" && req.method === "POST") {
          dcrBody = await req.json();
          return Response.json({
            client_id: "dcr-client-42",
            token_endpoint_auth_method: "none",
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    base = `http://127.0.0.1:${srv.port}`;

    try {
      const meta = await discoverOAuthMetadata(`${base}/mcp`);
      expect(meta).toEqual({
        authorizationEndpoint: `${base}/authorize`,
        tokenEndpoint: `${base}/token`,
        registrationEndpoint: `${base}/register`,
        scopesSupported: ["mcp:tools"],
      });

      const dcr = await registerDynamicClient(meta.registrationEndpoint!, "http://127.0.0.1:8765/callback");
      expect(dcr).toEqual({ clientId: "dcr-client-42", tokenAuthMethod: "none" });
      expect(dcrBody).toEqual({
        client_name: "blimp",
        redirect_uris: ["http://127.0.0.1:8765/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
    } finally {
      srv.stop(true);
    }
  });

  test("rejects non-HTTPS non-localhost discovered endpoints and resource_metadata URLs", async () => {
    const badPrmServer = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/.well-known/oauth-protected-resource")) {
        return Response.json({ authorization_servers: ["http://insecure-as.example.com"] });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;
    await expect(discoverOAuthMetadata("https://mcp.example.com", { fetchFn: badPrmServer })).rejects.toThrow(/https:\/\//);

    const badEndpointServer = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/.well-known/oauth-protected-resource")) {
        return Response.json({ authorization_servers: ["https://auth.example.com"] });
      }
      if (url.includes("/.well-known/oauth-authorization-server")) {
        return Response.json({
          authorization_endpoint: "http://evil.example.com/auth",
          token_endpoint: "https://auth.example.com/token",
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;
    await expect(discoverOAuthMetadata("https://mcp.example.com", { fetchFn: badEndpointServer })).rejects.toThrow(/https:\/\//);

    let ssrfFetched = false;
    const badWwwAuth = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://mcp.example.com/mcp") {
        return new Response("Unauthorized", {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer resource_metadata="http://169.254.169.254/latest/meta-data"' },
        });
      }
      if (url.includes("169.254.169.254")) ssrfFetched = true;
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;
    await expect(discoverOAuthMetadata("https://mcp.example.com/mcp", { fetchFn: badWwwAuth })).rejects.toThrow(/https:\/\//);
    expect(ssrfFetched).toBe(false);
  });
});

describe("PKCE flow, callback parsing, auth methods, and loopback server", () => {
  test("parseAuthCallbackInput handles URL, query string, raw code, empty, and OAuth errors", () => {
    expect(parseAuthCallbackInput("  https://127.0.0.1:8765/callback?code=abc123&state=st-9  ")).toEqual({
      code: "abc123",
      state: "st-9",
      isUrl: true,
      hasParams: true,
    });
    expect(parseAuthCallbackInput("code=bare-1&state=st-2")).toEqual({
      code: "bare-1",
      state: "st-2",
      isUrl: false,
      hasParams: true,
    });
    expect(parseAuthCallbackInput("code=bare-empty-state&state=")).toEqual({
      code: "bare-empty-state",
      state: "",
      isUrl: false,
      hasParams: true,
    });
    expect(parseAuthCallbackInput("  raw-code-xyz  ")).toEqual({
      code: "raw-code-xyz",
      isUrl: false,
      hasParams: false,
    });
    expect(parseAuthCallbackInput("opaque_my_code=abc123")).toEqual({
      code: "opaque_my_code=abc123",
      isUrl: false,
      hasParams: false,
    });
    expect(() => parseAuthCallbackInput("   ")).toThrow(/empty/);
    expect(() => parseAuthCallbackInput("http://127.0.0.1:8765/callback?error=access_denied&error_description=User+denied")).toThrow(
      /access_denied.*User denied/,
    );
  });

  test("PKCE S256 verification, 0600 pending cleanup, state mismatch, expiry, client_secret_post & basic", async () => {
    const { file } = freshDir();
    let nowMs = 1_000_000;
    const now = () => nowMs;

    let capturedTokenAuthHeader: string | null = null;
    let capturedTokenBody: URLSearchParams | undefined;
    let tokenMode: "slack_ok" | "slack_err" | "basic_ok" = "slack_ok";

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://mcp.slack.com/.well-known/oauth-protected-resource") {
        return Response.json({ authorization_servers: ["https://slack.com"] });
      }
      if (url === "https://slack.com/.well-known/oauth-authorization-server") {
        return Response.json({
          authorization_endpoint: "https://slack.com/oauth/authorize",
          token_endpoint: "https://slack.com/api/token",
          token_endpoint_auth_methods_supported: tokenMode === "basic_ok" ? ["client_secret_basic"] : ["client_secret_post"],
          scopes_supported: ["channels:read"],
        });
      }
      if (url === "https://slack.com/api/token") {
        capturedTokenAuthHeader = new Headers(init?.headers).get("authorization");
        capturedTokenBody = new URLSearchParams(String(init?.body ?? ""));
        if (tokenMode === "slack_err") {
          return Response.json({ ok: false, error: "invalid_code" }, { status: 200 });
        }
        return Response.json({
          ok: true,
          authed_user: {
            access_token: "xoxp-new-tok",
            refresh_token: "xoxe-new-ref",
          },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    saveIntegration(
      "slack",
      {
        kind: "http",
        url: "https://mcp.slack.com",
        oauth: { clientId: "cid+1", clientSecret: "sec:ret=1" },
      },
      file,
    );

    const started = await startOAuthFlow("slack", { file, fetchFn, now });
    expect(JSON.stringify(started)).not.toContain("sec:ret=1");
    expect((started as any).codeVerifier).toBeUndefined();

    const pendingFile = oauthPendingFile(file);
    expect(statSync(pendingFile).mode & 0o777).toBe(0o600);
    const pendingData = JSON.parse(readFileSync(pendingFile, "utf8")).pending.slack;
    expect(pendingData.state).toBe(started.state);

    const authUrl = new URL(started.authorizeUrl);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    const expectedChallenge = createHash("sha256").update(pendingData.codeVerifier).digest("base64url");
    expect(authUrl.searchParams.get("code_challenge")).toBe(expectedChallenge);
    expect(authUrl.searchParams.get("state")).toBe(started.state);

    // State mismatch rejected (wrong state & missing state on URL).
    await expect(finishOAuthFlow("slack", `http://127.0.0.1:8765/callback?code=c1&state=wrong`, { file, fetchFn, now })).rejects.toThrow(
      "OAuth state mismatch",
    );
    await expect(finishOAuthFlow("slack", `http://127.0.0.1:8765/callback?code=c1`, { file, fetchFn, now })).rejects.toThrow(
      "OAuth state mismatch",
    );

    // Slack 200 { ok: false, error } surfaces cleanly without leaking secrets.
    tokenMode = "slack_err";
    await expect(
      finishOAuthFlow("slack", `http://127.0.0.1:8765/callback?code=c1&state=${started.state}`, { file, fetchFn, now }),
    ).rejects.toThrow("invalid_code");

    // Successful client_secret_post exchange cleans up pending file & stores non-expiring token.
    tokenMode = "slack_ok";
    const view = await finishOAuthFlow("slack", `http://127.0.0.1:8765/callback?code=c1&state=${started.state}`, { file, fetchFn, now });
    expect(view.kind).toBe("http");
    if (view.kind === "http") {
      expect(view.oauth?.authorized).toBe(true);
      expect(view.oauth?.hasRefreshToken).toBe(true);
      expect(view.oauth?.expiresAt).toBeUndefined();
    }
    expect(capturedTokenAuthHeader).toBeNull();
    expect(capturedTokenBody?.get("client_id")).toBe("cid+1");
    expect(capturedTokenBody?.get("client_secret")).toBe("sec:ret=1");
    expect(capturedTokenBody?.get("code_verifier")).toBe(pendingData.codeVerifier);

    const pendingAfter = JSON.parse(readFileSync(pendingFile, "utf8")).pending;
    expect(pendingAfter.slack).toBeUndefined();
    expect(readFileSync(pendingFile, "utf8")).not.toContain(pendingData.codeVerifier);

    // Expired pending entry (>15m) is rejected.
    const started2 = await startOAuthFlow("slack", { file, fetchFn, now });
    nowMs += 15 * 60_000 + 1;
    await expect(
      finishOAuthFlow("slack", `http://127.0.0.1:8765/callback?code=c2&state=${started2.state}`, { file, fetchFn, now }),
    ).rejects.toThrow(/expired/i);

    // client_secret_basic uses RFC 6749 §2.3.1 percent-encoding in Basic header and omits client_secret from body.
    tokenMode = "basic_ok";
    saveIntegration(
      "basic-as",
      { kind: "http", url: "https://mcp.slack.com", oauth: { clientId: "id+a:b", clientSecret: "sec/c=d" } },
      file,
    );
    const startedBasic = await startOAuthFlow("basic-as", { file, fetchFn, now });
    await finishOAuthFlow("basic-as", `http://127.0.0.1:8765/callback?code=c3&state=${startedBasic.state}`, { file, fetchFn, now });
    const expectedBasic = Buffer.from(`${encodeURIComponent("id+a:b")}:${encodeURIComponent("sec/c=d")}`, "utf8").toString("base64");
    expect(capturedTokenAuthHeader).toBe(`Basic ${expectedBasic}`);
    expect(capturedTokenBody?.get("client_secret")).toBeNull();
  });

  test("runLoopbackOAuth completes end-to-end against mock OAuth server with DCR", async () => {
    const { file } = freshDir();
    let oauthBase = "";

    const oauthServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ authorization_servers: [oauthBase], scopes_supported: ["read", "write"] });
        }
        if (u.pathname === "/.well-known/oauth-authorization-server") {
          return Response.json({
            authorization_endpoint: `${oauthBase}/authorize`,
            token_endpoint: `${oauthBase}/token`,
            registration_endpoint: `${oauthBase}/register`,
          });
        }
        if (u.pathname === "/register" && req.method === "POST") {
          return Response.json({ client_id: "loop-dcr-id", token_endpoint_auth_method: "none" });
        }
        if (u.pathname === "/token" && req.method === "POST") {
          const params = new URLSearchParams(await req.text());
          expect(params.get("grant_type")).toBe("authorization_code");
          expect(params.get("code")).toBe("auth-code-loop");
          expect(params.get("client_id")).toBe("loop-dcr-id");
          return Response.json({ access_token: "loop-access-1", refresh_token: "loop-refresh-1", expires_in: 3600 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    oauthBase = `http://127.0.0.1:${oauthServer.port}`;

    try {
      saveIntegration("loop", { kind: "http", url: `${oauthBase}/mcp` }, file);
      let callbackResPromise!: Promise<Response>;

      const view = await runLoopbackOAuth("loop", {
        file,
        timeoutMs: 5000,
        onAuthorizeUrl: (authorizeUrl) => {
          const authU = new URL(authorizeUrl);
          const cb = new URL(authU.searchParams.get("redirect_uri")!);
          cb.searchParams.set("code", "auth-code-loop");
          cb.searchParams.set("state", authU.searchParams.get("state")!);
          callbackResPromise = fetch(cb.toString());
        },
      });

      const cbRes = await callbackResPromise;
      expect(cbRes.status).toBe(200);
      expect(await cbRes.text()).toContain("Connected! You can close this tab.");
      expect(view.kind).toBe("http");
      if (view.kind === "http") {
        expect(view.oauth?.authorized).toBe(true);
        expect(view.oauth?.clientId).toBe("loop-dcr-id");
      }

      // Error callback returns 400 HTML without leaking secrets.
      let errCbPromise!: Promise<Response>;
      await expect(
        runLoopbackOAuth("loop", {
          file,
          timeoutMs: 5000,
          onAuthorizeUrl: (authorizeUrl) => {
            const authU = new URL(authorizeUrl);
            const cb = new URL(authU.searchParams.get("redirect_uri")!);
            cb.searchParams.set("error", "access_denied");
            cb.searchParams.set("state", authU.searchParams.get("state")!);
            errCbPromise = fetch(cb.toString());
          },
        }),
      ).rejects.toThrow(/access_denied/);
      const errRes = await errCbPromise;
      expect(errRes.status).toBe(400);
      expect(await errRes.text()).toContain("access_denied");
    } finally {
      oauthServer.stop(true);
    }
  });
});

describe("lock-guarded concurrent token refresh & bridge 401 retry", () => {
  test("concurrent ensureFreshAccessToken calls perform only one refresh HTTP call and handle rotation vs preservation", async () => {
    const { dir, file } = freshDir();
    let nowMs = 2_000_000;
    const now = () => nowMs;
    let refreshCalls = 0;
    let rotateRefresh = false;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://auth.example.com/token") {
        refreshCalls++;
        await Bun.sleep(40);
        const body = new URLSearchParams(String(init?.body ?? ""));
        expect(body.get("grant_type")).toBe("refresh_token");
        return Response.json({
          access_token: `access-gen-${refreshCalls}`,
          ...(rotateRefresh ? { refresh_token: `refresh-gen-${refreshCalls}` } : {}),
          expires_in: 3600,
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    saveIntegration(
      "google",
      {
        kind: "http",
        url: "https://mcp.example.com/mcp",
        oauth: {
          clientId: "cid",
          clientSecret: "csec",
          authorizationEndpoint: "https://auth.example.com/auth",
          tokenEndpoint: "https://auth.example.com/token",
          tokenAuthMethod: "client_secret_post",
        },
      },
      file,
    );
    const expiredRec = updateIntegrationOAuth(
      "google",
      {
        accessToken: "stale-access",
        refreshToken: "keep-my-refresh",
        expiresAt: nowMs + 10_000, // within 60s refresh skew window
      },
      file,
    );
    if (expiredRec.kind !== "http") throw new Error("expected http");

    const [t1, t2] = await Promise.all([
      ensureFreshAccessToken(expiredRec, { file, fetchFn, now }),
      ensureFreshAccessToken(expiredRec, { file, fetchFn, now }),
    ]);
    expect(refreshCalls).toBe(1);
    expect(t1).toBe("access-gen-1");
    expect(t2).toBe("access-gen-1");

    // Existing refreshToken is preserved when provider omits it (Google behavior).
    const afterGoogle = getIntegration("google", file);
    expect(afterGoogle?.kind === "http" ? afterGoogle.oauth?.refreshToken : undefined).toBe("keep-my-refresh");

    // Rotating refresh token (Slack behavior) + stale lock recovery (>30s).
    rotateRefresh = true;
    const lockPath = join(dir, ".oauth-refresh-google.lock");
    writeFileSync(lockPath, JSON.stringify({ token: "crashed-holder", pid: 999999, createdAt: Date.now() - 60_000 }));
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(lockPath, oldTime, oldTime);

    nowMs += 3600 * 1000;
    const currentRec = getIntegration("google", file);
    if (currentRec?.kind !== "http") throw new Error("expected http");
    const rotated = await ensureFreshAccessToken(currentRec, { file, fetchFn, now });
    expect(refreshCalls).toBe(2);
    expect(rotated).toBe("access-gen-2");
    expect(existsSync(lockPath)).toBe(false);
    const afterSlack = getIntegration("google", file);
    expect(afterSlack?.kind === "http" ? afterSlack.oauth?.refreshToken : undefined).toBe("refresh-gen-2");

    // Missing refreshToken throws actionable auth command hint.
    updateIntegrationOAuth("google", { refreshToken: undefined, expiresAt: nowMs - 1000 }, file);
    const noRefreshRec = getIntegration("google", file);
    if (noRefreshRec?.kind !== "http") throw new Error("expected http");
    await expect(ensureFreshAccessToken(noRefreshRec, { file, fetchFn, now })).rejects.toThrow("blimpd integration auth google");
  });

  test("testIntegration retries 401 once after refreshing token, and running integration-mcp picks up newly authorized tokens", async () => {
    const { dir, file } = freshDir();
    const sock = join(dir, "blimpd.sock");
    let mcpBase = "";
    let validToken = "fresh-token-1";
    let refreshCount = 0;

    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/token" && req.method === "POST") {
          refreshCount++;
          validToken = `refreshed-token-${refreshCount}`;
          return Response.json({ access_token: validToken, refresh_token: `rt-${refreshCount}`, expires_in: 3600 });
        }
        if (u.pathname === "/mcp" && req.method === "POST") {
          const auth = req.headers.get("authorization");
          if (auth !== `Bearer ${validToken}`) {
            return new Response("Unauthorized", { status: 401 });
          }
          const body = await req.json();
          if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
          if (body.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "oauth-mcp", version: "1" } },
            });
          }
          if (body.method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { tools: [{ name: "oauth_tool_ok" }] },
            });
          }
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    mcpBase = `http://127.0.0.1:${srv.port}`;

    try {
      saveIntegration(
        "oauth-svc",
        {
          kind: "http",
          url: `${mcpBase}/mcp`,
          oauth: {
            clientId: "cid",
            clientSecret: "csec",
            authorizationEndpoint: `${mcpBase}/authorize`,
            tokenEndpoint: `${mcpBase}/token`,
            tokenAuthMethod: "client_secret_post",
          },
        },
        file,
      );
      // Save a revoked (but non-expired) token so MCP returns 401 on first attempt -> triggers 401 retry.
      updateIntegrationOAuth(
        "oauth-svc",
        { accessToken: "revoked-token", refreshToken: "rt-0", expiresAt: Date.now() + 3_600_000 },
        file,
      );

      const testRes = await testIntegration("oauth-svc", file);
      expect(testRes).toEqual({ ok: true, tools: 1, names: ["oauth_tool_ok"] });
      expect(refreshCount).toBe(1);

      // Now test already-running integration-mcp process picking up freshly re-authorized tokens from disk!
      validToken = "reauthorized-token";
      updateIntegrationOAuth(
        "oauth-svc",
        { accessToken: undefined, refreshToken: undefined, expiresAt: undefined },
        file,
      );

      const proc = Bun.spawn([process.execPath, MAIN, "integration-mcp", "oauth-svc"], {
        env: { ...process.env, BLIMPD_SOCKET: sock },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });

      // First call while unauthorized returns JSON-RPC error -32000.
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
      proc.stdin.flush();
      const firstReply = await readLines(proc.stdout, 1);
      expect(firstReply[0].id).toBe(1);
      expect(firstReply[0].error.code).toBe(-32000);
      expect(firstReply[0].error.message).toContain("blimpd integration auth oauth-svc");

      // Re-authorize on disk while session is already running!
      updateIntegrationOAuth("oauth-svc", { accessToken: "reauthorized-token", refreshToken: "rt-new" }, file);

      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} }) + "\n");
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }) + "\n");
      proc.stdin.end();
      const replies = await readLines(proc.stdout, 2);
      expect(replies[0]).toMatchObject({ id: 2, result: { serverInfo: { name: "oauth-mcp" } } });
      expect(replies[1]).toMatchObject({ id: 3, result: { tools: [{ name: "oauth_tool_ok" }] } });
      expect(await proc.exited).toBe(0);
    } finally {
      srv.stop(true);
    }
  });
});

describe("CLI integration set --oauth-* and integration auth", () => {
  test("set --oauth-* options, pre-stdin validation, zero secret leakage, and formatView status", async () => {
    const { home, file } = freshDir();

    const badCases: string[][] = [
      ["set", "g1", "--url", "https://mcp.test", "--oauth-auth-url", "http://evil.test/auth", "--oauth-client-secret-stdin"],
      ["set", "g2", "--url", "https://mcp.test", "--oauth-token-url", "ftp://localhost/tok", "--oauth-client-secret-stdin"],
      ["set", "g3", "--url", "https://mcp.test", "--oauth-redirect-uri", "http://evil.test/cb", "--oauth-client-secret-stdin"],
      ["set", "g4", "--url", "https://mcp.test", "--oauth-client-secret", "sec", "--oauth-client-secret-stdin"],
      ["set", "g5", "--url", "https://mcp.test", "--bearer-stdin", "--oauth-client-secret-stdin"],
      ["set", "g6", "--url", "https://mcp.test", "--clear-oauth", "--oauth-client-id", "cid"],
      ["set", "g7", "--command", "node", "--oauth-client-id", "cid", "--oauth-client-secret-stdin"],
      ["set", "g8", "--url", "https://mcp.test", "--oauth-client-id", ""],
      ["set", "g9", "--url", "https://mcp.test", "--oauth-client-secret", "   "],
      ["set", "g10", "--url", "https://mcp.test", "--oauth-scope", "   "],
      ["set", "g11", "--url", "https://mcp.test", "--oauth-client-secret-stdin=leaked-sec-1"],
      ["set", "g12", "--url", "https://mcp.test", "--oauth-client-secret-stdin", "leaked-sec-2"],
    ];
    for (const argv of badCases) {
      const r = await invokeCli(argv, { file, home, stdin: "should-not-read\n" });
      expect(r.code, `expected fail for ${JSON.stringify(argv)}`).toBe(1);
      expect(r.stdinCalls).toBe(0);
      expect(r.syncCalls).toEqual([]);
      expect(r.out).not.toContain("leaked-sec");
      expect(r.err).not.toContain("leaked-sec");
    }

    // Configure via set --oauth-client-id + --oauth-client-secret-stdin + --oauth-scope.
    const setRes = await invokeCli(
      [
        "set",
        "slack",
        "--url",
        "https://mcp.slack.com/mcp",
        "--oauth-client-id",
        "cli-cid",
        "--oauth-client-secret-stdin",
        "--oauth-scope",
        "channels:read,users:read",
        "--oauth-scope",
        "search:read",
        "--oauth-redirect-uri",
        "http://127.0.0.1:8765/callback",
        "--oauth-auth-url",
        "https://slack.com/oauth/authorize",
        "--oauth-token-url",
        "https://slack.com/api/token",
      ],
      { file, home, stdin: "cli-super-secret\n" },
    );
    expect(setRes.code).toBe(0);
    expect(setRes.stdinCalls).toBe(1);
    expect(setRes.out).toContain("oauth: needs auth");
    expect(setRes.out).not.toContain("cli-super-secret");
    expect(getIntegration("slack", file)).toMatchObject({
      kind: "http",
      oauth: {
        clientId: "cli-cid",
        clientSecret: "cli-super-secret",
        scopes: ["channels:read", "users:read", "search:read"],
        redirectUri: "http://127.0.0.1:8765/callback",
        authorizationEndpoint: "https://slack.com/oauth/authorize",
        tokenEndpoint: "https://slack.com/api/token",
      },
    });

    // Expired vs authorized status formatting in list.
    updateIntegrationOAuth("slack", { accessToken: "tok", expiresAt: Date.now() - 5000 }, file);
    const listExpired = await invokeCli(["list"], { file, home });
    expect(listExpired.out).toContain("oauth: expired");
    expect(listExpired.out).not.toContain("tok");

    updateIntegrationOAuth("slack", { accessToken: "tok", expiresAt: Date.now() + 60_000 }, file);
    const listAuthed = await invokeCli(["list"], { file, home });
    expect(listAuthed.out).toContain("oauth: authorized");

    // --clear-oauth removes oauth config cleanly.
    const clr = await invokeCli(["set", "slack", "--clear-oauth"], { file, home });
    expect(clr.code).toBe(0);
    expect(clr.out).not.toContain("oauth:");
    const recs = runIntegrations(["--json"], { file, home, out: () => {}, err: () => {} });
    expect(recs).toBe(0);
  });

  test("integration auth --start, --finish, --finish-stdin, loopback (--json keeps stdout clean), and secret leak guards", async () => {
    const { home, file } = freshDir();
    let oauthBase = "";

    const oauthSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ authorization_servers: [oauthBase], scopes_supported: ["tools:read"] });
        }
        if (u.pathname === "/.well-known/oauth-authorization-server") {
          return Response.json({
            authorization_endpoint: `${oauthBase}/authorize`,
            token_endpoint: `${oauthBase}/token`,
            registration_endpoint: `${oauthBase}/register`,
          });
        }
        if (u.pathname === "/register" && req.method === "POST") {
          return Response.json({ client_id: "cli-dcr-id", token_endpoint_auth_method: "none" });
        }
        if (u.pathname === "/token" && req.method === "POST") {
          return Response.json({ access_token: "cli-access-tok", refresh_token: "cli-refresh-tok", expires_in: 3600 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    oauthBase = `http://127.0.0.1:${oauthSrv.port}`;

    try {
      saveIntegration("srv", { kind: "http", url: `${oauthBase}/mcp` }, file);
      saveIntegration("std", { kind: "stdio", command: "node" }, file);

      // Invalid auth invocations never read stdin and never leak secrets.
      const badAuths: string[][] = [
        ["auth"],
        ["auth", "missing", "--finish-stdin"],
        ["auth", "std", "--finish-stdin"],
        ["auth", "srv", "--start", "--finish-stdin"],
        ["auth", "srv", "--start", "--test"],
        ["auth", "srv", "--finish", "code-1", "--scope", "x"],
        ["auth", "srv", "--finish-stdin=secret-leak-1"],
        ["auth", "srv", "--finish-stdin", "secret-leak-2"],
        ["auth", "srv", "--code=secret-leak-3"],
        ["auth", "srv", "--timeout", "0"],
        ["auth", "srv", "--redirect-uri", "https://remote.test/cb"],
      ];
      for (const argv of badAuths) {
        const r = await invokeCli(argv, { file, home, stdin: "should-not-read\n" });
        expect(r.code, `expected fail for ${JSON.stringify(argv)}`).toBe(1);
        expect(r.stdinCalls).toBe(0);
        expect(r.syncCalls).toEqual([]);
        expect(r.out).not.toContain("secret-leak");
        expect(r.err).not.toContain("secret-leak");
      }

      // --start --json
      const startedJson = await invokeCli(["auth", "srv", "--start", "--json"], { file, home });
      expect(startedJson.code).toBe(0);
      const startedParsed = JSON.parse(startedJson.out);
      expect(startedParsed.authorizeUrl).toContain(`${oauthBase}/authorize`);
      expect(startedParsed.scopes).toEqual(["tools:read"]);

      // --finish-stdin with callback URL + --test
      const authU1 = new URL(startedParsed.authorizeUrl);
      const finishStdin = await invokeCli(["auth", "srv", "--finish-stdin", "--test", "--json"], {
        file,
        home,
        stdin: `${startedParsed.redirectUri}?code=secret-auth-code-1&state=${authU1.searchParams.get("state")}\n`,
        testResult: { ok: true, tools: 2, names: ["t1", "t2"] },
      });
      expect(finishStdin.code).toBe(0);
      expect(finishStdin.stdinCalls).toBe(1);
      expect(finishStdin.syncCalls).toEqual([{ file, home }]);
      const finishParsed = JSON.parse(finishStdin.out);
      expect(finishParsed.integration.oauth.authorized).toBe(true);
      expect(finishParsed.test).toEqual({ ok: true, tools: 2, names: ["t1", "t2"] });
      expect(finishStdin.out).not.toContain("cli-access-tok");
      expect(finishStdin.out).not.toContain("cli-refresh-tok");

      // --start text + --finish raw code with --state
      const startedText = await invokeCli(["auth", "srv", "--start"], { file, home });
      expect(startedText.code).toBe(0);
      expect(startedText.out).toContain("--finish-stdin");
      const pendingState = JSON.parse(readFileSync(oauthPendingFile(file), "utf8")).pending.srv.state;

      const finishRaw = await invokeCli(["auth", "srv", "--finish", "raw-code-2", "--state", pendingState], {
        file,
        home,
      });
      expect(finishRaw.code).toBe(0);
      expect(finishRaw.out).toContain("authorized srv (http, enabled)");
      expect(finishRaw.out).toContain("oauth: authorized");
      expect(finishRaw.out).not.toContain("cli-access-tok");

      // Loopback with --json prints authorize URL to err so stdout stays pure JSON!
      const loopJson = await invokeCli(["auth", "srv", "--timeout", "5", "--json"], {
        file,
        home,
        onAuthorizeUrl: (authorizeUrl) => {
          const u = new URL(authorizeUrl);
          const cb = new URL(u.searchParams.get("redirect_uri")!);
          cb.searchParams.set("code", "loop-cli-code");
          cb.searchParams.set("state", u.searchParams.get("state")!);
          void fetch(cb.toString());
        },
      });
      expect(loopJson.code).toBe(0);
      expect(loopJson.err).toContain(`${oauthBase}/authorize`);
      const loopView = JSON.parse(loopJson.out);
      expect(loopView.oauth.authorized).toBe(true);
      expect(loopJson.out).not.toContain("cli-access-tok");

      // Loopback timeout & non-loopback redirectUri rejection.
      await expect(runLoopbackOAuth("srv", { file, redirectUri: "https://remote.test/cb" })).rejects.toThrow(/non-loopback/);
      await expect(runLoopbackOAuth("srv", { file, timeoutMs: 40 })).rejects.toThrow(/Timed out/);

      // forceRefresh skips redundant refresh when another caller already rotated failedToken on disk.
      let extraRefreshes = 0;
      const countingFetch = (async () => {
        extraRefreshes++;
        return Response.json({ access_token: "unexpected" });
      }) as typeof fetch;
      const recOnDisk = getIntegration("srv", file);
      if (recOnDisk?.kind !== "http") throw new Error("expected http");
      const alreadyRotated = await ensureFreshAccessToken(recOnDisk, {
        file,
        forceRefresh: true,
        failedToken: "older-revoked-token",
        fetchFn: countingFetch,
      });
      expect(alreadyRotated).toBe("cli-access-tok");
      expect(extraRefreshes).toBe(0);
    } finally {
      oauthSrv.stop(true);
    }
  });

  test("subprocess end-to-end: set --oauth-client-secret-stdin, auth --start, auth --finish-stdin --test", async () => {
    const { dir, home } = freshDir();
    const blimpDir = join(dir, "blimp");
    const sock = join(blimpDir, "blimpd.sock");
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    mkdirSync(blimpDir, { recursive: true });

    let base = "";
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
          return Response.json({ authorization_servers: [base], scopes_supported: ["mcp:read"] });
        }
        if (u.pathname === "/.well-known/oauth-authorization-server") {
          return Response.json({
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            token_endpoint_auth_methods_supported: ["client_secret_post"],
          });
        }
        if (u.pathname === "/token" && req.method === "POST") {
          const p = new URLSearchParams(await req.text());
          expect(p.get("client_id")).toBe("sub-cid");
          expect(p.get("client_secret")).toBe("sub-csec");
          return Response.json({ access_token: "sub-access-tok", refresh_token: "sub-refresh-tok", expires_in: 3600 });
        }
        if (u.pathname === "/mcp" && req.method === "POST") {
          if (req.headers.get("authorization") !== "Bearer sub-access-tok") {
            return new Response("Unauthorized", { status: 401 });
          }
          const body = await req.json();
          if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
          if (body.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "sub-oauth", version: "1" } },
            });
          }
          if (body.method === "tools/list") {
            return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "sub_tool" }] } });
          }
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    base = `http://127.0.0.1:${srv.port}`;

    const runCli = async (args: string[], stdinText?: string) => {
      const p = Bun.spawn([process.execPath, MAIN, ...args], {
        env: { ...process.env, HOME: home, BLIMPD_SOCKET: sock },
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
      const setRes = await runCli(
        ["integration", "set", "suboauth", "--url", `${base}/mcp`, "--oauth-client-id", "sub-cid", "--oauth-client-secret-stdin"],
        "sub-csec\n",
      );
      expect(setRes.code).toBe(0);
      expect(setRes.stdout).toContain("oauth: needs auth");
      expect(setRes.stdout).not.toContain("sub-csec");

      const startRes = await runCli(["integration", "auth", "suboauth", "--start", "--json"]);
      expect(startRes.code).toBe(0);
      const startParsed = JSON.parse(startRes.stdout);
      const state = new URL(startParsed.authorizeUrl).searchParams.get("state")!;

      const finishRes = await runCli(
        ["integration", "auth", "suboauth", "--finish-stdin", "--test"],
        `${startParsed.redirectUri}?code=sub-code-1&state=${state}\n`,
      );
      expect(finishRes.code).toBe(0);
      expect(finishRes.stdout).toContain("authorized suboauth (http, enabled)");
      expect(finishRes.stdout).toContain("oauth: authorized");
      expect(finishRes.stdout).toContain("suboauth: ok (1 tool: sub_tool)");
      expect(finishRes.stdout).not.toContain("sub-access-tok");
      expect(finishRes.stdout).not.toContain("sub-refresh-tok");
    } finally {
      srv.stop(true);
    }
  });
});

describe("security & concurrency regression suite (verify-pr findings)", () => {
  test("concurrent multi-process store writes preserve both integrations without clobbering", async () => {
    const { dir, file } = freshDir();
    saveIntegration("slack", { kind: "http", url: "https://mcp.slack.com", oauth: { clientId: "s" } }, file);
    saveIntegration("gmail", { kind: "http", url: "https://mcp.google.com", oauth: { clientId: "g" } }, file);

    const storeMod = join(import.meta.dir, "..", "src", "integrations", "store.ts");
    const runWorker = (id: string) =>
      Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { updateIntegrationOAuth } from ${JSON.stringify(storeMod)};
           for (let i = 0; i < 12; i++) {
             updateIntegrationOAuth(${JSON.stringify(id)}, { accessToken: ${JSON.stringify(id)} + "-" + i }, ${JSON.stringify(file)});
           }`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );

    const p1 = runWorker("slack");
    const p2 = runWorker("gmail");
    expect(await p1.exited).toBe(0);
    expect(await p2.exited).toBe(0);
    expect((getIntegration("slack", file) as any).oauth.accessToken).toBe("slack-11");
    expect((getIntegration("gmail", file) as any).oauth.accessToken).toBe("gmail-11");
    expect(existsSync(join(dir, ".integrations.lock"))).toBe(false);
    expect(existsSync(join(dir, "integrations.json.tmp"))).toBe(false);
  });

  test("stale store/reap locks reclaim cleanly and non-ENOENT lock errors fail fast", () => {
    const { dir, file } = freshDir();
    saveIntegration("slack", { kind: "http", url: "https://mcp.slack.com" }, file);

    const lockPath = join(dir, ".integrations.lock");
    const reapPath = `${lockPath}.reap`;
    writeFileSync(lockPath, JSON.stringify({ token: "dead", pid: 999999, createdAt: 1 }));
    writeFileSync(reapPath, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    utimesSync(reapPath, old, old);

    const updated = updateIntegrationOAuth("slack", { clientId: "reclaimed" }, file);
    expect(updated.kind === "http" ? updated.oauth?.clientId : undefined).toBe("reclaimed");
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(reapPath)).toBe(false);

    // Non-ENOENT error (e.g. file path instead of directory) fails immediately rather than spinning.
    const badParent = join(dir, "not-a-dir");
    writeFileSync(badParent, "file");
    expect(() => saveIntegration("x", { kind: "http", url: "https://mcp.test" }, join(badParent, "integrations.json"))).toThrow();
  });

  test("SSRF loopback/metadata blocking, redirect rejection (302/307), issuer check, and discovery order", async () => {
    // 1. Remote https:// MCP server cannot discover http(s)://127.0.0.1, localhost, [::1], or 169.254.169.254.
    for (const evilEndpoint of [
      "http://127.0.0.1:8080/auth",
      "https://127.0.0.1:8080/auth",
      "https://localhost:8443/auth",
      "https://[::1]/auth",
      "https://169.254.169.254/latest/meta-data",
      "https://0.0.0.0/auth",
    ]) {
      const fetchFn = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/.well-known/oauth-protected-resource")) {
          return Response.json({ authorization_servers: ["https://auth.example.com"] });
        }
        if (url.includes("/.well-known/oauth-authorization-server")) {
          return Response.json({
            issuer: "https://auth.example.com",
            authorization_endpoint: evilEndpoint,
            token_endpoint: "https://auth.example.com/token",
          });
        }
        return new Response("Not Found", { status: 404 });
      }) as typeof fetch;
      await expect(discoverOAuthMetadata("https://mcp.example.com/mcp", { fetchFn })).rejects.toThrow();
    }

    // 2. Real Bun.serve 302/307 redirects on discovery, DCR, and token endpoints are rejected.
    let base = "";
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/.well-known/oauth-protected-resource/redir") {
          return Response.redirect(`${base}/evil`, 302);
        }
        if (u.pathname === "/register") {
          return new Response(null, { status: 307, headers: { Location: `${base}/evil` } });
        }
        if (u.pathname === "/token") {
          return Response.redirect(`${base}/evil`, 302);
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    base = `http://127.0.0.1:${srv.port}`;
    try {
      await expect(discoverOAuthMetadata(`${base}/redir`)).rejects.toThrow();
      await expect(registerDynamicClient(`${base}/register`, "http://127.0.0.1:8765/callback")).rejects.toThrow();
      const { file } = freshDir();
      saveIntegration(
        "redir-tok",
        {
          kind: "http",
          url: `${base}/mcp`,
          oauth: {
            clientId: "cid",
            authorizationEndpoint: `${base}/auth`,
            tokenEndpoint: `${base}/token`,
          },
        },
        file,
      );
      const rec = updateIntegrationOAuth("redir-tok", { refreshToken: "rt", expiresAt: Date.now() - 1000 }, file);
      if (rec.kind !== "http") throw new Error("expected http");
      await expect(ensureFreshAccessToken(rec, { file })).rejects.toThrow();
    } finally {
      srv.stop(true);
    }

    // 3. Path-scoped AS candidate order and doc.issuer validation.
    const seenAsUrls: string[] = [];
    const orderedFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://mcp.example.com/.well-known/oauth-protected-resource") {
        return Response.json({ authorization_servers: ["https://auth.example.com/tenant1"] });
      }
      seenAsUrls.push(url);
      if (url === "https://auth.example.com/.well-known/openid-configuration/tenant1") {
        return Response.json({
          issuer: "https://auth.example.com/tenant1",
          authorization_endpoint: "https://auth.example.com/tenant1/auth",
          token_endpoint: "https://auth.example.com/tenant1/token",
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;
    const meta = await discoverOAuthMetadata("https://mcp.example.com", { fetchFn: orderedFetch });
    expect(meta.authorizationEndpoint).toBe("https://auth.example.com/tenant1/auth");
    expect(seenAsUrls).toEqual([
      "https://auth.example.com/.well-known/oauth-authorization-server/tenant1",
      "https://auth.example.com/.well-known/openid-configuration/tenant1",
    ]);

    const badIssuerFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://mcp.example.com/.well-known/oauth-protected-resource") {
        return Response.json({ authorization_servers: ["https://auth.example.com/t1"] });
      }
      return Response.json({
        issuer: "https://evil.example.com",
        authorization_endpoint: "https://auth.example.com/auth",
        token_endpoint: "https://auth.example.com/token",
      });
    }) as typeof fetch;
    await expect(discoverOAuthMetadata("https://mcp.example.com", { fetchFn: badIssuerFetch })).rejects.toThrow(/issuer mismatch/);
  });

  test("runLoopbackOAuth preserves saved redirectUri, rejects saved https:// redirectUri, and ignores stray wrong-state hits", async () => {
    const { file } = freshDir();
    let base = "";
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/token" && req.method === "POST") {
          return Response.json({ access_token: "loop-safe-tok", expires_in: 3600 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    base = `http://127.0.0.1:${srv.port}`;

    try {
      // Saved non-loopback https:// redirectUri is rejected without clobbering integrations.json.
      saveIntegration(
        "webcb",
        {
          kind: "http",
          url: `${base}/mcp`,
          oauth: {
            clientId: "cid",
            authorizationEndpoint: `${base}/auth`,
            tokenEndpoint: `${base}/token`,
            redirectUri: "https://app.example.com/oauth/cb",
          },
        },
        file,
      );
      await expect(runLoopbackOAuth("webcb", { file })).rejects.toThrow(/--start/);
      const preserved = getIntegration("webcb", file);
      expect(preserved?.kind === "http" ? preserved.oauth?.redirectUri : undefined).toBe("https://app.example.com/oauth/cb");

      // Saved loopback without port preserves saved redirectUri in integrations.json and ignores stray wrong-state requests.
      saveIntegration(
        "loopback-keep",
        {
          kind: "http",
          url: `${base}/mcp`,
          oauth: {
            clientId: "cid",
            authorizationEndpoint: `${base}/auth`,
            tokenEndpoint: `${base}/token`,
            redirectUri: "http://localhost/custom-cb",
          },
        },
        file,
      );
      let strayRes!: Response;
      let errStrayRes!: Response;
      let realRes!: Response;
      const view = await runLoopbackOAuth("loopback-keep", {
        file,
        timeoutMs: 5000,
        onAuthorizeUrl: (authorizeUrl) => {
          void (async () => {
            const authU = new URL(authorizeUrl);
            const cbBase = authU.searchParams.get("redirect_uri")!;
            expect(cbBase).toMatch(/^http:\/\/localhost:\d+\/custom-cb$/);
            strayRes = await fetch(`${cbBase}?code=evil&state=wrong-state`);
            errStrayRes = await fetch(`${cbBase}?error=access_denied`);
            realRes = await fetch(`${cbBase}?code=good&state=${authU.searchParams.get("state")!}`);
          })();
        },
      });
      expect(strayRes.status).toBe(400);
      expect(errStrayRes.status).toBe(400);
      expect(realRes.status).toBe(200);
      expect(view.kind === "http" ? view.oauth?.authorized : false).toBe(true);
      expect(view.kind === "http" ? view.oauth?.redirectUri : undefined).toBe("http://localhost/custom-cb");
    } finally {
      srv.stop(true);
    }
  });

  test("query-string state CSRF checks and bare code containing code= work properly", async () => {
    const { file } = freshDir();
    const fetchFn = (async () => Response.json({ access_token: "qs-tok" })) as typeof fetch;
    saveIntegration(
      "qs",
      {
        kind: "http",
        url: "https://mcp.example.com",
        oauth: {
          clientId: "cid",
          authorizationEndpoint: "https://auth.example.com/auth",
          tokenEndpoint: "https://auth.example.com/token",
        },
      },
      file,
    );
    const started = await startOAuthFlow("qs", { file, fetchFn });
    await expect(finishOAuthFlow("qs", "?code=abc", { file, expectedState: started.state, fetchFn })).rejects.toThrow("OAuth state mismatch");
    await expect(finishOAuthFlow("qs", "code=abc&state=", { file, expectedState: started.state, fetchFn })).rejects.toThrow(
      "OAuth state mismatch",
    );

    const view = await finishOAuthFlow("qs", "opaque_code=secret-val", { file, fetchFn });
    expect(view.kind === "http" ? view.oauth?.authorized : false).toBe(true);
  });

  test("testIntegration aborts stalled refresh on timeout, reloads rotated token across requests, and runHttpMcp picks up late OAuth", async () => {
    const { dir, file } = freshDir();
    const sock = join(dir, "blimpd.sock");
    let srvBase = "";
    let tokGen = 0;
    let currentTok = "expired-0";
    let unauthCount = 0;
    let initAuth = "";
    let notifAuth = "";
    let listAuth = "";
    let stallToken = false;

    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/token" && req.method === "POST") {
          if (stallToken) await Bun.sleep(1500);
          tokGen++;
          currentTok = `fresh-tok-${tokGen}`;
          return Response.json({ access_token: currentTok, refresh_token: `rt-${tokGen}`, expires_in: 3600 });
        }
        if (u.pathname === "/mcp" && req.method === "POST") {
          const auth = req.headers.get("authorization") ?? "";
          if (auth !== `Bearer ${currentTok}`) {
            unauthCount++;
            return new Response("Unauthorized", { status: 401 });
          }
          const body = await req.json();
          if (body.method === "initialize") {
            initAuth = auth;
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "ok", version: "1" } },
            });
          }
          if (body.method === "notifications/initialized") {
            notifAuth = auth;
            return new Response(null, { status: 202 });
          }
          if (body.method === "tools/list") {
            listAuth = auth;
            return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "tool_a" }] } });
          }
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    srvBase = `http://127.0.0.1:${srv.port}`;

    try {
      // 1. Stalled refresh aborts within testIntegration timeoutMs.
      saveIntegration(
        "stall",
        {
          kind: "http",
          url: `${srvBase}/mcp`,
          oauth: { clientId: "cid", authorizationEndpoint: `${srvBase}/auth`, tokenEndpoint: `${srvBase}/token` },
        },
        file,
      );
      updateIntegrationOAuth("stall", { accessToken: "old", refreshToken: "rt", expiresAt: Date.now() - 1000 }, file);
      stallToken = true;
      const t0 = Date.now();
      const stalled = await testIntegration("stall", file, 80);
      expect(stalled.ok).toBe(false);
      expect(Date.now() - t0).toBeLessThan(800);

      // 2. 401 on INIT_REQ refreshes once and reloads token for INITIALIZED_NOTIF + TOOLS_LIST_REQ without extra 401s.
      stallToken = false;
      currentTok = "server-expects-new";
      updateIntegrationOAuth("stall", { accessToken: "revoked-local", refreshToken: "rt-1", expiresAt: Date.now() + 3_600_000 }, file);
      unauthCount = 0;
      const okRes = await testIntegration("stall", file);
      expect(okRes).toEqual({ ok: true, tools: 1, names: ["tool_a"] });
      expect(unauthCount).toBe(1);
      expect(initAuth).toBe(`Bearer ${currentTok}`);
      expect(notifAuth).toBe(`Bearer ${currentTok}`);
      expect(listAuth).toBe(`Bearer ${currentTok}`);

      // 3. runHttpMcp starts WITHOUT OAuth configured, then OAuth is added on disk -> next request sends OAuth token!
      saveIntegration("late-oauth", { kind: "http", url: `${srvBase}/mcp` }, file);
      currentTok = "late-added-token";
      const proc = Bun.spawn([process.execPath, MAIN, "integration-mcp", "late-oauth"], {
        env: { ...process.env, BLIMPD_SOCKET: sock },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });

      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
      proc.stdin.flush();
      const r1 = await readLines(proc.stdout, 1);
      expect(r1[0].error.message).toContain("401");

      saveIntegration(
        "late-oauth",
        {
          kind: "http",
          url: `${srvBase}/mcp`,
          oauth: { clientId: "cid", authorizationEndpoint: `${srvBase}/auth`, tokenEndpoint: `${srvBase}/token` },
        },
        file,
      );
      updateIntegrationOAuth("late-oauth", { accessToken: "late-added-token" }, file);

      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} }) + "\n");
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }) + "\n");
      proc.stdin.end();
      const r2 = await readLines(proc.stdout, 2);
      expect(r2[0]).toMatchObject({ id: 2, result: { serverInfo: { name: "ok" } } });
      expect(r2[1]).toMatchObject({ id: 3, result: { tools: [{ name: "tool_a" }] } });
      expect(await proc.exited).toBe(0);
    } finally {
      srv.stop(true);
    }
  });

  test("store credential rotation, extraAuthParams safety, CLI flag-swallowing, pre-stdin checks, and clock injection", async () => {
    const { home, file } = freshDir();

    // secretPaths and SECRET_FILES block temp & lock files.
    const blimp = join(home, ".blimp");
    mkdirSync(blimp, { recursive: true });
    for (const f of ["integrations.json.tmp", ".integrations.lock", "oauth-pending.json.tmp", ".oauth-pending.lock"]) {
      expect(secretPaths(home, blimp)).toContain(join(blimp, f));
      expect(httpStatus(() => guardFile(join(blimp, f), home, blimp))).toBe(403);
    }
    expect(httpStatus(() => guardFile(join(blimp, ".oauth-refresh-slack.lock"), home, blimp))).toBe(403);
    expect(SECRET_FILES).toContain("Read(~/.blimp/integrations.json.tmp)");
    expect(SECRET_FILES).toContain("Read(~/.blimp/.integrations.lock)");
    expect(SECRET_FILES).toContain("Read(~/.blimp/oauth-pending.json.tmp)");
    expect(SECRET_FILES).toContain("Read(~/.blimp/.oauth-pending.lock)");
    expect(SECRET_FILES).toContain("Read(~/.blimp/.oauth-refresh-*.lock)");

    // store.ts clears stale tokens on clientId/tokenEndpoint change and clears tokenAuthMethod on clearClientSecret.
    saveIntegration(
      "rot",
      {
        kind: "http",
        url: "https://mcp.test",
        oauth: {
          clientId: "cid-1",
          clientSecret: "sec-1",
          authorizationEndpoint: "https://auth.test/auth",
          tokenEndpoint: "https://auth.test/token1",
          tokenAuthMethod: "client_secret_basic",
          extraAuthParams: {
            state: "evil-state",
            code_challenge: "evil-challenge",
            response_type: "token",
            prompt: "select_account",
          },
        },
      },
      file,
    );
    updateIntegrationOAuth("rot", { accessToken: "old-at", refreshToken: "old-rt", expiresAt: 9_999_999 }, file);

    // extraAuthParams cannot overwrite core PKCE/state/response_type params in startOAuthFlow.
    const started = await startOAuthFlow("rot", { file });
    const authU = new URL(started.authorizeUrl);
    expect(authU.searchParams.get("state")).toBe(started.state);
    expect(authU.searchParams.get("response_type")).toBe("code");
    expect(authU.searchParams.get("code_challenge")).not.toBe("evil-challenge");
    expect(authU.searchParams.get("prompt")).toBe("select_account");

    // clearClientSecret clears clientSecret and tokenAuthMethod.
    saveIntegration("rot", { kind: "http", url: "https://mcp.test", oauth: { clearClientSecret: true } }, file);
    const afterClearSec = getIntegration("rot", file);
    expect(afterClearSec?.kind === "http" ? afterClearSec.oauth?.clientSecret : "bad").toBeUndefined();
    expect(afterClearSec?.kind === "http" ? afterClearSec.oauth?.tokenAuthMethod : "bad").toBeUndefined();
    expect(afterClearSec?.kind === "http" ? afterClearSec.oauth?.accessToken : undefined).toBe("old-at");

    // Changing clientId clears stale tokens.
    saveIntegration("rot", { kind: "http", url: "https://mcp.test", oauth: { clientId: "cid-2" } }, file);
    const afterCidChange = getIntegration("rot", file);
    expect(afterCidChange?.kind === "http" ? afterCidChange.oauth?.accessToken : "bad").toBeUndefined();
    expect(afterCidChange?.kind === "http" ? afterCidChange.oauth?.refreshToken : "bad").toBeUndefined();

    // Changing tokenEndpoint clears stale tokens.
    updateIntegrationOAuth("rot", { accessToken: "at-2", refreshToken: "rt-2", expiresAt: 555 }, file);
    saveIntegration("rot", { kind: "http", url: "https://mcp.test", oauth: { tokenEndpoint: "https://auth.test/token2" } }, file);
    const afterTokUrlChange = getIntegration("rot", file);
    expect(afterTokUrlChange?.kind === "http" ? afterTokUrlChange.oauth?.accessToken : "bad").toBeUndefined();
    expect(afterTokUrlChange?.kind === "http" ? afterTokUrlChange.oauth?.refreshToken : "bad").toBeUndefined();

    // CLI flag-swallowing guards (including --flag=val) and pre-stdin pending readiness check.
    saveIntegration(
      "nopend",
      {
        kind: "http",
        url: "https://mcp.test",
        oauth: {
          clientId: "cid-1",
          authorizationEndpoint: "https://auth.test/auth",
          tokenEndpoint: "https://auth.test/token",
        },
      },
      file,
    );
    for (const [argv, nowFn] of [
      [["set", "fs1", "--url", "https://mcp.test", "--oauth-client-id", "--oauth-auth-url=https://a.test", "--oauth-client-secret-stdin"], undefined],
      [["set", "fs2", "--url", "https://mcp.test", "--oauth-client-secret", "--url", "--bearer-stdin"], undefined],
      [["set", "fs3", "--url", "https://mcp.test", "--oauth-scope", "--oauth-auth-url=https://a.test", "--oauth-client-secret-stdin"], undefined],
      [["auth", "rot", "--scope", "--redirect-uri=http://127.0.0.1/cb"], undefined],
      [["auth", "nopend", "--finish-stdin"], undefined],
      [["auth", "rot", "--finish-stdin"], () => Date.now() + 20 * 60_000],
    ] as Array<[string[], (() => number) | undefined]>) {
      const r = await invokeCli(argv, { file, home, stdin: "should-not-be-read\n", now: nowFn });
      expect(r.code, `expected fail for ${JSON.stringify(argv)}`).toBe(1);
      expect(r.stdinCalls).toBe(0);
    }

    // formatView respects injected opts.now across list and enable/disable.
    updateIntegrationOAuth("rot", { accessToken: "tok", expiresAt: 5000 }, file);
    const outFresh: string[] = [];
    runIntegrations([], { file, home, now: () => 4000, out: (s) => outFresh.push(s), err: () => {} });
    expect(outFresh.join("\n")).toContain("oauth: authorized");

    const outExp: string[] = [];
    runIntegrations([], { file, home, now: () => 6000, out: (s) => outExp.push(s), err: () => {} });
    expect(outExp.join("\n")).toContain("oauth: expired");

    const disExp = await invokeCli(["disable", "rot"], { file, home, now: () => 6000 });
    expect(disExp.out).toContain("oauth: expired");
  });
});
