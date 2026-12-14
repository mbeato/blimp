// Answering what a waiting Antigravity session asks (agyprompt.ts makes the card), for answer.ts: the same messages
// (`answer` with `pick`/`label` or `answers`/`labels`, and Dismiss as `interrupt` with `at`), checked the same way
// (the same wait, the same labels), then typed only after agy's screen shows the place each key belongs. An approval
// is one bare digit, typed after the screen shows the same command and rows the card was made from. Anything not where
// it should be stops the answer: "the question changed", or the screen's own "stopped: …" message.

import { antigravityPending } from "./antigravity";
import { agyStepResolved, agyTranscriptPath } from "./agychat";
import { type AgyExpect, agyAnswerSteps, agyPendingCall, agyPrompt, agyScreenMeets, agySkipSteps, agyTrustSteps, parseAgyQuestion, parseAgyTrust } from "./agyprompt";
import { HttpError } from "./files";
import { choiceLabel, cleanText, type Prompt } from "./prompt";
import { type Session, zmxOutput } from "./sessions";
import { findSession, typed, type Typist } from "./typing";

// What answering reads: the session (its prompt and its wait), and its screen. A test's stand-ins replace them.
export type AgyIO = {
  find: (name: string) => Promise<Session | undefined>;
  screen: (name: string) => Promise<string>;
  // The prompt agy's screen and logs make now, for the approval's last check.
  current: (s: Session, screen: string) => Prompt | undefined;
};

export const agyIO: AgyIO = {
  find: findSession,
  screen: async (name) => (await zmxOutput("history", name)).split("\n").slice(-120).join("\n"),
  current: (s, screen) => {
    const pending = antigravityPending(s.pid, s.created);
    if (!pending || (s.sessionId && agyStepResolved(s.sessionId, pending.step))) return;
    const file = s.sessionId ? agyTranscriptPath(s.sessionId) : undefined;
    return agyPrompt(pending, file ? agyPendingCall(file, pending.step) : undefined, screen);
  },
};

const changed = () => new Error("the question changed");

// The prompt of the wait that began at `at`, if the session still waits on it.
async function waitingOn(x: AgyIO, name: string, at: unknown): Promise<{ s: Session; p: Prompt }> {
  const s = await x.find(name);
  if (!s) throw new Error("the session ended");
  if (s.state !== "waiting" || !s.prompt || s.prompt.at !== at) throw changed();
  return { s, p: s.prompt };
}

// Waits (up to 3 s) for agy's screen to show where the next keys belong. Otherwise the answer stops there.
async function untilScreen(x: AgyIO, name: string, where: string, want: string, meets: (screen: string) => boolean, read: (screen: string) => unknown) {
  const end = Date.now() + 3000;
  for (;;) {
    const screen = await x.screen(name);
    if (meets(screen)) return;
    if (Date.now() > end) {
      console.error(`answer for ${name} stopped before ${where} (${want}); the screen read as ${JSON.stringify(read(screen))}; the screen's end:\n${screen.split("\n").slice(-30).join("\n")}`);
      throw new Error(`stopped: Antigravity's screen didn't show ${where} as expected. Finish it in the terminal.`);
    }
    await Bun.sleep(100);
  }
}

const onScreen = (x: AgyIO, name: string, e: AgyExpect, of: number) =>
  untilScreen(x, name, `question ${e.q}`, JSON.stringify(e), (s) => agyScreenMeets(s, e, of), parseAgyQuestion);

const onTrust = (x: AgyIO, name: string, cursor: "yes" | "no") =>
  untilScreen(x, name, "the folder trust question", `cursor on ${cursor}`, (s) => parseAgyTrust(s)?.cursor === cursor, parseAgyTrust);

// How long a deny waits after its Esc for agy to stop asking (it cancels the turn at once).
const DENY_WAIT = 5000;

// Types m into an Antigravity session once per id, or throws why not.
export async function agyAnswer(t: Typist, id: string, m: any, x: AgyIO = agyIO): Promise<void> {
  const name = t.name;
  if (m.type === "deny") {
    if (typeof m.text !== "string" || m.text.length > 100_000 || !cleanText(m.text).trim()) throw new HttpError(400, "text must be some text, at most 100 000 characters");
    if (typeof m.at !== "number") throw new HttpError(400, "a deny needs the prompt's at");
  }
  const first = await waitingOn(x, name, m.at);
  if (m.type === "deny") {
    // No, and why: only for an approval. Esc refuses it (agy cancels its turn), then once agy no longer asks, the
    // reason goes in as a message. A question has no "no": Dismiss skips it.
    if (first.p.kind !== "permission") throw new Error("Antigravity's question has no No. Dismiss it, then send your reason as a message.");
    const text = cleanText(m.text);
    return typed(
      t,
      id,
      async () => (await waitingOn(x, name, m.at), ["\x1b", "\x1b[200~" + text + "\x1b[201~", "\r"]),
      async (i) => {
        for (const end = Date.now() + DENY_WAIT; ; await Bun.sleep(100)) {
          const s = await x.find(name);
          if (!s) throw new Error("the session ended");
          if (s.state !== "waiting") return;
          // Before the paste: still asking after the wait means the Esc didn't take, and its Enter would pick a row.
          if (i === 2 || Date.now() > end) throw new Error("Antigravity still asks something after Esc. Send your reason once it's answered.");
        }
      },
    );
  }
  if (m.type === "interrupt") {
    // Dismiss. An approval: Esc refuses it (agy stops the turn). A question: Esc skips the one on screen, so one per
    // question left, each after its question shows.
    if (first.p.kind !== "question") return typed(t, id, async () => (await waitingOn(x, name, m.at), ["\x1b"]));
    let steps: { expect: AgyExpect; keys: string }[] = [];
    const of = first.p.questions.length;
    return typed(
      t,
      id,
      async () => {
        await waitingOn(x, name, m.at);
        const s = agySkipSteps(await x.screen(name));
        if (!s?.length) throw changed();
        steps = s;
        await onScreen(x, name, steps[0].expect, of);
        return steps.map((st) => st.keys);
      },
      (i) => onScreen(x, name, steps[i].expect, of),
    );
  }
  if (first.p.kind === "trust") {
    let steps: { cursor: "yes" | "no"; keys: string }[] = [];
    return typed(
      t,
      id,
      async () => {
        const { p } = await waitingOn(x, name, m.at);
        if (p.kind !== "trust" || typeof m.label !== "string" || choiceLabel(p, m.pick) !== m.label) throw changed();
        const s = agyTrustSteps(m.pick);
        if (!s) throw changed();
        steps = s;
        await onTrust(x, name, steps[0].cursor);
        return steps.map((st) => st.keys);
      },
      (i) => onTrust(x, name, steps[i].cursor),
    );
  }
  if (first.p.kind === "permission") {
    return typed(t, id, async () => {
      const { s, p } = await waitingOn(x, name, m.at);
      if (p.kind !== "permission" || typeof m.label !== "string" || choiceLabel(p, m.pick) !== m.label) throw changed();
      const key = p.keys[m.pick];
      if (!/^[1-9]$/.test(key ?? "")) throw changed();
      // Right before the key: the screen still shows this approval, with this choice at this digit.
      const now = x.current(s, await x.screen(name));
      if (now?.kind !== "permission" || now.summary !== p.summary || now.input !== p.input || now.keys[m.pick] !== key || now.options[m.pick] !== p.options[m.pick])
        throw changed();
      return [key];
    });
  }
  if (first.p.kind !== "question") throw changed();
  // A question: `answers` for the whole dialog, or `pick` for one single-choice question.
  let steps: { expect: AgyExpect; keys: string }[] = [];
  let of = 0;
  return typed(
    t,
    id,
    async () => {
      const { p } = await waitingOn(x, name, m.at);
      if (p.kind !== "question") throw changed();
      const single = p.questions.length === 1 && !p.questions[0].multiSelect;
      if (m.answers === undefined && (!single || typeof m.label !== "string")) throw changed();
      const answers = m.answers ?? [{ picks: [m.pick] }];
      const labels = m.answers === undefined ? [[m.label]] : m.labels;
      const r = agyAnswerSteps(p, answers, labels);
      if ("error" in r) throw new Error(r.error);
      steps = r.steps;
      of = p.questions.length;
      await onScreen(x, name, steps[0].expect, of);
      return steps.map((st) => st.keys);
    },
    (i) => onScreen(x, name, steps[i].expect, of),
  );
}
