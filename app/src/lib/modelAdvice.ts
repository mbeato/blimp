export type Advice = {
  choices: { kind: string; model: string; label: string }[];
  reason: string;
};

export function sessionWriter(kind: string, model?: string) {
  if (kind !== "claude") return kind;
  return /^(?:claude-)?(fable|opus|sonnet|haiku)\b/i.exec(model ?? "")?.[1].toLowerCase() ?? "claude";
}

const opening = (draft: string) => draft.trimStart().slice(0, 300).split("\n", 1)[0].toLowerCase();

export function requestLine(draft: string) {
  const line = opening(draft);
  if (/^[@!/`>^]|\s@|\b(?:use|using|with|ask|via|switch to)\s+(?:claude|codex|opus|sonnet|fable|haiku|astra|gpt|neon|gemini)\b/.test(line)) return "";
  return line.replace(/^(?:hey[, ]+)?(?:(?:can|could|would) you |let's |i (?:need|want) you to )?(?:please |pls )?(?:help me )?/, "");
}

export function reviewWriter(draft: string) {
  const line = opening(draft);
  const author = /\b(\w+)(?: \d+\.\d+)?(?:['’]s\b| wrote\b)|\bby (\w+)\b/.exec(line);
  const name = author?.[1] ?? author?.[2];
  if (name === "astra") return "codex";
  if (name === "neon") return "antigravity";
  if (name && /^(codex|opus|fable|sonnet|haiku|claude|antigravity)$/.test(name)) return name;
  if (/\b(?:review my|i wrote)\b/.test(line)) return "human";
}

// Only the opening request counts, not code or quoted conversation below it.
// No draft content goes into the advice request.
export function detectJob(draft: string) {
  const request = requestLine(draft);
  if (!/\s+\w/.test(request)) return;
  if (/^(?:the )?(?:build|tests?|app|ci) (?:is |keeps )?(?:fail\w*|broken|crash\w*|stuck|hang\w*)\b/.test(request)) return "diagnose";
  if (/^(?:plan|review|build|design) (?:is|was|looks|went|seems|done|passed)\b/.test(request)) return;
  const critical = /\b(?:critical|high[- ]risk|security[- ]sensitive)\b/.test(request);
  if (/^(?:(?:do |run |give me )?(?:a |an )?(?:(?:critical|independent|code|security) )*review|audit|check (?:this|my|the) (?:pr|diff|patch|code))\b/.test(request))
    return critical ? "review-critical" : "review";
  if (/^(?:debug|diagnose|troubleshoot|investigate|find (?:out why|the (?:cause|bug))|figure out why)\b/.test(request) ||
      /^why\b.*\b(?:getting this|fail\w*|crash\w*|stuck|hang\w*|broken|error|slow|isn't|won't|doesn't|not working)\b/.test(request) ||
      /^fix\b.*\b(?:bug|fail\w*|crash\w*|regression|error|timeout|broken|hang\w*)\b/.test(request)) return "diagnose";
  if (/^(?:optimi[sz]e|speed up|profile|reduce (?:the )?(?:latency|memory|cpu|load time)|make .+\b(?:faster|more efficient))\b/.test(request)) return "optimize";
  if (/^(?:plan|outline|design|draft|summarize|document|how should we)\b/.test(request) ||
      /^(?:write(?: me)?|give me|make|create|gimme|i need) (?:a |an |the )?(?:plan|spec|handoff|proposal|summary|docs|readme|roadmap)\b/.test(request)) return "plan";
  if (/^(?:implement|build|add|create|refactor|rewrite|fix|redesign|migrate|write (?:a |the )?(?:tests?|code|script|function|component))\b/.test(request) ||
      /^read .*(?:handoff|spec).*\band (?:do it|implement)\b/.test(request)) return critical ? "build-critical" : "build";
}

export async function eligibleAdvice(answer: Advice, job: string, verify?: (kind: string, model: string) => Promise<unknown>): Promise<Advice | undefined> {
  const { choices, reason } = answer;
  if (!choices.length || reason === "Tie in local tests.") return;
  const allowed = await Promise.all(choices.map(c => verify ? verify(c.kind, c.model).then(() => true, () => false) : true));
  const needed = job === "review-critical" ? 2 : 1;
  const picks = choices.filter((_, i) => allowed[i]).slice(0, job === "review" ? 2 : needed);
  if (picks.length < needed) return;
  return { choices: picks, reason: allowed[0] ? reason : "Tested alternative available on this account." };
}
