import { expect, test } from "bun:test";
import { peopleItems, inlineMessages, recipients } from "./multiplayer";

test("people are never inferred from model and file names or stale tags", () => {
  const people = [{ name: "Codex", id: "abcdef12" }, { name: "Codex", id: "abcdef34" }];
  const [first, second] = peopleItems(people, "cod");
  expect(recipients("@Codex help", people)).toBeNull();
  expect(recipients("@Codex help", people, "@Codex")).toEqual([]);
  expect(recipients("check " + second.insert, people)).toEqual(["abcdef34"]);
  expect(recipients(first.insert, people.slice(1))).toBeNull();
  expect(recipients(first.insert + " " + second.insert, people)).toEqual(["abcdef12", "abcdef34"]);
});

test("repeated project replies retain distinct shared identities and the developer and model label", () => {
  const messages = inlineMessages({
    project: "astra", messages: [2, 4].map(seq => ({ seq, role: "project-reply", text: "hello", author: "abcdef", at: seq, mentions: [] })),
    id: "thread", owner: "abcdef", created: 1, legacy: false, version: 1, direct: [], inherited: [], people: [], seen: 0,
  }, [{ id: "abcdef", name: "Max" }]);
  expect(messages.map(m => m.id)).toEqual(["shared-2", "shared-4"]);
  expect(messages[0]).toMatchObject({ role: "assistant", text: "@Max·abcdef · astra\n\nhello" });
});
