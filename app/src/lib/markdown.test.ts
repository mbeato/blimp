import { expect, test } from "bun:test";
import { MAX_CHARS, parseMarkdown } from "./markdown";

test("parses Markdown to HTML", async () => {
  expect(await parseMarkdown("# Hi\n\n*there*")).toContain("<h1>Hi</h1>");
});

test("a parse past the time limit rejects without blocking this thread", async () => {
  // Quadratic in marked: seconds of work for 59 KB.
  const start = Date.now();
  let ticks = 0;
  const tick = setInterval(() => ticks++, 20);
  const err = await parseMarkdown("_a ".repeat(20000), undefined, 300).catch((e) => e);
  clearInterval(tick);
  expect(String(err)).toContain("too long");
  expect(Date.now() - start).toBeLessThan(2000);
  expect(ticks).toBeGreaterThan(5);
});

test("a parse that throws rejects with its message", async () => {
  // Deep enough to overflow the stack of any engine.
  const err = await parseMarkdown(">".repeat(200_000) + " a").catch((e) => e);
  expect((err as Error).message).toBe("Maximum call stack size exceeded.");
});

test("text over the size limit is refused up front", async () => {
  expect(String(await parseMarkdown("a".repeat(MAX_CHARS + 1)).catch((e) => e))).toContain("too big");
});

test("aborting stops the parse", async () => {
  const ac = new AbortController();
  const p = parseMarkdown("_a ".repeat(20000), ac.signal);
  ac.abort();
  expect(((await p.catch((e) => e)) as Error).name).toBe("AbortError");
});

test("reuses idle workers across parses, and terminates on timeout or abort", async () => {
  const OrigWorker = globalThis.Worker;
  let created = 0;
  let terminated = 0;
  class TrackedWorker extends OrigWorker {
    constructor(url: string | URL, opts?: WorkerOptions) {
      super(url, opts);
      created++;
    }
    override terminate() {
      terminated++;
      return super.terminate();
    }
  }
  globalThis.Worker = TrackedWorker as typeof Worker;
  try {
    expect(await parseMarkdown("# One")).toContain("<h1>One</h1>");
    const afterFirst = created;
    expect(afterFirst).toBeLessThanOrEqual(1);
    expect(await parseMarkdown("# Two")).toContain("<h1>Two</h1>");
    expect(await parseMarkdown("# Three")).toContain("<h1>Three</h1>");
    expect(created).toBe(afterFirst);
    expect(terminated).toBe(0);

    // An error caught inside the worker returns cleanly and leaves the worker reusable.
    const err = await parseMarkdown(">".repeat(200_000) + " a").catch((e) => e);
    expect((err as Error).message).toBe("Maximum call stack size exceeded.");
    expect(terminated).toBe(0);
    expect(await parseMarkdown("# After error")).toContain("<h1>After error</h1>");
    expect(created).toBe(afterFirst);

    // Timeout terminates the stuck worker.
    const timedOut = await parseMarkdown("_a ".repeat(20000), undefined, 100).catch((e) => e);
    expect(String(timedOut)).toContain("too long");
    expect(terminated).toBe(1);

    // Abort terminates the in-flight worker.
    const ac = new AbortController();
    const p = parseMarkdown("_a ".repeat(20000), ac.signal);
    ac.abort();
    expect(((await p.catch((e) => e)) as Error).name).toBe("AbortError");
    expect(terminated).toBe(2);

    // At most 4 idle workers are kept in the pool; overflow workers are terminated.
    const beforeBurst = created;
    const beforeBurstTerminated = terminated;
    await Promise.all(Array.from({ length: 5 }, (_, i) => parseMarkdown(`# Item ${i}`)));
    expect(created - beforeBurst).toBe(5);
    expect(terminated - beforeBurstTerminated).toBe(1);
    await Promise.all(Array.from({ length: 4 }, (_, i) => parseMarkdown(`# Reuse ${i}`)));
    expect(created - beforeBurst).toBe(5);
    expect(terminated - beforeBurstTerminated).toBe(1);
  } finally {
    globalThis.Worker = OrigWorker;
  }
});
