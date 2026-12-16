import type { Harness, Pill } from "../lib/api";

const STRIP_PREFIX_HARNESSES = new Set<Harness>(["claude", "antigravity", "codex"]);

/** Strip redundant provider prefix (e.g. "AGY · Neon" -> "Neon") when a harness logo is shown. */
export function shortPillText(pill: Pick<Pill, "harness" | "text">): string {
  if (!STRIP_PREFIX_HARNESSES.has(pill.harness)) return pill.text;
  const sep = pill.text.indexOf(" · ");
  if (sep < 0) return pill.text;
  const rest = pill.text.slice(sep + 3).trim();
  return rest.length > 0 ? rest : pill.text;
}

/** Inline SVG markup for a session harness logo, for DOM built outside React (chips, composer pills). */
export function harnessLogoSvg(harness: Harness | undefined, size = 12): string {
  switch (harness) {
    case "claude":
      return `<svg class="harness-logo" width="${size}" height="${size}" viewBox="0 0 16 16" aria-hidden="true"><g stroke="currentColor" stroke-width="1.55" stroke-linecap="round"><line x1="8" y1="1.5" x2="8" y2="14.5"/><line x1="1.5" y1="8" x2="14.5" y2="8"/><line x1="3.55" y1="3.55" x2="12.45" y2="12.45"/><line x1="12.45" y1="3.55" x2="3.55" y2="12.45"/></g><circle cx="8" cy="8" r="2.2" fill="currentColor"/></svg>`;
    case "antigravity":
      return `<svg class="harness-logo" width="${size}" height="${size}" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.2C8 4.95 11.05 8 14.8 8C11.05 8 8 11.05 8 14.8C8 11.05 4.95 8 1.2 8C4.95 8 8 4.95 8 1.2Z" fill="currentColor"/></svg>`;
    case "codex":
      return `<svg class="harness-logo" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.75 9.01L9.75 3.7A2.3 2.3 0 1 0 5.26 4.4M8 10.02L12.6 7.37A2.3 2.3 0 1 0 9.75 3.83M6.25 9.01L10.85 11.67A2.3 2.3 0 1 0 12.49 7.43M6.25 6.99L6.25 12.3A2.3 2.3 0 1 0 10.74 11.6M8 5.98L3.4 8.63A2.3 2.3 0 1 0 6.25 12.17M9.75 6.99L5.15 4.33A2.3 2.3 0 1 0 3.51 8.57"/></svg>`;
    case "glm":
      return `<svg class="harness-logo" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.25 3.25H12.75L3.25 12.75H12.75"/></svg>`;
    case "shell":
    case "run":
      return `<svg class="harness-logo" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.25L6.75 8L2.5 11.75M8.25 11.75H13.5"/></svg>`;
    case "custom":
    default:
      return "";
  }
}

/** Crisp inline vector logo for a session harness, tinted via currentColor. */
export function HarnessLogo({ harness, size = 12 }: { harness: Harness; size?: number }) {
  switch (harness) {
    case "claude":
      return (
        <svg className="harness-logo" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
          <g stroke="currentColor" strokeWidth="1.55" strokeLinecap="round">
            <line x1="8" y1="1.5" x2="8" y2="14.5" />
            <line x1="1.5" y1="8" x2="14.5" y2="8" />
            <line x1="3.55" y1="3.55" x2="12.45" y2="12.45" />
            <line x1="12.45" y1="3.55" x2="3.55" y2="12.45" />
          </g>
          <circle cx="8" cy="8" r="2.2" fill="currentColor" />
        </svg>
      );
    case "antigravity":
      return (
        <svg className="harness-logo" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
          <path
            d="M8 1.2C8 4.95 11.05 8 14.8 8C11.05 8 8 11.05 8 14.8C8 11.05 4.95 8 1.2 8C4.95 8 8 4.95 8 1.2Z"
            fill="currentColor"
          />
        </svg>
      );
    case "codex":
      return (
        <svg
          className="harness-logo"
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.25"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M9.75 9.01L9.75 3.7A2.3 2.3 0 1 0 5.26 4.4M8 10.02L12.6 7.37A2.3 2.3 0 1 0 9.75 3.83M6.25 9.01L10.85 11.67A2.3 2.3 0 1 0 12.49 7.43M6.25 6.99L6.25 12.3A2.3 2.3 0 1 0 10.74 11.6M8 5.98L3.4 8.63A2.3 2.3 0 1 0 6.25 12.17M9.75 6.99L5.15 4.33A2.3 2.3 0 1 0 3.51 8.57" />
        </svg>
      );
    case "glm":
      return (
        <svg
          className="harness-logo"
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3.25 3.25H12.75L3.25 12.75H12.75" />
        </svg>
      );
    case "shell":
    case "run":
      return (
        <svg
          className="harness-logo"
          width={size}
          height={size}
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M2.5 4.25L6.75 8L2.5 11.75M8.25 11.75H13.5" />
        </svg>
      );
    case "custom":
    default:
      return null;
  }
}
