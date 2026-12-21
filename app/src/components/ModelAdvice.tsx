import { useContext, useEffect, useState } from "react";
import type { Session, SwitchModelOption } from "../lib/api";
import type { ModelMention } from "../lib/channels";
import type { ServerLink } from "../lib/connection";
import { detectJob, eligibleAdvice, reviewWriter, sessionWriter, type Advice } from "../lib/modelAdvice";
import { MultiplayerContext } from "../lib/multiplayer";
import { checkFolder, folderOf } from "../lib/runOn";
import { Icon } from "./ChatIcons";
import { currentSwitchHarness, harnessFamily, isModelOptionActive } from "./ModelPicker";

type Props = { link: ServerLink; dir: string; draft: string } & (
  | { session: Session; hasMessages: boolean; onSwitch: (choice: SwitchModelOption) => void }
  | { session?: undefined; current?: { kind: string; model?: string; label: string };
      mentions: ModelMention[]; onPick: (alias: string) => void }
);

export function ModelAdvice(props: Props) {
  const multi = useContext(MultiplayerContext);
  const { link, dir, session, draft } = props;
  const job = detectJob(draft);
  if (!job || !link.api || link.status !== "connected" || multi?.blocked) return null;
  const writer = job.startsWith("review")
    ? session ? sessionWriter(session.kind, session.model) : reviewWriter(draft)
    : "";
  if (writer === undefined) return null;
  // One lookup per intent, even while the user continues typing. Replacing
  // the task or destination discards both the old result and pending work.
  const key = JSON.stringify([job, writer, link.key, link.id, dir, session?.name, session?.project,
    multi?.me, multi?.destination, multi?.nextExecution]);
  return <Suggestion key={key} {...props} job={job} writer={writer} />;
}

function Suggestion(props: Props & { job: string; writer: string }) {
  const { link, dir, job, writer, session } = props;
  const multi = useContext(MultiplayerContext);
  const [answer, setAnswer] = useState<Advice>();
  const [dismissed, dismiss] = useState(false);
  const api = link.api;
  const current = session ?? props.current;
  const [original] = useState([current?.kind, current?.model].join(":"));
  const changed = original !== [current?.kind, current?.model].join(":");

  useEffect(() => {
    setAnswer(undefined);
    if (!api || changed || dismissed) return;
    let cancelled = false;
    async function lookup() {
      if (multi) return multi.modelAdvice(job, writer, session?.project);
      const checked = await checkFolder(link, folderOf(link, dir));
      if (cancelled || checked !== api) return;
      return eligibleAdvice(await checked.modelAdvice(job, writer), job);
    }
    const timer = window.setTimeout(() => {
      void lookup().then(result => {
        if (!cancelled && link.api === api) setAnswer(result);
      }).catch(() => {}); // Old servers and unavailable accounts stay quiet.
    }, 450);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [api, changed, dismissed]);

  if (!answer || dismissed || changed) return null;
  const [choice, other] = answer.choices;
  const option = { ...choice, pill: choice.label };
  if (current && isModelOptionActive(current, current.label ?? "", option)) return null;
  if (current?.kind === choice.kind && !current.model) return null;
  const mention = !session && props.mentions.find(m => m.available && m.kind === choice.kind && m.model === choice.model);
  if (!session && !mention) return null;
  const handoff = session && props.hasMessages && harnessFamily(currentSwitchHarness(session)) !== choice.kind;
  const action = !session ? "Use" : multi ? "Start linked session with" : handoff ? "Hand off to" : "Switch to";
  return <div className="model-advice" role="status">
    <button type="button" className="advice-apply"
      title={multi && session ? "Starts a linked session with recent shared history. This draft stays here." : answer.reason}
      onClick={() => {
        dismiss(true);
        if (session) props.onSwitch(option);
        else if (mention) props.onPick(mention.alias);
      }}>{action} {choice.label}</button>
    <span>{other ? "Also review separately with " + other.label + "." : answer.reason}</span>
    <button type="button" className="advice-dismiss" aria-label="Dismiss suggestion" onClick={() => dismiss(true)}>
      <Icon name="close" />
    </button>
  </div>;
}
