import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BrowserTab } from "../lib/api";
import { HOME } from "../lib/browser";
import type { Action } from "../lib/commands";
import type { ServerLink } from "../lib/connection";
import { BrowserWorkspace, type PageOpener } from "./BrowserWorkspace";
import { noActions, type PaneActions } from "./TerminalPane";

const mkLink = (
  browserTabs: BrowserTab[] = [],
  overrides: Partial<ServerLink> = {},
): ServerLink =>
  ({
    id: 1,
    key: "lab",
    name: "Lab",
    home: "/home/max",
    status: "connected",
    error: "",
    sessions: [],
    ports: [],
    portsKnown: true,
    browserTabs,
    browserTabsKnown: true,
    assistantOn: null,
    channels: null,
    conn: null,
    api: null,
    watch: () => {},
    onFs: () => () => {},
    onVisual: () => () => {},
    ...overrides,
  }) as unknown as ServerLink;

const tab = (overrides: Partial<BrowserTab> & { id: string }): BrowserTab => ({
  url: "https://example.com/",
  title: "Example",
  folder: "/w/repo",
  ...overrides,
});

function baseProps(
  overrides: Partial<Parameters<typeof BrowserWorkspace>[0]> = {},
): Parameters<typeof BrowserWorkspace>[0] {
  return {
    link: mkLink(),
    root: "/w/repo",
    workspaceName: "repo",
    front: true,
    open: true,
    onPageOrder: () => {},
    onOpen: () => {},
    onClose: () => {},
    pages: { current: (() => {}) as PageOpener },
    commands: { current: {} as Record<string, Action> },
    onCommands: () => {},
    pane: { current: noActions as PaneActions },
    onNotice: () => {},
    ...overrides,
  };
}

describe("BrowserWorkspace", () => {
  test("hidden when not front or not open, visible when front and open", () => {
    const visible = renderToStaticMarkup(createElement(BrowserWorkspace, baseProps({ front: true, open: true })));
    expect(visible).toContain('<div class="browser-ws">');
    expect(visible).not.toContain('<div class="browser-ws" hidden');

    const closed = renderToStaticMarkup(createElement(BrowserWorkspace, baseProps({ front: true, open: false })));
    expect(closed).toContain('<div class="browser-ws" hidden=""');

    const bg = renderToStaticMarkup(createElement(BrowserWorkspace, baseProps({ front: false, open: true })));
    expect(bg).toContain('<div class="browser-ws" hidden=""');
  });

  test("renders back button, workspace-filtered tabs in pageOrder, asleep/openedBy states, + button, and active PageView", () => {
    const tabs: BrowserTab[] = [
      tab({ id: "t1", title: "Docs", url: "https://docs.example.com/", openedBy: "sess-1" }),
      tab({ id: "t2", title: "App", url: "http://localhost:3000/", asleep: true }),
      tab({ id: "other", title: "Other Repo", url: "https://other.dev/", folder: "/w/other" }),
    ];
    const html = renderToStaticMarkup(
      createElement(
        BrowserWorkspace,
        baseProps({
          link: mkLink(tabs),
          workspaceName: "blimp",
          pageOrder: ["t2", "t1"],
        }),
      ),
    );

    expect(html).toContain('class="browser-ws-back"');
    expect(html).toContain('class="browser-ws-back-name">blimp</span>');
    expect(html).toContain('aria-label="New browser tab"');
    // Filtered to root only
    expect(html).toContain("Docs");
    expect(html).toContain("App");
    expect(html).not.toContain("Other Repo");
    // Respects pageOrder: t2 ("App") comes before t1 ("Docs") and is active first
    expect(html.indexOf("App")).toBeLessThan(html.indexOf("Docs"));
    expect(html).toContain('class="tab page-tab active asleep"');
    expect(html).toContain('class="page-tab-mark"');
    // Only the active tab's viewer is unhidden; inactive viewer has hidden attribute
    const viewerMatches = html.match(/<div class="viewer"[^>]*>/g) ?? [];
    expect(viewerMatches).toEqual(['<div class="viewer">', '<div class="viewer" hidden="">']);
  });

  test("renders empty state text depending on connection status", () => {
    const opening = renderToStaticMarkup(createElement(BrowserWorkspace, baseProps({ link: mkLink([], { status: "connected" }) })));
    expect(opening).toContain("Opening browser…");

    const offline = renderToStaticMarkup(createElement(BrowserWorkspace, baseProps({ link: mkLink([], { status: "offline" }) })));
    expect(offline).toContain("Offline");
  });

  test("exposes close-tab command enabled only when open and a tab exists", () => {
    const cmdsOpen = { current: {} as Record<string, Action> };
    renderToStaticMarkup(
      createElement(BrowserWorkspace, baseProps({ link: mkLink([tab({ id: "t1" })]), open: true, commands: cmdsOpen })),
    );
    expect(cmdsOpen.current["close-tab"]?.enabled).toBe(true);

    const cmdsClosed = { current: {} as Record<string, Action> };
    renderToStaticMarkup(
      createElement(BrowserWorkspace, baseProps({ link: mkLink([tab({ id: "t1" })]), open: false, commands: cmdsClosed })),
    );
    expect(cmdsClosed.current["close-tab"]?.enabled).toBe(false);

    const cmdsEmpty = { current: {} as Record<string, Action> };
    renderToStaticMarkup(createElement(BrowserWorkspace, baseProps({ link: mkLink([]), open: true, commands: cmdsEmpty })));
    expect(cmdsEmpty.current["close-tab"]?.enabled).toBe(false);
  });

  test("pages.current opens a new tab at HOME or URL and reuses an existing port tab", () => {
    const opened: { folder: string; url: string }[] = [];
    let onOpenCalls = 0;
    const api = {
      openBrowserTab: (folder: string, url: string) => {
        opened.push({ folder, url });
        return new Promise<{ id: string }>(() => {});
      },
    };
    const existing = [tab({ id: "p3000", title: "Local", url: "http://localhost:3000/dashboard" })];
    const pagesRef = { current: (() => {}) as PageOpener };
    renderToStaticMarkup(
      createElement(
        BrowserWorkspace,
        baseProps({
          link: mkLink(existing, { api: api as unknown as ServerLink["api"] }),
          pages: pagesRef,
          onOpen: () => {
            onOpenCalls += 1;
          },
        }),
      ),
    );

    // Calling with an existing port focuses it and calls onOpen without opening a new tab.
    pagesRef.current({ port: 3000, host: "127.0.0.1" });
    expect(onOpenCalls).toBe(1);
    expect(opened).toHaveLength(0);

    // Calling with no arg opens HOME and invokes onOpen.
    pagesRef.current();
    expect(onOpenCalls).toBe(2);
    expect(opened).toEqual([{ folder: "/w/repo", url: HOME }]);

    // Calling with a new port opens http://localhost:<port>/.
    pagesRef.current({ port: 8080, host: "127.0.0.1" });
    expect(onOpenCalls).toBe(3);
    expect(opened[1]).toEqual({ folder: "/w/repo", url: "http://localhost:8080/" });

    // Calling with a URL string opens that URL directly.
    pagesRef.current("https://blimp.dev/");
    expect(onOpenCalls).toBe(4);
    expect(opened[2]).toEqual({ folder: "/w/repo", url: "https://blimp.dev/" });
  });
});
