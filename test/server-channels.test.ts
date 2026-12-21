// Server integration tests (part 3): markers, antigravity, channels, schedules.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import pkg from "../package.json";
import { promptFromHook } from "../src/prompt";
import { findChrome } from "../src/browser/chrome";
import { coordinatorDir, coordinatorName } from "../src/coordinator";
import { projectFolderName } from "../src/folders";
import { addOpened } from "../src/opened";
import { readPhoneToken } from "../src/server";
import { parseZmxList, realDir, zmxPath } from "../src/sessions";
import { visualKey } from "../src/visuals/store";
import { widgetKey } from "../src/widget";
import { createServerHarness, pathWithout } from "./helpers/server-harness";

const { tmp, sock, env, tag, made, homeDir, fakeShell, fakeBin, mainTs, zmx, zmxNames, until, settled, shSession, api, socket, type, flat, clients, cli, getToken } = createServerHarness("s3");

describe("assistant", () => {
  const dir = join(tmp, "assistant");
  const screen = () => flat(zmx("history", "assistant").stdout.toString());

  test("on: blimpd starts a session named assistant in its folder, in default mode; killed, it's back, continuing once there's a conversation; off ends it", async () => {
    made.push("assistant");
    expect((await cli(["assistant", "status"])).out).toBe("The assistant is off.");
    expect((await cli(["assistant", "on"])).code).toBe(0);
    await until(() => zmxNames().includes("assistant") && screen().includes("--permission-mode default]"), "the assistant session", 15000);
    expect(screen()).not.toContain("--continue");
    expect(JSON.parse(readFileSync(join(tmp, "config.json"), "utf8"))).toMatchObject({ names: false, assistant: true });
    expect(readFileSync(join(dir, "CLAUDE.md"), "utf8")).toStartWith("@blimp.md\n");
    expect(JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8")).permissions.defaultMode).toBe("default");
    expect((await cli(["assistant", "status"])).out).toBe(`The assistant is on and running (session assistant, in ${dir}).`);

    // A conversation now, the user's own CLAUDE.md, and an old blimp.md: then it stops.
    const folder = join(tmp, "claude", "projects", projectFolderName(realpathSync(dir)));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3.jsonl"), "");
    writeFileSync(join(dir, "CLAUDE.md"), "@blimp.md\nmine\n");
    writeFileSync(join(dir, "blimp.md"), "old");
    zmx("kill", "assistant", "--force");
    await until(() => zmxNames().includes("assistant") && screen().includes("--permission-mode default --continue]"), "the assistant back, continuing", 15000);
    expect(readFileSync(join(dir, "CLAUDE.md"), "utf8")).toBe("@blimp.md\nmine\n");
    expect(readFileSync(join(dir, "blimp.md"), "utf8")).toStartWith("# The blimp assistant");

    expect((await cli(["assistant", "off"])).code).toBe(0);
    expect(zmxNames()).not.toContain("assistant");
    await Bun.sleep(6000); // more than a tick: it stays off
    expect(zmxNames()).not.toContain("assistant");
    expect((await cli(["assistant", "status"])).out).toBe("The assistant is off.");
    expect(await cli(["assistant", "maybe"])).toMatchObject({ code: 1, err: "blimpd assistant: usage: blimpd assistant on | off | status" });
  }, 45000);

  test("GET and PUT /assistant: the switch and, while it runs, the session's name; off ends it; the events socket says so on connect and when it changes", async () => {
    made.push("assistant");
    const put = (on: unknown) => api("/assistant", { method: "PUT", body: JSON.stringify({ on }) });
    const e = await socket("/events");
    const told = () => e.messages.filter((m) => m.type === "assistant").map((m) => m.on);
    try {
      await until(() => told().length === 1, "the assistant message on connect");
      expect(told()).toEqual([false]);
      expect(await (await api("/assistant")).json()).toEqual({ on: false });
      for (const bad of ["yes", 1, null]) expect((await put(bad)).status).toBe(400);
      expect((await api("/assistant", { method: "PUT", body: "{}" })).status).toBe(400);

      expect((await put(true)).status).toBe(204);
      expect(JSON.parse(readFileSync(join(tmp, "config.json"), "utf8"))).toMatchObject({ names: false, assistant: true });
      await until(() => told().at(-1) === true, "the assistant message saying it's on", 3000);
      await until(async () => (await (await api("/assistant")).json()).session === "assistant", "GET /assistant to name the session", 15000);
      expect(await (await api("/assistant")).json()).toEqual({ on: true, session: "assistant" });

      expect((await put(false)).status).toBe(204);
      expect(zmxNames()).not.toContain("assistant");
      expect(await (await api("/assistant")).json()).toEqual({ on: false });
      await until(() => told().at(-1) === false, "the assistant message saying it's off", 3000);
      expect(told()).toEqual([false, true, false]);
    } finally {
      e.ws.close();
      await put(false);
    }
  }, 30000);

  test("the assistant's folder is never one of the recent folders, even when it was opened as one", async () => {
    mkdirSync(dir, { recursive: true });
    // An opened folder skips the temp-folder check that a transcript's folder gets, so this one would show.
    addOpened(dir, Date.now(), join(tmp, "opened.json"));
    const recent = ((await (await api("/folders/recent")).json()) as { dir: string }[]).map((f) => f.dir);
    expect(recent).not.toContain(dir);
    expect(recent).not.toContain(realpathSync(dir));
  });
});

describe("hidden folders", () => {
  test("a hidden folder leaves the recent folders, shown again it comes back, and starting a session in one shows it", async () => {
    const dir = join(homeDir, `${tag}-hide`);
    mkdirSync(dir, { recursive: true });
    // Claude was used there: a transcript whose cwd is the folder makes it a recent folder.
    const folder = join(tmp, "claude", "projects", dir.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "55555555-5555-5555-5555-555555555555.jsonl"), JSON.stringify({ type: "user", cwd: dir }) + "\n");
    const recent = async () => ((await (await api("/folders/recent")).json()) as { dir: string }[]).map((f) => f.dir);
    const hide = (hidden: boolean, d: unknown = dir) => api("/folders/hidden", { method: "POST", body: JSON.stringify({ dir: d, hidden }) });

    expect(await recent()).toContain(dir);
    expect(await (await hide(true)).json()).toEqual([dir]);
    expect(await (await api("/folders/hidden")).json()).toEqual([dir]);
    expect(await recent()).not.toContain(dir);
    expect(await (await hide(false)).json()).toEqual([]);
    expect(await recent()).toContain(dir);

    await hide(true);
    const r = await api("/sessions", { method: "POST", body: JSON.stringify({ dir, name: "unhide" }) });
    expect(r.status).toBe(201);
    made.push((await r.json()).name);
    expect(await (await api("/folders/hidden")).json()).toEqual([]);

    expect((await hide(true, 5)).status).toBe(400);
    expect((await api("/folders/hidden", { method: "POST", body: JSON.stringify({ dir }) })).status).toBe(400);
  }, 15000);
});

describe("opened folders", () => {
  test("a folder opened from the phone joins the recent folders and shows a hidden one again; only a folder inside home", async () => {
    const dir = join(homeDir, `${tag}-opened`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "file.txt"), "x");
    const open = (d: unknown) => api("/folders/opened", { method: "POST", body: JSON.stringify({ dir: d }) });
    const dirs = (list: unknown) => (list as { dir: string }[]).map((f) => f.dir);

    await api("/folders/hidden", { method: "POST", body: JSON.stringify({ dir, hidden: true }) });
    const r = await open(dir);
    expect(r.status).toBe(200);
    expect(dirs(await r.json())).toContain(dir);
    expect(await (await api("/folders/hidden")).json()).not.toContain(dir);
    expect(dirs(await (await api("/folders/recent")).json())).toContain(dir);
    expect(statSync(join(tmp, "opened.json")).mode & 0o777).toBe(0o600);

    // A trailing slash is the same folder, not another entry.
    const slash = await open(dir + "/");
    expect(slash.status).toBe(200);
    const listed = dirs(await slash.json());
    expect(listed).toContain(dir);
    expect(listed).not.toContain(dir + "/");

    for (const bad of [undefined, 5, "relative/dir", join(dir, "missing"), join(dir, "file.txt"), tmpdir()]) {
      expect((await open(bad)).status).toBe(400);
    }
  }, 15000);
});

describe("push", () => {
  test("a phone asks for notifications with its device token, at most 5 are kept, and it can stop", async () => {
    const device = (token: unknown, env: unknown = "production", method = "POST") => api("/push/device", { method, body: JSON.stringify({ token, env }) });
    const stored = () => JSON.parse(readFileSync(join(tmp, "push.json"), "utf8")).devices.map((d: { token: string }) => d.token[0]);
    expect((await device("a".repeat(64))).status).toBe(204);
    expect(statSync(join(tmp, "push.json")).mode & 0o777).toBe(0o600);
    for (const c of "bcdef") await device(c.repeat(64), "development");
    expect(stored()).toEqual(["f", "e", "d", "c", "b"]);
    expect((await device("f".repeat(64), undefined, "DELETE")).status).toBe(204);
    expect(stored()).toEqual(["e", "d", "c", "b"]);
    expect((await device("xyz")).status).toBe(400);
    expect((await device("a".repeat(64), "staging")).status).toBe(400);
    expect((await api("/push/device", { method: "POST", body: "null" })).status).toBe(400);
  });
});

describe("widgets", () => {
  const phoneFile = join(tmp, "phone-token");
  const phone = "beef".repeat(16);
  const key = widgetKey(phone);
  const withToken = (t: string, path: string, init: RequestInit = {}) => api(path, { ...init, headers: { Authorization: `Bearer ${t}` } }, false);

  test("GET /widget: the counts and rows, with the widget key or the phone's or the Mac's token", async () => {
    writeFileSync(phoneFile, phone);
    try {
      for (const t of [key, phone, getToken()]) {
        const r = await withToken(t, "/widget");
        expect(r.status).toBe(200);
        const w = await r.json();
        expect(Object.keys(w.counts).sort()).toEqual(["needs", "new", "working"]);
        expect(Array.isArray(w.rows)).toBe(true);
        expect(typeof w.at).toBe("number");
      }
    } finally {
      rmSync(phoneFile, { force: true });
    }
  });

  test("the widget key reads GET /widget and nothing else", async () => {
    writeFileSync(phoneFile, phone);
    try {
      expect((await withToken(key, "/sessions")).status).toBe(401);
      expect((await withToken(key, "/widget/key")).status).toBe(401);
      expect((await withToken(key, "/health")).status).toBe(401);
      const push = JSON.stringify({ token: "ab".repeat(50), env: "production" });
      expect((await withToken(key, "/push/widget", { method: "POST", body: push })).status).toBe(401);
      expect((await withToken(key, "/widget", { method: "POST" })).status).toBe(401);
      // No WebSocket either: its upgrade gets the 401, and the socket closes without opening.
      expect((await api(`/events?token=${key}`, {}, false)).status).toBe(401);
      const s = { opened: false, closed: false, messages: [] as unknown[] };
      const w = new WebSocket(`ws+unix://${sock}:/events?token=${key}`);
      w.onopen = () => (s.opened = true);
      w.onmessage = (e) => s.messages.push(e.data);
      w.onclose = () => (s.closed = true);
      await until(() => s.closed, "the widget key's socket to close");
      expect(s.opened).toBe(false);
      expect(s.messages).toEqual([]);
    } finally {
      rmSync(phoneFile, { force: true });
    }
  });

  test("GET /widget/key gives the phone its widget key; pairing again changes it; with no phone paired, 404", async () => {
    writeFileSync(phoneFile, phone);
    try {
      expect(await (await withToken(phone, "/widget/key")).json()).toEqual({ key });
      const again = "f00d".repeat(16);
      writeFileSync(phoneFile, again);
      expect(await (await withToken(again, "/widget/key")).json()).toEqual({ key: widgetKey(again) });
      // the old key no longer reads anything
      expect((await withToken(key, "/widget")).status).toBe(401);
    } finally {
      rmSync(phoneFile, { force: true });
    }
    expect((await api("/widget/key")).status).toBe(404);
  });

  test("POST and DELETE /push/widget keep the widgets' push tokens in push.json, beside the devices", async () => {
    const widget = (t: unknown, env: unknown = "production", method = "POST") => api("/push/widget", { method, body: JSON.stringify({ token: t, env }) });
    const file = () => JSON.parse(readFileSync(join(tmp, "push.json"), "utf8"));
    expect((await widget("ab".repeat(50))).status).toBe(204);
    expect(file().widgets.map((w: { token: string }) => w.token)).toEqual(["ab".repeat(50)]);
    expect(statSync(join(tmp, "push.json")).mode & 0o777).toBe(0o600);
    expect((await widget("ab".repeat(50), undefined, "DELETE")).status).toBe(204);
    expect(file().widgets).toBeUndefined();
    expect((await widget("xyz")).status).toBe(400);
    expect((await widget("ab".repeat(50), "staging")).status).toBe(400);
    expect((await api("/push/widget", { method: "POST", body: "null" })).status).toBe(400);
  });
});

describe("visuals", () => {
  const phoneFile = join(tmp, "phone-token");
  const phone = "cafe".repeat(16);
  const page = () => readFileSync(join(import.meta.dir, "fixtures", "visual.html"), "utf8");
  const raw = (path: string, init: RequestInit = {}) => api(path, init, false);
  const show = (body: object) => api("/visuals", { method: "POST", body: JSON.stringify(body) });

  test("POST /visuals: a relative path is from the folder Claude is in, its own worktree for a session in one", async () => {
    const base = join(homeDir, `${tag}-vis`);
    const wt = join(base, ".claude", "worktrees", "v1");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, "chart.html"), page());
    const name = `${tag}-vis-wt`;
    made.push(name);
    Bun.spawnSync([zmxPath(), "attach", name, "sh"], { env, cwd: base, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await until(() => zmxNames().includes(name), `zmx session ${name}`);
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name)!.pid;
    mkdirSync(join(tmp, "claude", "sessions"), { recursive: true });
    writeFileSync(join(tmp, "claude", "sessions", `${pid}.json`), JSON.stringify({ sessionId: "5e5e5e5e-5e5e-4e5e-8e5e-5e5e5e5e5e5e", cwd: wt, status: "idle" }));
    const r = await show({ session: name, path: "chart.html", title: "From the worktree" });
    expect(r.status).toBe(201);
    const { id } = await r.json();
    expect(readFileSync(join(tmp, "visuals", id, "index.html"), "utf8")).toBe(page());
  });

  test("POST /visuals copies a session's page and tells the apps; GET /visuals/key gives each app its key", async () => {
    const name = await shSession("visual");
    writeFileSync(join(homeDir, "chart.html"), page());
    // The session runs in tmp, which isn't under home: an absolute path under home.
    const e = await socket("/events");
    await until(() => e.messages.find((m) => m.type === "sessions"), "the session list");
    const r = await show({ session: name, path: join(homeDir, "chart.html"), title: "Test results" });
    expect(r.status).toBe(201);
    const { id } = await r.json();
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    const ev = await until(() => e.messages.find((m) => m.type === "visual"), "the visual event");
    expect(ev).toEqual({ type: "visual", id, title: "Test results", session: name, dir: realpathSync(tmp), source: join(homeDir, "chart.html"), at: ev.at });
    e.ws.close();
    expect(readFileSync(join(tmp, "visuals", id, "index.html"), "utf8")).toBe(page());

    expect(await (await api("/visuals/key")).json()).toEqual({ key: visualKey(getToken()) });
    writeFileSync(phoneFile, phone);
    try {
      const r2 = await api("/visuals/key", { headers: { Authorization: `Bearer ${phone}` } }, false);
      expect(await r2.json()).toEqual({ key: visualKey(phone) });
    } finally {
      rmSync(phoneFile, { force: true });
    }
  });

  test("POST /visuals refuses what it can't show, with the reason", async () => {
    const name = await shSession("visual-bad");
    const refused = async (body: object) => {
      const r = await show(body);
      return [r.status, (await r.json()).error];
    };
    expect(await refused({ session: name, path: join(homeDir, "nope.html"), title: "T" })).toEqual([404, `no such file: ${join(homeDir, "nope.html")}`]);
    expect(await refused({ session: `${tag}-none`, path: "x.html", title: "T" })).toEqual([404, `no session named ${tag}-none`]);
    expect((await refused({ session: name, path: 3, title: "T" }))[0]).toBe(400);
    expect(await refused({ session: name, path: "/etc/hostname", title: "T" })).toEqual([403, "outside your home folder"]);
    expect(await refused({ session: name, path: join(tmp, "token"), title: "T" })).toEqual([403, "outside your home folder"]);
  });

  test("the page and the kit, read with the visual key in the path, with the headers that lock the page down", async () => {
    const name = await shSession("visual-read");
    writeFileSync(join(homeDir, "read.html"), page());
    const { id } = await (await show({ session: name, path: join(homeDir, "read.html"), title: "Read me" })).json();
    const key = visualKey(getToken());

    // The page: at <id>/, which both apps load, and at <id>, which an app from before visuals could be folders does.
    const csp = (host: string) => {
      const both = (path: string) => `http://${host}/visuals/${key}/${path} https://${host}/visuals/${key}/${path}`;
      return `default-src 'none'; script-src 'unsafe-inline' ${both(`${id}/`)} ${both("kit/")}; style-src 'self' 'unsafe-inline'; img-src data: blob: ${both(`${id}/`)}; media-src ${both(`${id}/`)}; font-src data:; connect-src ${both(`${id}/`)} blob:; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts`;
    };
    for (const path of [`/visuals/${key}/${id}/`, `/visuals/${key}/${id}`]) {
      const r = await raw(path);
      expect(r.status).toBe(200);
      expect(await r.text()).toBe(page());
      expect(r.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(r.headers.get("content-security-policy")).toBe(csp("blimpd"));
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
      expect(r.headers.get("cache-control")).toBe("private, max-age=2592000, immutable");
      expect(r.headers.get("access-control-allow-origin")).toBeNull();
    }
    // The folder is named at the host the app asked, with its port.
    expect((await raw(`/visuals/${key}/${id}/`, { headers: { Host: "100.64.0.7:4873" } })).headers.get("content-security-policy")).toBe(csp("100.64.0.7:4873"));
    expect((await raw(`/visuals/${key}/${id}/`, { headers: { Host: "[fd7a::1]:4873" } })).headers.get("content-security-policy")).toBe(csp("[fd7a::1]:4873"));

    const kit = await raw(`/visuals/${key}/kit/chart.js`, { headers: { "Accept-Encoding": "gzip" } });
    expect(kit.status).toBe(200);
    expect(kit.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(kit.headers.get("content-encoding")).toBe("gzip");
    expect((await kit.arrayBuffer()).byteLength).toBe(208_522); // fetch unzips it
    expect(kit.headers.get("cache-control")).toBe("private, max-age=3600");
    // The page's origin is null, so its modules are cross-origin: the kit says anyone with its address may read it.
    expect(kit.headers.get("access-control-allow-origin")).toBe("*");
    const three = await raw(`/visuals/${key}/kit/three/three.module.js`);
    expect(three.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(three.headers.get("access-control-allow-origin")).toBe("*");
    expect((await three.arrayBuffer()).byteLength).toBe(658_900);
    expect((await raw(`/visuals/${key}/kit/three/addons/loaders/GLTFLoader.js`)).status).toBe(200);
    // Asked for under the page's folder, where its kit/ paths land: sent on to the one kit.
    const sent = await raw(`/visuals/${key}/${id}/kit/three/three.module.js`, { redirect: "manual" });
    expect(sent.status).toBe(307);
    expect(sent.headers.get("location")).toBe(`/visuals/${key}/kit/three/three.module.js`);
    expect(sent.headers.get("access-control-allow-origin")).toBe("*");
    const plain = await raw(`/visuals/${key}/kit/blimp.css`, { headers: { "Accept-Encoding": "identity" } });
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(await plain.text()).toContain("prefers-color-scheme: dark");

    // The phone's key reads the same; a wrong key, a missing copy or anything else don't.
    writeFileSync(phoneFile, phone);
    try {
      expect((await raw(`/visuals/${visualKey(phone)}/${id}`)).status).toBe(200);
    } finally {
      rmSync(phoneFile, { force: true });
    }
    expect((await raw(`/visuals/${visualKey(phone)}/${id}`)).status).toBe(401); // the phone was unpaired
    expect((await raw(`/visuals/${"0".repeat(64)}/${id}`)).status).toBe(401);
    expect((await raw(`/visuals/${key}/000000000000`)).status).toBe(404);
    expect((await raw(`/visuals/${key}/kit/store.ts`)).status).toBe(404);
    // fetch would resolve a plain ../ before sending it; an encoded one reaches blimpd.
    expect((await raw(`/visuals/${key}/kit/..%2F..%2Ftoken`)).status).toBe(404);
    expect((await raw(`/visuals/${key}/${id}`, { method: "POST" })).status).toBe(401);
    // The key is no token: it reads nothing else.
    for (const p of ["/sessions", "/visuals/key", "/health", `/fs/file?path=${encodeURIComponent(join(homeDir, "read.html"))}`])
      expect((await api(p, { headers: { Authorization: `Bearer ${key}` } }, false)).status).toBe(401);
  });
  test("a folder's files, read beside its page with the same headers, and nothing outside the copy", async () => {
    const name = await shSession("visual-folder");
    const dir = join(homeDir, "render");
    mkdirSync(join(dir, "models"), { recursive: true });
    writeFileSync(join(dir, "index.html"), page());
    const glb = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0xff, 0x80]);
    writeFileSync(join(dir, "models", "couch one.glb"), glb);
    writeFileSync(join(dir, "wall.JPG"), "jpg");
    writeFileSync(join(dir, "demo.mp4"), "video");
    writeFileSync(join(dir, "scene.js"), "export const a = 1;");
    writeFileSync(join(dir, "data.xyz"), "?");
    writeFileSync(join(dir, "other.html"), "<p>other</p>");
    const { id } = await (await show({ session: name, path: dir, title: "The flat" })).json();
    const other = (await (await show({ session: name, path: dir, title: "Another" })).json()).id;
    const key = visualKey(getToken());
    const policy = (await raw(`/visuals/${key}/${id}/`)).headers.get("content-security-policy")!;
    expect(policy).toContain(`connect-src http://blimpd/visuals/${key}/${id}/ https://blimpd/visuals/${key}/${id}/ blob:;`);

    const r = await raw(`/visuals/${key}/${id}/models/couch%20one.glb`);
    expect(r.status).toBe(200);
    expect(Buffer.from(await r.arrayBuffer())).toEqual(glb);
    expect(r.headers.get("content-type")).toBe("model/gltf-binary");
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("content-security-policy")).toBe(policy);
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("cache-control")).toBe("private, max-age=2592000, immutable");
    const type = async (path: string) => (await raw(`/visuals/${key}/${id}/${path}`)).headers.get("content-type");
    expect(await type("wall.JPG")).toBe("image/jpeg");
    expect(await type("demo.mp4")).toBe("video/mp4");
    expect(await type("scene.js")).toBe("text/javascript; charset=utf-8");
    expect(await type("data.xyz")).toBe("application/octet-stream");
    // An HTML file beside the page gets no more than the page does.
    const html = await raw(`/visuals/${key}/${id}/other.html`);
    expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(html.headers.get("content-security-policy")).toBe(policy);

    // fetch would resolve a plain ../ before sending it; an encoded one reaches blimpd.
    for (const bad of ["nope.glb", "models", "models/", `..%2F${other}%2Findex.html`, `..%2F${id}.json`, "..%2F..%2Ftoken", "%2Fetc%2Fhostname", "models%2F..%2F..%2F..%2Ftoken", "%E0%A4%A", "a%00.glb"])
      expect((await raw(`/visuals/${key}/${id}/${bad}`)).status).toBe(404);
    expect((await raw(`/visuals/${key}/${id}x`)).status).toBe(404);
    expect((await raw(`/visuals/${key}/${id}/models/couch%20one.glb`, { method: "POST" })).status).toBe(401);
    expect((await raw(`/visuals/${"0".repeat(64)}/${id}/wall.JPG`)).status).toBe(401);
  });

  test("POST /visuals refuses a folder it can't show, with the reason", async () => {
    const name = await shSession("visual-folder-bad");
    const dir = join(homeDir, "no-page");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.glb"), "x");
    const r = await show({ session: name, path: dir, title: "T" });
    expect([r.status, (await r.json()).error]).toEqual([400, `no index.html in ${dir}: a folder's page is its index.html`]);
  });
});

describe("uploads", () => {
  const saved: string[] = [];
  afterAll(() => {
    for (const p of saved) if (basename(p).startsWith(tag)) rmSync(p, { force: true });
  });
  const up = async (name: string | null, body: BodyInit | null, headers: Record<string, string> = {}, auth = true) => {
    const r = await api(`/uploads${name === null ? "" : `?name=${encodeURIComponent(name)}`}`, { method: "POST", body, headers }, auth);
    const j = (await r.json()) as any;
    if (j.path) saved.push(j.path);
    return [r.status, j] as const;
  };

  test("POST /uploads saves a file in ~/.blimp/uploads under a plain name no file there has, for the Mac's token and the phone's", async () => {
    const dir = join(realpathSync(homedir()), ".blimp", "uploads");
    const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x80]);
    const [status, first] = await up(`${tag} photo (1).jpg`, photo);
    expect(status).toBe(201);
    expect(first).toEqual({ path: join(dir, `${tag}-photo-1-.jpg`), size: 6 });
    expect(readFileSync(first.path)).toEqual(photo);
    // The same name again: beside the first, never over it.
    const [, second] = await up(`${tag} photo (1).jpg`, "other");
    expect(second.path).toBe(join(dir, `${tag}-photo-1--2.jpg`));
    const [, third] = await up(`${tag} photo (1).jpg`, "third");
    expect(third.path).toBe(join(dir, `${tag}-photo-1--3.jpg`));
    expect(readFileSync(first.path)).toEqual(photo);
    // A name can't leave the folder.
    const [, away] = await up(`../../${tag}-away.png`, "x");
    expect(away.path).toBe(join(dir, `${tag}-away.png`));

    const phoneFile = join(tmp, "phone-token");
    const phone = "cafe".repeat(16);
    writeFileSync(phoneFile, phone);
    try {
      const [s2, fromPhone] = await up(`${tag}-phone.mp4`, "video", { Authorization: `Bearer ${phone}` }, false);
      expect(s2).toBe(201);
      expect(fromPhone.path).toBe(join(dir, `${tag}-phone.mp4`));
      // What the phone's chat loads a picture with: the file, by its path.
      const read = await api(`/fs/file?path=${encodeURIComponent(first.path)}`, { headers: { Authorization: `Bearer ${phone}` } }, false);
      expect(read.status).toBe(200);
      expect(read.headers.get("content-type")).toBe("image/jpeg");
      expect(Buffer.from(await read.arrayBuffer())).toEqual(photo);
    } finally {
      rmSync(phoneFile, { force: true });
    }
  });

  test("POST /uploads refuses a request with no name, no file or no token", async () => {
    expect(await up(null, "x")).toEqual([400, { error: "name is required" }]);
    expect(await up("", "x")).toEqual([400, { error: "name is required" }]);
    expect((await up(`${tag}-none.png`, "x", {}, false))[0]).toBe(401);
    expect((await api(`/uploads?name=${tag}-get.png`)).status).toBe(404);
    expect(existsSync(join(realpathSync(homedir()), ".blimp", "uploads", `${tag}-none.png`))).toBe(false);
  });
});

describe("feed", () => {
  const config = join(tmp, "config.json");
  const feedFile = join(tmp, "feed.json");
  const a = "a".repeat(16);
  const b = "b".repeat(16);
  const card = (id: string, at: number) => ({ id, url: `https://example.com/${id}`, title: `Card ${id}`, sources: [{ kind: "hn", name: "Hacker News", score: 10 }], at, rank: 1, summary: "What it is.", tries: 0 });
  // Cards a and b, ready; lastRun now, so the job doesn't fetch while the tests run. Then the switch.
  const setUp = (on: boolean) => {
    const now = Date.now();
    writeFileSync(feedFile, JSON.stringify({ cards: { [a]: card(a, now), [b]: card(b, now - 1000) }, seen: {}, saved: [], runs: { "Hacker News": { at: now, ok: true } }, lastRun: now, calls: [] }));
    writeFileSync(config, JSON.stringify(on ? { names: false, feed: { on: true } } : { names: false }));
  };
  const post = (path: string, body: unknown) => api(path, { method: "POST", body: JSON.stringify(body) });
  afterAll(() => {
    writeFileSync(config, JSON.stringify({ names: false }));
    rmSync(feedFile, { force: true });
  });

  test("desktop switches to digest without losing settings or showing raw cards", async () => {
    setUp(true);
    const raw = JSON.parse(readFileSync(feedFile, "utf8"));
    writeFileSync(feedFile, JSON.stringify({ ...raw, lastDigest: raw.lastRun }));
    writeFileSync(config, JSON.stringify({ names: false, feed: { on: true, interests: ["Swift"] } }));
    const set = (mode: string) => api("/feed", { method: "PUT", body: JSON.stringify({mode}) });
    expect((await set("broken")).status).toBe(400);
    expect(await (await set("digest")).json()).toMatchObject({on:true, digest:true, cards:[]});
    expect(JSON.parse(readFileSync(config, "utf8"))).toMatchObject({ names: false, feed: { interests: ["Swift"], digest: true } });
    expect((await (await set("articles")).json()).cards).toHaveLength(2);
    expect((await (await set("off")).json()).on).toBe(false);
  });

  test("GET /feed while it's off: nothing", async () => {
    setUp(false);
    expect(await (await api("/feed")).json()).toEqual({ on: false, cards: [], saved: [], history: [], messages: [], interests: [], runs: {}, next: 0 });
  });

  test("on: the unseen cards in order; a seen one doesn't come back; a saved one is listed until it's unsaved", async () => {
    setUp(true);
    let f = await (await api("/feed")).json();
    expect(f.on).toBe(true);
    expect(f.cards.map((c: any) => c.id)).toEqual([a, b]);
    expect(f.cards[0].tries).toBeUndefined();
    expect(f.runs["Hacker News"].ok).toBe(true);
    expect((await post("/feed/seen", { ids: [a] })).status).toBe(204);
    expect((await post("/feed/saved", { id: b, saved: true })).status).toBe(204);
    f = await (await api("/feed")).json();
    expect(f.cards.map((c: any) => c.id)).toEqual([b]);
    expect(f.saved.map((c: any) => c.id)).toEqual([b]);
    expect((await post("/feed/saved", { id: b, saved: false })).status).toBe(204);
    expect((await (await api("/feed")).json()).saved).toEqual([]);
  });

  test("bad ids are 400; an unknown card is 404", async () => {
    setUp(true);
    expect((await post("/feed/seen", { ids: ["nope"] })).status).toBe(400);
    expect((await post("/feed/seen", { ids: "x" })).status).toBe(400);
    expect((await post("/feed/seen", { ids: Array(501).fill(a) })).status).toBe(400);
    expect((await post("/feed/saved", { id: a, saved: "yes" })).status).toBe(400);
    expect((await post("/feed/saved", { id: "c".repeat(16), saved: true })).status).toBe(404);
  });

  test("the events socket says whether it's on and how many are unseen, as it opens and when that changes", async () => {
    setUp(true);
    // blimpd publishes only a change from the last message it sent, and setUp rewrote the file behind its back: tell it (nothing marked) so the drop to 1 below is a change.
    await post("/feed/seen", { ids: [] });
    const s = await socket("/events");
    try {
      await until(() => s.messages.find((m) => m.type === "feed"), "the feed message");
      expect(s.messages.find((m) => m.type === "feed")).toEqual({ type: "feed", on: true, unseen: 2 });
      await post("/feed/seen", { ids: [a] });
      await until(() => s.messages.some((m) => m.type === "feed" && m.unseen === 1), "the count to drop to 1");
    } finally {
      s.ws.close();
    }
  });

  test("the widget key can't read the feed", async () => {
    const phoneFile = join(tmp, "phone-token");
    const phone = "beef".repeat(16);
    writeFileSync(phoneFile, phone);
    try {
      const r = await api("/feed", { headers: { Authorization: `Bearer ${widgetKey(phone)}` } }, false);
      expect(r.status).toBe(401);
    } finally {
      rmSync(phoneFile, { force: true });
    }
  });

  test("feed chat, interests, and manual refresh routes", async () => {
    const phoneFile = join(tmp, "phone-token");
    const phone = "beef".repeat(16);
    const asPhone = (path: string, init: RequestInit = {}) =>
      api(path, { ...init, headers: { Authorization: `Bearer ${phone}`, ...(init.headers as any) } }, false);
    const put = (path: string, body: unknown) => api(path, { method: "PUT", body: JSON.stringify(body) });

    writeFileSync(phoneFile, phone);
    try {
      // News off: GET /feed includes additive fields; POST /feed/chat returns 400 (including for phone token).
      setUp(false);
      const offFeed = await (await api("/feed")).json();
      expect(offFeed).toMatchObject({ on: false, history: [], messages: [], interests: [] });
      expect((await post("/feed/chat", { text: "hello" })).status).toBe(400);
      expect((await asPhone("/feed/chat", { method: "POST", body: JSON.stringify({ text: "hello" }) })).status).toBe(400);

      // News on: GET /feed includes history, messages, interests.
      setUp(true);
      const onFeed = await (await api("/feed")).json();
      expect(onFeed.history).toEqual([]);
      expect(onFeed.messages).toEqual([]);
      expect(onFeed.interests).toEqual([]);

      // PUT /feed/interests: rejects phone (403) and non-array (400); updates and sanitizes for desktop.
      expect((await asPhone("/feed/interests", { method: "PUT", body: JSON.stringify({ interests: ["Rust"] }) })).status).toBe(403);
      expect((await put("/feed/interests", { interests: "Rust" })).status).toBe(400);
      const updated = await put("/feed/interests", { interests: ["  Swift ", "", "swift", "AI Agents", "x".repeat(61)] });
      expect(updated.status).toBe(200);
      const updatedJson = await updated.json();
      expect(updatedJson.interests).toEqual(["Swift", "AI Agents"]);
      expect(JSON.parse(readFileSync(config, "utf8"))).toMatchObject({ feed: { on: true, interests: ["Swift", "AI Agents"] } });

      // POST /feed/chat while News is on: empty/missing text returns 400 (both desktop and phone tokens).
      expect((await post("/feed/chat", { text: "   " })).status).toBe(400);
      expect((await post("/feed/chat", {})).status).toBe(400);
      expect((await asPhone("/feed/chat", { method: "POST", body: JSON.stringify({ text: "" }) })).status).toBe(400);

      // POST /feed/refresh: rejects phone (403); within 5-minute cooldown returns 200 { started: false, feed }.
      expect((await asPhone("/feed/refresh", { method: "POST" })).status).toBe(403);
      const refreshRes = await api("/feed/refresh", { method: "POST" });
      expect(refreshRes.status).toBe(200);
      const refreshJson = await refreshRes.json();
      expect(refreshJson.started).toBe(false);
      expect(refreshJson.feed).toMatchObject({ on: true, interests: ["Swift", "AI Agents"], history: [], messages: [] });
    } finally {
      rmSync(phoneFile, { force: true });
    }
  });
});

// Texting (src/messages/): a blimpd with texting and the assistant on, a stand-in for the assistant's Claude that
// echoes what it's typed, and HTTP calls in place of the relay.
describe("texting the assistant", () => {
  const mDir = mkdtempSync(join(tmpdir(), "blimp-msg-"));
  const mSock = join(mDir, "blimpd.sock");
  const mClaude = join(mDir, "claude");
  const sid = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
  const transcript = join(mClaude, "projects", "p", `${sid}.jsonl`);
  const ECHO = `while IFS= read -r l; do printf 'got:%s\\n' "$(printf %s "$l" | tr '\\033' '~')"; done`;
  const line = (o: object) => JSON.stringify({ timestamp: new Date().toISOString(), ...o }) + "\n";
  const said = (uuid: string, text: string) => line({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }] } });
  let mServer: ReturnType<typeof Bun.spawn>;
  let mToken = "";
  let relayKey = "";
  const call = (path: string, key: string, init: RequestInit = {}) =>
    fetch(`http://blimpd${path}`, { ...init, unix: mSock, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...(init.headers as any) } } as any);
  const textIn = (id: string, text: string) => call("/messages/in", relayKey, { method: "POST", body: JSON.stringify({ id, from: "+15550000000", text }) });
  const out = async (wait = 0) => ((await (await call(`/messages/out?wait=${wait}`, relayKey)).json()) as { texts: { id: string; text: string }[] }).texts;
  const sent = (id: string) => call(`/messages/out/${encodeURIComponent(id)}/sent`, relayKey, { method: "POST" });
  const status = (s: object) => {
    mkdirSync(join(mDir, "status"), { recursive: true });
    writeFileSync(join(mDir, "status", "assistant.json"), JSON.stringify({ sessionId: sid, ...s }));
  };
  // What the assistant's screen shows, from an attach socket.
  async function view() {
    const v = { text: "", ws: new WebSocket(`ws+unix://${mSock}:/sessions/assistant/attach?cols=200&rows=40&token=${mToken}`) };
    v.ws.binaryType = "arraybuffer";
    v.ws.onmessage = (e) => (v.text += typeof e.data === "string" ? "" : new TextDecoder().decode(e.data));
    await new Promise((res, rej) => ((v.ws.onopen = res), (v.ws.onerror = () => rej(new Error("attach failed")))));
    return v;
  }

  beforeAll(async () => {
    mkdirSync(mDir, { recursive: true, mode: 0o700 });
    for (const d of [join(mClaude, "sessions"), join(mClaude, "projects", "p")]) mkdirSync(d, { recursive: true });
    writeFileSync(transcript, line({ type: "user", uuid: "u0", message: { role: "user", content: "hello" } }));
    // The assistant's session, there before blimpd starts, so the keep-alive leaves it be.
    Bun.spawnSync([zmxPath(), "attach", "assistant", "sh", "-c", ECHO], { env, cwd: mDir, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await until(() => zmxNames().includes("assistant"), "the assistant's session");
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === "assistant")!.pid;
    writeFileSync(join(mClaude, "sessions", `${pid}.json`), JSON.stringify({ sessionId: sid, cwd: mDir, status: "idle" }));
    writeFileSync(join(mDir, "config.json"), JSON.stringify({ names: false, assistant: true, messages: { on: true } }));
    const on = Bun.spawnSync(["bun", mainTs, "messages", "on"], { env: { ...env, BLIMPD_SOCKET: mSock } });
    expect(on.exitCode).toBe(0);
    relayKey = readFileSync(join(mDir, "relay-key"), "utf8").trim();
    mServer = Bun.spawn(["bun", mainTs, "serve"], { env: { ...env, BLIMPD_SOCKET: mSock, CLAUDE_CONFIG_DIR: mClaude }, stdout: "ignore", stderr: "inherit" });
    await until(() => {
      try {
        return statSync(mSock).isSocket() && (mToken = readFileSync(join(mDir, "token"), "utf8").trim());
      } catch {
        return false;
      }
    }, "the texting blimpd");
    // Texting has started once it has noted the assistant's reply at that moment.
    await until(() => {
      try {
        return JSON.parse(readFileSync(join(mDir, "messages.json"), "utf8")).primed === true;
      } catch {
        return false;
      }
    }, "texting to start", 10000);
  }, 30000);

  // blimpd gone before its assistant: with the assistant on, it would start a real claude in its place.
  afterAll(async () => {
    mServer?.kill();
    await mServer?.exited;
    zmx("kill", "assistant", "--force");
    rmSync(mDir, { recursive: true, force: true });
  });

  test("the relay's key reaches only /messages/, and no other key reaches those", async () => {
    expect((await call("/sessions", relayKey)).status).toBe(401);
    expect((await call("/messages/out?wait=0", mToken)).status).toBe(401);
    expect((await call("/messages/out?wait=0", "0".repeat(64))).status).toBe(401);
    expect((await call("/messages/out?wait=0", relayKey)).status).toBe(200);
    expect((await call("/messages/in", relayKey, { method: "POST", body: "{}" })).status).toBe(400);
  });

  // Past Bun's default idle timeout (10 s, cut at about 12), as the relay's 25 s wait needs.
  test("a long wait with nothing to send answers once it's over, its request held open", async () => {
    const start = Date.now();
    const r = await call("/messages/out?wait=15", relayKey);
    expect([r.status, await r.json()]).toEqual([200, { texts: [] }]);
    expect(Date.now() - start).toBeGreaterThanOrEqual(14_500);
  }, 40000);

  test("a text in is typed into the assistant, once", async () => {
    const v = await view();
    const r = await textIn("g1", "hello from the phone");
    expect([r.status, await r.json()]).toEqual([200, { ok: true }]);
    expect(await (await textIn("g1", "hello from the phone")).json()).toEqual({ ok: true, dup: true });
    await until(() => v.text.includes("hello from the phone"), "the text typed into the assistant", 10000);
    v.ws.close();
  }, 20000);

  test("a finished turn's reply goes out as plain text and stays until the relay says it's sent", async () => {
    status({ state: "working", at: Date.now() });
    appendFileSync(transcript, said("a1", "**Done.** See [the PR](https://e.com/1)."));
    status({ state: "done", at: Date.now(), event: "Stop" });
    const texts = await until(async () => {
      const t = await out(2);
      return t.length ? t : undefined;
    }, "the reply texted", 10000);
    expect(texts.map((t) => t.text)).toEqual(["Done. See the PR (https://e.com/1)."]);
    expect((await out()).map((t) => t.id)).toEqual([texts[0].id]);
    expect(await (await sent(texts[0].id)).json()).toEqual({ ok: true });
    expect(await out()).toEqual([]);
  }, 20000);

  // Claude Code writes a queued prompt about 0.25 s after the turn it waited for ends: sooner than a tick sees done.
  // A prompt in the middle of a turn doesn't make the text before it a reply.
  test("a reply a prompt came right after is texted too, before the next one; text in between isn't", async () => {
    status({ state: "working", at: Date.now() });
    const prompt = (uuid: string, text: string) => line({ type: "user", uuid, message: { role: "user", content: text } });
    appendFileSync(
      transcript,
      said("a2", "first") +
        prompt("u2", "and then?") +
        line({ type: "assistant", uuid: "a2b", message: { role: "assistant", content: [{ type: "text", text: "looking" }, { type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }] } }) +
        line({ type: "user", uuid: "u2b", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "x" }] } }) +
        prompt("u2c", "also this") +
        said("a3", "second"),
    );
    status({ state: "done", at: Date.now(), event: "Stop" });
    const texts = await until(async () => {
      const t = await out(2);
      return t.some((x) => x.text === "second") ? t : undefined;
    }, "the second reply texted", 10000);
    expect(texts.map((t) => t.text)).toEqual(["first", "second"]);
    for (const t of texts) await sent(t.id);
  }, 20000);

  test("a permission question is texted, and a texted yes answers it", async () => {
    const v = await view();
    const prompt = promptFromHook({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "blimpd send x hi" }, cwd: mDir });
    // Texted once it has asked for 3 s. Not backdated: a status file older than the session (a few seconds old
    // here) is taken for an earlier session's, and ignored.
    status({ state: "waiting", at: Date.now(), event: "PermissionRequest", prompt });
    const [asked] = await until(async () => {
      const t = (await out(2)).filter((x) => x.text.endsWith("Reply yes or no."));
      return t.length ? t : undefined;
    }, "the question texted", 10000);
    expect(asked.text.startsWith("OK to run this?\n")).toBe(true);
    expect(asked.text).toContain("blimpd send x hi");
    await sent(asked.id);
    expect((await textIn("g2", "yes")).status).toBe(200);
    await until(() => (v.ws.send(new TextEncoder().encode("\r")), v.text.includes("got:1")), "the Yes typed into the assistant", 10000);
    v.ws.close();
  }, 20000);

  test("texting off: every /messages/ route answers 403", async () => {
    expect(Bun.spawnSync(["bun", mainTs, "messages", "off"], { env: { ...env, BLIMPD_SOCKET: mSock } }).exitCode).toBe(0);
    for (const r of [await call("/messages/out?wait=0", relayKey), await textIn("g3", "hi"), await sent("x")])
      expect([r.status, await r.json()]).toEqual([403, { error: "messages is off" }]);
  });
});

describe("markers", () => {
  const markersFile = join(tmp, "markers.json");
  const putMarker = (key: string, body: unknown) =>
    api(`/markers/${key}`, { method: "PUT", body: JSON.stringify(body) });

  test("PUT and DELETE /markers/:key validate key and body, persist atomically at mode 0600, and trigger events tick", async () => {
    const uuid = "0505a17a-ca61-499f-92c7-2b0bbef7682e";
    const nameKey = "name:blimp-123456";

    // Unauthorized
    expect((await api(`/markers/${uuid}`, { method: "PUT", body: JSON.stringify({ kind: "color", value: "red" }) }, false)).status).toBe(401);
    expect((await api(`/markers/${uuid}`, { method: "DELETE" }, false)).status).toBe(401);

    // Bad keys
    for (const badKey of ["random-string", "..%2Fetc", "name%3A..%2Fbad", "name%3A"]) {
      expect((await putMarker(badKey, { kind: "color", value: "red" })).status).toBe(400);
      expect((await api(`/markers/${badKey}`, { method: "DELETE" })).status).toBe(400);
    }

    // Bad bodies
    expect((await api(`/markers/${uuid}`, { method: "PUT", body: "not json" })).status).toBe(400);
    for (const badBody of [null, [], {}, { kind: "color", value: "pink" }, { kind: "icon", value: "skull" }, { kind: "color", value: "star" }, { kind: "icon", value: "red" }, { kind: "other", value: "red" }]) {
      expect((await putMarker(uuid, badBody)).status).toBe(400);
    }
    expect(existsSync(markersFile)).toBe(false);

    // Connect an events listener to exercise publishSessionsNow(server) on PUT/DELETE
    const e = await socket("/events");
    await until(() => e.messages.some((m) => m.type === "sessions"), "initial sessions on events");

    try {
      const r1 = await putMarker(uuid, { kind: "color", value: "blue" });
      expect(r1.status).toBe(204);
      expect(await r1.text()).toBe("");
      expect(statSync(markersFile).mode & 0o777).toBe(0o600);
      expect(existsSync(`${markersFile}.tmp`)).toBe(false);

      const r2 = await putMarker(nameKey, { kind: "icon", value: "rocket" });
      expect(r2.status).toBe(204);

      const stored = JSON.parse(readFileSync(markersFile, "utf8"));
      expect(stored[uuid]).toMatchObject({ kind: "color", value: "blue" });
      expect(typeof stored[uuid].at).toBe("number");
      expect(stored[nameKey]).toMatchObject({ kind: "icon", value: "rocket" });
      expect(typeof stored[nameKey].at).toBe("number");

      // Update existing key
      expect((await putMarker(nameKey, { kind: "color", value: "green" })).status).toBe(204);
      expect(JSON.parse(readFileSync(markersFile, "utf8"))[nameKey]).toMatchObject({ kind: "color", value: "green" });

      // Delete one, then the other, then deleting absent valid key still returns 204
      expect((await api(`/markers/${nameKey}`, { method: "DELETE" })).status).toBe(204);
      const afterDel = JSON.parse(readFileSync(markersFile, "utf8"));
      expect(afterDel[nameKey]).toBeUndefined();
      expect(afterDel[uuid]).toMatchObject({ kind: "color", value: "blue" });

      expect((await api(`/markers/${uuid}`, { method: "DELETE" })).status).toBe(204);
      expect(JSON.parse(readFileSync(markersFile, "utf8"))).toEqual({});
      expect((await api(`/markers/${uuid}`, { method: "DELETE" })).status).toBe(204);
    } finally {
      e.ws.close();
    }
  });
});

describe("antigravity", () => {
  const aTmp = mkdtempSync(join(tmpdir(), "blimp-agy-srv-"));
  const aHome = realpathSync(mkdtempSync(join(homedir(), ".blimptest-agy-")));
  const aSock = join(aTmp, "blimpd.sock");
  const aAgyDir = join(aTmp, "antigravity");
  const aClaudeDir = join(aTmp, "claude");
  const aBin = join(aTmp, "bin");
  mkdirSync(aBin, { recursive: true });
  writeFileSync(join(aBin, "agy"), "#!/bin/sh\necho \"fake-agy args:[$*]\"\nexec cat\n");
  chmodSync(join(aBin, "agy"), 0o755);

  let aServer: ReturnType<typeof Bun.spawn>;
  let aToken = "";
  const aApi = (path: string, init: RequestInit = {}) =>
    fetch(`http://blimpd${path}`, { ...init, unix: aSock, headers: { Authorization: `Bearer ${aToken}`, ...(init.headers as any) } } as any);
  const projDir = join(aHome, `${tag}-proj`);
  mkdirSync(projDir, { recursive: true });

  const agyConv1 = "aaaa1111-1111-1111-1111-111111111111";
  const agyConv2 = "bbbb2222-2222-2222-2222-222222222222";
  const claudeConv = "cccc3333-3333-3333-3333-333333333333";

  beforeAll(async () => {
    mkdirSync(aAgyDir, { recursive: true });
    const db = new Database(join(aAgyDir, "conversation_summaries.db"));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT '',
        last_modified_time TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        killed INTEGER NOT NULL DEFAULT 0
      );
    `);
    db.prepare(
      `INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, status, last_modified_time) VALUES (?, ?, ?, ?, ?)`,
    ).run(agyConv1, "Neon task", JSON.stringify([`file://${projDir}`]), "CASCADE_RUN_STATUS_IDLE", "2026-12-09 21:00:00.000+00:00");
    db.prepare(
      `INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, status, last_modified_time) VALUES (?, ?, ?, ?, ?)`,
    ).run(agyConv2, "Plain agy task", JSON.stringify([`file://${projDir}`]), "CASCADE_RUN_STATUS_RUNNING", "2026-12-09 20:00:00.000+00:00");
    db.close();

    const logs1 = join(aAgyDir, "brain", agyConv1, ".system_generated", "logs");
    mkdirSync(logs1, { recursive: true });
    writeFileSync(join(logs1, "transcript.jsonl"), JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon-high" }) + "\n");

    const cFolder = join(aClaudeDir, "projects", projectFolderName(projDir));
    mkdirSync(cFolder, { recursive: true });
    writeFileSync(
      join(cFolder, `${claudeConv}.jsonl`),
      JSON.stringify({ type: "user", cwd: projDir, message: { content: "Claude task" } }) +
        "\n" +
        JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "hi" }] } }) +
        "\n",
    );

    writeFileSync(join(aTmp, "config.json"), JSON.stringify({ names: false }));
    const aPath = `${aBin}:${fakeBin}:${pathWithout(env.PATH, aTmp, "agy")}`;
    aServer = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), "serve"], {
      env: {
        ...env,
        HOME: aHome,
        BLIMPD_SOCKET: aSock,
        CLAUDE_CONFIG_DIR: aClaudeDir,
        ANTIGRAVITY_APP_DATA_DIR: aAgyDir,
        SHELL: fakeShell,
        PATH: aPath,
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    await until(() => {
      try {
        return statSync(aSock).isSocket() && (aToken = readFileSync(join(aTmp, "token"), "utf8").trim());
      } catch {
        return false;
      }
    }, "antigravity blimpd to start");
  });

  afterAll(() => {
    aServer?.kill();
    rmSync(aTmp, { recursive: true, force: true });
    rmSync(aHome, { recursive: true, force: true });
  });

  async function attachAndRead(name: string, waitFor: string) {
    const s = await new Promise<{ ws: WebSocket; text: string }>((res, rej) => {
      const ws = new WebSocket(`ws+unix://${aSock}:/sessions/${name}/attach?token=${aToken}`);
      ws.binaryType = "arraybuffer";
      const x = { ws, text: "" };
      ws.onmessage = (e) => (x.text += typeof e.data === "string" ? "" : new TextDecoder().decode(e.data));
      ws.onopen = () => res(x);
      ws.onerror = () => rej(new Error("attach failed"));
    });
    await until(() => s.text.replace(/\r\n/g, "").includes(waitFor), `output ${waitFor}`);
    s.ws.close();
    return s.text.replace(/\r\n/g, "");
  }

  test("GET /kinds includes antigravity right after codex when agy is installed", async () => {
    const list = (await (await aApi("/kinds")).json()) as { id: string; label: string; available: boolean }[];
    expect(list.map((k) => k.id)).toEqual(["claude", "claude-glm", "codex", "antigravity", "shell"]);
    expect(list.find((k) => k.id === "antigravity")).toEqual({ id: "antigravity", label: "Antigravity", available: true });
  });

  test("POST /sessions supports built-in antigravity, auto-detected resume, custom gemini-neon resume, session-conversations.json, markers, conversations, and recent folders", async () => {
    const post = (body: object) => aApi("/sessions", { method: "POST", body: JSON.stringify(body) });

    // Validation for antigravity options & disallowed resume kinds
    expect((await post({ dir: projDir, kind: "shell", prompt: "hi" })).status).toBe(400);
    expect((await post({ dir: projDir, kind: "antigravity", effort: "ultra" })).status).toBe(400);
    expect((await post({ dir: projDir, kind: "antigravity", resume: agyConv2, model: "gemini-4-neon-high" })).status).toBe(400);
    expect((await post({ dir: projDir, kind: "codex-login", resume: agyConv2 })).status).toBe(400);
    expect((await post({ dir: projDir, kind: "shell", resume: agyConv2 })).status).toBe(400);

    // Built-in antigravity with --model, --effort, and --prompt-interactive
    const rPrompt = await post({ dir: projDir, name: "agy-prompt", kind: "antigravity", model: "gemini-4-neon", effort: "high", prompt: "hi" });
    expect(rPrompt.status).toBe(201);
    const { name: promptName } = await rPrompt.json();
    made.push(promptName);
    expect(await attachAndRead(promptName, "fake-agy args:[--model gemini-4-neon --effort high --prompt-interactive=hi]")).toContain(
      "fake-agy args:[--model gemini-4-neon --effort high --prompt-interactive=hi]",
    );

    // Built-in antigravity with --model
    const rNew = await post({ dir: projDir, name: "agy-new", kind: "antigravity", model: "gemini-4-neon-high" });
    expect(rNew.status).toBe(201);
    const { name: newName } = await rNew.json();
    made.push(newName);
    expect(await attachAndRead(newName, "fake-agy args:[--model gemini-4-neon-high]")).toContain("fake-agy args:[--model gemini-4-neon-high]");

    // Marker placed by name:<zmx> on new session before it has a sessionId
    expect((await aApi(`/markers/name:${newName}`, { method: "PUT", body: JSON.stringify({ kind: "color", value: "orange" }) })).status).toBe(204);

    // Auto-detected Antigravity resume without kind (no custom kind yet -> built-in antigravity)
    const rResume = await post({ dir: projDir, name: "agy-res", resume: agyConv2 });
    expect(rResume.status).toBe(201);
    const { name: resName } = await rResume.json();
    made.push(resName);
    expect(await attachAndRead(resName, `fake-agy args:[--resume ${agyConv2}]`)).toContain(`fake-agy args:[--resume ${agyConv2}]`);

    const memo = JSON.parse(readFileSync(join(aTmp, "session-conversations.json"), "utf8"));
    expect(memo[resName]).toBe(agyConv2);

    // Custom gemini-neon in kinds.json matching agyConv1's model
    const fullAgy = join(aBin, "agy");
    writeFileSync(
      join(aTmp, "kinds.json"),
      JSON.stringify({
        kinds: [{ id: "gemini-neon", label: "Gemini Neon", command: [fullAgy, "--model", "gemini-4-neon-high"] }],
      }),
    );
    const rCustom = await post({ dir: projDir, name: "agy-neon", resume: agyConv1 });
    expect(rCustom.status).toBe(201);
    const { name: customName } = await rCustom.json();
    made.push(customName);
    expect(await attachAndRead(customName, `fake-agy args:[--model gemini-4-neon-high --resume ${agyConv1}]`)).toContain(
      `fake-agy args:[--model gemini-4-neon-high --resume ${agyConv1}]`,
    );

    // Marker on agyConv1 attaches to both running session and Earlier conversation
    expect((await aApi(`/markers/${agyConv1}`, { method: "PUT", body: JSON.stringify({ kind: "icon", value: "star" }) })).status).toBe(204);

    const sessions: any[] = await (await aApi("/sessions")).json();
    expect(sessions.find((s) => s.name === newName)).toMatchObject({
      kind: "antigravity",
      harness: "antigravity",
      pill: { harness: "antigravity", text: "AGY" },
      marker: { kind: "color", value: "orange" },
    });
    expect(sessions.find((s) => s.name === resName)).toMatchObject({
      kind: "antigravity",
      sessionId: agyConv2,
      title: "Plain agy task",
      harness: "antigravity",
      state: "working",
      pill: { harness: "antigravity", text: "AGY" },
    });
    expect(sessions.find((s) => s.name === customName)).toMatchObject({
      kind: "gemini-neon",
      sessionId: agyConv1,
      title: "Neon task",
      model: "gemini-4-neon-high",
      harness: "antigravity",
      state: "done",
      pill: { harness: "antigravity", text: "AGY · Neon" },
      marker: { kind: "icon", value: "star" },
    });

    // Unified GET /conversations merges Claude + Antigravity with pills and markers
    const convs: any[] = await (await aApi(`/conversations?dir=${encodeURIComponent(projDir)}`)).json();
    expect(convs.find((c) => c.sessionId === agyConv1)).toMatchObject({
      title: "Neon task",
      harness: "antigravity",
      model: "gemini-4-neon-high",
      pill: { harness: "antigravity", text: "AGY · Neon" },
      marker: { kind: "icon", value: "star" },
    });
    expect(convs.find((c) => c.sessionId === claudeConv)).toMatchObject({
      title: "Claude task",
      harness: "claude",
      model: "claude-opus-5-5",
      pill: { harness: "claude", text: "Claude · Opus" },
    });

    // GET /folders/recent includes Antigravity workspace folder
    const recent: any[] = await (await aApi("/folders/recent")).json();
    expect(recent.map((r) => r.dir)).toContain(projDir);

    // When a fresh hook gives agy-new a sessionId, its name:<zmx> marker promotes to that sessionId
    const promotedId = "dddd4444-4444-4444-4444-444444444444";
    mkdirSync(join(aTmp, "status"), { recursive: true });
    writeFileSync(join(aTmp, "status", `${newName}.json`), JSON.stringify({ state: "working", at: Date.now() + 5000, sessionId: promotedId }));
    const afterHook: any[] = await (await aApi("/sessions")).json();
    expect(afterHook.find((s) => s.name === newName)).toMatchObject({
      sessionId: promotedId,
      state: "working",
      marker: { kind: "color", value: "orange" },
    });
    const markersOnDisk = JSON.parse(readFileSync(join(aTmp, "markers.json"), "utf8"));
    expect(markersOnDisk[`name:${newName}`]).toBeUndefined();
    expect(markersOnDisk[promotedId]).toMatchObject({ kind: "color", value: "orange" });

    // Reusing the same custom session name without `resume` clears its prior session-conversations.json entry
    const rReuse1 = await post({ dir: projDir, name: "reused", resume: agyConv2 });
    expect(rReuse1.status).toBe(201);
    const { name: reusedName } = await rReuse1.json();
    expect(JSON.parse(readFileSync(join(aTmp, "session-conversations.json"), "utf8"))[reusedName]).toBe(agyConv2);
    expect((await aApi(`/sessions/${reusedName}`, { method: "DELETE" })).status).toBe(204);

    const rReuse2 = await post({ dir: projDir, name: "reused", kind: "antigravity" });
    expect(rReuse2.status).toBe(201);
    const { name: reusedName2 } = await rReuse2.json();
    expect(reusedName2).toBe(reusedName);
    made.push(reusedName2);
    const memoAfterReuse = JSON.parse(readFileSync(join(aTmp, "session-conversations.json"), "utf8"));
    expect(memoAfterReuse[reusedName2]).toBeUndefined();
    const sessionsAfterReuse: any[] = await (await aApi("/sessions")).json();
    const freshReused = sessionsAfterReuse.find((s) => s.name === reusedName2);
    expect(freshReused).toMatchObject({ kind: "antigravity", title: reusedName2, state: "unknown" });
    expect(freshReused.sessionId).toBeUndefined();

    // Custom kind with explicit kind: "claude" still rejects effort (only built-in "claude" forwards --effort in launchFor)
    const customClaudeCmd = join(aBin, "custom-claude");
    writeFileSync(customClaudeCmd, "#!/bin/sh\nexec cat\n");
    chmodSync(customClaudeCmd, 0o755);
    writeFileSync(
      join(aTmp, "kinds.json"),
      JSON.stringify({
        kinds: [
          { id: "gemini-neon", label: "Gemini Neon", command: [fullAgy, "--model", "gemini-4-neon-high"] },
          { id: "claude-custom", label: "Custom Claude", command: [customClaudeCmd], kind: "claude" },
        ],
      }),
    );
    expect((await post({ dir: projDir, kind: "claude-custom", effort: "high" })).status).toBe(400);
    expect((await post({ dir: projDir, kind: "claude-custom", model: "opus" })).status).toBe(400);
  }, 30000);

  test("POST /seen clears unread for Antigravity, sets seenAt, and broadcasts sessions on /events immediately", async () => {
    const agySeenId = "eeee5555-5555-4555-8555-555555555555";
    const replyMs = Date.now() + 5000;
    const replyIso = new Date(replyMs).toISOString();

    const db = new Database(join(aAgyDir, "conversation_summaries.db"));
    db.prepare(
      `INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, status, last_modified_time) VALUES (?, ?, ?, ?, ?)`,
    ).run(agySeenId, "Agy seen test", JSON.stringify([`file://${projDir}`]), "CASCADE_RUN_STATUS_IDLE", replyIso);
    db.close();

    const logs = join(aAgyDir, "brain", agySeenId, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    writeFileSync(
      join(logs, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: new Date(replyMs - 1000).toISOString(), content: "hi" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: replyIso, content: "all done" }),
      ].join("\n") + "\n",
    );

    const rStart = await aApi("/sessions", { method: "POST", body: JSON.stringify({ dir: projDir, name: "agy-seen", resume: agySeenId }) });
    expect(rStart.status).toBe(201);
    const { name: agySeenName } = (await rStart.json()) as { name: string };
    made.push(agySeenName);

    const ev = await new Promise<{ ws: WebSocket; messages: any[] }>((res, rej) => {
      const ws = new WebSocket(`ws+unix://${aSock}:/events?token=${aToken}`);
      const s = { ws, messages: [] as any[] };
      ws.onmessage = (e) => {
        if (typeof e.data === "string") s.messages.push(JSON.parse(e.data));
      };
      ws.onopen = () => res(s);
      ws.onerror = () => rej(new Error("antigravity /events failed"));
    });
    try {
      await until(
        () => ev.messages.find((m) => m.type === "sessions" && m.sessions?.find((s: any) => s.name === agySeenName)?.unread === true),
        "antigravity unread session on /events",
      );
      ev.messages.length = 0;

      const seenRes = await aApi("/seen", { method: "POST", body: JSON.stringify({ sessionId: agySeenId }) });
      expect(seenRes.status).toBe(204);

      const broadcast = await until(
        () => ev.messages.find((m) => m.type === "sessions" && m.sessions?.find((s: any) => s.name === agySeenName)?.unread === false),
        "antigravity seen broadcast on /events",
      );
      expect(broadcast.sessions.find((s: any) => s.name === agySeenName)).toMatchObject({
        sessionId: agySeenId,
        unread: false,
        seenAt: replyMs,
      });
    } finally {
      ev.ws.close();
    }
  }, 15000);
});

describe("channels", () => {
  const projectDir = join(homeDir, "channels-proj");
  const otherDir = join(homeDir, "channels-other");
  const fileInProject = join(projectDir, "README.md");
  const codexHome = join(tmp, "codex");
  const agyHome = join(tmp, "antigravity");

  const req = (method: string, path: string, body?: unknown, auth = true) =>
    api(
      path,
      {
        method,
        ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
      },
      auth,
    );

  test("HTTP CRUD, reorder, thread bindings/pins, guardrails, and live /events broadcasts", async () => {
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(fileInProject, "# proj\n");

    // 401 without token
    expect((await req("GET", "/channels", undefined, false)).status).toBe(401);
    expect((await req("POST", "/channels", { dir: projectDir, name: "bugs" }, false)).status).toBe(401);
    expect((await req("PATCH", "/channels/ch_00000000", { dir: projectDir, name: "bugs" }, false)).status).toBe(401);
    expect((await req("PUT", "/channels/order", { dir: projectDir, order: [] }, false)).status).toBe(401);
    expect((await req("DELETE", `/channels/ch_00000000?dir=${encodeURIComponent(projectDir)}`, undefined, false)).status).toBe(401);
    expect((await req("PUT", "/threads/channel", { dir: projectDir, key: "name:s1", channelId: "general" }, false)).status).toBe(401);
    expect((await req("PUT", "/threads/pin", { dir: projectDir, key: "name:s1", pinned: true }, false)).status).toBe(401);

    // 403 outside home
    expect((await req("GET", `/channels?dir=${encodeURIComponent(tmp)}`)).status).toBe(403);
    expect((await req("POST", "/channels", { dir: tmp, name: "bugs" })).status).toBe(403);
    expect((await req("PATCH", "/channels/ch_00000000", { dir: tmp, name: "bugs" })).status).toBe(403);
    expect((await req("PUT", "/channels/order", { dir: tmp, order: [] })).status).toBe(403);
    expect((await req("DELETE", `/channels/ch_00000000?dir=${encodeURIComponent(tmp)}`)).status).toBe(403);
    expect((await req("PUT", "/threads/channel", { dir: tmp, key: "name:s1", channelId: "general" })).status).toBe(403);
    expect((await req("PUT", "/threads/pin", { dir: tmp, key: "name:s1", pinned: true })).status).toBe(403);

    // 400 validation & 404 missing
    expect((await req("POST", "/channels", "not json")).status).toBe(400);
    expect((await req("POST", "/channels", "null")).status).toBe(400);
    expect((await req("POST", "/channels", "[]")).status).toBe(400);
    expect((await req("POST", "/channels", { name: "bugs" })).status).toBe(400);
    expect((await req("POST", "/channels", { dir: fileInProject, name: "bugs" })).status).toBe(400);
    expect((await req("POST", "/channels", { dir: projectDir, name: "general" })).status).toBe(400);
    expect((await req("POST", "/channels", { dir: projectDir, name: "   " })).status).toBe(400);
    expect((await req("POST", "/channels", { dir: projectDir, name: 123 })).status).toBe(400);
    expect((await req("PATCH", "/channels/general", { dir: projectDir, name: "main" })).status).toBe(400);
    expect((await req("PATCH", "/channels/ch_00000000", { dir: projectDir, name: "valid" })).status).toBe(404);
    expect((await req("PUT", "/channels/order", { dir: projectDir, order: [123] })).status).toBe(400);
    expect((await req("DELETE", `/channels/general?dir=${encodeURIComponent(projectDir)}`)).status).toBe(400);
    expect((await req("DELETE", "/channels/ch_00000000")).status).toBe(400);
    expect((await req("DELETE", `/channels/ch_00000000?dir=${encodeURIComponent(projectDir)}`)).status).toBe(404);
    expect((await req("PUT", "/threads/channel", { dir: projectDir, key: "bad-key", channelId: "general" })).status).toBe(400);
    expect((await req("PUT", "/threads/channel", { dir: projectDir, key: "name:s1", channelId: "ch_00000000" })).status).toBe(404);
    expect((await req("PUT", "/threads/pin", { dir: projectDir, key: "name:s1", pinned: "yes" })).status).toBe(400);
    expect((await req("PUT", "/threads/pin", { dir: projectDir, key: "name:s1", pinned: true, channelId: "ch_00000000" })).status).toBe(404);

    // Connect /events and verify initial channels message
    const ev = await socket("/events");
    try {
      const initMsg = await until(() => ev.messages.find((m) => m.type === "channels"), "initial channels event");
      expect(initMsg).toMatchObject({ type: "channels", workspaces: {}, bindings: {} });

      // Create #bugs and observe broadcast
      ev.messages.length = 0;
      const r1 = await req("POST", "/channels", { dir: projectDir, name: "  Bugs!  " });
      expect(r1.status).toBe(201);
      const bugs = (await r1.json()) as { id: string; name: string; createdAt: number };
      expect(bugs.id).toMatch(/^ch_[0-9a-f]{8}$/);
      expect(bugs.name).toBe("bugs");
      const afterCreate = await until(
        () => ev.messages.find((m) => m.type === "channels" && m.workspaces?.[projectDir]?.channels?.some((c: any) => c.id === bugs.id)),
        "channels broadcast after create",
      );
      expect(afterCreate.workspaces[projectDir]?.channels).toEqual([bugs]);

      // Duplicate create -> 409
      expect((await req("POST", "/channels", { dir: projectDir, name: "bugs" })).status).toBe(409);

      // Create second channel #ops
      const r2 = await req("POST", "/channels", { dir: projectDir, name: "ops" });
      expect(r2.status).toBe(201);
      const ops = (await r2.json()) as { id: string; name: string; createdAt: number };

      // Rename #bugs -> #triage keeping immutable id; duplicate rename -> 409
      const renamed = await req("PATCH", `/channels/${bugs.id}`, { dir: projectDir, name: "triage" });
      expect(renamed.status).toBe(200);
      expect(await renamed.json()).toMatchObject({ id: bugs.id, name: "triage" });
      expect((await req("PATCH", `/channels/${bugs.id}`, { dir: projectDir, name: "ops" })).status).toBe(409);

      // Reorder keeps #general first
      const reordered = await req("PUT", "/channels/order", { dir: projectDir, order: [ops.id] });
      expect(reordered.status).toBe(200);
      expect(((await reordered.json()) as { channels: { id: string; name: string }[] }).channels.map((c) => [c.id, c.name])).toEqual([
        ["general", "general"],
        [ops.id, "ops"],
        [bugs.id, "triage"],
      ]);

      // Create a channel in another workspace to test GET /channels?dir= scoping
      const otherCh = (await (await req("POST", "/channels", { dir: otherDir, name: "infra" })).json()) as { id: string };

      // Move and pin a thread in #triage
      const convId = "66660001-6666-4666-8666-666666666666";
      const moved = await req("PUT", "/threads/channel", { dir: projectDir, key: convId, channelId: bugs.id });
      expect(moved.status).toBe(200);
      expect(await moved.json()).toMatchObject({ workspace: projectDir, channelId: bugs.id });

      ev.messages.length = 0;
      const pinned = await req("PUT", "/threads/pin", { dir: projectDir, key: convId, pinned: true });
      expect(pinned.status).toBe(200);
      const pinnedBody = (await pinned.json()) as { workspace: string; channelId: string; pinned?: boolean; pinnedAt?: number };
      expect(pinnedBody).toMatchObject({ workspace: projectDir, channelId: bugs.id, pinned: true });
      expect(typeof pinnedBody.pinnedAt).toBe("number");

      const afterPin = await until(
        () => ev.messages.find((m) => m.type === "channels" && m.bindings?.[convId]?.pinned === true),
        "channels broadcast after pin",
      );
      expect(afterPin.bindings[convId]).toMatchObject({ workspace: projectDir, channelId: bugs.id, pinned: true });

      // GET /channels?dir= filters to requested workspace; GET /channels returns all
      const scoped = (await (await req("GET", `/channels?dir=${encodeURIComponent(projectDir)}`)).json()) as any;
      expect(Object.keys(scoped.workspaces)).toEqual([projectDir]);
      expect(scoped.bindings[convId]).toMatchObject({ channelId: bugs.id, pinned: true });

      const all = (await (await req("GET", "/channels")).json()) as any;
      expect(all.workspaces[otherDir]?.channels.map((c: any) => c.id)).toEqual([otherCh.id]);
      expect(all.workspaces[projectDir]).toBeDefined();

      // Delete #triage -> 204, broadcasts channels, moves binding back to #general preserving pinned + pinnedAt
      ev.messages.length = 0;
      expect((await req("DELETE", `/channels/${bugs.id}?dir=${encodeURIComponent(projectDir)}`)).status).toBe(204);
      const afterDel = await until(
        () => ev.messages.find((m) => m.type === "channels" && m.bindings?.[convId]?.channelId === "general"),
        "channels broadcast after delete",
      );
      expect(afterDel.bindings[convId]).toMatchObject({
        workspace: projectDir,
        channelId: "general",
        pinned: true,
        pinnedAt: pinnedBody.pinnedAt,
      });

      const afterDelGet = (await (await req("GET", `/channels?dir=${encodeURIComponent(projectDir)}`)).json()) as any;
      expect(afterDelGet.bindings[convId]).toMatchObject({ channelId: "general", pinned: true, pinnedAt: pinnedBody.pinnedAt });
    } finally {
      ev.ws.close();
    }
  });

  test("POST /sessions channelId validation/binding, multi-harness GET /conversations/:id/messages, and Codex resume", async () => {
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });

    const rChan = await req("POST", "/channels", { dir: projectDir, name: "backend" });
    expect(rChan.status).toBe(201);
    const backend = (await rChan.json()) as { id: string };
    const rOtherChan = await req("POST", "/channels", { dir: otherDir, name: "other-only" });
    expect(rOtherChan.status).toBe(201);
    const otherChan = (await rOtherChan.json()) as { id: string };

    // Invalid / unknown / cross-workspace channelId fails fast with 400 without spawning a zmx session
    const beforeCount = zmxNames().length;
    for (const badChan of ["ch_deadbeef", "", 123, otherChan.id]) {
      const res = await req("POST", "/sessions", { dir: projectDir, kind: "shell", channelId: badChan });
      expect(res.status).toBe(400);
    }
    expect(zmxNames().length).toBe(beforeCount);

    // Valid channelId binds name:<started> immediately and broadcasts on /events
    const ev = await socket("/events");
    try {
      await until(() => ev.messages.find((m) => m.type === "channels"), "initial channels event");
      ev.messages.length = 0;
      const startedRes = await req("POST", "/sessions", { dir: projectDir, name: "ch-live", kind: "shell", channelId: backend.id });
      expect(startedRes.status).toBe(201);
      const { name: startedName } = (await startedRes.json()) as { name: string };
      made.push(startedName);

      const chEvent = await until(
        () => ev.messages.find((m) => m.type === "channels" && m.bindings?.[`name:${startedName}`]?.channelId === backend.id),
        "channels broadcast on POST /sessions",
      );
      expect(chEvent.bindings[`name:${startedName}`]).toMatchObject({ workspace: projectDir, channelId: backend.id });

      const sessions = (await (await api("/sessions")).json()) as any[];
      expect(sessions.find((s) => s.name === startedName)).toMatchObject({ channelId: backend.id });

      // Pinning and deleting the live session's channel broadcasts updated sessions as well
      ev.messages.length = 0;
      expect((await req("PUT", "/threads/pin", { dir: projectDir, key: `name:${startedName}`, pinned: true })).status).toBe(200);
      await until(
        () => ev.messages.find((m) => m.type === "sessions" && m.sessions?.find((s: any) => s.name === startedName)?.pinned === true),
        "sessions broadcast after pin",
      );

      ev.messages.length = 0;
      expect((await req("DELETE", `/channels/${backend.id}?dir=${encodeURIComponent(projectDir)}`)).status).toBe(204);
      await until(
        () =>
          ev.messages.find(
            (m) =>
              m.type === "sessions" &&
              m.sessions?.find((s: any) => s.name === startedName)?.channelId === "general" &&
              m.sessions?.find((s: any) => s.name === startedName)?.pinned === true,
          ),
        "sessions broadcast after channel delete",
      );
    } finally {
      ev.ws.close();
    }

    // Multi-harness GET /conversations/:id/messages (Codex + Antigravity) without spawning sessions
    const codexId = "77770001-7777-4777-8777-777777777777";
    const codexRolloutDir = join(codexHome, "sessions", "2026", "12", "13");
    mkdirSync(codexRolloutDir, { recursive: true });
    const codexRollout = join(codexRolloutDir, `rollout-2026-12-13-${codexId}.jsonl`);
    writeFileSync(
      codexRollout,
      [
        JSON.stringify({ timestamp: "2026-12-13T02:00:00.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "cu1", content: [{ type: "input_text", text: "Check Codex past thread" }] } } }),
        JSON.stringify({ timestamp: "2026-12-13T02:00:05.000Z", type: "response_item", payload: { type: "message", id: "ca1", role: "assistant", content: [{ type: "output_text", text: "Codex past reply" }] } }),
      ].join("\n") + "\n",
    );
    mkdirSync(codexHome, { recursive: true });
    const cxDb = new Database(join(codexHome, "state_5.sqlite"));
    cxDb.run("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, model TEXT, rollout_path TEXT, updated_at_ms INTEGER)");
    cxDb.run("INSERT OR REPLACE INTO threads VALUES (?, ?, ?, ?, ?, ?)", [codexId, projectDir, "Codex past", "gpt-6.2-astra", codexRollout, 1765591205000]);
    cxDb.close();

    const agyId = "88880001-8888-4888-8888-888888888888";
    const agyLogs = join(agyHome, "brain", agyId, ".system_generated", "logs");
    mkdirSync(agyLogs, { recursive: true });
    writeFileSync(
      join(agyLogs, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: "2026-12-13T02:01:00Z", content: "<USER_REQUEST>\nCheck Agy past thread\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-12-13T02:01:05Z", content: "Agy past reply" }),
      ].join("\n") + "\n",
    );

    const beforePastCount = zmxNames().length;
    const cxPast = await api(`/conversations/${codexId}/messages?dir=${encodeURIComponent(projectDir)}`);
    expect(cxPast.status).toBe(200);
    expect(((await cxPast.json()) as any[]).map((m) => [m.role, m.text])).toEqual([
      ["user", "Check Codex past thread"],
      ["assistant", "Codex past reply"],
    ]);

    const agyPast = await api(`/conversations/${agyId}/messages?dir=${encodeURIComponent(projectDir)}`);
    expect(agyPast.status).toBe(200);
    expect(((await agyPast.json()) as any[]).map((m) => [m.role, m.text])).toEqual([
      ["user", "Check Agy past thread"],
      ["assistant", "Agy past reply"],
    ]);
    expect(zmxNames().length).toBe(beforePastCount);

    // POST /sessions supports auto-detected Codex resume (kind omitted) and explicit kind: "codex"
    const resAuto = await req("POST", "/sessions", { dir: projectDir, name: "cx-auto", resume: codexId });
    expect(resAuto.status).toBe(201);
    const { name: cxAutoName } = (await resAuto.json()) as { name: string };
    made.push(cxAutoName);
    const cxAttach = await socket(`/sessions/${cxAutoName}/attach`);
    await until(() => flat(cxAttach.text).includes(`resume ${codexId}`), "codex resume args");
    cxAttach.ws.close();
    const afterResumeSessions = (await (await api("/sessions")).json()) as any[];
    expect(afterResumeSessions.find((s) => s.name === cxAutoName)).toMatchObject({ kind: "codex" });

    const codexId2 = "99990001-9999-4999-8999-999999999999";
    const resExplicit = await req("POST", "/sessions", { dir: projectDir, name: "cx-explicit", kind: "codex", resume: codexId2 });
    expect(resExplicit.status).toBe(201);
    const { name: cxExplicitName } = (await resExplicit.json()) as { name: string };
    made.push(cxExplicitName);
    const cxAttach2 = await socket(`/sessions/${cxExplicitName}/attach`);
    await until(() => flat(cxAttach2.text).includes(`resume ${codexId2}`), "explicit codex resume args");
    cxAttach2.ws.close();
  }, 30000);

  test("POST /seen clears unread for Codex, sets seenAt, and broadcasts sessions on /events", async () => {
    mkdirSync(projectDir, { recursive: true });
    const cxSeenId = "abab0001-abab-4bab-8bab-abababababab";
    const replyMs = Date.now() + 5000;
    const replyIso = new Date(replyMs).toISOString();

    const cxRolloutDir = join(codexHome, "sessions", "2026", "12", "14");
    mkdirSync(cxRolloutDir, { recursive: true });
    const cxRollout = join(cxRolloutDir, `rollout-2026-12-14-${cxSeenId}.jsonl`);
    writeFileSync(
      cxRollout,
      [
        JSON.stringify({
          timestamp: new Date(replyMs - 1000).toISOString(),
          type: "event_msg",
          payload: { type: "item_completed", item: { type: "UserMessage", id: "cxu1", content: [{ type: "input_text", text: "hi" }] } },
        }),
        JSON.stringify({
          timestamp: replyIso,
          type: "response_item",
          payload: { type: "message", id: "cxa1", role: "assistant", content: [{ type: "output_text", text: "codex seen reply" }] },
        }),
      ].join("\n") + "\n",
    );
    mkdirSync(codexHome, { recursive: true });
    const cxDb = new Database(join(codexHome, "state_5.sqlite"));
    cxDb.run("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, model TEXT, rollout_path TEXT, updated_at_ms INTEGER)");
    cxDb.run("INSERT OR REPLACE INTO threads VALUES (?, ?, ?, ?, ?, ?)", [cxSeenId, projectDir, "Codex seen test", "gpt-6.2-astra", cxRollout, replyMs]);
    cxDb.close();

    const rStart = await req("POST", "/sessions", { dir: projectDir, name: "cx-seen", kind: "codex", resume: cxSeenId });
    expect(rStart.status).toBe(201);
    const { name: cxSeenName } = (await rStart.json()) as { name: string };
    made.push(cxSeenName);

    const ev = await socket("/events");
    try {
      await until(
        () => ev.messages.find((m) => m.type === "sessions" && m.sessions?.find((s: any) => s.name === cxSeenName)?.unread === true),
        "codex unread session on /events",
      );
      ev.messages.length = 0;

      const seenRes = await api("/seen", { method: "POST", body: JSON.stringify({ sessionId: cxSeenId }) });
      expect(seenRes.status).toBe(204);

      const broadcast = await until(
        () => ev.messages.find((m) => m.type === "sessions" && m.sessions?.find((s: any) => s.name === cxSeenName)?.unread === false),
        "codex seen broadcast on /events",
      );
      expect(broadcast.sessions.find((s: any) => s.name === cxSeenName)).toMatchObject({
        sessionId: cxSeenId,
        unread: false,
        seenAt: replyMs,
      });
    } finally {
      ev.ws.close();
      const cleanupDb = new Database(join(codexHome, "state_5.sqlite"));
      cleanupDb.run("DELETE FROM threads WHERE id = ?", [cxSeenId]);
      cleanupDb.close();
      rmSync(cxRollout, { force: true });
    }
  }, 15000);

  test("coordinator HTTP API (messages, wake, model), /events broadcasts, DELETE cleanup, and CLI --dir/--channel flags", async () => {
    const coordProj = join(homeDir, "coord-proj");
    const coordOther = join(homeDir, "coord-other");
    mkdirSync(coordProj, { recursive: true });
    mkdirSync(coordOther, { recursive: true });

    const rCh = await req("POST", "/channels", { dir: coordProj, name: "ops" });
    expect(rCh.status).toBe(201);
    const ops = (await rCh.json()) as { id: string; name: string };
    const rOtherCh = await req("POST", "/channels", { dir: coordOther, name: "side" });
    expect(rOtherCh.status).toBe(201);
    const side = (await rOtherCh.json()) as { id: string; name: string };

    const opsCoordName = coordinatorName(coordProj, ops.id);
    const genCoordName = coordinatorName(coordProj, "general");
    const opsCoordDir = coordinatorDir(coordProj, ops.id, tmp);

    // 401 without token
    expect((await req("GET", `/channels/${ops.id}/coordinator/messages?dir=${encodeURIComponent(coordProj)}`, undefined, false)).status).toBe(401);
    expect((await req("POST", `/channels/${ops.id}/coordinator/wake`, { dir: coordProj }, false)).status).toBe(401);
    expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "opus" }, false)).status).toBe(401);

    // 403 outside home
    expect((await req("GET", `/channels/${ops.id}/coordinator/messages?dir=${encodeURIComponent(tmp)}`)).status).toBe(403);
    expect((await req("POST", `/channels/${ops.id}/coordinator/wake`, { dir: tmp })).status).toBe(403);
    expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: tmp, model: "opus" })).status).toBe(403);

    // 400 validation & 404 unknown channel
    expect((await req("GET", `/channels/${ops.id}/coordinator/messages`)).status).toBe(400);
    expect((await req("POST", `/channels/${ops.id}/coordinator/wake`, {})).status).toBe(400);
    expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, {})).status).toBe(400);
    expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "--bad" })).status).toBe(400);
    expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "bad model!" })).status).toBe(400);
    expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: 123 })).status).toBe(400);
    expect((await req("GET", `/channels/ch_00000000/coordinator/messages?dir=${encodeURIComponent(coordProj)}`)).status).toBe(404);
    expect((await req("POST", "/channels/ch_00000000/coordinator/wake", { dir: coordProj })).status).toBe(404);
    expect((await req("PUT", "/channels/ch_00000000/coordinator/model", { dir: coordProj, model: "opus" })).status).toBe(404);

    // Asleep coordinator with no transcript returns { name, running: false, messages: [] } without spawning
    const beforeCount = zmxNames().length;
    const asleepRes = await req("GET", `/channels/general/coordinator/messages?dir=${encodeURIComponent(coordProj)}`);
    expect(asleepRes.status).toBe(200);
    expect(await asleepRes.json()).toEqual({ name: genCoordName, running: false, messages: [] });
    expect(zmxNames().length).toBe(beforeCount);

    // With a transcript on disk, GET /messages reads it while asleep
    const claudeDir = join(tmp, "claude");
    const coordProjClaudeDir = join(claudeDir, "projects", projectFolderName(realDir(opsCoordDir)));
    mkdirSync(coordProjClaudeDir, { recursive: true });
    writeFileSync(
      join(coordProjClaudeDir, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl"),
      [
        JSON.stringify({ type: "user", uuid: "cu1", timestamp: "2026-12-13T10:00:00.000Z", message: { role: "user", content: "status?" } }),
        JSON.stringify({ type: "assistant", uuid: "ca1", timestamp: "2026-12-13T10:00:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "All quiet." }] } }),
      ].join("\n") + "\n",
    );

    const ev = await socket("/events");
    try {
      const initEv = await until(() => ev.messages.find((m) => m.type === "channels"), "initial channels event with coordinators");
      expect(initEv).toHaveProperty("coordinators");

      // PUT /model persists model, broadcasts channels with coordinators, and clears on "" / null
      ev.messages.length = 0;
      const setModelRes = await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "opus" });
      expect(setModelRes.status).toBe(200);
      expect(await setModelRes.json()).toEqual({ model: "opus" });
      const evModel = await until(
        () => ev.messages.find((m) => m.type === "channels" && m.coordinators?.[opsCoordName]?.model === "opus"),
        "channels broadcast with coordinator model",
      );
      expect(evModel.coordinators[opsCoordName]).toMatchObject({ workspace: coordProj, channelId: ops.id, model: "opus" });

      const readWithModel = await req("GET", `/channels/${ops.id}/coordinator/messages?dir=${encodeURIComponent(coordProj)}`);
      expect(readWithModel.status).toBe(200);
      const readBody = (await readWithModel.json()) as { name: string; running: boolean; model?: string; messages: any[] };
      expect(readBody.name).toBe(opsCoordName);
      expect(readBody.running).toBe(false);
      expect(readBody.model).toBe("opus");
      expect(readBody.messages.map((m) => [m.role, m.text])).toEqual([
        ["user", "status?"],
        ["assistant", "All quiet."],
      ]);

      // Clear with "" then set again and clear with null
      const clearEmpty = await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "" });
      expect(clearEmpty.status).toBe(200);
      expect(await clearEmpty.json()).toEqual({});
      await until(
        () => ev.messages.find((m) => m.type === "channels" && m.coordinators?.[opsCoordName] && m.coordinators[opsCoordName].model === undefined),
        "channels broadcast after clearing model",
      );

      expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "sonnet" })).status).toBe(200);
      expect(await (await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: null })).json()).toEqual({});
      expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "opus" })).status).toBe(200);

      // POST /wake starts coordinator, refreshes snapshot, broadcasts channels + sessions, second wake returns woke: false
      ev.messages.length = 0;
      const wakeRes = await req("POST", `/channels/${ops.id}/coordinator/wake`, { dir: coordProj });
      expect(wakeRes.status).toBe(200);
      expect(await wakeRes.json()).toEqual({ name: opsCoordName, woke: true, model: "opus" });
      made.push(opsCoordName);

      await until(
        () => ev.messages.find((m) => m.type === "sessions" && m.sessions?.some((s: any) => s.name === opsCoordName)),
        "sessions broadcast after coordinator wake",
      );
      expect(existsSync(join(tmp, "channel-snapshots.json"))).toBe(true);

      const secondWake = await req("POST", `/channels/${ops.id}/coordinator/wake`, { dir: coordProj });
      expect(secondWake.status).toBe(200);
      expect(await secondWake.json()).toEqual({ name: opsCoordName, woke: false, model: "opus" });

      const awakeMsgs = await (await req("GET", `/channels/${ops.id}/coordinator/messages?dir=${encodeURIComponent(coordProj)}`)).json();
      expect(awakeMsgs.running).toBe(true);

      // Model change stops an idle (state === "done") coordinator and publishes sessions update
      mkdirSync(join(tmp, "status"), { recursive: true });
      const statusFile = join(tmp, "status", `${opsCoordName}.json`);
      writeFileSync(statusFile, JSON.stringify({ state: "done", at: Date.now() }));
      await until(async () => {
        const list = (await (await api("/sessions")).json()) as any[];
        return list.find((s) => s.name === opsCoordName)?.state === "done";
      }, "coordinator state=done");

      ev.messages.length = 0;
      expect((await req("PUT", `/channels/${ops.id}/coordinator/model`, { dir: coordProj, model: "haiku" })).status).toBe(200);
      await until(
        () => ev.messages.find((m) => m.type === "sessions" && !m.sessions?.some((s: any) => s.name === opsCoordName)),
        "sessions broadcast after idle coordinator stopped for model change",
      );
      rmSync(statusFile, { force: true });

      // Wake again before testing CLI + DELETE cleanup
      const wakeAgain = await req("POST", `/channels/${ops.id}/coordinator/wake`, { dir: coordProj });
      expect(wakeAgain.status).toBe(200);
      expect(await wakeAgain.json()).toEqual({ name: opsCoordName, woke: true, model: "haiku" });

      // CLI: blimpd start <dir> --channel <id> ... places session in that channel
      const startedOps = await cli(["start", coordProj, "--channel", ops.id, "ops-task"]);
      expect(startedOps.code).toBe(0);
      const opsThreadName = startedOps.out.match(/^started (\S+) in /)![1];
      made.push(opsThreadName);

      const startedOther = await cli(["start", coordOther, "--channel", side.id, "other-task"]);
      expect(startedOther.code).toBe(0);
      const otherThreadName = startedOther.out.match(/^started (\S+) in /)![1];
      made.push(otherThreadName);

      expect((await cli(["start", coordProj, "--channel", "ch_00000000", "nope"])).code).toBe(1);
      expect((await cli(["start", coordProj, "--channel"])).code).toBe(1);

      // CLI: blimpd overview --dir --channel filters cleanly and never lists coordinator sessions
      const ovScoped = await cli(["overview", "--dir", coordProj, "--channel", ops.id]);
      expect(ovScoped.code).toBe(0);
      expect(ovScoped.out).toContain(opsThreadName);
      expect(ovScoped.out).not.toContain(otherThreadName);
      expect(ovScoped.out).not.toContain(opsCoordName);

      // DELETE /channels/:id kills running coordinator and deletes coordinators[coordName]
      ev.messages.length = 0;
      expect((await req("DELETE", `/channels/${ops.id}?dir=${encodeURIComponent(coordProj)}`)).status).toBe(204);
      expect(zmxNames()).not.toContain(opsCoordName);
      const afterDeleteAll = (await (await req("GET", "/channels")).json()) as any;
      expect(afterDeleteAll.coordinators?.[opsCoordName]).toBeUndefined();
      await until(
        () => ev.messages.find((m) => m.type === "channels" && !m.coordinators?.[opsCoordName]),
        "channels broadcast after coordinator channel delete",
      );
      await until(
        () => ev.messages.find((m) => m.type === "sessions" && !m.sessions?.some((s: any) => s.name === opsCoordName)),
        "sessions broadcast after coordinator channel delete",
      );
    } finally {
      ev.ws.close();
      zmx("kill", opsCoordName, "--force");
    }
  }, 30000);
});

describe("schedules", () => {
  const schedProj = join(homeDir, "sched-proj");
  const schedOther = join(homeDir, "sched-other");
  const schedFile = join(schedProj, "note.txt");

  const req = (method: string, path: string, body?: unknown, auth = true) =>
    api(
      path,
      {
        method,
        ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
      },
      auth,
    );

  test("HTTP CRUD, harness validation, /schedules/:id/run + 409, /bot-posts, /events broadcasts, DELETE /channels cleanup, and CLI", async () => {
    mkdirSync(schedProj, { recursive: true });
    mkdirSync(schedOther, { recursive: true });
    writeFileSync(schedFile, "hello\n");

    const bugsRes = await req("POST", "/channels", { dir: schedProj, name: "bugs" });
    expect(bugsRes.status).toBe(201);
    const bugs = (await bugsRes.json()) as { id: string; name: string };
    const otherChRes = await req("POST", "/channels", { dir: schedOther, name: "side" });
    expect(otherChRes.status).toBe(201);
    const side = (await otherChRes.json()) as { id: string; name: string };

    // 401 without token
    expect((await req("GET", "/schedules", undefined, false)).status).toBe(401);
    expect((await req("POST", "/schedules", { dir: schedProj, name: "a", schedule: { kind: "every", minutes: 5 }, action: { kind: "shell", command: "echo hi" } }, false)).status).toBe(401);
    expect((await req("PATCH", "/schedules/job_00000000", { enabled: false }, false)).status).toBe(401);
    expect((await req("DELETE", "/schedules/job_00000000", undefined, false)).status).toBe(401);
    expect((await req("POST", "/schedules/job_00000000/run", undefined, false)).status).toBe(401);
    expect((await req("GET", "/bot-posts", undefined, false)).status).toBe(401);
    expect((await req("POST", "/bot-posts/seen", { dir: schedProj }, false)).status).toBe(401);
    expect((await req("DELETE", "/bot-posts/post_00000000", undefined, false)).status).toBe(401);

    // 403 outside home
    expect((await req("GET", `/schedules?dir=${encodeURIComponent(tmp)}`)).status).toBe(403);
    expect((await req("POST", "/schedules", { dir: tmp, name: "a", schedule: { kind: "every", minutes: 5 }, action: { kind: "shell", command: "echo hi" } })).status).toBe(403);
    expect((await req("GET", `/bot-posts?dir=${encodeURIComponent(tmp)}`)).status).toBe(403);
    expect((await req("POST", "/bot-posts/seen", { dir: tmp })).status).toBe(403);

    // 400/404 validation
    expect((await req("POST", "/schedules", { dir: schedFile, name: "a", schedule: { kind: "every", minutes: 5 }, action: { kind: "shell", command: "echo hi" } })).status).toBe(400);
    expect((await req("POST", "/schedules", { dir: schedProj, channelId: "ch_00000000", name: "a", schedule: { kind: "every", minutes: 5 }, action: { kind: "shell", command: "echo hi" } })).status).toBe(400);
    expect((await req("POST", "/schedules", { dir: schedProj, channelId: side.id, name: "a", schedule: { kind: "every", minutes: 5 }, action: { kind: "shell", command: "echo hi" } })).status).toBe(400);

    for (const badKind of ["shell", "run", "codex-login", "unknown-kind"]) {
      const r = await req("POST", "/schedules", {
        dir: schedProj,
        name: "Bad prompt",
        schedule: { kind: "every", minutes: 5 },
        action: { kind: "prompt", prompt: "check", harnessKind: badKind, mode: "fresh", permission: "readonly" },
      });
      expect(r.status).toBe(400);
    }

    expect((await req("PATCH", "/schedules/job_00000000", { enabled: false })).status).toBe(404);
    expect((await req("DELETE", "/schedules/job_00000000")).status).toBe(404);
    expect((await req("POST", "/schedules/job_00000000/run")).status).toBe(404);
    expect((await req("DELETE", "/bot-posts/post_00000000")).status).toBe(404);

    for (const badLimit of ["0", "501", "1.5", "abc"]) {
      expect((await req("GET", `/bot-posts?limit=${badLimit}`)).status).toBe(400);
    }
    expect((await req("GET", "/schedules?channelId=bad")).status).toBe(400);
    expect((await req("GET", "/bot-posts?channelId=bad")).status).toBe(400);
    for (const badSeen of [{}, { channelId: "general" }, { dir: schedProj, channelId: "bad" }, { ids: [] }, { ids: [""] }, { ids: [123] }]) {
      expect((await req("POST", "/bot-posts/seen", badSeen)).status).toBe(400);
    }

    // Built-in non-shell kinds and Claude/Antigravity custom kinds in kinds.json are accepted on POST/PATCH /schedules;
    // unsupported custom kinds (e.g. plain aider script) are rejected with 400
    const kindsPath = join(tmp, "kinds.json");
    writeFileSync(
      kindsPath,
      JSON.stringify({
        kinds: [
          { id: "custom-claude", label: "Custom Claude", command: ["claude-alt"], kind: "claude" },
          { id: "custom-agy", label: "Custom AGY", command: ["agy"] },
          { id: "aider", label: "Aider", command: ["aider"] },
        ],
      }),
    );
    const createdPromptIds: string[] = [];
    try {
      for (const harnessKind of ["claude", "claude-glm", "codex", "antigravity", "custom-claude", "custom-agy"]) {
        const pr = await req("POST", "/schedules", {
          dir: schedProj,
          name: `Prompt ${harnessKind}`,
          enabled: false,
          schedule: { kind: "every", minutes: 60 },
          action: { kind: "prompt", prompt: "Inspect status", harnessKind, mode: "fresh", permission: "readonly" },
        });
        expect(pr.status).toBe(201);
        createdPromptIds.push(((await pr.json()) as { id: string }).id);
      }
      // Unsupported custom kind is rejected on POST and PATCH with 400
      expect(
        (
          await req("POST", "/schedules", {
            dir: schedProj,
            name: "Unsupported custom prompt",
            schedule: { kind: "every", minutes: 60 },
            action: { kind: "prompt", prompt: "Inspect status", harnessKind: "aider", mode: "fresh", permission: "readonly" },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await req("PATCH", `/schedules/${createdPromptIds[0]}`, {
            action: { kind: "prompt", prompt: "Inspect", harnessKind: "aider", mode: "fresh", permission: "readonly" },
          })
        ).status,
      ).toBe(400);
      // PATCH rejects invalid harnessKind and unknown/cross-workspace channelId
      expect(
        (
          await req("PATCH", `/schedules/${createdPromptIds[0]}`, {
            action: { kind: "prompt", prompt: "Inspect", harnessKind: "shell", mode: "fresh", permission: "readonly" },
          })
        ).status,
      ).toBe(400);
      expect((await req("PATCH", `/schedules/${createdPromptIds[0]}`, { channelId: side.id })).status).toBe(400);
      for (const id of createdPromptIds) {
        expect((await req("DELETE", `/schedules/${id}`)).status).toBe(204);
      }
    } finally {
      rmSync(kindsPath, { force: true });
    }

    // Connect /events and observe initial schedules + bot-posts messages
    const ev = await socket("/events");
    try {
      const initScheds = await until(() => ev.messages.find((m) => m.type === "schedules"), "initial schedules event");
      expect(initScheds).toMatchObject({ type: "schedules", schedules: expect.any(Array), runningIds: expect.any(Array) });
      const initPosts = await until(() => ev.messages.find((m) => m.type === "bot-posts"), "initial bot-posts event");
      expect(initPosts).toMatchObject({ type: "bot-posts", posts: expect.any(Array) });

      // Create shell job in #bugs and verify broadcast
      ev.messages.length = 0;
      const createRes = await req("POST", "/schedules", {
        dir: schedProj,
        channelId: bugs.id,
        name: "Echo check",
        schedule: { kind: "every", minutes: 10 },
        action: { kind: "shell", command: "sleep 0.25 && echo shell-green-ok" },
      });
      expect(createRes.status).toBe(201);
      const job = (await createRes.json()) as { id: string; channelId: string; name: string };
      expect(job.channelId).toBe(bugs.id);

      await until(
        () => ev.messages.find((m) => m.type === "schedules" && m.schedules?.some((j: any) => j.id === job.id)),
        "schedules broadcast after create",
      );

      // PATCH updates name and broadcasts
      ev.messages.length = 0;
      const patchRes = await req("PATCH", `/schedules/${job.id}`, { name: "Echo check v2" });
      expect(patchRes.status).toBe(200);
      expect(((await patchRes.json()) as { name: string }).name).toBe("Echo check v2");
      await until(
        () => ev.messages.find((m) => m.type === "schedules" && m.schedules?.find((j: any) => j.id === job.id)?.name === "Echo check v2"),
        "schedules broadcast after patch",
      );

      // POST /schedules/:id/run returns 202 immediately, returns 409 while running, and broadcasts running -> ok
      ev.messages.length = 0;
      const runRes = await req("POST", `/schedules/${job.id}/run`);
      expect(runRes.status).toBe(202);
      const runBody = (await runRes.json()) as { post: { id: string; status: string } };
      expect(runBody.post.status).toBe("running");

      expect((await req("POST", `/schedules/${job.id}/run`)).status).toBe(409);

      const runningScoped = (await (await req("GET", `/schedules?dir=${encodeURIComponent(schedProj)}&channelId=${bugs.id}`)).json()) as { schedules: any[]; runningIds: string[] };
      expect(runningScoped.schedules.map((j) => j.id)).toEqual([job.id]);
      expect(runningScoped.runningIds).toEqual([job.id]);
      const otherScoped = (await (await req("GET", `/schedules?dir=${encodeURIComponent(schedOther)}`)).json()) as { schedules: any[]; runningIds: string[] };
      expect(otherScoped.runningIds).toEqual([]);

      await until(
        () => ev.messages.find((m) => m.type === "schedules" && m.runningIds?.includes(job.id)),
        "schedules broadcast with runningIds",
      );
      const okPostsEv = await until(
        () =>
          ev.messages.find(
            (m) => m.type === "bot-posts" && m.posts?.find((p: any) => p.id === runBody.post.id)?.status === "ok",
          ),
        "bot-posts broadcast after green shell job finishes",
        10000,
      );
      const okPost = okPostsEv.posts.find((p: any) => p.id === runBody.post.id);
      expect(okPost.output).toContain("shell-green-ok");
      expect(okPost.unread).toBeUndefined(); // quiet when green

      await until(
        () =>
          ev.messages.find(
            (m) =>
              m.type === "schedules" &&
              !m.runningIds?.includes(job.id) &&
              m.schedules?.find((j: any) => j.id === job.id)?.lastStatus === "ok",
          ),
        "schedules broadcast after job finishes",
      );

      // Failing shell job creates unread error bot post
      const failJobRes = await req("POST", "/schedules", {
        dir: schedProj,
        channelId: bugs.id,
        name: "Failing check",
        enabled: false,
        schedule: { kind: "every", minutes: 30 },
        action: { kind: "shell", command: "echo shell-boom && exit 2" },
      });
      expect(failJobRes.status).toBe(201);
      const failJob = (await failJobRes.json()) as { id: string };

      ev.messages.length = 0;
      const failRunRes = await req("POST", `/schedules/${failJob.id}/run`);
      expect(failRunRes.status).toBe(202);
      const failPostId = ((await failRunRes.json()) as { post: { id: string } }).post.id;

      const errPostsEv = await until(
        () =>
          ev.messages.find(
            (m) => m.type === "bot-posts" && m.posts?.find((p: any) => p.id === failPostId)?.status === "error",
          ),
        "bot-posts broadcast after failing shell job",
        10000,
      );
      const errPost = errPostsEv.posts.find((p: any) => p.id === failPostId);
      expect(errPost.exitCode).toBe(2);
      expect(errPost.unread).toBe(true);

      // GET /bot-posts scoping and limit
      const scopedPosts = (await (
        await req("GET", `/bot-posts?dir=${encodeURIComponent(schedProj)}&channelId=${bugs.id}&limit=1`)
      ).json()) as { posts: any[] };
      expect(scopedPosts.posts).toHaveLength(1);
      expect(scopedPosts.posts[0].id).toBe(failPostId);

      // POST /bot-posts/seen marks unread post seen and broadcasts bot-posts
      ev.messages.length = 0;
      const seenRes = await req("POST", "/bot-posts/seen", { dir: schedProj, channelId: bugs.id });
      expect(seenRes.status).toBe(200);
      expect(await seenRes.json()).toEqual({ count: 1 });
      await until(
        () =>
          ev.messages.find(
            (m) => m.type === "bot-posts" && m.posts?.find((p: any) => p.id === failPostId)?.unread === undefined,
          ),
        "bot-posts broadcast after seen",
      );
      expect(await (await req("POST", "/bot-posts/seen", { ids: [failPostId] })).json()).toEqual({ count: 0 });

      // DELETE /channels/:id deletes schedules in that channel and moves bot posts to #general
      ev.messages.length = 0;
      expect((await req("DELETE", `/channels/${bugs.id}?dir=${encodeURIComponent(schedProj)}`)).status).toBe(204);
      await until(
        () =>
          ev.messages.find(
            (m) =>
              m.type === "schedules" &&
              !m.schedules?.some((j: any) => j.id === job.id || j.id === failJob.id),
          ),
        "schedules broadcast after channel delete",
      );
      await until(
        () =>
          ev.messages.find(
            (m) =>
              m.type === "bot-posts" &&
              m.posts?.find((p: any) => p.id === runBody.post.id)?.channelId === "general" &&
              m.posts?.find((p: any) => p.id === failPostId)?.channelId === "general",
          ),
        "bot-posts moved to general after channel delete",
      );

      const remainingScheds = (await (await req("GET", `/schedules?dir=${encodeURIComponent(schedProj)}`)).json()) as { schedules: any[] };
      expect(remainingScheds.schedules.some((j) => j.id === job.id || j.id === failJob.id)).toBe(false);

      // DELETE /bot-posts/:id deletes post and broadcasts
      ev.messages.length = 0;
      expect((await req("DELETE", `/bot-posts/${failPostId}`)).status).toBe(204);
      await until(
        () => ev.messages.find((m) => m.type === "bot-posts" && !m.posts?.some((p: any) => p.id === failPostId)),
        "bot-posts broadcast after delete",
      );
      expect((await req("DELETE", `/bot-posts/${runBody.post.id}`)).status).toBe(204);

      // CLI integration: blimpd schedule add/list/pause/resume/run/delete with channel slug
      const opsRes = await req("POST", "/channels", { dir: schedProj, name: "ops" });
      expect(opsRes.status).toBe(201);
      const ops = (await opsRes.json()) as { id: string };

      const cliAdd = await cli([
        "schedule",
        "add",
        "--dir",
        schedProj,
        "--channel",
        "ops",
        "--name",
        "CLI job",
        "--every",
        "20",
        "--command",
        "echo cli-ok",
      ]);
      expect(cliAdd.code).toBe(0);
      const cliJobId = cliAdd.out.match(/(job_[0-9a-f]{8})/)![1];

      const cliList = await cli(["schedule", "list", "--dir", schedProj, "--channel", "ops"]);
      expect(cliList.code).toBe(0);
      expect(cliList.out).toContain(cliJobId);
      expect(cliList.out).toContain("#ops");

      expect((await cli(["schedule", "pause", cliJobId])).code).toBe(0);
      await until(
        () => ev.messages.find((m) => m.type === "schedules" && m.schedules?.find((j: any) => j.id === cliJobId)?.enabled === false),
        "schedules broadcast after cli pause",
      );
      expect((await cli(["schedule", "resume", cliJobId])).code).toBe(0);
      await until(
        () => ev.messages.find((m) => m.type === "schedules" && m.schedules?.find((j: any) => j.id === cliJobId)?.enabled === true),
        "schedules broadcast after cli resume",
      );
      expect((await cli(["schedule", "run", cliJobId])).code).toBe(0);
      await until(
        () => ev.messages.find((m) => m.type === "bot-posts" && m.posts?.some((p: any) => p.jobId === cliJobId && p.status === "ok")),
        "cli job completion",
        10000,
      );
      ev.messages.length = 0;
      expect((await cli(["schedule", "delete", cliJobId])).code).toBe(0);
      await until(
        () => ev.messages.find((m) => m.type === "schedules" && !m.schedules?.some((j: any) => j.id === cliJobId)),
        "schedules broadcast after cli delete",
      );
      expect((await req("DELETE", `/channels/${ops.id}?dir=${encodeURIComponent(schedProj)}`)).status).toBe(204);
    } finally {
      ev.ws.close();
    }
  }, 30000);

  test("GET /activity/recent requires auth, merges cross-workspace conversations, and clamps limit", async () => {
    const actA = join(homeDir, "act-proj-a");
    const actB = join(homeDir, "act-proj-b");
    mkdirSync(actA, { recursive: true });
    mkdirSync(actB, { recursive: true });

    const claudeDir = join(tmp, "claude");
    const writeT = (dir: string, id: string, mtimeSec: number, title: string) => {
      const folder = join(claudeDir, "projects", projectFolderName(realDir(dir)));
      mkdirSync(folder, { recursive: true });
      const file = join(folder, `${id}.jsonl`);
      writeFileSync(
        file,
        [
          JSON.stringify({ type: "user", cwd: dir, message: { content: `prompt ${title}` } }),
          JSON.stringify({ type: "custom-title", customTitle: title }),
        ].join("\n") + "\n",
      );
      utimesSync(file, mtimeSec, mtimeSec);
    };

    const nowSec = Math.floor(Date.now() / 1000);
    writeT(actA, "aaaaaaaa-1111-4111-8111-111111111111", nowSec - 20, "Activity A");
    writeT(actB, "bbbbbbbb-2222-4222-8222-222222222222", nowSec - 10, "Activity B");

    // 401 without auth
    expect((await req("GET", "/activity/recent", undefined, false)).status).toBe(401);

    const res = await req("GET", "/activity/recent?limit=2");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { workspace: string; title: string; sessionId: string }[]; folders: { dir: string; lastUsed: number }[] };
    expect(body.items.length).toBeLessThanOrEqual(2);
    expect(body.items[0]).toMatchObject({ workspace: realDir(actB), title: "Activity B" });
    expect(body.items[1]).toMatchObject({ workspace: realDir(actA), title: "Activity A" });
    expect(body.folders.map((f) => f.dir)).toContain(realDir(actA));
    expect(body.folders.map((f) => f.dir)).toContain(realDir(actB));
  });
});
