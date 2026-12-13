// Home's list (docs/DESIGN.md, "Home list"): every running session on every connected server, sorted under Needs
// you, Finished and not read, Working, Stopped by a limit, and the rest as "other". Which heading, and the words, are
// the inbox's rules (lib/inbox.ts), but for a turn that stopped on a usage limit: it waits for the reset, not for you.

import type { ChannelsState, Session } from "./api";
import { channelsForWorkspace, GENERAL_CHANNEL_ID } from "./channels";
import { baseName } from "./files";
import { newestFirst, oldestFirst, sessionLine, unreadDone, waitingLine, type InboxLine } from "./inbox";
import { sessionTitle } from "./sessions";
import { place } from "./work";

// A server as Home reads it (a ServerLink is one). sessions: null until its first list arrives.
export type HomeServer = {
  key: string;
  name: string;
  home: string;
  status: string;
  sessions: Session[] | null;
  channels?: ChannelsState | null;
};

/** Formats a channel coordinator's workspace + `#channel` label and clean title for Home rows and notifications. */
export function coordinatorLabel(
  coordinator: NonNullable<Session["coordinator"]>,
  channels?: ChannelsState | null,
  homeDir?: string,
): { channelName: string; workspaceName: string; where: string; title: string } {
  const channelName =
    channelsForWorkspace(channels ?? null, coordinator.workspace).find((c) => c.id === coordinator.channelId)?.name ??
    (coordinator.channelId === GENERAL_CHANNEL_ID ? "general" : coordinator.channelId);
  const workspaceName =
    homeDir && coordinator.workspace === homeDir
      ? "~"
      : baseName(coordinator.workspace) || coordinator.workspace;
  return {
    channelName,
    workspaceName,
    where: `${workspaceName} · #${channelName}`,
    title: `#${channelName} coordinator`,
  };
}

// id: "<server key>/<session name>", so two servers' sessions never clash. where: "blimp · eng-4012", with the server's
// name after it when there is more than one server.
export type HomeLine = InboxLine & { server: string; name: string; session: Session; where: string };
export type Home = { needs: HomeLine[]; done: HomeLine[]; working: HomeLine[]; limited: HomeLine[]; other: HomeLine[] };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// A time on the Mac's clock: HH:MM on now's day, else with the day, "Dec 10 13:00", since a weekly limit can reset
// days away. The same as blimpd's overview (its overview.ts clock) on the server.
function clock(ms: number, now: number) {
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date(now).toDateString() ? hm : `${MONTHS[d.getMonth()]} ${d.getDate()} ${hm}`;
}

// A limit stop's reset time was read at the stop, so it can be past: the limit reset and nothing went on.
export function limitWords({ until }: { until?: number }, now: number): string {
  if (until === undefined) return "stopped by a limit";
  return until > now ? `resumes ${clock(until, now)}` : `limit reset at ${clock(until, now)}`;
}

// Only connected servers count: an offline server's last list may be long out of date (as the Dock badge reasons).
export function home(servers: HomeServer[], now: number): Home {
  const out: Home = { needs: [], done: [], working: [], limited: [], other: [] };
  const named = servers.length > 1;
  for (const srv of servers) {
    if (srv.status !== "connected") continue;
    for (const s of srv.sessions ?? []) {
      const coord = s.coordinator ? coordinatorLabel(s.coordinator, srv.channels, srv.home) : null;
      const line = (l: InboxLine): HomeLine => ({
        ...l,
        id: `${srv.key}/${s.name}`,
        title: coord ? coord.title : sessionTitle(s),
        server: srv.key,
        name: s.name,
        session: s,
        where: (coord ? coord.where : place(s, srv.home)) + (named ? ` · ${srv.name}` : ""),
      });
      const limited = s.state === "done" && s.limit;
      const w = limited ? undefined : waitingLine(s);
      if (w) out.needs.push(line(w));
      else if (limited) out.limited.push(line(sessionLine(s, limitWords(s.limit!, now))));
      else if (unreadDone(s)) out.done.push(line(sessionLine(s, s.note?.text)));
      else if (s.state === "working") out.working.push(line(sessionLine(s)));
      else out.other.push(line(sessionLine(s)));
    }
  }
  oldestFirst(out.needs);
  newestFirst(out.done);
  oldestFirst(out.working);
  // soonest reset first, those with no time last (stable: ties keep the list's order)
  out.limited.sort((a, b) => (a.session.limit?.until ?? Infinity) - (b.session.limit?.until ?? Infinity));
  newestFirst(out.other);
  return out;
}
