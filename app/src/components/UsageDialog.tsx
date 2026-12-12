import { useEffect, useState, type ReactNode } from "react";
import { ApiError } from "../lib/api";
import { errorText, type ServerLink } from "../lib/connection";
import { relTime } from "../lib/time";
import { accountName, addDays, amount, busiest, cacheShare, change, dayLabel, high, localDay, measured, modelName, money, pickDate, projectParts, rangeAsk, rangeLabel, resetsIn, share, sumTokens, tokens, windowLabel, type Measure, type NowView, type Sum, type UsageRange, type UsageView, type Window } from "../lib/usage";
import { HarnessLogo } from "./HarnessLogo";
import { Dialog, DialogClose } from "./Dialog";
import { Meter, shown, tzNow } from "./StatusBar";
import { chartSeries, CostChart } from "./UsageChart";

type Preset = Exclude<UsageRange, object>;
const RANGES: { value: Preset | "custom"; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "month", label: "This month" },
  { value: "lastMonth", label: "Last month" },
  { value: "all", label: "All" },
  { value: "custom", label: "Custom" },
];

const MEASURES: { value: Measure; label: string }[] = [
  { value: "cost", label: "Cost" },
  { value: "tokens", label: "Tokens" },
];

type Tab = "account" | "model" | "project";

// Usage (Server > Usage…, or a click on the bottom bar; docs/superpowers/specs/2026-11-19-usage-design.md, "Usage
// window"): for the server of the tab in front, the limits, then tokens and cost at API prices over a range, as
// headline numbers, a chart and one table. blimpd works it all out; this only draws it. The head stays put while the
// body scrolls.
export function UsageDialog(props: { link: ServerLink; onClose: () => void }) {
  const l = props.link;
  const [range, setRange] = useState<UsageRange>("30");
  // Undefined is all accounts. The empty id is real usage from before account tracking.
  const [account, setAccount] = useState<string>();
  const [accounts, setAccounts] = useState<UsageView["accountOptions"]>();
  const [measure, setMeasure] = useState<Measure>("cost");
  const [by, setBy] = useState<"account" | "model">("model");
  const [tab, setTab] = useState<Tab>("model");
  const [view, setView] = useState<UsageView | null>(null);
  const [now, setNow] = useState<NowView | null>(null);
  const [error, setError] = useState("");

  const today = localDay();
  const ask = rangeAsk(range, today);
  const dates = "from" in ask;
  const asked = JSON.stringify(ask);

  useEffect(() => {
    const api = l.api;
    if (!api) return setError(`${l.name} isn't connected.`);
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      api.usage(ask, tzNow(), account).then(
        (v) => {
          if (!live) return;
          // A blimpd from before dates ignores them and answers with days: say so, not its numbers.
          if ("from" in ask && !v.scanning && !v.range && v.days.length) {
            setView(null);
            return setError(`blimpd on ${l.name} is too old to pick dates. Update it (Server > Update Server…).`);
          }
          if (!v.scanning) {
            setAccounts(v.accountOptions);
            if (account !== undefined && !v.accountOptions) {
              setAccount(undefined);
              return;
            }
          }
          setView(v);
          setError("");
          // The first scan of the history is still running: ask again until it has ended.
          if (v.scanning) timer = setTimeout(load, 5000);
        },
        (e) => live && setError(e instanceof ApiError && e.status === 404 ? `blimpd on ${l.name} is too old to count usage. Update it (Server > Update Server…).` : errorText(e)),
      );
      api.usageNow(tzNow()).then(
        (v) => live && setNow(v),
        () => {},
      );
    };
    load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [l.api, asked, account]);

  // Custom starts as the range that was showing.
  const choose = (value: Preset | "custom") => {
    if (value !== "custom") return setRange(value);
    if (view?.range) return setRange(view.range);
    if ("from" in ask) return setRange(ask);
    const from = addDays(today, 1 - ask.days);
    setRange({ from: view?.firstDay && view.firstDay > from ? view.firstDay : from, to: today });
  };
  // The range in words, and whether it ends today (its last day, or hour, isn't over).
  const shown = view?.range ?? (dates ? ask : undefined);
  const words = dates ? rangeLabel(shown!) : ask.days === 1 ? "today" : ask.days > 366 ? "all of the history" : `the last ${ask.days} days`;
  const live = !dates || shown!.to === today;
  // Today isn't over, so it is held against the whole of yesterday.
  const n = view?.days.length ?? 0;
  const before = !dates ? (ask.days === 1 ? "all of yesterday" : `the ${ask.days} days before`) : n !== 1 ? `the ${n} days before` : live ? "all of yesterday" : "the day before";

  const hourly = !!view?.hours;
  // An older blimpd sends no tokens by day: no Show switch, and everything goes by cost.
  const noTokens = !!view && view.days.length > 0 && !view.days[0].tokensByModel;
  const m: Measure = noTokens ? "cost" : measure;
  const title = `${m === "tokens" ? "Tokens" : "Cost"} per ${hourly ? "hour" : "day"}`;
  return (
    <Dialog className="usage" onClose={props.onClose}>
      <div className="usage-head">
        <svg width="22" height="22" viewBox="0 0 24 24" className="usage-icon" aria-hidden stroke="currentColor" strokeWidth="3.5" strokeLinecap="round">
          <path d="M4 19v-6m8 6V4m8 15V9" />
        </svg>
        <h2>Usage</h2>
        <span className="usage-server" title={l.name}>{l.name}</span>
        {accounts && accounts.length > 0 && (
          <select
            className="usage-range usage-account"
            aria-label="Account"
            value={account ?? "*"}
            onChange={(e) => {
              setView(null);
              setAccount(e.target.value === "*" ? undefined : e.target.value);
              if (tab === "account") setTab("model");
            }}
          >
            <option value="*">All accounts</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{accountName(a)}</option>)}
          </select>
        )}
        {!noTokens && <Choice label="Show" options={MEASURES} value={measure} onChange={setMeasure} />}
        <select className="usage-range" aria-label="Range" value={typeof range === "string" ? range : "custom"} onChange={(e) => choose(e.target.value as Preset | "custom")}>
          {RANGES.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <DialogClose label="Close usage" onClose={props.onClose} />
      </div>
      {typeof range === "object" && (
        <div className="usage-dates">
          {(["from", "to"] as const).map((which) => (
            <label key={which} className="usage-date">
              {which === "from" ? "From" : "To"}
              <input type="date" value={range[which]} min={view?.firstDay} max={today} onChange={(e) => setRange(pickDate(range, which, e.target.value))} />
            </label>
          ))}
        </div>
      )}
      <div className="usage-body">
        {!view && !error && <p className="usage-note">Loading usage…</p>}
        {error && <p className="dialog-error usage-error">{error}</p>}
        {view?.scanning && <p className="usage-note">Counting your history…</p>}
        {view && !view.scanning && (
          <>
            {dates && <p className="usage-when">{words}</p>}
            {account?.startsWith("codex:") && <p className="usage-note">Grouped by the account that started each Codex session. Codex reports limits separately, without a login.</p>}
            <Headline view={view} before={before} live={live} measure={m} />
            <section className="usage-card usage-chart" aria-label={title}>
              <div className="usage-card-head">
                <h3>{title}</h3>
                <Choice
                  label="Colour by"
                  options={[
                    { value: "account", label: "By account" },
                    { value: "model", label: "By model" },
                  ]}
                  value={by}
                  onChange={setBy}
                />
              </div>
              <CostChart view={view} by={by} words={words} live={live} measure={m} />
            </section>
          </>
        )}
        {now && <Limits now={now} account={account} />}
        {view && !view.scanning && <Breakdown view={view} tab={tab} onTab={setTab} by={by} measure={m} home={l.home} />}
      </div>
    </Dialog>
  );
}

const percent = (part: number) => `${Math.round(part * 100)}%`;

// A rounded track with the chosen option raised in it: cost or tokens, the range, what the chart is coloured by, the
// table's tab.
function Choice<T extends string | number>(props: { label: string; options: { value: T; label: string }[]; value: T; onChange: (v: T) => void }) {
  return (
    <div className="usage-choice" role="group" aria-label={props.label}>
      {props.options.map((o) => (
        <button key={o.value} aria-pressed={o.value === props.value} onClick={() => props.onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

// A limit window's name on its card: Claude's two, and Codex's by its length.
const windowName = (minutes: number) => (minutes === 300 ? "5-hour" : minutes === 7 * 24 * 60 ? "Weekly" : windowLabel(minutes));

// One card per account and one for Codex: each window's percent, meter and reset, and "in use" or the numbers' age.
function Limits(props: { now: NowView; account?: string }) {
  const at = Date.now();
  const { statusline } = props.now;
  // Codex reports the latest limits without a login. Never assign them to a creator.
  const accounts = props.now.accounts.filter((a) => props.account === undefined || props.account === a.id);
  const codex = props.account === undefined ? props.now.codex : undefined;
  if (props.account !== undefined && !accounts.length) return null;
  if (!accounts.length && !codex && statusline) return null;
  const rows = (list: [string, Window | undefined][]) => {
    const there = list.filter((x): x is [string, Window] => !!x[1]);
    if (!there.length) return <p className="usage-limit-none">No numbers yet</p>;
    return there.map(([name, w]) => (
      <div key={name} className="usage-window">
        <span className="usage-window-name">{name}</span>
        <span className={"usage-window-num" + (high(shown(w)) ? " meter-high" : "")}>{shown(w)}%</span>
        <Meter used={shown(w)} />
        <span className="usage-window-reset">{resetsIn(w.resetsAt, at)}</span>
      </div>
    ));
  };
  // name in full ink, rest (an email's domain, Codex's plan) faint; at the right "in use" or the numbers' age.
  const card = (provider: "claude" | "codex", key: string, name: string, rest: string, title: string | undefined, side: { inUse: boolean; at?: number }, body: ReactNode) => (
    <div key={provider + key} className="usage-limit">
      <div className="usage-limit-head">
        <HarnessLogo harness={provider} size={16} />
        <span className="usage-limit-name" title={title}>
          {name}
          {rest && <span className="usage-faint">{rest}</span>}
        </span>
        {side.inUse ? (
          <span className="usage-limit-use">
            <span className="usage-use-dot" aria-hidden />
            in use
          </span>
        ) : side.at ? (
          <span className="usage-limit-age" title={`Numbers from ${new Date(side.at).toLocaleString()}`}>
            {relTime(side.at, at)}
          </span>
        ) : null}
      </div>
      {body}
    </div>
  );
  return (
    <section className="usage-quota" aria-label="Limits">
      <h3 className="usage-limits-title">Current limits</h3>
      <div className="usage-limits">
        {accounts.map((a) => {
          const name = accountName(a);
          const cut = a.email ? name.indexOf("@") : -1;
          const limits = rows([
            ["5-hour", a.fiveHour],
            ["Weekly", a.sevenDay],
          ]);
          return card("claude", a.id, cut > 0 ? name.slice(0, cut) : name, cut > 0 ? name.slice(cut) : "", a.email && a.id ? `${name} (${a.id})` : name, a, limits);
        })}
        {codex &&
          card(
            "codex",
            "codex",
            "Codex",
            codex.plan ? ` ${codex.plan}` : "",
            undefined,
            { inUse: false, at: codex.at },
            rows(codex.windows.map((w) => [windowName(w.minutes), w])),
          )}
      </div>
      {!statusline && <p className="usage-note">Claude's limits are not being read. Run blimpd install-statusline on the server.</p>}
    </section>
  );
}

// Four numbers in one strip, each with a line of context: cost against the period before (never coloured: spending
// more isn't a fault), tokens and the share read from cache, replies and the helpers' share of cost, cost per day
// (one day: per hour) and the busiest one. By tokens only the last changes: tokens per day and the busiest by tokens.
// before: the period before, in words. live: the range ends today, so today's hours so far, not all 24.
function Headline(props: { view: UsageView; before: string; live: boolean; measure: Measure }) {
  const v = props.view;
  const t = v.totals;
  const before = props.before;
  const c = change(t.cost, v.previous?.cost);
  const vs = c === undefined ? "" : c === "the same" ? `the same as ${before}` : `${c} than ${before}`;
  const fmt = props.measure === "tokens" ? tokens : money;
  const all = amount(t, props.measure);
  let per: { label: string; value: string; note: string };
  if (v.hours) {
    const hours = props.live ? new Date().getHours() + 1 : 24; // today's hours so far, this one included
    const peak = busiest(measured(v.hours.map((h) => ({ ...h, day: `${String(h.hour).padStart(2, "0")}:00` })), props.measure));
    per = { label: "Per hour", value: fmt(all / hours), note: peak ? `busiest ${peak.day} · ${fmt(peak.cost)}` : "" };
  } else {
    const peak = busiest(measured(v.days, props.measure));
    per = { label: "Per day", value: fmt(all / Math.max(1, v.days.length)), note: peak ? `busiest ${dayLabel(peak.day)} · ${fmt(peak.cost)}` : "" };
  }
  const cells = [
    { label: "Cost at API prices", value: money(t.cost), note: vs },
    { label: "Tokens", value: tokens(sumTokens(t)), note: `${percent(cacheShare(t))} read from cache` },
    { label: "Replies", value: t.replies.toLocaleString("en-US"), note: t.cost > 0 ? `${percent(t.helperCost / t.cost)} of cost by helper agents` : "" },
    per,
  ];
  return (
    <div className="usage-headline" data-measure={props.measure}>
      {cells.map((x) => (
        <div key={x.label} className="usage-figure">
          <span className="usage-figure-label">{x.label}</span>
          <span className="usage-figure-value">{x.value}</span>
          {/* Kept when empty, so the four cells stay the same height. */}
          <span className="usage-figure-note" title={x.note || undefined}>
            {x.note || " "}
          </span>
        </div>
      ))}
    </div>
  );
}

// One table with a tab each for accounts, models and projects, most cost first: the name (with the chart's dot when it
// is one of the chart's series), a bar for its share of the range's cost, then cost, share and tokens. A model with no
// price says so and has no share. By tokens the rows go by tokens, most first, and the bar and Share are the share of
// the range's tokens, so a model with no price has them too (its Cost still says "no price").
function Breakdown(props: { view: UsageView; tab: Tab; onTab: (t: Tab) => void; by: "account" | "model"; measure: Measure; home: string }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const v = props.view;
  const byTokens = props.measure === "tokens";
  const total = amount(v.totals, props.measure);
  // undefined: no dot column (projects); null: a dot's room, empty, so the names line up.
  type Row = { key: string; name: ReactNode; title?: string; sum: Sum; priced?: boolean; dot?: string | null; accounts?: UsageView["accounts"]; parent?: string };
  // A dot points at the chart, so rows get theirs only while the chart is drawn by the same thing.
  const dots = (by: "account" | "model") => new Map(by === props.by ? chartSeries(v, by, props.measure).map((s, i) => [s.id, `var(--series-${i + 1})`] as const) : []);
  let rows: Row[];
  if (props.tab === "account") {
    const d = dots("account");
    rows = v.accounts.map((a) => ({ key: a.id, name: accountName(a), title: a.id ? `${accountName(a)} (${a.id})` : accountName(a), sum: a, dot: d.get(a.id) ?? null }));
  } else if (props.tab === "model") {
    const d = dots("model");
    rows = v.models.map((m) => ({ key: m.model, name: modelName(m.model), title: m.model, sum: m, priced: m.priced, dot: d.get(m.model) ?? null, accounts: m.accounts }));
  } else {
    rows = v.projects.map((p) => {
      const parts = projectParts(p.project, props.home || undefined);
      const name = (
        <>
          {parts.name}
          {parts.where && <span className="usage-faint"> {parts.where}</span>}
        </>
      );
      return { key: p.project, name, title: p.project || "Every other folder", sum: p };
    });
  }
  // blimpd sends them most cost first; by tokens they are sorted again, and "Everything else" (project "") stays last.
  const last = (r: Row) => (props.tab === "project" && r.key === "" ? 1 : 0);
  if (byTokens) rows.sort((a, b) => last(a) - last(b) || sumTokens(b.sum) - sumTokens(a.sum));
  // Child shares use the same range total as the parent, so they add up to that row.
  if (props.tab === "model" && expanded !== null) {
    const index = rows.findIndex((r) => r.key === expanded);
    const parent = rows[index];
    if (parent?.accounts) {
      const children = parent.accounts.map((a) => ({
        key: JSON.stringify([expanded, a.id]), name: accountName(a), sum: a, priced: parent.priced, parent: expanded,
      }));
      if (byTokens) children.sort((a, b) => sumTokens(b.sum) - sumTokens(a.sum));
      rows.splice(index + 1, 0, ...children);
    }
  }
  return (
    <section className="usage-card" aria-label="Breakdown">
      <div className="usage-card-head">
        <h3>Breakdown</h3>
        <Choice
          label="Break down by"
          options={[
            { value: "account" as Tab, label: "Accounts" },
            { value: "model" as Tab, label: "Models" },
            { value: "project" as Tab, label: "Projects" },
          ]}
          value={props.tab}
          onChange={props.onTab}
        />
      </div>
      {rows.length === 0 ? (
        <p className="usage-note">Nothing in this range.</p>
      ) : (
        <table className="usage-table">
          <colgroup>
            <col />
            <col className="usage-col-bar" />
            <col className="usage-col-cost" />
            <col className="usage-col-share" />
            <col className="usage-col-num" />
            <col className="usage-col-num" />
            <col className="usage-col-num" />
            <col className="usage-col-num" />
          </colgroup>
          <thead>
            <tr>
              <th>Name</th>
              <th aria-label={byTokens ? "Share of tokens" : "Share of cost"} />
              <th>Cost</th>
              <th>Share</th>
              <th>Input</th>
              <th>Output</th>
              <th>Cached</th>
              <th>Replies</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const priced = r.priced !== false;
              const counts = priced || byTokens; // a model with no price has no share of cost
              const part = amount(r.sum, props.measure);
              return (
                <tr key={r.key} className={r.parent !== undefined ? "usage-owner" : undefined}>
                  <td title={r.title}>
                    <span className="usage-name">
                      {!!r.accounts?.length && (
                        <button
                          className="usage-expand"
                          aria-expanded={expanded === r.key}
                          aria-label={`Accounts for ${modelName(r.key)}`}
                          onClick={() => setExpanded(expanded === r.key ? null : r.key)}
                        >
                          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                            <path d="M6 4l4 4-4 4" />
                          </svg>
                        </button>
                      )}
                      {r.dot !== undefined && <span className="usage-dot" style={r.dot ? { background: r.dot } : { visibility: "hidden" }} />}
                      <span className="usage-name-text">{r.name}</span>
                    </span>
                  </td>
                  <td>
                    <span className="usage-share">{counts && total > 0 && <span className="usage-share-fill" style={{ background: r.dot ?? undefined, width: `${Math.min(100, (part / total) * 100)}%` }} />}</span>
                  </td>
                  <td className={priced ? "usage-cost" : "usage-faint"}>{priced ? money(r.sum.cost) : "no price"}</td>
                  <td>{counts ? share(part, total) : "—"}</td>
                  <td>{tokens(r.sum.input)}</td>
                  <td>{tokens(r.sum.output)}</td>
                  <td>{tokens(r.sum.cacheRead + r.sum.cacheWrite)}</td>
                  <td>{r.sum.replies.toLocaleString("en-US")}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {props.tab === "model" && v.note && <p className="usage-note">{v.note}</p>}
      {props.tab === "model" && v.unpriced.length > 0 && <p className="usage-note">No price for: {v.unpriced.join(", ")}. Add them to ~/.blimp/prices.json on the server.</p>}
    </section>
  );
}
