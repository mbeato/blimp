// Answering what a waiting Codex session asks (codexprompt.ts makes the card), for answer.ts:
// `answer` (`pick`/`label` or `answers`/`labels`), `deny` (`text`/`at`), and Dismiss (`interrupt` with `at`),
// checked against the live screen before keys are typed.

import {
  type CodexExpect,
  codexAnswerSteps,
  codexHooksReviewPrompt,
  codexScreenMeets,
  codexSkipSteps,
  hasCodexComposer,
  parseCodexApproval,
  parseCodexHooksReview,
  parseCodexQuestion,
  withCodexScreenOptions,
} from "./codexprompt";
import { HttpError } from "./files";
import { choiceLabel, cleanText, type Prompt } from "./prompt";
import { type Session, zmxOutput } from "./sessions";
import { findSession, typed, type Typist } from "./typing";

export type CodexIO = {
  find: (name: string) => Promise<Session | undefined>;
  screen: (name: string) => Promise<string>;
};

const io: CodexIO = {
  find: findSession,
  screen: async (name) => (await zmxOutput("history", name)).split("\n").slice(-120).join("\n"),
};

const changed = () => new Error("the question changed");

async function waitingOn(x: CodexIO, name: string, at: unknown): Promise<{ s: Session; p: Prompt }> {
  const s = await x.find(name);
  if (!s) throw new Error("the session ended");
  if (s.state !== "waiting" || !s.prompt || s.prompt.at !== at) throw changed();
  return { s, p: s.prompt };
}

// Waits up to 3 s for Codex's screen to show where the next keys belong; otherwise stops without typing.
async function untilScreen(
  x: CodexIO,
  name: string,
  where: string,
  want: string,
  meets: (screen: string) => boolean,
  read: (screen: string) => unknown,
) {
  const end = Date.now() + 3000;
  for (;;) {
    const screen = await x.screen(name);
    if (meets(screen)) return;
    if (Date.now() > end) {
      console.error(
        `answer for ${name} stopped before ${where} (${want}); the screen read as ${JSON.stringify(read(screen))}; the screen's end:\n${screen.split("\n").slice(-30).join("\n")}`,
      );
      throw new Error(`stopped: Codex's screen didn't show ${where} as expected. Finish it in the terminal.`);
    }
    await Bun.sleep(100);
  }
}

const onQuestion = (x: CodexIO, name: string, e: CodexExpect, of: number) =>
  untilScreen(x, name, `question ${e.q}`, JSON.stringify(e), (s) => codexScreenMeets(s, e, of), parseCodexQuestion);

const onHooksCursor = (x: CodexIO, name: string, digit: number) =>
  untilScreen(
    x,
    name,
    "the hooks review dialog",
    `cursor on ${digit}`,
    (s) => parseCodexHooksReview(s)?.cursor === digit,
    parseCodexHooksReview,
  );

const DENY_WAIT = 5000;

// Types m into a Codex session once per id, or throws why not.
export async function codexAnswer(t: Typist, id: string, m: any, x: CodexIO = io): Promise<void> {
  const name = t.name;
  if (m.type === "deny") {
    if (typeof m.text !== "string" || m.text.length > 100_000 || !cleanText(m.text).trim()) {
      throw new HttpError(400, "text must be some text, at most 100 000 characters");
    }
    if (typeof m.at !== "number") throw new HttpError(400, "a deny needs the prompt's at");
  }
  const first = await waitingOn(x, name, m.at);
  if (m.type === "deny") {
    if (first.p.kind !== "permission") {
      throw new Error("Codex's question has no No. Dismiss it, then send your reason as a message.");
    }
    if (first.p.tool === "CodexHooks") {
      throw new Error("Codex's hooks review can't take a reason. Pick an option or Dismiss it.");
    }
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
          if (i === 2 || Date.now() > end) {
            throw new Error("Codex still asks something after Esc. Send your reason once it's answered.");
          }
        }
      },
    );
  }
  if (m.type === "interrupt") {
    if (first.p.kind !== "question") {
      return typed(t, id, async () => (await waitingOn(x, name, m.at), ["\x1b"]));
    }
    let steps: { expect: CodexExpect; keys: string }[] = [];
    const of = first.p.questions.length;
    return typed(
      t,
      id,
      async () => {
        await waitingOn(x, name, m.at);
        const s = codexSkipSteps(await x.screen(name));
        if (!s?.length) throw changed();
        steps = s;
        await onQuestion(x, name, steps[0].expect, of);
        return steps.map((st) => st.keys);
      },
      (i) => onQuestion(x, name, steps[i].expect, of),
    );
  }
  if (m.type !== "answer") throw new HttpError(400, "unknown message");

  if (first.p.kind === "permission") {
    if (first.p.tool === "CodexHooks") {
      let pickedDigit = 0;
      return typed(
        t,
        id,
        async () => {
          const { p } = await waitingOn(x, name, m.at);
          if (p.kind !== "permission" || p.tool !== "CodexHooks" || typeof m.label !== "string" || choiceLabel(p, m.pick) !== m.label) {
            throw changed();
          }
          const key = p.keys[m.pick];
          if (!/^[1-9]$/.test(key ?? "")) throw changed();
          const now = codexHooksReviewPrompt(await x.screen(name));
          if (now?.kind !== "permission" || now.keys[m.pick] !== key || now.options[m.pick] !== m.label) throw changed();
          pickedDigit = Number(key);
          return [key, "\r"];
        },
        () => onHooksCursor(x, name, pickedDigit),
      );
    }
    return typed(t, id, async () => {
      const { p } = await waitingOn(x, name, m.at);
      if (p.kind !== "permission" || p.tool === "CodexHooks" || typeof m.label !== "string" || choiceLabel(p, m.pick) !== m.label) {
        throw changed();
      }
      const key = p.keys[m.pick];
      if (!/^[1-9]$|^\x1b$/.test(key ?? "")) throw changed();
      const screen = await x.screen(name);
      const parsed = parseCodexApproval(screen);
      if (parsed) {
        const enriched = withCodexScreenOptions(p, screen);
        const fallbackNo = key === "\x1b" && p.options.length === 2 && p.options[1] === "No" && m.pick === 1 && parsed.rows.some((r) => r.esc);
        if (!fallbackNo && (enriched.kind !== "permission" || enriched.keys[m.pick] !== key || enriched.options[m.pick] !== m.label)) {
          throw changed();
        }
      } else if (hasCodexComposer(screen)) {
        throw changed();
      }
      return [key];
    });
  }

  if (first.p.kind !== "question") throw changed();
  let steps: { expect: CodexExpect; keys: string }[] = [];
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
      const r = codexAnswerSteps(p, answers, labels);
      if ("error" in r) throw new Error(r.error);
      steps = r.steps;
      of = p.questions.length;
      await onQuestion(x, name, steps[0].expect, of);
      return steps.map((st) => st.keys);
    },
    (i) => onQuestion(x, name, steps[i].expect, of),
  );
}
