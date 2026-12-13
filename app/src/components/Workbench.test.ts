import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BrowserTab } from "../lib/api";
import type { Action } from "../lib/commands";
import type { ServerLink } from "../lib/connection";
import { noActions, type PaneActions } from "./TerminalPane";
import { Workbench, type FileDrop, type Opener, type PageOpener } from "./Workbench";

const mkLink = (browserTabs: BrowserTab[] = []): ServerLink =>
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
    assistantOn: null,
    channels: null,
    conn: null,
    api: null,
    watch: () => {},
    onFs: () => () => {},
    onVisual: () => () => {},
  }) as unknown as ServerLink;

function baseProps(overrides: Partial<Parameters<typeof Workbench>[0]> = {}): Parameters<typeof Workbench>[0] {
  return {
    link: mkLink(),
    root: "/w/repo",
    front: true,
    showFiles: true,
    showEditor: true,
    onShowEditor: () => {},
    showTerm: true,
    showBrowsers: true,
    onShowBrowsers: () => {},
    onPageOrder: () => {},
    opener: { current: (() => {}) as Opener },
    onDrop: { current: (() => {}) as FileDrop },
    pages: { current: (() => {}) as PageOpener },
    commands: { current: {} as Record<string, Action> },
    onCommands: () => {},
    pane: { current: noActions as PaneActions },
    onShowFiles: () => {},
    onNotice: () => {},
    ...overrides,
  };
}

describe("Workbench", () => {
  test("preserves Home layout when center is omitted", () => {
    const html = renderToStaticMarkup(
      createElement(
        Workbench,
        baseProps({
          root: "/home/max",
          sidebar: createElement("aside", { className: "ch-sidebar" }, "HomeSidebar"),
          welcome: createElement("div", { className: "welcome-marker" }, "WelcomeContent"),
          terminal: createElement("div", { className: "term-marker" }, "HomeTerminal"),
        }),
      ),
    );

    expect(html).toContain('class="wb"');
    expect(html).not.toContain("wb-channels");
    expect(html).not.toContain("wb-right-panel");
    expect(html).toContain("HomeSidebar");
    expect(html).toContain("WelcomeContent");
    expect(html).toContain("HomeTerminal");
    expect(html).toContain('aria-label="Resize files"');
  });

  test("renders .wb.wb-channels with sidebar, center, and Files-only right panel on fresh project launch", () => {
    const html = renderToStaticMarkup(
      createElement(
        Workbench,
        baseProps({
          sidebar: createElement("aside", { className: "ch-sidebar" }, "ChannelsSidebar"),
          center: createElement("div", { className: "center-marker" }, "ChannelCenter"),
        }),
      ),
    );

    expect(html).toContain('class="wb wb-channels"');
    expect(html).toContain("ChannelsSidebar");
    expect(html).toContain('class="wb-center"');
    expect(html).toContain("ChannelCenter");
    expect(html).toContain('class="wb-right-panel"');
    expect(html).not.toContain('class="wb-right-panel" hidden');
    // No empty "No file open" pane shown on fresh launch when showTerm is true and tabCount === 0
    expect(html).toContain('class="wb-right" hidden');
    expect(html).toContain('aria-label="Resize files"');
    expect(html).not.toContain('aria-label="Resize workbench"');
  });

  test("hides .wb-right-panel and splitter when Files is hidden and no editor/browser tabs are open", () => {
    const html = renderToStaticMarkup(
      createElement(
        Workbench,
        baseProps({
          showFiles: false,
          center: createElement("div", null, "CenterOnly"),
        }),
      ),
    );

    expect(html).toContain('class="wb-right-panel" hidden');
    expect(html).not.toContain('aria-label="Resize files"');
    expect(html).not.toContain('aria-label="Resize workbench"');
  });

  test("shows editor empty state and both splitters in right panel when showTerm is false", () => {
    const html = renderToStaticMarkup(
      createElement(
        Workbench,
        baseProps({
          showFiles: true,
          showEditor: true,
          showTerm: false,
          center: createElement("div", null, "Center"),
        }),
      ),
    );
    expect(html).not.toContain('class="wb-right-panel" hidden');
    expect(html).not.toContain('class="wb-right" hidden');
    expect(html).toContain("No file open");
    expect(html).toContain('aria-label="Resize workbench"');
    expect(html).toContain('aria-label="Resize files"');

    const editorOnlyHtml = renderToStaticMarkup(
      createElement(
        Workbench,
        baseProps({
          showFiles: false,
          showEditor: true,
          showTerm: false,
          center: createElement("div", null, "Center"),
        }),
      ),
    );
    expect(editorOnlyHtml).not.toContain('class="wb-right-panel" hidden');
    expect(editorOnlyHtml).not.toContain('class="wb-right" hidden');
    expect(editorOnlyHtml).toContain('class="wb-tree" hidden');
    expect(editorOnlyHtml).toContain('aria-label="Resize workbench"');
    expect(editorOnlyHtml).not.toContain('aria-label="Resize files"');
  });
});
