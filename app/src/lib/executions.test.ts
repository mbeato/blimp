import { expect, test } from "bun:test";
import { sessionKey } from "./sessionLocal";
import { executionGrants } from "./executions";

const user = crypto.randomUUID(), workspace = crypto.randomUUID();
const red = [user, workspace, "a".repeat(64), "/var/lib/red/blimp-dev", 17429].join("\n");
const green = [user, workspace, "b".repeat(64), "/var/lib/green/blimp-dev", 17430, "Green"].join("\n");

test("a grant follows its daemon, not a port, label, path alone or list position", async () => {
  const [a, b] = await executionGrants(red + "\n\n" + green, user);
  expect(a.destination).toBe("Urby");
  expect(a.id).not.toBe(b.id);
  expect((await executionGrants(red.replace("17429", "17431") + "\nRed", user))[0].id).toBe(a.id);
  expect((await executionGrants(red.replace("red", "elsewhere"), user))[0].id).not.toBe(a.id);
  expect((await executionGrants(red.replace("a".repeat(64), "c".repeat(64)), user))[0].id).not.toBe(a.id);
});

test("reject mismatched accounts, invalid routes and ambiguous grants", async () => {
  expect(await executionGrants(red, crypto.randomUUID())).toEqual([]);
  for (const invalid of [red.replace("/red/", "/../"), red.replace("17429", "22"), red + "\nRed\nextra",
    red + "\n\n" + red, red + "\n\n" + green.replace("Green", "Urby")]) {
    expect(await executionGrants(invalid, user)).toEqual([]);
  }
});

test("same-named processes started together on two machines keep separate drafts", () => {
  const session = { name: "work", dir: "/work", kind: "codex", created: 1, pid: 2, clients: 0,
    title: "", cmd: "", status: "", state: "done" as const };
  const a = sessionKey(workspace, { ...session, project: "first" });
  const b = sessionKey(workspace, { ...session, project: "second" });
  expect(a).not.toBe(b);
  expect(sessionKey(workspace, session)).toBe(JSON.stringify([workspace, "work", 1]));
});
