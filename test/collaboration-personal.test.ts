import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../collaboration/store";
import { serveCollaboration } from "../collaboration/server";
import { createServerHarness } from "./helpers/server-harness";

const personal = createServerHarness("collab-boundary");
const dir = mkdtempSync(join(tmpdir(), "blimp-boundary-"));
const store = new Store(dir);
const owner = store.bootstrap("Disposable owner", "Test workspace");
const shared = serveCollaboration(store, 0);
afterAll(async () => {
  await shared.stop(true);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("personal mode leaves project delivery routes disabled", async () => {
  for (const path of ["/projects", "/projects/input"]) {
    const response = await personal.api(path, { method: "POST", body: "{}" });
    expect(response.status).toBe(404);
  }
});

test("actual personal and collaboration credentials cannot cross service boundaries", async () => {
  const wrongPersonal = await personal.api("/health", { headers: { Authorization: `Bearer ${owner.token}` } }, false);
  expect(wrongPersonal.status).toBe(401);
  const wrongShared = await fetch(new URL("/me", shared.url), { headers: { Authorization: `Bearer ${personal.getToken()}` } });
  expect(wrongShared.status).toBe(401);
  expect((await personal.api("/health")).status).toBe(200);
  expect(existsSync(join(personal.tmp, "collaboration.sqlite"))).toBe(false);
  expect(readdirSync(personal.tmp, { recursive: true }).some((p) => String(p).includes("collaboration"))).toBe(false);
  expect(existsSync(join(dir, "token"))).toBe(false);
  expect(existsSync(join(dir, "blimpd.sock"))).toBe(false);
});

test("Dev authenticates the private events socket without a credential in its URL or selected protocol", async () => {
  const ws = new WebSocket("ws+unix://" + personal.sock + ":/events", ["blimp", "dev." + personal.getToken()]);
  try {
    await new Promise<void>((resolve, reject) => {
      ws.onmessage = () => resolve();
      ws.onerror = () => reject(new Error("Dev socket failed"));
    });
    expect(ws.protocol).toBe("blimp");
  } finally { ws.close(); }
});
