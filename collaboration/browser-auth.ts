import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type RegistrationResponseJSON, type AuthenticationResponseJSON,
} from "@simplewebauthn/server";
import { HttpError, type Store, type Identity } from "./store";
import type { Instance } from "./hosted";

const maxAge = 30 * 86400;
const sessionKey = "__Host-blimp";
const challengeKey = "__Host-blimp-challenge";
function cookie(key: string, value: string, seconds: number) {
  return `${key}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${seconds}`;
}
function read(req: Request, key: string) {
  return req.headers.get("cookie")?.split(/;\s*/).find(x => x.startsWith(key + "="))?.slice(key.length + 1) ?? "";
}
function reply(data: object, value: string, status = 200) {
  return Response.json(data, { status, headers: { "Set-Cookie": value, "Cache-Control": "no-store" } });
}
function deviceName(req: Request) {
  const ua = req.headers.get("user-agent") ?? "";
  const browser = /Edg/.test(ua) ? "Edge" : /Chrome|CriOS/.test(ua) ? "Chrome" :
    /Firefox|FxiOS/.test(ua) ? "Firefox" : /Safari/.test(ua) ? "Safari" : "Browser";
  const platform = ua.match(/iPhone|iPad|Android|Windows|Macintosh|Linux/)?.[0];
  return platform ? browser + " on " + platform : browser;
}

export function browserAuth(store: Store, instance: Instance) {
  const rpID = new URL(instance.origin).hostname;
  const pending = new Map<string, { device?: string; expires: number }>();
  const links = new Map<string, { issuer: Identity; expiresAt: number }>();
  function linkDevice(issuer: Identity) {
    const now = Date.now();
    for (const [key, grant] of links)
      if (grant.issuer.userId === issuer.userId || grant.expiresAt <= now) links.delete(key);
    const code = "link-" + crypto.randomUUID();
    const expiresAt = now + 300000;
    links.set(code, { issuer, expiresAt });
    return { code, expiresAt };
  }
  function redeemDevice(code: unknown) {
    if (typeof code !== "string" || !code.startsWith("link-")) return store.enrollDevice(code);
    const grant = links.get(code);
    links.delete(code);
    if (!grant || grant.expiresAt <= Date.now() || !store.active(grant.issuer))
      throw new HttpError(400, "Invalid or expired device code.");
    return store.createDevice(grant.issuer, "Browser");
  }
  const invalid = () => new HttpError(400, "Couldn’t verify that passkey. Please try again.");
  function authenticate(req: Request, initial = false) {
    const who = store.authenticate(read(req, sessionKey), true);
    // Another tab might have replaced this origin's cookie since the renderer loaded.
    if (!initial && req.headers.get("X-Blimp-Device") !== who.deviceId) throw new HttpError(401, "unauthorized");
    return who;
  }
  function signedIn(req: Request, session: { token: string; device: { id: string }; workspaceId?: string }) {
    const who = store.authenticate(session.token);
    store.browserSession(who.deviceId, Date.now() + maxAge * 1000, deviceName(req));
    const recovery = store.recoveryCode(who.userId);
    return reply({ user: { id: who.userId, name: who.name }, device: { id: who.deviceId },
      workspaceId: session.workspaceId, recovery }, cookie(sessionKey, session.token, maxAge), 201);
  }
  async function options(who?: Identity) {
    const now = Date.now();
    for (const [key, value] of pending) if (value.expires <= now) pending.delete(key);
    if (pending.size >= 1024) throw new HttpError(429, "Try again in a minute.");
    const data = who ? await generateRegistrationOptions({
      rpID, rpName: instance.name, userID: new TextEncoder().encode(who.userId),
      userName: who.name, userDisplayName: who.name,
      excludeCredentials: store.passkeys(who).map(({ id }) => ({ id })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    }) : await generateAuthenticationOptions({ rpID, userVerification: "required" });
    pending.set(data.challenge, { device: who?.deviceId, expires: now + 120000 });
    return reply(data, cookie(challengeKey, data.challenge, 120));
  }
  function verify(req: Request, who?: Identity) {
    const expectedChallenge = read(req, challengeKey);
    const entry = pending.get(expectedChallenge);
    pending.delete(expectedChallenge);
    if (!entry || entry.expires <= Date.now() || entry.device !== who?.deviceId) throw invalid();
    return { expectedChallenge, expectedRPID: rpID, expectedOrigin: instance.origin, requireUserVerification: true };
  }
  async function register(req: Request, who: Identity, body: unknown) {
    const result = await verifyRegistrationResponse({ ...verify(req, who), response: body as RegistrationResponseJSON })
      .catch(() => { throw invalid(); });
    if (!result.verified) throw invalid();
    store.registerPasskey(who, result.registrationInfo.credential);
    return reply({ passkeys: store.passkeys(who) }, cookie(challengeKey, "", 0), 201);
  }
  async function signIn(req: Request, body: unknown) {
    const expected = verify(req);
    const response = body as AuthenticationResponseJSON;
    const credential = typeof response.id === "string" && store.passkey(response.id);
    if (!credential || response.response?.userHandle !== Buffer.from(credential.userId).toString("base64url")) throw invalid();
    const result = await verifyAuthenticationResponse({ ...expected, response, credential })
      .catch(() => { throw invalid(); });
    if (!result.verified) throw invalid();
    const device = store.passkeyDevice(credential, result.authenticationInfo.newCounter);
    return signedIn(req, device);
  }
  return { authenticate, signedIn, options, register, signIn, linkDevice, redeemDevice,
    signedOut: () => reply({ ok: true }, cookie(sessionKey, "", 0)) };
}
