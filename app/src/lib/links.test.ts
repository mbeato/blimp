import { expect, test } from "bun:test";
import { chatFilePath, followsLink, webUrl } from "./links";

test("only http and https links are web links", () => {
  expect(webUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
  expect(webUrl("http://example.com")).toBe("http://example.com/");
  for (const href of ["javascript:alert(1)", "JavaScript:alert(1)", "file:///etc/passwd", "data:text/html,<b>x</b>", "vscode://x", "notes.md", "/abs", "#top", ""])
    expect(webUrl(href)).toBeNull();
});

test("chat file paths decode once and exclude URLs, fragments and other schemes", () => {
  expect(chatFilePath("/tmp/demo%20video.mp4")).toBe("/tmp/demo video.mp4");
  expect(chatFilePath("./notes%23one.md#details")).toBe("./notes#one.md");
  expect(chatFilePath("a%2520b.md")).toBe("a%20b.md");
  for (const href of ["", "#heading", "?x", "//host/share", "https://example.com", "file://host/share", "javascript:x", "data:text/plain,x", "%00", "%ZZ"])
    expect(chatFilePath(href)).toBeNull();
});

test("a terminal link opens on ⌘-click on the Mac, Ctrl-click elsewhere, never on a plain click", () => {
  const click = (mods: { metaKey?: boolean; ctrlKey?: boolean }) => ({ metaKey: false, ctrlKey: false, ...mods });
  expect(followsLink(click({ metaKey: true }), true)).toBe(true);
  expect(followsLink(click({ ctrlKey: true }), true)).toBe(false);
  expect(followsLink(click({}), true)).toBe(false);
  expect(followsLink(click({ ctrlKey: true }), false)).toBe(true);
  expect(followsLink(click({ metaKey: true }), false)).toBe(false);
  expect(followsLink(click({}), false)).toBe(false);
});
