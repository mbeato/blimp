import { expect, test } from "bun:test";
import type { Session } from "./api";
import { toMarkSeen, WaitWatcher, type Focus } from "./waiting";

const s = (name: string, state: Session["state"]): Session => ({
  name,
  kind: "claude",
  pid: 1,
  clients: 0,
  created: 1,
  dir: "/home/u/proj",
  cmd: "claude",
  title: `Title ${name}`,
  status: "",
  state,
});

function setup(focus: Focus = { focused: false, viewing: [] }) {
  const calls: [string, string][] = [];
  const w = new WaitWatcher((t, b) => calls.push([t, b]), () => focus);
  return { w, calls, focus };
}

test("no notification on first load, even for sessions already waiting", () => {
  const { w, calls } = setup();
  w.update("srv", "/home/u", [s("a", "waiting"), s("b", "working")]);
  expect(calls).toEqual([]);
});

test("notifies when a session becomes waiting, once", () => {
  const { w, calls } = setup();
  w.update("srv", "/home/u", [s("a", "working")]);
  w.update("srv", "/home/u", [s("a", "waiting")]);
  w.update("srv", "/home/u", [s("a", "waiting")]);
  expect(calls).toEqual([["Title a is waiting for you", "~/proj"]]);
});

test("a new session that appears already waiting is announced", () => {
  const { w, calls } = setup();
  w.update("srv", "/home/u", []);
  w.update("srv", "/home/u", [s("n", "waiting")]);
  expect(calls).toHaveLength(1);
});

test("waiting again after working notifies again", () => {
  const { w, calls } = setup();
  w.update("srv", "/home/u", [s("a", "working")]);
  w.update("srv", "/home/u", [s("a", "waiting")]);
  w.update("srv", "/home/u", [s("a", "working")]);
  w.update("srv", "/home/u", [s("a", "waiting")]);
  expect(calls).toHaveLength(2);
});

test("silent when the focused window shows that session, in any split", () => {
  const { w, calls, focus } = setup({ focused: true, viewing: ["srv/c", "srv/a"] });
  w.update("srv", "/home/u", [s("a", "working"), s("b", "working")]);
  w.update("srv", "/home/u", [s("a", "waiting"), s("b", "waiting")]);
  expect(calls.map((c) => c[0])).toEqual(["Title b is waiting for you"]);
  // Same tab but the window is in the background: notify.
  focus.focused = false;
  w.update("srv", "/home/u", [s("a", "working")]);
  w.update("srv", "/home/u", [s("a", "waiting")]);
  expect(calls).toHaveLength(2);
});

test("servers are tracked separately", () => {
  const { w, calls } = setup({ focused: true, viewing: ["one/a"] });
  w.update("one", "/home/u", [s("a", "working")]);
  w.update("two", "/home/u", [s("a", "waiting")]); // first load of "two"
  expect(calls).toEqual([]);
  w.update("two", "/home/u", [s("a", "working")]);
  w.update("two", "/home/u", [s("a", "waiting")]);
  expect(calls).toHaveLength(1); // two/a is not the active tab
});

test("with more than one server saved, the notification says which server", () => {
  const { w, calls } = setup();
  w.update("max@box:2222", "/home/u", [s("a", "working")], "Lab");
  w.update("max@box:2222", "/home/u", [s("a", "waiting")], "Lab");
  expect(calls).toEqual([["Title a is waiting for you", "Lab · ~/proj"]]);
});

test("toMarkSeen: unread sessions on screen in a focused window, once until blimpd catches up", () => {
  const u = (name: string, id: string | undefined, unread: boolean): Session => ({ ...s(name, "done"), sessionId: id, unread });
  const list = [u("a", "c-a", true), u("b", "c-b", true), u("c", "c-c", false), u("d", undefined, true)];
  const viewing = ["srv/a", "srv/c", "srv/d"];
  const sent = new Map<string, number>();
  expect(toMarkSeen("srv", list, { focused: false, viewing }, sent, 0)).toEqual([]);
  expect(toMarkSeen("srv", list, { focused: true, viewing }, sent, 0)).toEqual(["c-a"]);
  expect(toMarkSeen("srv", list, { focused: true, viewing }, sent, 1000)).toEqual([]);
  expect(toMarkSeen("srv", list, { focused: true, viewing }, sent, 4000)).toEqual(["c-a"]);
  expect(toMarkSeen("other", list, { focused: true, viewing }, sent, 9000)).toEqual([]);
});

test("WaitWatcher formats waiting coordinator notification with workspace + channel name and wires click pick", () => {
  const calls: { title: string; body: string; session: string; onClick?: () => void }[] = [];
  const picked: [string, string][] = [];
  let focus: Focus = { focused: false, viewing: [] };
  const w = new WaitWatcher(
    (title, body, id, onClick) => calls.push({ title, body, session: id.session, onClick }),
    () => focus,
    (srv, name) => picked.push([srv, name]),
  );
  const channels = {
    workspaces: {
      "/home/u/repo": {
        channels: [{ id: "ch_bugs", name: "bugs", createdAt: 1 }],
        order: ["ch_bugs"],
      },
    },
    bindings: {},
  };
  const coord = (state: Session["state"]): Session => ({
    ...s("coord-abcdef123456-ch_bugs", state),
    dir: "/home/u/.blimp/coordinators/abcdef123456/ch_bugs",
    title: "coord-abcdef123456-ch_bugs",
    coordinator: { workspace: "/home/u/repo", channelId: "ch_bugs" },
  });

  w.update("srv", "/home/u", [coord("working")], "Lab", channels);
  w.update("srv", "/home/u", [coord("waiting")], "Lab", channels);
  expect(calls).toHaveLength(1);
  expect(calls[0].title).toBe("#bugs coordinator is waiting for you");
  expect(calls[0].body).toBe("Lab · repo · #bugs");
  expect(calls[0].body).not.toContain(".blimp/coordinators");

  calls[0].onClick?.();
  expect(picked).toEqual([["srv", "coord-abcdef123456-ch_bugs"]]);

  // Suppresses notification when focused on that channel's coordinator
  focus = { focused: true, viewing: ["srv/coord-abcdef123456-ch_bugs"] };
  w.update("srv", "/home/u", [coord("working")], undefined, channels);
  w.update("srv", "/home/u", [coord("waiting")], undefined, channels);
  expect(calls).toHaveLength(1);
});
