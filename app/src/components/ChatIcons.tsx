// The chat's small line icons (16-unit grid, 1.5 strokes in the text's colour), drawn as the mockup's
// (docs/superpowers/specs/chat-quiet-document/a.html).

const PATHS = {
  server: <><rect x="1.5" y="2.5" width="13" height="11" rx="2" /><path d="M1.5 8h13M4.5 5.25H5m-.5 5.5H5" /></>,
  reply: <path d="M6.5 3 2 7l4.5 4V8.5c4 0 6 1.4 7.5 4.5-.3-5-2.6-7.5-7.5-7.5z" />,
  lock: <><rect x="3" y="7" width="10" height="7" rx="1.5" /><path d="M5 7V5a3 3 0 0 1 6 0v2" /></>,
  pin: <path d="M5 2.25h6l-.8 4L12 8.5v1.25H4V8.5l1.8-2.25zM8 9.75v4.5" />,
  archive: <><rect x="2" y="2.5" width="12" height="3.5" rx="1" /><path d="M3.25 6v7.5h9.5V6M6.5 9h3" /></>,
  move: <path d="M1.75 3.5H6L7.5 5h6.75v8H1.75zM6 9h4M8.5 7.25L10.25 9 8.5 10.75" />,
  branch: <><circle cx="4" cy="12" r="2" /><circle cx="12" cy="4" r="2" /><path d="M4 2v8m8-4a6 6 0 0 1-6 6" /></>,
  person: <><circle cx="8" cy="5" r="3" /><path d="M2.75 14a5.25 4 0 0 1 10.5 0" /></>,
  bot: <><path d="M8 1.5v3M1 8.5h1.5m11 0H15M6 8v1m4-1v1" /><rect x="2.5" y="4.5" width="11" height="8.5" rx="2" /></>,
  plus: <path d="M8 2.5v11M2.5 8h11" />,
  close: <path d="m3.75 3.75 8.5 8.5m0-8.5-8.5 8.5" />,
  read: <><path d="M4 1.75h5.5L12.5 4.75v9.5H4z" /><path d="M9.25 1.75v3.25h3.25M6 8h4.5M6 10.75h4.5" /></>,
  edit: <><path d="M10.5 2.5l3 3L6 13H3v-3z" /><path d="M9 4l3 3" /></>,
  run: <path d="M5 3.25v9.5L12.5 8z" />,
  web: <><circle cx="8" cy="8" r="6.25" /><path d="M1.75 8h12.5M8 1.75c2 2 2.75 4 2.75 6.25S10 12.25 8 14.25C6 12.25 5.25 10.25 5.25 8S6 3.75 8 1.75z" /></>,
  search: <><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5l3.5 3.5" /></>,
  fail: <><circle cx="8" cy="8" r="6.25" /><path d="M5.75 5.75l4.5 4.5M10.25 5.75l-4.5 4.5" /></>,
  check: <path d="M3 8.5l3.25 3.25L13 4.75" />,
  agent: <><circle cx="4" cy="4" r="1.75" /><circle cx="12" cy="4" r="1.75" /><circle cx="8" cy="12.25" r="1.75" /><path d="M4 5.75c0 3 4 3 4 4.75M12 5.75c0 3-4 3-4 4.75" /></>,
  msg: <path d="M2.25 3.25h11.5v8H7L4 13.75v-2.5H2.25z" />,
  copy: <><rect x="5.25" y="5.25" width="8.5" height="8.5" rx="1.5" /><path d="M10.75 5.25V3.75a1.5 1.5 0 0 0-1.5-1.5h-5.5a1.5 1.5 0 0 0-1.5 1.5v5.5a1.5 1.5 0 0 0 1.5 1.5h1.5" /></>,
  md: <><rect x="1.75" y="3.5" width="12.5" height="9" rx="1.5" /><path d="M4.25 10.25v-4.5l1.75 2 1.75-2v4.5M10.75 5.75v4.5M9.25 8.75l1.5 1.5 1.5-1.5" /></>,
  clip: <path d="M13 7.5l-5.25 5.25a3.18 3.18 0 0 1-4.5-4.5L8.75 2.75a2.12 2.12 0 0 1 3 3L6.5 11a1.06 1.06 0 0 1-1.5-1.5l4.75-4.75" />,
  up: <path d="M8 13V3.5M4 7.5l4-4 4 4" />,
  down: <path d="M8 3v9.5M4 8.5l4 4 4-4" />,
  stop: <rect x="4.5" y="4.5" width="7" height="7" rx="1.25" fill="currentColor" stroke="none" />,
  chev: <path d="M6 3.5L10.5 8 6 12.5" />,
  clock: <><circle cx="8" cy="8" r="6.25" /><path d="M8 4.75V8l2.25 1.5" /></>,
  dot: <circle cx="8" cy="8" r="2" />,
  visual: <><rect x="2" y="3" width="12" height="10" rx="1.5" /><path d="M2 6h12" /></>,
};

export type IconName = keyof typeof PATHS;

export function Icon(props: { name: IconName; className?: string }) {
  return (
    <svg className={"chat-i" + (props.className ? " " + props.className : "")} viewBox="0 0 16 16" aria-hidden>
      {PATHS[props.name]}
    </svg>
  );
}

// The same icons as markup, for what's built outside React (a code block's Copy / Start with buttons in Claude's text).
export const COPY_SVG =
  '<svg class="chat-i" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.25" y="5.25" width="8.5" height="8.5" rx="1.5"/><path d="M10.75 5.25V3.75a1.5 1.5 0 0 0-1.5-1.5h-5.5a1.5 1.5 0 0 0-1.5 1.5v5.5a1.5 1.5 0 0 0 1.5 1.5h1.5"/></svg>';
export const CHEVRON_DOWN_SVG =
  '<svg class="chat-i chat-start-chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';

// A tool's icon on the rail, by its name.
export function toolIcon(name: string, error?: boolean): IconName {
  if (error) return "fail";
  if (name === "Read") return "read";
  if (/^(Edit|MultiEdit|NotebookEdit|Write)$/.test(name)) return "edit";
  if (name === "Bash") return "run";
  if (name === "Grep" || name === "Glob") return "search";
  if (name === "WebFetch" || name === "WebSearch") return "web";
  if (name === "Agent" || name === "Task") return "agent";
  return "dot";
}
