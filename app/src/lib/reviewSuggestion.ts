import { baseName } from "./files";
import { detectJob, requestLine } from "./modelAdvice";

// File mentions can supply a build scope. A person, session or explicit
// model choice should never be interpreted as a private review request.
export function reviewIntent(draft: string) {
  if (draft.length > 4000 || /(?:^|\s)\^/.test(draft)) return;
  const plain = draft.replace(/(\s)[@+`]?(?:\.\/)?([\w/-][\w./-]*\.\w+\b)/g, "$1$2");
  if (/(?:^|\s)@/.test(plain)) return;
  const job = detectJob(plain);
  if (job === "plan" && plain === draft) return "draft";
  const request = requestLine(plain);
  if (job === "build" || (job === "diagnose" && /^fix\b/.test(request)) ||
      (!job && /^(?:edit|update|change|rename|replace)\s+\w/.test(request))) return "build";
}

const safePath = (path: string) => path.length <= 256 && path.split("/").every(part => /^\w[\w.-]*$/.test(part)) &&
  !/\.(pem|key|pfx|p12|jks|kdbx)$/i.test(path);

type FileIndex = Map<string, string | null>;

// Build the index once per lookup. A duplicate name must stay ambiguous,
// even if one of the files happens to be in the repository root.
export function indexReviewFiles(files: string[]) {
  const index: FileIndex = new Map();
  function add(key: string, path: string) {
    index.set(key, index.has(key) && index.get(key) !== path ? null : path);
  }
  for (const path of files) {
    if (!safePath(path)) continue;
    const name = baseName(path);
    if (!name.includes(".")) continue;
    add(path, path);
    add(name, path);
    const source = /^([\w-]{4,})\.(?:[cm]?[jt]sx?|py|rs|go|rb|java|kt|swift|cs|cpp|php|vue|svelte)$/i.exec(name);
    if (!source) continue;
    const stem = source[1].toLowerCase().replace(/[-_]/g, "");
    if (!/^(index|main|build|test|tests|config|types)$/.test(stem)) add(stem, path);
  }
  return index;
}

// Prefer the longest whole name ("channel picker" over "picker"). Skip
// requests that name two different modules or an ambiguous module.
function namedSource(draft: string, files: FileIndex) {
  const words = requestLine(draft).split(/[^a-z\d]+/);
  let selected: string | undefined;
  for (let i = 1; i < words.length; i++) {
    let term = "";
    let match;
    for (let j = i; j < words.length; j++) {
      term += words[j];
      if (!files.has(term)) continue;
      match = files.get(term);
      i = j;
    }
    if (match === null || (match && selected && selected !== match)) return;
    if (match) selected = match;
  }
  return selected;
}

// The daemon still pins the commit and validates every blob, new path and
// size limit before any model gets the approved snapshot.
export function reviewPaths(draft: string, files: FileIndex): string[] | undefined {
  if (/```|^>|~\/|\.\w+\//m.test(draft)) return;
  const paths = new Set<string>();
  for (const match of draft.matchAll(/(?:^|[\s(`"'])([+@]?)([\w./-]*\.[a-zA-Z]\w*)\b/g)) {
    const path = match[2].replace(/^\.\//, "");
    if (!safePath(path)) return;
    const found = files.get(path);
    if (found === undefined && (match[1] === "+" || /^create\b/.test(requestLine(draft)))) paths.add("+" + path);
    else if (found && match[1] !== "+") paths.add(found);
    else return;
    if (paths.size > 12) return;
  }
  if (!paths.size) {
    const file = namedSource(draft, files);
    if (!file) return;
    paths.add(file);
  }
  const [source] = paths;
  if (paths.size === 1 && !source.startsWith("+") && /\b(?:add|write|include) (?:a )?(?:(?:regression|unit) )?tests?\b/i.test(draft)) {
    const name = baseName(source);
    const tests = ["test", "spec"].map(kind => files.get(name.replace(".", "." + kind + "."))).filter(f => f !== undefined);
    if (tests.length > 1 || tests[0] === null) return;
    if (tests[0]) paths.add(tests[0]);
    else if (/^\w[\w-]*\.[jt]sx?$/.test(name)) paths.add("+" + source.replace(/\.(\w+)$/, ".test.$1"));
  }
  return [...paths];
}
