import { createElement, Fragment, type ReactNode } from "react";
import type { NewsCard, NewsChatMessage } from "./api";
import { webUrl } from "./links";

export type TimelineItem =
  | { kind: "edition"; at: number; cards: NewsCard[] }
  | { kind: "message"; at: number; message: NewsChatMessage };

/** Groups digest cards sharing `at` into one edition and interleaves messages oldest-to-newest (editions before messages on ties). */
export function buildNewsTimeline(history: NewsCard[], messages: NewsChatMessage[]): TimelineItem[] {
  const editions = new Map<number, NewsCard[]>();
  for (const card of history) {
    const group = editions.get(card.at);
    if (group) group.push(card);
    else editions.set(card.at, [card]);
  }

  const entries: { item: TimelineItem; order: number }[] = [];
  let order = 0;
  for (const [at, cards] of editions) {
    entries.push({ item: { kind: "edition", at, cards }, order: order++ });
  }
  for (const message of messages) {
    entries.push({ item: { kind: "message", at: message.at, message }, order: order++ });
  }

  entries.sort((a, b) => {
    if (a.item.at !== b.item.at) return a.item.at - b.item.at;
    if (a.item.kind !== b.item.kind) return a.item.kind === "edition" ? -1 : 1;
    return a.order - b.order;
  });

  return entries.map((e) => e.item);
}

function renderInline(text: string, onOpen: (url: string) => void, keyPrefix: string): ReactNode[] {
  const inlineRe = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g;
  const nodes: ReactNode[] = [];
  let last = 0;
  let part = 0;

  let match: RegExpExecArray | null;
  while ((match = inlineRe.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(text.slice(last, match.index));
    }
    const key = `${keyPrefix}-${part++}`;
    if (match[1] !== undefined) {
      nodes.push(createElement("code", { key }, match[1]));
    } else if (match[2] !== undefined) {
      nodes.push(createElement("strong", { key }, renderInline(match[2], onOpen, key)));
    } else if (match[3] !== undefined && match[4] !== undefined) {
      const label = match[3];
      const safe = webUrl(match[4]);
      if (safe) {
        nodes.push(
          createElement(
            "a",
            {
              key,
              className: "news-md-link",
              href: safe,
              target: "_blank",
              rel: "noopener noreferrer",
              onClick: (e: React.MouseEvent<HTMLAnchorElement>) => {
                e.preventDefault();
                onOpen(safe);
              },
            },
            label,
          ),
        );
      } else {
        nodes.push(label);
      }
    }
    last = match.index + match[0].length;
  }

  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes;
}

const BULLET_RE = /^\s*[-*]\s+(.*)$/;

/** Renders news assistant markdown as safe React nodes (paragraphs, bullet lists, bold, inline code, webUrl-checked links). */
export function renderNewsMarkdown(text: string, onOpen: (url: string) => void): ReactNode[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let para: string[] = [];
  let list: string[] = [];
  let blockIndex = 0;

  const flushPara = () => {
    if (!para.length) return;
    const key = `p-${blockIndex++}`;
    const children: ReactNode[] = [];
    para.forEach((line, i) => {
      if (i > 0) children.push(createElement("br", { key: `${key}-br-${i}` }));
      children.push(...renderInline(line, onOpen, `${key}-l-${i}`));
    });
    blocks.push(createElement("p", { key }, children));
    para = [];
  };

  const flushList = () => {
    if (!list.length) return;
    const key = `ul-${blockIndex++}`;
    blocks.push(
      createElement(
        "ul",
        { key },
        list.map((item, i) => createElement("li", { key: `${key}-li-${i}` }, renderInline(item, onOpen, `${key}-li-${i}`))),
      ),
    );
    list = [];
  };

  for (const line of lines) {
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    const bullet = BULLET_RE.exec(line);
    if (bullet) {
      flushPara();
      list.push(bullet[1]);
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();

  return blocks.map((node, i) => createElement(Fragment, { key: i }, node));
}
