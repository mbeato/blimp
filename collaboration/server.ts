import { checkHosted } from "./hosted";
import { browserAuth } from "./browser-auth";
import { browserAsset, type BrowserApp } from "./browser";
import type { Provider } from "./turns";
import { Shares, type SourceKind } from "./shares";
import type { Server, ServerWebSocket } from "bun";
import { HttpError, Store, type Identity } from "./store";

import html from "./web/index.html" with { type: "text" };
import deviceJS from "./web/device.js" with { type: "text" };
import js from "./web/chat.js" with { type: "text" };
import timeline from "./web/timeline.js" with { type: "text" };
import css from "./web/chat.css" with { type: "text" };
import logo from "../app/src/assets/blimp-silver.svg" with { type: "text" };

const assets = new Map<string, [string, string]>([
  ["/", [html, "text/html"]], ["/chat.js", [js, "text/javascript"]],
  ["/timeline.js", [timeline, "text/javascript"]], ["/chat.css", [css, "text/css"]],
  ["/device.js", [deviceJS, "text/javascript"]],
  ["/blimp.svg", [logo, "image/svg+xml"]],
]);

type Subscription = { who: Identity; workspaceId: string; publisher?: { id: string; kind: SourceKind; forward?: string } };
const json = (value: unknown, status = 200) => Response.json(value, {
  status, headers: { "Cache-Control": "no-store" },
});

// One service process per database. No personal server, broadcast topics, or execution capabilities.
export function serveCollaboration(store: Store, port: number, pilot = false, provider?: Provider, browser?: BrowserApp) {
  if (!store.initialized()) throw new Error("initialize locally first");
  const instance = browser?.instance;
  const auth = instance && browserAuth(store, instance);
  const tickets = new Map<string, Subscription & { expires: number }>();
  const accountTickets = new Map<string, Subscription & { expires: number }>();
  const sources = new Map<string, { who: Identity; kind: "fixture" | "live"; expires: number }>();
  const pairings = new Map<string, { who: Identity; expires: number }>();
  function issueSource(who: Identity, kind: "fixture" | "live") {
    const ticket = crypto.randomUUID();
    sources.set(ticket, { who, kind, expires: Date.now() + 30000 });
    setTimeout(() => sources.delete(ticket), 30000).unref();
    return json({ ticket }, 201);
  }
  const sockets = new Set<ServerWebSocket<Subscription>>();
  function allowed(ws: ServerWebSocket<Subscription>) {
    if (store.canSubscribe(ws.data.who, ws.data.workspaceId)) return true;
    disconnect(ws);
    ws.close(4001, "access revoked");
    return false;
  }
  const shares = new Shares(store, channelEvent);
  function sweep() {
    for (const ws of sockets) allowed(ws);
    shares.sweep();
  }
  function channelEvent(workspace: string, data: { channelId: string; [key: string]: unknown }) {
    for (const ws of sockets)
      if (ws.data.workspaceId === workspace && allowed(ws) && store.inChannel(ws.data.who, workspace, data.channelId))
        ws.send(JSON.stringify({ workspaceId: workspace, ...data }));
  }
  function event(workspaceId: string, data: object, onlyUser?: string, except?: ServerWebSocket<Subscription>) {
    for (const ws of sockets)
      if (ws !== except && ws.data.workspaceId === workspaceId &&
          (!onlyUser || ws.data.who.userId === onlyUser) && allowed(ws))
        ws.send(JSON.stringify({ workspaceId, ...data }));
  }
  function online(id: string) {
    const users = new Set<string>();
    for (const ws of sockets) if (ws.data.workspaceId === id) users.add(ws.data.who.userId);
    return users;
  }
  function disconnect(ws: ServerWebSocket<Subscription>) {
    const { workspaceId, who } = ws.data;
    if (sockets.delete(ws) && !online(workspaceId).has(who.userId))
      event(workspaceId, { type: "presence", userId: who.userId, online: false });
  }
  // Only the bundled macOS webview needs cross-origin API access.
  function desktopAccess(handler: (req: Request, server: Server<Subscription>) => Promise<Response | undefined>) {
    return async (req: Request, server: Server<Subscription>) => {
      if (instance || !pilot || req.headers.get("Origin") !== "tauri://localhost") return handler(req, server);
      const response = req.method === "OPTIONS" ? new Response(null, { status: 204 }) : await handler(req, server);
      if (response) {
        response.headers.set("Access-Control-Allow-Origin", "tauri://localhost");
        response.headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE");
        response.headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
      }
      return response;
    };
  }
  return Bun.serve<Subscription>({
    hostname: "127.0.0.1", development: false, port, maxRequestBodySize: instance ? 8192 : 128 * 1024,
    fetch: desktopAccess(async (req, server) => {
      try {
        const url = new URL(req.url);
        const protocol = req.headers.get("sec-websocket-protocol")?.match(/^blimp,\s*events\.([a-f0-9-]{36})$/);
        if (instance) {
          checkHosted(req, url, instance, protocol?.[1]);
          if (url.pathname === "/health") return json({ ok: true });
        }
        const path = instance && url.pathname === "/" ? "/app" : url.pathname;
        if (browser && req.method === "GET" && (path === "/app" || path.startsWith("/assets/")))
          return await browserAsset(browser, path);
        const asset = assets.get(path);
        if (req.method === "GET" && asset) return new Response(pilot && path === "/" ? html.replace("<body>", '<body data-pilot>') : asset[0], { headers: {
          "Content-Type": asset[1] + "; charset=utf-8", "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'self'; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
        } });
        const method = req.method;
        let body: Record<string, unknown> = {};
        if (method === "POST") {
          const bytes = await req.arrayBuffer();
          try {
            const value = JSON.parse(new TextDecoder().decode(bytes));
            if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
            body = value as Record<string, unknown>;
          } catch { throw new HttpError(400, "invalid JSON body"); }
          if (instance && (body.model !== undefined || body.role === "project-prompt"))
            throw new HttpError(403, "Messages only");
          // Only project prompts and replies need space for longer code and explanations.
          if (bytes.byteLength > 8192) {
            const launch = /^\/workspaces\/[^/]+\/threads$/.test(path) && body.model !== undefined;
            const post = /^\/workspaces\/[^/]+\/threads\/[^/]+$/.test(path) &&
              (body.role === "project-reply" || body.role === "project-prompt");
            if (!launch && !post && path !== "/project-events") throw new HttpError(413, "Request too large");
          }
        }
        // Authenticate AFTER the body read: revocation may have happened while bytes were arriving.
        if (auth && method === "POST") {
          if (path === "/invites/preview") return json(store.previewInvite(body.invite));
          if (path === "/auth/options") return await auth.options();
          if (path === "/auth/sign-in") return await auth.signIn(req, body);
          if (path === "/auth/recover") {
            const result = auth.signedIn(req, store.recover(body.code));
            sweep();
            return result;
          }
          if (path === "/devices/redeem") return auth.signedIn(req, auth.redeemDevice(body.code));
        }
        if (method === "POST" && path === "/invites/redeem") {
          const joined = store.redeem(body.invite, body.name);
          event(joined.workspaceId, { type: "membership", userId: joined.user.id, action: "joined" });
          if (auth && "token" in joined) return auth.signedIn(req, joined);
          return json(joined, 201);
        }
        if (pilot && method === "POST" && path === "/devices/redeem")
          return json(store.enrollDevice(body.code), 201);
        if (pilot && method === "POST" && path === "/pair/claim") {
          const code = String(body.code);
          const grant = pairings.get(code);
          pairings.delete(code);
          if (!grant || grant.expires <= Date.now() || grant.who.userId !== body.userId ||
              !store.active(grant.who) || !store.developer(grant.who, body.key) || (body.kind !== "live" && body.kind !== "fixture"))
            throw new HttpError(404, "not found");
          return issueSource(grant.who, body.kind);
        }
        // Browsers cannot set Authorization on an upgrade. Never accept a device secret in a URL.
        const ticket = protocol?.[1] ?? (instance ? null : url.searchParams.get("ticket"));
        if (ticket && method === "GET") {
          const grant = tickets.get(ticket);
          tickets.delete(ticket);
          if (!grant || grant.expires <= Date.now() || path !== `/workspaces/${grant.workspaceId}/events` ||
              !store.canSubscribe(grant.who, grant.workspaceId) ||
              (auth && auth.authenticate(req, true).deviceId !== grant.who.deviceId)) throw new HttpError(404, "not found");
          if (server.upgrade(req, { data: { who: grant.who, workspaceId: grant.workspaceId },
            ...(protocol && { headers: { "Sec-WebSocket-Protocol": "blimp" } }) })) return;
          throw new HttpError(400, "websocket upgrade required");
        }
        const header = req.headers.get("Authorization") ?? "";
        const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
        if (method === "GET" && path === "/forward" && bearer) {
          const data = shares.claim(bearer);
          if (server.upgrade(req, { data })) return;
          throw new HttpError(400, "websocket upgrade required");
        }
        if (method === "GET" && path === "/source") {
          const source = sources.get(bearer);
          sources.delete(bearer);
          if (!source || source.expires <= Date.now() || !store.active(source.who))
            throw new HttpError(404, "not found");
          if (server.upgrade(req, { data: { who: source.who, workspaceId: "",
            publisher: { id: crypto.randomUUID(), kind: source.kind } } })) return;
          throw new HttpError(400, "websocket upgrade required");
        }
        if (pilot && method === "POST" && path === "/project-events")
          return json(store.project(bearer, body, (space, person) => event(space, { type: "threads" }, person)));
        // This receipt proves current membership only. The private daemon
        // separately checks its native grant. No provider details come here.
        if (pilot && method === "POST" && path === "/account-ticket/claim") {
          const grant = accountTickets.get(bearer);
          accountTickets.delete(bearer);
          if (!grant || grant.expires <= Date.now() || body.owner !== grant.who.userId || body.workspace !== grant.workspaceId ||
              !store.canSubscribe(grant.who, grant.workspaceId)) throw new HttpError(403, "Access changed");
          return json({ ok: true });
        }
        const who = auth ? auth.authenticate(req, path === "/me") : store.authenticate(bearer);
        if (auth && path.startsWith("/account/")) {
          if (path === "/account/device-code") return json(auth.linkDevice(who), 201);
          if (path === "/account/recovery") return json({ recovery: store.recoveryCode(who.userId, true) });
          if (path === "/account/passkeys/options") return await auth.options(who);
          if (method === "POST") return await auth.register(req, who, body);
          if (method === "DELETE") store.revokePasskey(who, path.slice("/account/passkeys/".length));
          return json({ passkeys: store.passkeys(who) });
        }
        if (pilot && method === "POST" && path === "/account-ticket") {
          const workspaceId = String(body.workspace);
          store.membership(who, workspaceId);
          const ticket = crypto.randomUUID();
          accountTickets.set(ticket, { who, workspaceId, expires: Date.now() + 15000 });
          setTimeout(() => accountTickets.delete(ticket), 15000).unref();
          return json({ ticket });
        }
        if (pilot && method === "POST" && path === "/pair") {
          if (!store.me(who).workspaces.length) throw new HttpError(404, "not found");
          const code = crypto.randomUUID();
          pairings.set(code, { who, expires: Date.now() + 120000 });
          setTimeout(() => pairings.delete(code), 120000).unref();
          return json({ code }, 201);
        }
        if (!pilot && method === "POST" && path === "/sources") {
          if (!store.ownsWorkspace(who) || (body.kind !== "live" && body.kind !== "fixture"))
            throw new HttpError(404, "not found");
          return issueSource(who, body.kind);
        }
        if (method === "POST" && path === "/me/join") {
          const joined = store.redeem(body.invite, undefined, who);
          event(joined.workspaceId, { type: "membership", userId: who.userId, action: "joined" });
          return json({ ...joined, workspaces: store.me(who).workspaces }, 201);
        }
        if (method === "GET" && path === "/me") return json(store.me(who));
        if (method === "POST" && path === "/workspaces") return json(store.createWorkspace(who, body.name), 201);
        if (path === "/devices") {
          if (method === "GET") return json(store.devices(who));
          if (method === "POST") return json(store.createDevice(who, body.name), 201);
        }
        const device = path.match(/^\/devices\/([^/]+)$/);
        if (method === "DELETE" && device) {
          store.revokeDevice(who, device[1]);
          sweep();
          if (auth && device[1] === who.deviceId) return auth.signedOut();
          return json({ ok: true });
        }
        if (!pilot && method === "GET" && path === "/publisher") {
          if (server.upgrade(req, { data: { who, workspaceId: "",
            publisher: { id: crypto.randomUUID(), kind: "sample" } } })) return;
          throw new HttpError(400, "websocket upgrade required");
        }
        if (method === "GET" && path === "/sessions") return json(shares.own(who));
        const codex = path.match(/^\/workspaces\/([^/]+)\/codex$/);
        if (browser?.codex && codex && (method === "GET" || method === "POST")) {
          const workspace = codex[1];
          store.membership(who, workspace);
          const result = await browser.codex(workspace, who.userId, method === "POST");
          if (!store.canSubscribe(who, workspace)) throw new HttpError(404, "not found");
          return json(result);
        }
        const participant = path.match(/^\/workspaces\/([^/]+)\/(channels|threads)\/([^/]+)\/participants\/([^/]+)$/);
        if (participant && (method === "POST" || method === "DELETE")) {
          const [, workspace, scope, id, person] = participant;
          const affected = store.participant(who, workspace, scope, id, person, method === "POST");
          sweep();
          for (const user of affected) event(workspace, { type: "threads" }, user);
          return json({ ok: true });
        }
        const turn = path.match(/^\/workspaces\/([^/]+)\/threads\/([^/]+)\/turns$/);
        if (turn && method === "POST" && provider) {
          const [, workspace, id] = turn;
          return json(store.turn(who, workspace, id, body, provider,
            person => event(workspace, { type: "threads" }, person)));
        }
        const thread = path.match(/^\/workspaces\/([^/]+)\/threads(?:\/([^/]+)(\/read)?)?$/);
        if (thread) {
          const [, workspace, id, read] = thread;
          return json(store.threads(who, workspace, method, id, !!read, body,
            person => event(workspace, { type: "threads" }, person)));
        }
        const live = path.match(/^\/workspaces\/([^/]+)\/channels\/([^/]+)\/shares(?:\/([^/]+)(\/control)?)?$/);
        if (live) {
          const [, workspace, channel, id, control] = live;
          const data = shares.request(who, method, workspace, channel, id, body, !!control);
          return json(data, method === "POST" && !id ? 201 : 200);
        }
        const chat = path.match(/^\/workspaces\/([^/]+)\/channels(?:\/([^/]+)\/(messages|read|visibility))?$/);
        if (chat) {
          const [, id, channelId, action] = chat;
          if (!action && method === "GET") return json(store.channels(who, id));
          if (!action && method === "POST") {
            const channel = store.createChannel(who, id, body.name, body.visibility);
            channelEvent(id, { type: "channel", channelId: channel.id, channel });
            return json(channel, 201);
          }
          if (action === "visibility" && method === "POST") {
            store.setVisibility(who, id, channelId, body.visibility);
            sweep();
            // Both transitions affect the whole workspace. Omit private metadata on revocation.
            event(id, { type: "threads" });
            return json({ ok: true });
          }
          if (action === "messages" && method === "GET")
            return json(store.history(who, id, channelId, url.searchParams.get("after")));
          if (action === "messages" && method === "POST") {
            const message = store.send(who, id, channelId, body.text, body.mentions);
            channelEvent(id, { type: "message", channelId, message });
            return json(message, 201);
          }
          if (action === "read" && method === "POST") {
            const position = store.read(who, id, channelId, body.seq);
            event(id, { type: "read", channelId, seq: position.seq }, who.userId);
            return json(position);
          }
        }
        const workspace = path.match(/^\/workspaces\/([^/]+)(?:\/(members|invites|events|people)(?:\/([^/]+))?)?$/);
        if (workspace) {
          const [, id, resource, target] = workspace;
          store.membership(who, id);
          if (!resource && method === "GET") return json(store.workspace(who, id));
          if (resource === "events" && !target && method === "POST") {
            const now = Date.now();
            for (const [key, grant] of tickets) if (grant.expires <= now) tickets.delete(key);
            const key = crypto.randomUUID();
            tickets.set(key, { who, workspaceId: id, expires: now + 15000 });
            return json({ ticket: key }, 201);
          }
          if (resource === "events" && !target && method === "GET") {
            if (server.upgrade(req, { data: { who, workspaceId: id } })) return;
            throw new HttpError(400, "websocket upgrade required");
          }
          if (resource === "people" && !target && method === "GET") {
            const present = online(id);
            return json({ people: store.people(who, id).map(p => ({ ...p, online: present.has(p.id) })) });
          }
          if (resource === "members") {
            if (!target && method === "GET") return json(store.members(who, id));
            if (target && method === "DELETE") {
              store.removeMember(who, id, target);
              sweep();
              event(id, { type: "membership", userId: target, action: "removed" });
              return json({ ok: true });
            }
          }
          if (resource === "invites") {
            if (auth && !target && method === "GET") return json(store.invitations(who, id));
            if (!target && method === "POST") return json(store.invite(who, id, body.expiresInSeconds), 201);
            if (target && method === "DELETE") {
              store.revokeInvite(who, id, target);
              return json({ ok: true });
            }
          }
        }
        throw new HttpError(404, "not found");
      } catch (error) {
        if (error instanceof HttpError) return json({ error: error.message }, error.status);
        // Do not echo request bodies, credentials, SQL, or database errors.
        return json({ error: "internal error" }, 500);
      }
    }),
    websocket: {
      // A slow consumer must reconnect and replay persisted history instead of silently missing a frame.
      closeOnBackpressureLimit: true, maxPayloadLength: 102400, idleTimeout: 20,
      open(ws) {
        if (ws.data.publisher?.forward) return shares.attach(ws.data.publisher.id,
          ws.data.publisher.forward, () => ws.close(4001, "publication ended"));
        if (ws.data.publisher) return shares.open(ws.data.publisher.id, {
          kind: ws.data.publisher.kind,
          who: ws.data.who, send: frame => { ws.send(JSON.stringify(frame)); },
          close: () => ws.close(4001, "access revoked"),
        });
        // Check again here in case access changed between upgrade and open.
        if (!allowed(ws)) return;
        const { workspaceId, who } = ws.data;
        const first = !online(workspaceId).has(who.userId);
        sockets.add(ws);
        ws.send(JSON.stringify({ type: "ready", workspaceId }));
        if (first) event(workspaceId, { type: "presence", userId: who.userId, online: true }, undefined, ws);
      },
      message(ws, data) {
        if (ws.data.publisher) return shares.receive(ws.data.publisher.id, String(data), ws.data.publisher.forward);
        if (!allowed(ws)) return;
        ws.close(1008, "read-only subscription");
        disconnect(ws);
      },
      close(ws) {
        if (ws.data.publisher) shares.disconnect(ws.data.publisher.id, ws.data.publisher.forward);
        else disconnect(ws);
      },
    },
  });
}
