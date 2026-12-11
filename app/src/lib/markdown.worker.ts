// marked, off the UI thread. See markdown.ts.

import { Marked } from "marked";
import { escapeHtml, highlightCode } from "./highlight";

const md = new Marked({
  renderer: {
    code({ text, lang }) {
      const info = (lang ?? "").trim().split(/\s+/)[0];
      const body = text ? highlightCode(text.replace(/\n$/, ""), info) + "\n" : "";
      return info
        ? `<pre><code class="language-${escapeHtml(info)}">${body}</code></pre>\n`
        : `<pre><code>${body}</code></pre>\n`;
    },
  },
});

self.onmessage = (e: MessageEvent<string>) => {
  try {
    self.postMessage({ html: md.parse(e.data, { async: false }) });
  } catch (err) {
    // marked appends a line asking to report the error upstream; the first line is the reason.
    self.postMessage({ error: String(err instanceof Error ? err.message : err).split("\n")[0] });
  }
};
