import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type Ref,
} from "react";
import type { Harness } from "../lib/api";
import { pastedImages } from "../lib/transfers";
import { harnessLogoSvg } from "./HarnessLogo";

export type ComposerSessionRef = {
  name: string;
  title: string;
  harness?: Harness;
};

export type ComposerToken =
  | { kind: "text"; text: string; start: number; end: number }
  | { kind: "session"; ref: string; name: string; title: string; harness?: Harness; start: number; end: number };

export type ComposerInputHandle = {
  focus: () => void;
  setSelectionRange: (start: number, end?: number) => void;
  getSelectionRange: () => { start: number; end: number };
  readonly value: string;
  readonly el: HTMLDivElement | null;
};

const isIdentChar = (ch: string): boolean => /[A-Za-z0-9_-]/.test(ch);
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Splits composer text into plain segments and explicit `^<name>` session pill tokens. */
export function parseComposerTokens(text: string, refs: ReadonlyMap<string, ComposerSessionRef>): ComposerToken[] {
  if (!text) return [];
  if (refs.size === 0 || !text.includes("^")) {
    return [{ kind: "text", text, start: 0, end: text.length }];
  }
  const names = [...refs.keys()].filter(Boolean).sort((a, b) => b.length - a.length);
  if (names.length === 0) {
    return [{ kind: "text", text, start: 0, end: text.length }];
  }
  const re = new RegExp(`\\^(${names.map(escapeRe).join("|")})`, "g");
  const out: ComposerToken[] = [];
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const start = m.index;
    const end = start + m[0].length;
    if (start > 0 && isIdentChar(text[start - 1])) continue;
    if (end < text.length && isIdentChar(text[end])) continue;
    const name = m[1];
    const info = refs.get(name);
    if (!info) continue;
    if (start > cursor) {
      out.push({ kind: "text", text: text.slice(cursor, start), start: cursor, end: start });
    }
    out.push({
      kind: "session",
      ref: m[0],
      name,
      title: info.title || name,
      ...(info.harness ? { harness: info.harness } : {}),
      start,
      end,
    });
    cursor = end;
  }
  if (cursor < text.length) {
    out.push({ kind: "text", text: text.slice(cursor), start: cursor, end: text.length });
  }
  return out;
}

/** Removes a session pill span `[start, end)` from `text`, tidying a single extra space if present. */
export function removeSessionToken(text: string, start: number, end: number): { text: string; caret: number } {
  let removeEnd = end;
  if (text[removeEnd] === " " && (start === 0 || text[start - 1] === " " || text[start - 1] === "\n")) {
    removeEnd += 1;
  }
  return {
    text: text.slice(0, start) + text.slice(removeEnd),
    caret: start,
  };
}

/** Finds a session pill immediately adjacent to a collapsed caret for atomic Backspace/Delete. */
export function adjacentSessionToken(
  tokens: ComposerToken[],
  caret: number,
  dir: "backward" | "forward",
): Extract<ComposerToken, { kind: "session" }> | null {
  for (const tok of tokens) {
    if (tok.kind !== "session") continue;
    if (dir === "backward" && tok.end === caret) return tok;
    if (dir === "forward" && tok.start === caret) return tok;
  }
  return null;
}

const ZERO_WIDTH = /\u200B/g;
const BLOCK_TAGS = new Set(["DIV", "P", "LI"]);

function nodeLength(node: Node, root: HTMLElement, siblingIndex: number): number {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.nodeValue ?? "").replace(ZERO_WIDTH, "").length;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return 0;
  const el = node as HTMLElement;
  if (el.dataset.ref) return el.dataset.ref.length;
  if (el.tagName === "BR") {
    if (el.dataset.sentinel === "1") return 0;
    if (el.parentNode === root && root.childNodes.length === 1) return 0;
    if (
      el.parentNode &&
      el.parentNode !== root &&
      el.parentNode.childNodes.length === 1 &&
      BLOCK_TAGS.has((el.parentNode as HTMLElement).tagName)
    ) {
      return 0;
    }
    return 1;
  }
  let len = BLOCK_TAGS.has(el.tagName) && siblingIndex > 0 ? 1 : 0;
  for (let i = 0; i < el.childNodes.length; i++) {
    len += nodeLength(el.childNodes[i], root, i);
  }
  return len;
}

/** Serializes the composer's contenteditable DOM back into the canonical plain string. */
export function serializeComposerDom(root: HTMLElement): string {
  const parts: string[] = [];
  const walk = (parent: Node) => {
    for (let i = 0; i < parent.childNodes.length; i++) {
      const child = parent.childNodes[i];
      if (child.nodeType === Node.TEXT_NODE) {
        const clean = (child.nodeValue ?? "").replace(ZERO_WIDTH, "");
        if (clean) parts.push(clean);
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as HTMLElement;
      if (el.dataset.ref) {
        parts.push(el.dataset.ref);
        continue;
      }
      if (el.tagName === "BR") {
        if (el.dataset.sentinel === "1") continue;
        if (parent === root && root.childNodes.length === 1) continue;
        // Inside an empty block like <div><br></div>, the block itself represents the line boundary.
        if (parent !== root && parent.childNodes.length === 1 && BLOCK_TAGS.has((parent as HTMLElement).tagName)) continue;
        parts.push("\n");
        continue;
      }
      if (BLOCK_TAGS.has(el.tagName)) {
        if (i > 0) parts.push("\n");
        walk(el);
        continue;
      }
      walk(el);
    }
  };
  walk(root);
  return parts.join("");
}

function offsetToCanonical(root: HTMLElement, targetNode: Node, targetOffset: number): number {
  let pos = 0;
  let found = false;

  const walk = (parent: Node) => {
    if (found) return;
    if (parent === targetNode) {
      for (let i = 0; i < targetOffset && i < parent.childNodes.length; i++) {
        pos += nodeLength(parent.childNodes[i], root, i);
      }
      found = true;
      return;
    }
    for (let i = 0; i < parent.childNodes.length; i++) {
      if (found) return;
      const child = parent.childNodes[i];
      if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child as HTMLElement;
        if (el.dataset.ref) {
          if (child === targetNode) {
            pos += targetOffset === 0 ? 0 : el.dataset.ref.length;
            found = true;
            return;
          }
          if (el.contains(targetNode)) {
            pos += el.dataset.ref.length;
            found = true;
            return;
          }
          pos += el.dataset.ref.length;
          continue;
        }
      }
      if (child === targetNode) {
        if (child.nodeType === Node.TEXT_NODE) {
          const raw = (child.nodeValue ?? "").slice(0, targetOffset);
          pos += raw.replace(ZERO_WIDTH, "").length;
        } else {
          if (child.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.has((child as HTMLElement).tagName) && i > 0) {
            pos += 1;
          }
          for (let j = 0; j < targetOffset && j < child.childNodes.length; j++) {
            pos += nodeLength(child.childNodes[j], root, j);
          }
        }
        found = true;
        return;
      }
      if (child.nodeType === Node.TEXT_NODE) {
        pos += (child.nodeValue ?? "").replace(ZERO_WIDTH, "").length;
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const el = child as HTMLElement;
      if (el.tagName === "BR") {
        if (el.dataset.sentinel === "1") continue;
        if (parent === root && root.childNodes.length === 1) continue;
        if (parent !== root && parent.childNodes.length === 1 && BLOCK_TAGS.has((parent as HTMLElement).tagName)) continue;
        pos += 1;
        continue;
      }
      if (BLOCK_TAGS.has(el.tagName)) {
        if (i > 0) pos += 1;
        walk(el);
        continue;
      }
      walk(el);
    }
  };

  walk(root);
  return pos;
}

function hasNonCanonicalDom(root: HTMLElement, value: string): boolean {
  if (value === "") return root.childNodes.length > 0;
  for (let i = 0; i < root.childNodes.length; i++) {
    const child = root.childNodes[i];
    if (child.nodeType === Node.TEXT_NODE) continue;
    if (child.nodeType !== Node.ELEMENT_NODE) return true;
    const el = child as HTMLElement;
    if (el.dataset.ref) continue;
    if (el.tagName === "BR" && el.dataset.sentinel === "1" && i === root.childNodes.length - 1) continue;
    return true;
  }
  return false;
}

export function readComposerSelection(root: HTMLElement): { start: number; end: number } | null {
  if (typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const start = offsetToCanonical(root, range.startContainer, range.startOffset);
  const end = range.collapsed ? start : offsetToCanonical(root, range.endContainer, range.endOffset);
  return start <= end ? { start, end } : { start: end, end: start };
}

function resolveDomPoint(root: HTMLElement, target: number): { node: Node; offset: number } {
  let pos = 0;
  const children = root.childNodes;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.nodeType === Node.TEXT_NODE) {
      const len = (child.nodeValue ?? "").length;
      if (target <= pos + len) {
        return { node: child, offset: Math.max(0, target - pos) };
      }
      pos += len;
      continue;
    }
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const el = child as HTMLElement;
    if (el.dataset.sentinel === "1") {
      return { node: root, offset: i };
    }
    if (el.dataset.ref) {
      const len = el.dataset.ref.length;
      if (target <= pos) {
        return { node: root, offset: i };
      }
      if (target <= pos + len) {
        const next = children[i + 1];
        if (next && next.nodeType === Node.TEXT_NODE) {
          return { node: next, offset: 0 };
        }
        return { node: root, offset: i + 1 };
      }
      pos += len;
      continue;
    }
    const len = nodeLength(child, root, i);
    if (target <= pos + len) {
      return { node: root, offset: i + (target > pos ? 1 : 0) };
    }
    pos += len;
  }
  const last = children[children.length - 1];
  if (last && last.nodeType === Node.TEXT_NODE) {
    return { node: last, offset: (last.nodeValue ?? "").length };
  }
  const endIdx =
    last && last.nodeType === Node.ELEMENT_NODE && (last as HTMLElement).dataset.sentinel === "1"
      ? children.length - 1
      : children.length;
  return { node: root, offset: Math.max(0, endIdx) };
}

export function setComposerSelection(root: HTMLElement, start: number, end = start): void {
  if (typeof window === "undefined") return;
  const sel = window.getSelection();
  if (!sel) return;
  const a = resolveDomPoint(root, start);
  const b = end === start ? a : resolveDomPoint(root, end);
  const range = document.createRange();
  range.setStart(a.node, a.offset);
  range.setEnd(b.node, b.offset);
  sel.removeAllRanges();
  sel.addRange(range);
}

function pillSignature(tokens: ComposerToken[]): string {
  let sig = "";
  for (const tok of tokens) {
    if (tok.kind === "session") {
      sig += `${tok.start}:${tok.end}:${tok.ref}:${tok.title}:${tok.harness ?? ""}|`;
    }
  }
  return sig;
}

function buildPillElement(tok: Extract<ComposerToken, { kind: "session" }>): HTMLSpanElement {
  const pill = document.createElement("span");
  pill.className = "composer-sess";
  pill.contentEditable = "false";
  pill.dataset.ref = tok.ref;
  pill.dataset.start = String(tok.start);
  pill.dataset.end = String(tok.end);
  pill.title = tok.title !== tok.name ? `${tok.title} (${tok.ref})` : tok.ref;

  const svg = harnessLogoSvg(tok.harness, 12);
  if (svg && tok.harness) {
    const logo = document.createElement("span");
    logo.className = `composer-sess-logo harness-${tok.harness}`;
    logo.setAttribute("aria-hidden", "true");
    logo.innerHTML = svg;
    pill.append(logo);
  }

  const label = document.createElement("span");
  label.className = "composer-sess-label";
  label.textContent = tok.title;
  pill.append(label);

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "composer-sess-remove";
  remove.setAttribute("aria-label", `Remove ${tok.title}`);
  remove.tabIndex = -1;
  remove.textContent = "×";
  pill.append(remove);

  return pill;
}

function renderTokensToDom(root: HTMLElement, value: string, tokens: ComposerToken[]): void {
  root.textContent = "";
  if (!value) return;
  const frag = document.createDocumentFragment();
  for (const tok of tokens) {
    if (tok.kind === "text") {
      frag.append(document.createTextNode(tok.text));
    } else {
      frag.append(buildPillElement(tok));
    }
  }
  if (value.endsWith("\n")) {
    const br = document.createElement("br");
    br.dataset.sentinel = "1";
    frag.append(br);
  } else if (tokens.length > 0 && tokens[tokens.length - 1].kind === "session") {
    // Keep a trailing text node so WebKit places the caret cleanly after a trailing non-editable pill.
    frag.append(document.createTextNode(""));
  }
  root.append(frag);
}

export function ComposerInput(props: {
  ref?: Ref<ComposerInputHandle>;
  value: string;
  sessionRefs: ReadonlyMap<string, ComposerSessionRef>;
  onChange: (value: string, caret: number) => void;
  onCaretChange?: (caret: number) => void;
  onKeyDown?: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  onFocus?: () => void;
  onBlur?: (e: ReactFocusEvent<HTMLDivElement>) => void;
  ariaLabel: string;
  placeholder?: string;
  title?: string;
  className?: string;
  disabled?: boolean;
  readOnly?: boolean;
}) {
  const {
    ref,
    value,
    sessionRefs,
    onChange,
    onCaretChange,
    onKeyDown,
    onFocus,
    onBlur,
    ariaLabel,
    placeholder,
    title,
    className,
    disabled = false,
    readOnly = false,
  } = props;

  const elRef = useRef<HTMLDivElement>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const tokens = useMemo(() => parseComposerTokens(value, sessionRefs), [value, sessionRefs]);
  const tokensRef = useRef(tokens);
  tokensRef.current = tokens;
  const nextPillSig = useMemo(() => pillSignature(tokens), [tokens]);
  const domPillSigRef = useRef<string | null>(null);
  const isComposingRef = useRef(false);
  const [composing, setComposing] = useState(false);
  const pendingSelRef = useRef<{ start: number; end: number } | null>(null);
  const lastSelRef = useRef<{ start: number; end: number }>({ start: value.length, end: value.length });
  const [inputTick, setInputTick] = useState(0);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => elRef.current?.focus(),
      setSelectionRange: (start: number, end = start) => {
        const clampedStart = Math.max(0, Math.min(start, valueRef.current.length));
        const clampedEnd = Math.max(0, Math.min(end, valueRef.current.length));
        pendingSelRef.current = { start: clampedStart, end: clampedEnd };
        lastSelRef.current = { start: clampedStart, end: clampedEnd };
        const el = elRef.current;
        if (el && document.activeElement === el) {
          setComposerSelection(el, clampedStart, clampedEnd);
          pendingSelRef.current = null;
        }
      },
      getSelectionRange: () => {
        const el = elRef.current;
        const live = el ? readComposerSelection(el) : null;
        if (live) {
          lastSelRef.current = live;
          return live;
        }
        const len = valueRef.current.length;
        return {
          start: Math.min(lastSelRef.current.start, len),
          end: Math.min(lastSelRef.current.end, len),
        };
      },
      get value() {
        return valueRef.current;
      },
      get el() {
        return elRef.current;
      },
    }),
    [],
  );

  useLayoutEffect(() => {
    const el = elRef.current;
    if (!el) return;
    if (placeholder !== undefined) el.setAttribute("placeholder", placeholder);
    else el.removeAttribute("placeholder");
  }, [placeholder]);

  useLayoutEffect(() => {
    const el = elRef.current;
    if (!el || isComposingRef.current) return;

    const currentDomValue = serializeComposerDom(el);
    const needsRebuild =
      domPillSigRef.current !== nextPillSig || currentDomValue !== value || hasNonCanonicalDom(el, value);

    if (needsRebuild) {
      const focused = typeof document !== "undefined" && document.activeElement === el;
      const restore = pendingSelRef.current ?? (focused ? readComposerSelection(el) : null);
      renderTokensToDom(el, value, tokens);
      domPillSigRef.current = nextPillSig;
      if (focused && restore) {
        const start = Math.max(0, Math.min(restore.start, value.length));
        const end = Math.max(0, Math.min(restore.end, value.length));
        setComposerSelection(el, start, end);
        lastSelRef.current = { start, end };
      }
      pendingSelRef.current = null;
    } else if (pendingSelRef.current) {
      const focused = typeof document !== "undefined" && document.activeElement === el;
      if (focused) {
        const start = Math.max(0, Math.min(pendingSelRef.current.start, value.length));
        const end = Math.max(0, Math.min(pendingSelRef.current.end, value.length));
        setComposerSelection(el, start, end);
        lastSelRef.current = { start, end };
      }
      pendingSelRef.current = null;
    }
  }, [value, tokens, nextPillSig, inputTick]);

  const emitSelection = useCallback(() => {
    const el = elRef.current;
    if (!el) return;
    const sel = readComposerSelection(el);
    if (!sel) return;
    lastSelRef.current = sel;
    onCaretChange?.(sel.end);
  }, [onCaretChange]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onSelectionChange = () => {
      if (isComposingRef.current) return;
      if (document.activeElement !== elRef.current) return;
      emitSelection();
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [emitSelection]);

  const commitFromDom = useCallback(() => {
    const el = elRef.current;
    if (!el || disabled || readOnly) return;
    const nextValue = serializeComposerDom(el);
    const sel = readComposerSelection(el) ?? { start: nextValue.length, end: nextValue.length };
    lastSelRef.current = sel;
    setInputTick((t) => t + 1);
    onChange(nextValue, sel.end);
  }, [disabled, readOnly, onChange]);

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented || disabled || readOnly || e.nativeEvent.isComposing || isComposingRef.current) return;

    const el = elRef.current;
    if (!el) return;

    if (e.key === "Enter" && e.shiftKey) {
      e.preventDefault();
      const sel = readComposerSelection(el) ?? { start: value.length, end: value.length };
      const nextValue = value.slice(0, sel.start) + "\n" + value.slice(sel.end);
      const nextCaret = sel.start + 1;
      pendingSelRef.current = { start: nextCaret, end: nextCaret };
      lastSelRef.current = { start: nextCaret, end: nextCaret };
      onChange(nextValue, nextCaret);
      return;
    }

    if (e.key === "Backspace" || e.key === "Delete") {
      const sel = readComposerSelection(el);
      if (sel && sel.start === sel.end) {
        const hit = adjacentSessionToken(tokensRef.current, sel.start, e.key === "Backspace" ? "backward" : "forward");
        if (hit) {
          e.preventDefault();
          const next = removeSessionToken(value, hit.start, hit.end);
          pendingSelRef.current = { start: next.caret, end: next.caret };
          lastSelRef.current = { start: next.caret, end: next.caret };
          onChange(next.text, next.caret);
        }
      }
    }
  };

  const handlePaste = (e: ReactClipboardEvent<HTMLDivElement>) => {
    if (disabled || readOnly) {
      e.preventDefault();
      return;
    }
    const imgs = pastedImages([...e.clipboardData.files], e.clipboardData.types.includes("text/plain"));
    if (imgs.length > 0) return; // Bubble image paste to the parent composer upload handler.
    const plain = e.clipboardData.getData("text/plain");
    e.preventDefault();
    if (!plain) return;
    const el = elRef.current;
    const sel = (el ? readComposerSelection(el) : null) ?? { start: value.length, end: value.length };
    const normalized = plain.replace(/\r\n?/g, "\n");
    const nextValue = value.slice(0, sel.start) + normalized + value.slice(sel.end);
    const nextCaret = sel.start + normalized.length;
    pendingSelRef.current = { start: nextCaret, end: nextCaret };
    lastSelRef.current = { start: nextCaret, end: nextCaret };
    onChange(nextValue, nextCaret);
  };

  const handleDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    if (disabled || readOnly) {
      e.preventDefault();
      return;
    }
    if ((e.dataTransfer?.files?.length ?? 0) > 0) return; // Bubble file drops to parent composer.
    const plain = e.dataTransfer?.getData("text/plain") ?? "";
    e.preventDefault();
    if (!plain) return;
    const el = elRef.current;
    const sel = (el ? readComposerSelection(el) : null) ?? { start: value.length, end: value.length };
    const normalized = plain.replace(/\r\n?/g, "\n");
    const nextValue = value.slice(0, sel.start) + normalized + value.slice(sel.end);
    const nextCaret = sel.start + normalized.length;
    pendingSelRef.current = { start: nextCaret, end: nextCaret };
    lastSelRef.current = { start: nextCaret, end: nextCaret };
    onChange(nextValue, nextCaret);
    el?.focus();
  };

  const handleCopyOrCut = (e: ReactClipboardEvent<HTMLDivElement>, cut: boolean) => {
    const el = elRef.current;
    if (!el) return;
    const sel = readComposerSelection(el);
    if (!sel || sel.start === sel.end) return;
    const slice = value.slice(sel.start, sel.end);
    e.preventDefault();
    e.clipboardData.setData("text/plain", slice);
    if (cut && !disabled && !readOnly) {
      const nextValue = value.slice(0, sel.start) + value.slice(sel.end);
      pendingSelRef.current = { start: sel.start, end: sel.start };
      lastSelRef.current = { start: sel.start, end: sel.start };
      onChange(nextValue, sel.start);
    }
  };

  const handleMouseDown = (e: ReactMouseEvent<HTMLDivElement>) => {
    const target = e.target as Element | null;
    if (target?.closest(".composer-sess-remove")) {
      e.preventDefault();
    }
  };

  const handleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const target = e.target as Element | null;
    const removeBtn = target?.closest<HTMLButtonElement>(".composer-sess-remove");
    if (removeBtn && !disabled && !readOnly) {
      e.preventDefault();
      e.stopPropagation();
      const pill = removeBtn.closest<HTMLElement>(".composer-sess");
      const start = Number(pill?.dataset.start);
      const end = Number(pill?.dataset.end);
      if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end <= value.length) {
        const next = removeSessionToken(value, start, end);
        pendingSelRef.current = { start: next.caret, end: next.caret };
        lastSelRef.current = { start: next.caret, end: next.caret };
        onChange(next.text, next.caret);
        elRef.current?.focus();
      }
      return;
    }
    emitSelection();
  };

  const editable = !disabled && !readOnly;
  return (
    <div
      ref={elRef}
      role="textbox"
      aria-multiline="true"
      aria-label={ariaLabel}
      aria-disabled={disabled || undefined}
      aria-readonly={readOnly || undefined}
      title={title}
      tabIndex={disabled ? -1 : 0}
      contentEditable={editable}
      suppressContentEditableWarning
      spellCheck
      data-placeholder={placeholder}
      data-value={value}
      data-empty={value.length === 0 && !composing ? "true" : undefined}
      className={"composer-input" + (className ? ` ${className}` : "")}
      onInput={() => {
        if (isComposingRef.current) return;
        commitFromDom();
      }}
      onCompositionStart={() => {
        isComposingRef.current = true;
        setComposing(true);
      }}
      onCompositionEnd={() => {
        isComposingRef.current = false;
        setComposing(false);
        commitFromDom();
      }}
      onKeyDown={handleKeyDown}
      onKeyUp={emitSelection}
      onMouseDown={handleMouseDown}
      onClick={handleClick}
      onFocus={() => {
        onFocus?.();
        if (pendingSelRef.current && elRef.current) {
          const { start, end } = pendingSelRef.current;
          setComposerSelection(elRef.current, Math.min(start, value.length), Math.min(end, value.length));
          pendingSelRef.current = null;
        }
        emitSelection();
      }}
      onBlur={onBlur}
      onPaste={handlePaste}
      onDrop={handleDrop}
      onCopy={(e) => handleCopyOrCut(e, false)}
      onCut={(e) => handleCopyOrCut(e, true)}
    />
  );
}
