export type Advice = {
  choices: { kind: string; model: string; label: string }[];
  reason: string;
};

export function sessionWriter(kind: string, model?: string) {
  if (kind !== "claude") return kind;
  return /^(?:claude-)?(fable|opus|sonnet|haiku)\b/i.exec(model ?? "")?.[1].toLowerCase() ?? "claude";
}

export async function describeAdvice(answer: Advice, job: string, verify?: (kind: string, model: string) => Promise<unknown>) {
  const { choices, reason } = answer;
  if (!choices.length) return reason;
  const allowed = await Promise.all(choices.map(c => verify ? verify(c.kind, c.model).then(() => true, () => false) : true));
  const [first, second] = choices.filter((_, i) => allowed[i]);
  if (job === "review-critical") return second ? `Use ${first.label} and ${second.label}. ${reason}` :
    "Two independent reviewers aren’t available. Choose manually.";
  if (!first) return "Check AI Accounts for this machine or choose manually.";
  if (!allowed[0]) return `Try ${first.label}. The first choice isn’t available on this account.`;
  return `Try ${first.label}. ${reason}` + (second ? ` Fallback: ${second.label}.` : "");
}
