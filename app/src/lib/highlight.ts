// Syntax highlighting for fenced code blocks in the Markdown worker (markdown.worker.ts).
// Imports highlight.js core + 16 explicit grammars (never full highlight.js) and remaps hljs-*
// classes onto blimp's 6 Quiet Document token classes (tk, ts, tn, tf, tt, tc) plus diff lines
// (td-add, td-del).

import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import go from "highlight.js/lib/languages/go";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("python", python);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("swift", swift);
hljs.registerLanguage("go", go);
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("json", json);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("css", css);
hljs.registerLanguage("yaml", yaml);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cpp", cpp);

hljs.registerAliases(["shell", "console"], { languageName: "bash" });
hljs.registerAliases(["h"], { languageName: "cpp" });

const MAX_HIGHLIGHT_CHARS = 50_000;

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ESC[c]);
}

const CLASS_MAP: Record<string, string> = {
  "hljs-keyword": "tk",
  "hljs-built_in": "tk",
  "hljs-literal": "tk",
  "hljs-meta": "tk",
  "hljs-tag": "tk",
  "hljs-name": "tk",
  "hljs-selector-tag": "tk",
  "hljs-operator": "tk",

  "hljs-string": "ts",
  "hljs-regexp": "ts",
  "hljs-symbol": "ts",
  "hljs-bullet": "ts",
  "hljs-template-tag": "ts",
  "hljs-template-variable": "ts",

  "hljs-number": "tn",
  "hljs-attr": "tn",
  "hljs-attribute": "tn",
  "hljs-property": "tn",

  "hljs-title": "tf",
  "hljs-section": "tf",

  "hljs-type": "tt",
  "hljs-class": "tt",
  "hljs-selector-class": "tt",
  "hljs-selector-id": "tt",

  "hljs-comment": "tc",
  "hljs-doctag": "tc",
  "hljs-quote": "tc",
};

function mapClass(cls: string): string | null {
  const parts = cls.split(/\s+/);
  const first = parts[0];
  if (first === "hljs-title") return parts.includes("class_") ? "tt" : "tf";
  return CLASS_MAP[first] ?? null;
}

// hljs only ever emits `<span class="...">` and `</span>` around escaped text. Remap known classes
// to blimp's token classes and strip unmapped wrapper spans cleanly without altering any text.
function remapClasses(html: string): string {
  const kept: boolean[] = [];
  return html.replace(/<span class="([^"]+)">|<\/span>/g, (_m, cls: string | undefined) => {
    if (cls !== undefined) {
      const mapped = mapClass(cls);
      kept.push(mapped !== null);
      return mapped ? `<span class="${mapped}">` : "";
    }
    return kept.pop() ? "</span>" : "";
  });
}

function highlightDiff(code: string): string {
  return code
    .split("\n")
    .map((line) => {
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ")) {
        return `<span class="tc">${escapeHtml(line)}</span>`;
      }
      if (line.startsWith("@@")) return `<span class="tk">${escapeHtml(line)}</span>`;
      if (line.startsWith("+")) return `<span class="td-add">${escapeHtml(line)}</span>`;
      if (line.startsWith("-")) return `<span class="td-del">${escapeHtml(line)}</span>`;
      return escapeHtml(line);
    })
    .join("\n");
}

export function highlightCode(code: string, lang: string | undefined): string {
  const name = (lang ?? "").trim().toLowerCase().split(/\s+/)[0];
  if (!name || code.length > MAX_HIGHLIGHT_CHARS) return escapeHtml(code);
  if (name === "diff" || name === "patch") return highlightDiff(code);
  if (!hljs.getLanguage(name)) return escapeHtml(code);
  return remapClasses(hljs.highlight(code, { language: name, ignoreIllegals: true }).value);
}
