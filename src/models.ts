import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { antigravityModelLabel } from "./antigravity";
import { codexAuthFile, codexDir, codexModelLabel, codexModels } from "./codex";
import { HttpError } from "./files";
import {
  customKindModel,
  harnessOf,
  isAntigravityKind,
  isClaudeKind,
  kindsFile,
  listKinds,
  modelLabel,
  pillFor,
  readKindsFile,
} from "./kinds";

export type SwitchHarness = "claude" | "glm" | "antigravity" | "codex";

export const CLAUDE_AGY_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

const EFFORT_LABELS: Record<EffortLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

export function isValidEffort(e: unknown): e is EffortLevel {
  return typeof e === "string" && (EFFORT_LEVELS as readonly string[]).includes(e);
}

export function effortsForHarness(h: SwitchHarness): readonly EffortLevel[] {
  if (h === "claude" || h === "antigravity") return CLAUDE_AGY_EFFORTS;
  if (h === "codex") return EFFORT_LEVELS;
  return [];
}

export function effortsForModel(harness: SwitchHarness, model: string | undefined, home = homedir()): readonly EffortLevel[] {
  if (harness !== "codex") return effortsForHarness(harness);
  const norm = model?.trim().toLowerCase();
  if (!norm) return CLAUDE_AGY_EFFORTS;
  const match = codexModels(codexDir(home)).find(
    (m) => m.slug.toLowerCase() === norm || m.label.toLowerCase() === norm,
  );
  return match ? match.efforts : CLAUDE_AGY_EFFORTS;
}

export function effortMap(): Record<SwitchHarness, EffortLevel[]> {
  return {
    claude: [...CLAUDE_AGY_EFFORTS],
    antigravity: [...CLAUDE_AGY_EFFORTS],
    codex: [...EFFORT_LEVELS],
    glm: [],
  };
}

export function clampEffort(
  effort: string | undefined,
  harness: SwitchHarness,
  supported?: readonly EffortLevel[],
): EffortLevel | undefined {
  const allowed = supported ?? effortsForHarness(harness);
  if (!allowed.length || typeof effort !== "string") return undefined;
  const norm = effort.trim().toLowerCase();
  if (!norm) return undefined;
  const ranked = EFFORT_LEVELS.filter((l) => allowed.includes(l));
  if (!ranked.length) return undefined;
  if (norm === "none") return ranked[0];
  if (!isValidEffort(norm)) return undefined;
  if (ranked.includes(norm)) return norm;
  const targetRank = EFFORT_LEVELS.indexOf(norm);
  let below: EffortLevel | undefined;
  for (const candidate of ranked) {
    if (EFFORT_LEVELS.indexOf(candidate) < targetRank) below = candidate;
  }
  return below ?? ranked[0];
}

export function effortShortLabel(effort: EffortLevel): string {
  return EFFORT_LABELS[effort];
}

export type SwitchModelOption = {
  kind: string;
  model?: string;
  label: string;
  pill: string;
  efforts?: EffortLevel[];
};

export type SwitchModelGroup = {
  harness: SwitchHarness;
  label: string;
  options: SwitchModelOption[];
};

const MODEL_RE = /^[A-Za-z0-9._\[\]-]{1,60}$/;
export const isValidModelId = (model: unknown): model is string =>
  typeof model === "string" && MODEL_RE.test(model) && !model.startsWith("-");

const CLAUDE_MODELS: { model: string; label: string }[] = [
  { model: "fable", label: "Fable" },
  { model: "claude-opus-5-6", label: "Opus 5.6" },
  { model: "claude-sonnet-5-6", label: "Sonnet 5.6" },
  { model: "opus", label: "Opus" },
  { model: "sonnet", label: "Sonnet" },
  { model: "haiku", label: "Haiku" },
];

const AGY_MODELS: { model: string; label: string }[] = [
  { model: "gemini-4-neon", label: "Neon" },
  { model: "gemini-4-hydrogen", label: "Hydrogen" },
  { model: "gemini-4-carbon", label: "Carbon" },
];

export function listSwitchModels(have: Set<string>, home = homedir(), file = kindsFile()): SwitchModelGroup[] {
  const kinds = listKinds(have, home, file);
  const { kinds: custom, glm } = readKindsFile(file);
  const available = new Map(kinds.filter((k) => k.available && k.id !== "kinds.json").map((k) => [k.id, k]));

  const claudeOpts: SwitchModelOption[] = [];
  if (available.has("claude")) {
    for (const m of CLAUDE_MODELS) {
      claudeOpts.push({ kind: "claude", model: m.model, label: m.label, pill: pillFor("claude", m.model, custom, glm.model).text });
    }
  }

  const agyOpts: SwitchModelOption[] = [];
  if (available.has("antigravity")) {
    for (const m of AGY_MODELS) {
      agyOpts.push({ kind: "antigravity", model: m.model, label: m.label, pill: pillFor("antigravity", m.model, custom, glm.model).text });
    }
  }

  const glmOpts: SwitchModelOption[] = [];
  if (available.has("claude-glm")) {
    const main = glm.model || "GLM-5.3";
    const fast = glm.fast || "GLM-5.3-Flash";
    glmOpts.push({ kind: "claude-glm", model: main, label: pillFor("claude-glm", main, custom, glm.model).text, pill: pillFor("claude-glm", main, custom, glm.model).text });
    if (fast && fast !== main) {
      glmOpts.push({ kind: "claude-glm", model: fast, label: pillFor("claude-glm", fast, custom, glm.model).text, pill: pillFor("claude-glm", fast, custom, glm.model).text });
    }
  }

  const codexOpts: SwitchModelOption[] = [];
  if (available.has("codex") && existsSync(codexAuthFile(home))) {
    for (const m of codexModels(codexDir(home))) {
      codexOpts.push({
        kind: "codex",
        model: m.slug,
        label: m.label,
        pill: pillFor("codex", m.slug, custom, glm.model).text,
        efforts: m.efforts,
      });
    }
  }

  for (const c of custom) {
    if (!available.has(c.id)) continue;
    const h = harnessOf(c.id, custom);
    if (h === "claude") {
      const m = customKindModel(c.command);
      claudeOpts.push({ kind: c.id, ...(m && { model: m }), label: c.label, pill: pillFor(c.id, m, custom, glm.model).text });
    } else if (h === "antigravity") {
      const m = customKindModel(c.command);
      agyOpts.push({ kind: c.id, ...(m && { model: m }), label: c.label, pill: pillFor(c.id, m, custom, glm.model).text });
    } else if (h === "glm") {
      glmOpts.push({ kind: c.id, label: c.label, pill: pillFor(c.id, undefined, custom, glm.model).text });
    }
  }

  const groups: SwitchModelGroup[] = [];
  if (claudeOpts.length) groups.push({ harness: "claude", label: "Claude", options: claudeOpts });
  if (agyOpts.length) groups.push({ harness: "antigravity", label: "Antigravity", options: agyOpts });
  if (glmOpts.length) groups.push({ harness: "glm", label: "GLM", options: glmOpts });
  if (codexOpts.length) groups.push({ harness: "codex", label: "OpenAI", options: codexOpts });
  return groups;
}

export function resolveSwitchTarget(
  kind: string,
  model: string | undefined,
  have: Set<string>,
  home = homedir(),
  file = kindsFile(),
): { kind: string; harness: SwitchHarness; model?: string; label: string } {
  if (typeof kind !== "string" || !kind.trim()) throw new HttpError(400, "target kind is required");
  const cleanKind = kind.trim();
  const cleanModel = model !== undefined ? model.trim() : undefined;
  if (cleanModel !== undefined && !isValidModelId(cleanModel)) throw new HttpError(400, "invalid model name");

  const { kinds: custom, glm } = readKindsFile(file);
  if (!isClaudeKind(cleanKind, custom) && !isAntigravityKind(cleanKind, custom) && cleanKind !== "codex") {
    throw new HttpError(400, `${cleanKind} does not support in-chat switching`);
  }
  const listed = listKinds(have, home, file).find((k) => k.id === cleanKind && k.id !== "kinds.json");
  if (!listed) throw new HttpError(400, `unknown kind: ${cleanKind}`);
  if (!listed.available) throw new HttpError(400, `${listed.label} isn't available: ${listed.note ?? "unavailable"}`);
  if (cleanKind === "codex" && !existsSync(codexAuthFile(home))) {
    throw new HttpError(400, "Codex isn't signed in");
  }

  const h = harnessOf(cleanKind, custom);
  if (h !== "claude" && h !== "glm" && h !== "antigravity" && h !== "codex") {
    throw new HttpError(400, `${cleanKind} does not support in-chat switching`);
  }
  const effectiveModel = cleanModel || (cleanKind === "claude-glm" ? glm.model || "GLM-5.3" : undefined);
  const label = pillFor(cleanKind, effectiveModel, custom, glm.model).text;
  return { kind: cleanKind, harness: h, ...(effectiveModel && { model: effectiveModel }), label };
}

export function sameTargetModel(
  current: { kind: string; harness: string; model?: string },
  target: { kind: string; harness: SwitchHarness; model?: string },
): boolean {
  if (current.kind !== target.kind) return false;
  if (!target.model) return true;
  if (!current.model) return false;
  if (current.model.toLowerCase() === target.model.toLowerCase()) return true;
  if (target.harness === "claude") return modelLabel(current.model).toLowerCase() === modelLabel(target.model).toLowerCase();
  if (target.harness === "antigravity") {
    const a = antigravityModelLabel(current.model);
    const b = antigravityModelLabel(target.model);
    return !!a && !!b && a.toLowerCase() === b.toLowerCase();
  }
  if (target.harness === "codex") {
    const a = codexModelLabel(current.model);
    const b = codexModelLabel(target.model);
    return !!a && !!b && a.toLowerCase() === b.toLowerCase();
  }
  return false;
}
