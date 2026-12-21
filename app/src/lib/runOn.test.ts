import { expect, test } from "bun:test";
import { chooseRun, folderKey, resolveRun, routeKey, type Folder } from "./runOn";

const home = { server: "max@claude1", name: "claude1", dir: "/one/blimp" };
const urby = { server: "max@urby", name: "Urby", dir: "/two/blimp" };
const online = new Map([[home.server, {status:"connected"}], [urby.server, {status:"connected"}]]);

test("channel, workspace, original folder in order and clearing restores inheritance", () => {
  expect(chooseRun(home)).toBe(home);
  expect(chooseRun(home, urby)).toBe(urby);
  expect(chooseRun(home, urby, home)).toBe(home);
  expect(chooseRun(home, urby, undefined)).toBe(urby);
});

test("an existing thread stays with its own server and folder after preferences change", () => {
  const current = resolveRun(chooseRun(home, urby), online, home);
  expect(current.folder).toBe(home);
  expect(resolveRun(chooseRun(home, urby), online).folder).toBe(urby);
});

test("denied, removed and offline targets block without redirecting drafts", () => {
  for (const status of ["offline", "unauthorized", undefined]) {
    const servers = new Map(online);
    if (status) servers.set(urby.server, {status});
    else servers.delete(urby.server);
    expect(resolveRun(urby, servers).blocked).toContain("Urby");
    expect(resolveRun(home, servers, urby).folder).toBe(urby);
    expect(resolveRun(urby, servers, home).blocked).toBe("");
  }
});

test("same folder names and channel IDs never imply the same project", () => {
  const other: Folder = { ...home, dir: "/other/blimp" };
  expect(folderKey(home)).not.toBe(folderKey(other));
  expect(routeKey(home, "general")).not.toBe(routeKey(other, "general"));
  expect(routeKey(home, "general")).not.toBe(routeKey({ ...home, server: "other@claude1" }, "general"));
  expect(routeKey(home, "general")).toBe(routeKey({ ...home, name: "renamed" }, "general"));
});
