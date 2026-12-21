import { expect, test } from "bun:test";
import { draftExecution, peopleItems, inlineMessages, recipients, routeMessage, type Thread } from "./multiplayer";

test("a project stays conversational until a person takes the floor", () => {
  const t: Thread = { project:"gpt-6.3-astra", id:"t", owner:"me", created:1, legacy:false, version:1,
    direct:[], inherited:["me","alex"], people:["me","alex"], seen:0, messages:[] };
  const route = (text: string) => routeMessage(t, "me", true, text, []);
  expect(route("keep going").to).toBe("project");
  expect(routeMessage(t,"me",true,"@Alex·abcdef thoughts?",["alex"]).to).toBe("people");
  t.messages.push({seq:1,at:1,role:"comment",author:"alex",text:"looks good",mentions:[]});
  expect(route("yeah i agree").to).toBe("people");
  t.messages.push({seq:2,at:2,role:"project-reply",author:"me",text:"done",mentions:[]});
  expect(route("cool").to).toBe("people");
  expect(route("@astra fix that")).toMatchObject({to:"project",body:"fix that"});
  t.messages.push({seq:3,at:3,role:"project-prompt",author:"me",text:"fix that",mentions:[]});
  expect(route("keep going").to).toBe("project");
  expect(routeMessage(t,"me",true,"@astra @Alex·abcdef",["alex"]).to).toBe("people");
  expect(routeMessage(t,"me",true,"@astra yes",null).to).toBe("people");
  expect(routeMessage(t,"me",true,"@astra notes",[],"@astra").body).toBe("@astra notes");
  expect(route("@unknown draft").to).toBe("people");
  expect(routeMessage(t,"alex",false,"do it",[]).to).toBe("people");
  expect(routeMessage(t,"alex",false,"@astra do it",[]).to).toBe("people");
  expect(routeMessage(t,"alex",false,"@codex explain",[])).toMatchObject({to:"personal",body:"explain"});
  expect(routeMessage(t,"me",false,"@codex hi",[]).to).toBe("people");
  expect(routeMessage(t,"alex",true,"do it",[]).to).toBe("people");
});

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

test("a lost reservation or launch reply cannot start the same project twice", async () => {
  const { projectDelivery } = await import("./multiplayer");
  const items = new Map<string, string>();
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value); },
    removeItem: (key: string) => { items.delete(key); },
  };
  const scope = ["workspace", "owner", "channel", "model", "private prompt"];
  const first = await projectDelivery(scope, storage);
  const retry = await projectDelivery(scope, storage);
  expect(retry.requestId).toBe(first.requestId);
  retry.reserved("thread");
  expect(JSON.stringify([...items])).not.toContain("private prompt");
  expect((await projectDelivery(scope, storage)).thread).toBe("thread");
  expect((await projectDelivery([...scope, "another channel"], storage)).requestId).not.toBe(first.requestId);
  retry.delivered();
  expect((await projectDelivery(scope, storage)).requestId).not.toBe(first.requestId);
});

test("an unsent human post cannot pin a later project to a stale grant", () => {
  const restored = draftExecution(true, false, "", "stale");
  expect(restored).toBe("");
  expect(draftExecution(false, false, restored, "verified")).toBe("verified");
  expect(draftExecution(false, false, "original", "other")).toBe("original");
  expect(draftExecution(true, true, "original", "other")).toBe("original");
  expect(draftExecution(true, false, "original", "other")).toBe("");
});
