// Markdown to HTML, in a worker. The files pane shows any repo's Markdown, and marked can be made
// to take minutes (it's quadratic on long runs of emphasis like "_a _a _a …") or to recurse until
// the stack runs out (thousands of nested ">"). On the UI thread that freezes every terminal, or
// throws during render and blanks the window. In a worker, a parse that runs past the limit or
// fails catastrophically only rejects, and that worker is thrown away; clean completions return
// the worker to a small idle pool so subsequent parses avoid worker startup overhead.

export const MAX_CHARS = 1_000_000; // the HTML is sanitized on the UI thread, so bound it too
export const TIME_LIMIT_MS = 5000;
const MAX_IDLE_WORKERS = 4;

type PoolWorker = Worker & { ref?: () => void; unref?: () => void };

const idleWorkers: PoolWorker[] = [];

function leaseWorker(): PoolWorker {
  const worker = idleWorkers.pop();
  if (worker) {
    worker.ref?.();
    return worker;
  }
  return new Worker(new URL("./markdown.worker.ts", import.meta.url), { type: "module" }) as PoolWorker;
}

function releaseWorker(worker: PoolWorker) {
  worker.onmessage = null;
  worker.onerror = null;
  if (idleWorkers.length < MAX_IDLE_WORKERS) {
    worker.unref?.();
    idleWorkers.push(worker);
  } else {
    worker.terminate();
  }
}

export function parseMarkdown(text: string, signal?: AbortSignal, limit = TIME_LIMIT_MS): Promise<string> {
  if (text.length > MAX_CHARS) return Promise.reject(new Error("it's too big to render"));
  if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const worker = leaseWorker();
    let done = false;
    const finish = (recycle: boolean, fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (recycle) {
        releaseWorker(worker);
      } else {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
      }
      fn();
    };
    const abort = () => finish(false, () => reject(new DOMException("Aborted", "AbortError")));
    const timer = setTimeout(() => finish(false, () => reject(new Error("it took too long to render"))), limit);
    worker.onmessage = (e: MessageEvent<{ html?: string; error?: string }>) =>
      finish(true, () => (e.data.error === undefined ? resolve(e.data.html!) : reject(new Error(e.data.error))));
    worker.onerror = (e) => finish(false, () => reject(new Error(e.message || "the renderer failed")));
    signal?.addEventListener("abort", abort);
    worker.postMessage(text);
  });
}
