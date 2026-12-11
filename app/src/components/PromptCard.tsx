import { useEffect, useId, useState, type ReactNode } from "react";
import type { Prompt, Question } from "../lib/api";
import type { Answer } from "../lib/chat";
import { MarkdownText } from "./ChatMessageView";

// What a waiting Claude asks (Session.prompt), as a card in the chat with its answers as buttons (docs/DESIGN.md,
// Chat and "Answering a question dialog"). Every answer carries the prompt's at and the labels as shown, so blimpd
// refuses one that would land on another prompt.
// ready: an answer can go now (the chat's socket is live); otherwise the buttons are off. notice: the chat's
// notice, which is how a refused answer comes back. ChatView keys the card by its prompt, so a new prompt (a new
// at, or other options under the same at) is a new card.
// After an answer the buttons stay off, so one click is one answer, until that new card, a notice (it wasn't
// typed), the socket dropping (an answer isn't kept for a socket that isn't open), or 10 s with nothing changed.
// An Antigravity approval's choices (blimpd's agyprompt.ts names them as agy's screen does), in plain words. The
// answer still carries agy's own label.
const AGY_CHOICES: Record<string, string> = {
  "Yes, run command": "Run",
  "Yes, and always allow in this conversation": "Always run in this conversation",
  "No, cancel": "Don't run",
};
const choiceWords = (label: string) => AGY_CHOICES[label] ?? label;

export function PromptCard(props: {
  prompt: Prompt;
  ready: boolean;
  notice?: string;
  onAnswer: (a: Answer) => void;
  onDismiss: (at: number) => void;
  onDeny: (at: number, text: string) => void;
  onTerminal: () => void;
}) {
  const p = props.prompt;
  const at = p.at ?? 0;
  const id = useId();
  const [answered, setAnswered] = useState(false);
  useEffect(() => void (props.notice && setAnswered(false)), [props.notice]);
  useEffect(() => void (!props.ready && setAnswered(false)), [props.ready]);
  // And after 10 s with the same prompt still there: the answer was typed and didn't take. Asking again is safe,
  // since blimpd refuses an answer whose prompt has changed.
  useEffect(() => {
    if (!answered) return;
    const t = setTimeout(() => setAnswered(false), 10_000);
    return () => clearTimeout(t);
  }, [answered]);
  const off = !props.ready || answered;
  // A permission's reason, or one question's own answer.
  const [typed, setTyped] = useState("");
  // A dialog's answers so far, per question: the picked options, and the typed text.
  const questions: Question[] = p.kind === "question" ? ((p.questions ?? []) as Question[]) : [];
  const [picks, setPicks] = useState<number[][]>(() => questions.map(() => []));
  const [texts, setTexts] = useState<string[]>(() => questions.map(() => ""));

  const once = (f: () => void) => {
    if (off) return;
    setAnswered(true);
    f();
  };
  const answer = (a: Answer) => once(() => props.onAnswer(a));
  // The card's last line: a hint on the left, then Dismiss, then the card's own Submit when it has one.
  const foot = (hint?: string, submit?: ReactNode) => (
    <div className="prompt-foot">
      {hint && <span className="prompt-hint">{hint}</span>}
      <button type="button" className="prompt-btn ghost prompt-dismiss" disabled={off} onClick={() => once(() => props.onDismiss(at))}>
        Dismiss
      </button>
      {submit}
    </div>
  );
  const root = "prompt-card " + p.kind;
  // The single question's typed answer: its field is in the options, its Submit in the card's last line.
  const textForm = `${id}-text`;

  if (p.kind === "other" || !p.answerable)
    return (
      <div className={root} data-at={at}>
        <div className="prompt-head">This needs the terminal.</div>
        {/* What it waits for, when blimpd says (an Antigravity session's note: ChatView's chatPrompt). */}
        {p.summary && <div className="prompt-sub">{p.summary}</div>}
        <div className="prompt-foot">
          <button className="prompt-btn primary" onClick={props.onTerminal}>
            Open terminal
          </button>
        </div>
      </div>
    );

  if (p.kind === "trust")
    return (
      <div className={root} data-at={at}>
        <div className="prompt-head">Trust this folder?</div>
        <div className="prompt-folder">{p.folder}</div>
        <div className="prompt-options">
          {(p.options ?? []).map((o, i) => (
            <button key={i} className={"prompt-btn" + (i === 0 ? " primary" : "")} disabled={off} onClick={() => answer({ at, pick: i, label: o })}>
              {choiceWords(o)}
            </button>
          ))}
        </div>
      </div>
    );

  if (p.kind === "permission")
    return (
      <div className={root} data-at={at}>
        <div className="prompt-label">
          <span className="prompt-tool">{p.tool}</span>
          {p.risky && <span className="risky">Risky</span>}
        </div>
        <div className="prompt-head">
          <span className="prompt-summary">{p.summary}</span>
        </div>
        {p.input && <pre className="prompt-input">{p.input}</pre>}
        {p.plan && <MarkdownText className="prompt-plan" text={p.plan} />}
        <div className="prompt-options">
          {(p.options ?? []).map((o, i) => (
            <button key={i} className={"prompt-btn" + (i === 0 ? " primary" : "")} disabled={off} onClick={() => answer({ at, pick: i, label: o })}>
              {choiceWords(o)}
            </button>
          ))}
        </div>
        <form
          className="prompt-text"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed.trim()) once(() => props.onDeny(at, typed.trim()));
          }}
        >
          <input aria-label="No, because…" placeholder="No, because…" value={typed} onChange={(e) => setTyped(e.target.value)} />
          <button type="submit" className="prompt-btn" disabled={off || !typed.trim()}>
            Send reason
          </button>
        </form>
        {foot()}
      </div>
    );

  // One single-choice question: a click on an option answers it.
  if (questions.length === 1 && !questions[0].multiSelect) {
    const q = questions[0];
    return (
      <div className={root} data-at={at}>
        {q.header && <div className="prompt-label prompt-header">{q.header}</div>}
        <div className="prompt-head">
          <span>{q.question}</span>
        </div>
        <div className="prompt-sub">{q.preview ? "Pick one" : "Pick one, or type your own answer"}</div>
        <div className="prompt-options column">
          {q.options.map((o, i) => (
            <button key={i} className="prompt-option" disabled={off} onClick={() => answer({ at, pick: i, label: o.label })}>
              <span>{o.label}</span>
              {o.description && <small>{o.description}</small>}
            </button>
          ))}
          {/* A question with previews takes only its options (blimpd refuses a typed answer). */}
          {!q.preview && (
            <form
              id={textForm}
              className="prompt-text prompt-other"
              onSubmit={(e) => {
                e.preventDefault();
                if (typed.trim()) answer({ at, answers: [{ text: typed.trim() }], labels: [[]] });
              }}
            >
              <input aria-label="Something else" placeholder="Type something else" value={typed} onChange={(e) => setTyped(e.target.value)} />
            </form>
          )}
        </div>
        {foot(
          q.preview ? undefined : "Enter to submit",
          !q.preview && (
            <button type="submit" form={textForm} className="prompt-btn primary" disabled={off || !typed.trim()}>
              Submit
            </button>
          ),
        )}
      </div>
    );
  }

  // More than one question, or a multi-choice one: all of them, answered at once. A single-choice question takes
  // exactly one pick or a text (typing clears its pick, a pick clears its text); a multi-choice one at least one.
  const sorted = picks.map((list) => [...list].sort((a, b) => a - b));
  const valid = questions.every((q, i) => (q.multiSelect ? sorted[i].length > 0 || !!texts[i].trim() : (sorted[i].length === 1) !== !!texts[i].trim()));
  const setAt = <T,>(list: T[], i: number, v: T) => list.map((x, j) => (j === i ? v : x));
  return (
    <form
      className={root}
      data-at={at}
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        answer({
          at,
          answers: questions.map((_, i) => ({ ...(sorted[i].length > 0 && { picks: sorted[i] }), ...(texts[i].trim() && { text: texts[i].trim() }) })),
          labels: questions.map((q, i) => sorted[i].map((k) => q.options[k].label)),
        });
      }}
    >
      {questions.map((q, i) => (
        <fieldset key={i} className="prompt-question">
          <legend className="prompt-head">
            {q.header && <span className="prompt-label prompt-header">{q.header}</span>}
            <span>{q.question}</span>
          </legend>
          {q.options.map((o, k) => (
            <label key={k} className="prompt-choice">
              <input
                type={q.multiSelect ? "checkbox" : "radio"}
                name={`${id}-${i}`}
                checked={picks[i].includes(k)}
                onChange={(e) => {
                  if (q.multiSelect) setPicks(setAt(picks, i, e.target.checked ? [...picks[i], k] : picks[i].filter((x) => x !== k)));
                  else {
                    setPicks(setAt(picks, i, [k]));
                    setTexts(setAt(texts, i, ""));
                  }
                }}
              />
              <span className="prompt-choice-words">
                {o.label}
                {o.description && <small>{o.description}</small>}
              </span>
            </label>
          ))}
          {!q.preview && (
            <input
              className="prompt-own"
              aria-label={`Something else: ${q.question}`}
              placeholder="Type something else"
              value={texts[i]}
              onChange={(e) => {
                setTexts(setAt(texts, i, e.target.value));
                if (!q.multiSelect && e.target.value.trim()) setPicks(setAt(picks, i, []));
              }}
            />
          )}
        </fieldset>
      ))}
      {foot(
        undefined,
        <button type="submit" className="prompt-btn primary" disabled={off || !valid}>
          Submit
        </button>,
      )}
    </form>
  );
}
