import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatMessageView, LinkedText, LinksContext, type ChatLinks, type Mark } from "./ChatMessageView";

const archivedId = "11111111-1111-1111-1111-111111111111";

const mkLinks = (entries: Record<string, { title: string; mark: Mark }>): ChatLinks => ({
  names: Object.keys(entries),
  mark: (n) => entries[n]?.mark ?? "idle",
  title: (n) => entries[n]?.title ?? n,
  open: () => {},
});

describe("LinkedText and ChatMessageView session reference chips", () => {
  const links = mkLinks({
    "blimp-235356": { title: "Fix auth", mark: "working" },
    "blimp-wait": { title: "Migrate schema", mark: "waiting" },
    "blimp-plain": { title: "blimp-plain", mark: "idle" },
    [archivedId]: { title: "Old migration", mark: "unread" },
  });

  test("LinkedText renders ^session and archived UUIDs as .chat-sess buttons with titles, marks, and tooltips, leaving unknown refs plain", () => {
    const html = renderToStaticMarkup(
      createElement(
        LinksContext.Provider,
        { value: links },
        createElement(LinkedText, {
          text: `Check ^blimp-235356, ^blimp-wait, ^${archivedId}, blimp-plain, and ^foo-bar.`,
        }),
      ),
    );

    expect(html).toContain('data-session="blimp-235356"');
    expect(html).toContain('title="Open Fix auth"');
    expect(html).toContain('<span class="state-working"><span class="state-dot"></span></span><span class="chat-sess-label">Fix auth</span>');

    expect(html).toContain('data-session="blimp-wait"');
    expect(html).toContain('title="Open Migrate schema"');
    expect(html).toContain('<span class="ask" aria-hidden="true">?</span><span class="chat-sess-label">Migrate schema</span>');

    expect(html).toContain(`data-session="${archivedId}"`);
    expect(html).toContain('title="Open Old migration"');
    expect(html).toContain('<span class="unread-dot"></span><span class="chat-sess-label">Old migration</span>');

    expect(html).toContain('data-session="blimp-plain"');
    expect(html).toContain('title="Open blimp-plain"');
    expect(html).toContain('<span class="state-dot"></span><span class="chat-sess-label">blimp-plain</span>');

    // Unknown reference stays plain text and matched carets are consumed inside the chip.
    expect(html).toContain("and ^foo-bar.");
    expect(html).not.toContain("^blimp-235356");
    expect(html).not.toContain(`^${archivedId}`);
  });

  test("LinkedText returns plain text when LinksContext has no names or no matches", () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(
        LinksContext.Provider,
        { value: mkLinks({}) },
        createElement(LinkedText, { text: "Check ^blimp-235356" }),
      ),
    );
    expect(emptyHtml).toBe("Check ^blimp-235356");

    const noMatchHtml = renderToStaticMarkup(
      createElement(
        LinksContext.Provider,
        { value: links },
        createElement(LinkedText, { text: "Check ^unknown-thread" }),
      ),
    );
    expect(noMatchHtml).toBe("Check ^unknown-thread");
  });

  test("ChatMessageView role user renders session chips via LinkedText and peer messages reuse SessionChip", () => {
    const userHtml = renderToStaticMarkup(
      createElement(
        LinksContext.Provider,
        { value: links },
        createElement(ChatMessageView, {
          m: {
            id: "u1",
            at: 1_700_000_000_000,
            role: "user",
            text: `Compare ^blimp-235356 with ^${archivedId} and ^foo-bar`,
          },
          onOpenVisual: () => {},
        }),
      ),
    );

    expect(userHtml).toContain('class="chat-msg user"');
    expect(userHtml).toContain('data-session="blimp-235356"');
    expect(userHtml).toContain('title="Open Fix auth"');
    expect(userHtml).toContain('<span class="chat-sess-label">Fix auth</span>');
    expect(userHtml).toContain(`data-session="${archivedId}"`);
    expect(userHtml).toContain('title="Open Old migration"');
    expect(userHtml).toContain('<span class="chat-sess-label">Old migration</span>');
    expect(userHtml).toContain("and ^foo-bar");
    expect(userHtml).not.toContain("^blimp-235356");

    const peerHtml = renderToStaticMarkup(
      createElement(
        LinksContext.Provider,
        { value: links },
        createElement(ChatMessageView, {
          m: {
            id: "p1",
            at: 1_700_000_000_000,
            role: "user",
            text: 'Another Claude session sent a message:\n<teammate-message teammate_id="blimp-235356">done</teammate-message>',
          },
          onOpenVisual: () => {},
        }),
      ),
    );
    expect(peerHtml).toContain('data-session="blimp-235356"');
    expect(peerHtml).toContain('title="Open Fix auth"');
  });

  test("SessionChip renders colored harness logo alongside title when links.harness is provided", () => {
    const withHarness: ChatLinks = {
      ...links,
      harness: (n) => (n === "blimp-235356" ? "codex" : n === "blimp-plain" ? "claude" : undefined),
    };
    const html = renderToStaticMarkup(
      createElement(
        LinksContext.Provider,
        { value: withHarness },
        createElement(LinkedText, { text: "Check ^blimp-235356 and ^blimp-plain" }),
      ),
    );
    expect(html).toContain('class="chat-sess-logo harness-codex"');
    expect(html).toContain('class="chat-sess-logo harness-claude"');
    expect(html).toContain("harness-logo");
    // Idle session with a logo drops the redundant gray state-dot; working session keeps its live dot.
    expect(html).toContain('<span class="state-working"><span class="state-dot"></span></span><span class="chat-sess-label">Fix auth</span>');
    expect(html).not.toContain('<span class="state-dot"></span><span class="chat-sess-label">blimp-plain</span>');
  });
});
