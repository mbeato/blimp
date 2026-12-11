import { expect, test } from "bun:test";
import { highlightCode } from "./highlight";
import { parseMarkdown } from "./markdown";

const ALLOWED_CLASSES = new Set(["tk", "ts", "tn", "tf", "tt", "tc", "td-add", "td-del"]);

function decodeEntities(html: string): string {
  return html
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

function plainText(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, ""));
}

function assertValidHighlight(html: string, original: string) {
  expect(plainText(html)).toBe(original);
  expect(html).not.toContain("hljs-");
  let depth = 0;
  for (const m of html.matchAll(/<span class="([^"]+)">|<\/span>/g)) {
    if (m[1] !== undefined) {
      expect(ALLOWED_CLASSES.has(m[1])).toBe(true);
      depth++;
    } else {
      depth--;
      expect(depth).toBeGreaterThanOrEqual(0);
    }
  }
  expect(depth).toBe(0);
}

test("highlights TypeScript tokens and preserves text", () => {
  const code = `// greet user\nexport async function greet(name: string): Promise<number> {\n  class Box extends Base { x = \`hi \${name}\`; }\n  return 42;\n}`;
  const html = highlightCode(code, "ts");
  assertValidHighlight(html, code);
  expect(html).toContain('<span class="tc">// greet user</span>');
  expect(html).toContain('<span class="tk">export</span>');
  expect(html).toContain('<span class="tf">greet</span>');
  expect(html).toContain('<span class="tt">Promise</span>');
  expect(html).toContain('<span class="tt">Box</span>');
  expect(html).toContain('<span class="tt">Base</span>');
  expect(html).toContain('<span class="ts">`hi ${name}`</span>');
  expect(html).toContain('<span class="tn">42</span>');
  expect(highlightCode(code, "typescript")).toBe(html);
  expect(highlightCode(code, "tsx")).toBe(html);
});

test("highlights Python tokens and preserves text", () => {
  const code = `# fib\nclass Calc:\n    def fib(self, n: int) -> int:\n        msg = "ok"\n        return 1 if n <= 1 else fib(n - 1)`;
  const html = highlightCode(code, "py");
  assertValidHighlight(html, code);
  expect(html).toContain('<span class="tc"># fib</span>');
  expect(html).toContain('<span class="tk">class</span>');
  expect(html).toContain('<span class="tt">Calc</span>');
  expect(html).toContain('<span class="tk">def</span>');
  expect(html).toContain('<span class="tf">fib</span>');
  expect(html).toContain('<span class="ts">&quot;ok&quot;</span>');
  expect(html).toContain('<span class="tn">1</span>');
  expect(highlightCode(code, "python")).toBe(html);
});

test("highlights Shell across bash/sh/zsh/shell/console aliases", () => {
  const code = `# run tests\necho "hello $USER"\nbun test --watch`;
  for (const lang of ["bash", "sh", "zsh", "shell", "console"]) {
    const html = highlightCode(code, lang);
    assertValidHighlight(html, code);
    expect(html).toContain('<span class="tc"># run tests</span>');
    expect(html).toContain('<span class="tk">echo</span>');
    expect(html).toContain('<span class="ts">&quot;hello $USER&quot;</span>');
  }
});

test("highlights JSON without keeping punctuation spans", () => {
  const code = `{"name": "blimp", "count": 42, "ok": true, "none": null}`;
  const html = highlightCode(code, "json");
  assertValidHighlight(html, code);
  expect(html).toContain('<span class="tn">&quot;name&quot;</span>');
  expect(html).toContain('<span class="ts">&quot;blimp&quot;</span>');
  expect(html).toContain('<span class="tn">42</span>');
  expect(html).toContain('<span class="tk">true</span>');
  expect(html).toContain('<span class="tk">null</span>');
});

test("highlights diff and patch lines preserving exact newlines", () => {
  const code = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,3 +1,3 @@ export function f()",
    " const keep = 1;",
    "-const old = '<script>';",
    "+const next = '<safe>';",
    "+++",
    "---",
  ].join("\n");
  for (const lang of ["diff", "patch"]) {
    const html = highlightCode(code, lang);
    assertValidHighlight(html, code);
    expect(html).toContain('<span class="tc">diff --git a/a.ts b/a.ts</span>');
    expect(html).toContain('<span class="tc">--- a/a.ts</span>');
    expect(html).toContain('<span class="tc">+++ b/a.ts</span>');
    expect(html).toContain('<span class="tk">@@ -1,3 +1,3 @@ export function f()</span>');
    expect(html).toContain('<span class="td-del">-const old = &#39;&lt;script&gt;&#39;;</span>');
    expect(html).toContain('<span class="td-add">+const next = &#39;&lt;safe&gt;&#39;;</span>');
    expect(html).toContain('<span class="tc">+++</span>');
    expect(html).toContain('<span class="tc">---</span>');
    expect(html).not.toContain('<span class="td-add">+++');
    expect(html).not.toContain('<span class="td-del">---');
    expect(html).not.toContain("<script>");
  }
});

test("highlights all other registered languages and aliases", () => {
  const cases: [string, string][] = [
    ["js", "const x = 1;"],
    ["jsx", "const el = <div />;"],
    ["rust", 'pub fn main() { println!("hi"); }'],
    ["rs", "let x: i32 = 1;"],
    ["swift", 'struct P { let x: Int = 1 }'],
    ["go", "package main\nfunc add(a int) int { return a }"],
    ["golang", "var x = 1"],
    ["xml", '<div class="a">hi</div>'],
    ["html", '<span id="x">hi</span>'],
    ["svg", '<svg width="10"></svg>'],
    ["css", ".box { color: #fff; font-size: 12px; }"],
    ["yaml", "name: blimp\ncount: 3"],
    ["yml", "ok: true"],
    ["sql", "SELECT id FROM users WHERE active = 1;"],
    ["markdown", "# Heading\n\n> quote"],
    ["md", "# Heading"],
    ["c", "#include <stdio.h>\nint main(void) { return 0; }"],
    ["cpp", "class A { int x = 1; };"],
    ["c++", "class A {};"],
    ["cc", "int x = 1;"],
    ["h", "int x = 1;"],
    ["hpp", "class A {};"],
  ];
  for (const [lang, code] of cases) {
    const html = highlightCode(code, lang);
    assertValidHighlight(html, code);
    expect(html).toContain("<span class=");
  }
});

test("normalizes language names with case and extra info", () => {
  const html = highlightCode("const x = 1;", "  TS  title=demo");
  assertValidHighlight(html, "const x = 1;");
  expect(html).toContain('<span class="tk">const</span>');
});

test("unknown and empty languages return escaped plain text", () => {
  const raw = `<script>alert("x" & 'y')</script>`;
  for (const lang of [undefined, "", "   ", "unknownlang", "brainfuck"]) {
    const html = highlightCode(raw, lang);
    expect(html).toBe("&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;");
    expect(html).not.toContain("<span");
    expect(plainText(html)).toBe(raw);
  }
});

test("escapes HTML in highlighted code blocks", () => {
  const raw = `const html = "<script>alert(1)</script>";`;
  const html = highlightCode(raw, "ts");
  assertValidHighlight(html, raw);
  expect(html).not.toContain("<script>");

  const xmlRaw = `<script>alert("x")</script>`;
  const xmlHtml = highlightCode(xmlRaw, "html");
  assertValidHighlight(xmlHtml, xmlRaw);
  expect(xmlHtml).not.toContain("<script>");
});

test("skips highlighting for oversized code blocks", () => {
  const big = "const x = 1;\n".repeat(5000); // > 50_000 chars
  const html = highlightCode(big, "ts");
  expect(html).not.toContain("<span");
  expect(plainText(html)).toBe(big);
});

test("parseMarkdown highlights fenced code and preserves trailing newline", async () => {
  const md = "Run **this**:\n\n```sh\nbun test --watch\necho done\n```";
  const html = await parseMarkdown(md);
  const match = html.match(/<pre><code class="language-sh">([\s\S]*?)<\/code><\/pre>/);
  expect(match).not.toBeNull();
  const inner = match![1];
  expect(inner).toContain('<span class="tk">echo</span>');
  expect(plainText(inner)).toBe("bun test --watch\necho done\n");
});

test("parseMarkdown handles plain, empty, and quoted-lang code blocks", async () => {
  const plain = await parseMarkdown("```\n<script>x</script>\n```");
  expect(plain).toBe("<pre><code>&lt;script&gt;x&lt;/script&gt;\n</code></pre>\n");

  const empty = await parseMarkdown("```ts\n```");
  expect(empty).toBe('<pre><code class="language-ts"></code></pre>\n');

  const quoted = await parseMarkdown('```ts"onclick="alert(1)\nconst x = 1\n```');
  expect(quoted).toContain('<pre><code class="language-ts&quot;onclick=&quot;alert(1)">');
  expect(quoted).not.toContain('onclick="alert');
});
