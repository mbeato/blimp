import { useEffect, useRef, useState } from "react";
import { ApiError, type IntegrationInput, type IntegrationKind, type IntegrationTestResult, type IntegrationView } from "../lib/api";
import { errorText, type ServerLink } from "../lib/connection";

export type KeyValueDraft = { name: string; value: string };

export type IntegrationFormState = {
  mode: "add" | "edit";
  id: string;
  kind: IntegrationKind;
  url: string;
  bearerToken: string;
  hadBearerToken: boolean;
  clearBearerToken: boolean;
  savedHeaderNames: string[];
  removedHeaders: string[];
  headerRows: KeyValueDraft[];
  command: string;
  argsText: string;
  savedEnvNames: string[];
  removedEnv: string[];
  envRows: KeyValueDraft[];
};

/** Splits a single-line command arguments string into tokens, respecting quotes and backslash escapes. */
export function parseArgs(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === "\\")) {
        cur += raw[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        out.push(cur);
        cur = "";
        inToken = false;
      }
      continue;
    }
    inToken = true;
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "\\" && i + 1 < raw.length) {
      cur += raw[++i];
    } else {
      cur += ch;
    }
  }
  if (inToken) out.push(cur);
  return out;
}

/** Formats command arguments into a single line that round-trips cleanly through `parseArgs`. */
export function formatArgs(args: string[]): string {
  return args
    .map((arg) => {
      if (arg === "" || /[\s"'\\]/.test(arg)) {
        return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      }
      return arg;
    })
    .join(" ");
}

/** Formats a successful MCP integration test result summary. */
export function formatTestSummary(res: Extract<IntegrationTestResult, { ok: true }>): string {
  return `Connected — ${res.tools} ${res.tools === 1 ? "tool" : "tools"}`;
}

/** Creates an initial form state for adding a new integration or editing an existing one. */
export function formFromIntegration(item?: IntegrationView): IntegrationFormState {
  if (!item) {
    return {
      mode: "add",
      id: "",
      kind: "http",
      url: "",
      bearerToken: "",
      hadBearerToken: false,
      clearBearerToken: false,
      savedHeaderNames: [],
      removedHeaders: [],
      headerRows: [],
      command: "",
      argsText: "",
      savedEnvNames: [],
      removedEnv: [],
      envRows: [],
    };
  }
  if (item.kind === "http") {
    return {
      mode: "edit",
      id: item.id,
      kind: "http",
      url: item.url,
      bearerToken: "",
      hadBearerToken: item.hasBearerToken,
      clearBearerToken: false,
      savedHeaderNames: [...item.headerNames],
      removedHeaders: [],
      headerRows: [],
      command: "",
      argsText: "",
      savedEnvNames: [],
      removedEnv: [],
      envRows: [],
    };
  }
  return {
    mode: "edit",
    id: item.id,
    kind: "stdio",
    url: "",
    bearerToken: "",
    hadBearerToken: false,
    clearBearerToken: false,
    savedHeaderNames: [],
    removedHeaders: [],
    headerRows: [],
    command: item.command,
    argsText: formatArgs(item.args),
    savedEnvNames: [...item.envNames],
    removedEnv: [],
    envRows: [],
  };
}

function collectKeyValues(
  rows: KeyValueDraft[],
  label: "header" | "environment variable",
): { ok: true; map: Record<string, string> } | { ok: false; error: string } {
  const map: Record<string, string> = {};
  for (const row of rows) {
    const name = row.name.trim();
    const value = row.value;
    if (!name && !value) continue;
    if (!name) return { ok: false, error: `Enter a name for every ${label}.` };
    if (!value) return { ok: false, error: `Enter a value for ${label} "${name}".` };
    map[name] = value;
  }
  return { ok: true, map };
}

/** Validates form drafts and builds the write-only PUT payload without touching preserved secrets. */
export function buildIntegrationInput(
  form: IntegrationFormState,
): { ok: true; id: string; input: IntegrationInput } | { ok: false; error: string } {
  const id = form.id.trim();
  if (!id) return { ok: false, error: "Integration name is required." };

  if (form.kind === "http") {
    const url = form.url.trim();
    if (!url) return { ok: false, error: "Endpoint URL is required." };
    const kv = collectKeyValues(form.headerRows, "header");
    if (!kv.ok) return kv;

    const token = form.bearerToken.trim();
    const removeHeaders = form.removedHeaders.filter((name) => !(name in kv.map));
    const input: IntegrationInput = {
      kind: "http",
      url,
      ...(form.clearBearerToken ? { clearBearerToken: true } : token ? { bearerToken: token } : {}),
      ...(Object.keys(kv.map).length > 0 ? { headers: kv.map } : {}),
      ...(removeHeaders.length > 0 ? { removeHeaders } : {}),
    };
    return { ok: true, id, input };
  }

  const command = form.command.trim();
  if (!command) return { ok: false, error: "Command is required." };
  const kv = collectKeyValues(form.envRows, "environment variable");
  if (!kv.ok) return kv;

  const args = parseArgs(form.argsText);
  const removeEnv = form.removedEnv.filter((name) => !(name in kv.map));
  const input: IntegrationInput = {
    kind: "stdio",
    command,
    ...(args.length > 0 ? { args } : {}),
    ...(Object.keys(kv.map).length > 0 ? { env: kv.map } : {}),
    ...(removeEnv.length > 0 ? { removeEnv } : {}),
  };
  return { ok: true, id, input };
}

function sortViews(list: IntegrationView[]): IntegrationView[] {
  return [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function updateRowAt(rows: KeyValueDraft[], index: number, patch: Partial<KeyValueDraft>): KeyValueDraft[] {
  return rows.map((row, i) => (i === index ? { ...row, ...patch } : row));
}

function IntegrationIcon({ kind }: { kind?: IntegrationKind }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {kind === "http" ? (
        <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a18 18 0 0 1 0 18 18 18 0 0 1 0-18Z" /></>
      ) : kind === "stdio" ? (
        <><rect x="3" y="4" width="18" height="16" rx="3" /><path d="m7 9 3 3-3 3m6 0h4" /></>
      ) : (
        <path d="M9 3v5m6-5v5M7 8h10v4a5 5 0 0 1-10 0V8Zm5 9v4" />
      )}
    </svg>
  );
}

/** Per-server shared MCP integrations manager mounted inside Settings. */
export function IntegrationsSection(props: { link: ServerLink; named: boolean }) {
  const api = props.link.api;
  const [list, setList] = useState<IntegrationView[] | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState("");
  const [form, setForm] = useState<IntegrationFormState | null>(null);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, IntegrationTestResult>>({});
  const testTurns = useRef<Record<string, number>>({});

  useEffect(() => {
    if (!api) {
      setList(null);
      setUnsupported(false);
      setError("");
      return;
    }
    let active = true;
    setUnsupported(false);
    setError("");
    api.integrations().then(
      (res) => {
        if (!active) return;
        setList(sortViews(res.integrations));
      },
      (e) => {
        if (!active) return;
        if (e instanceof ApiError && e.status === 404) {
          setUnsupported(true);
          setList(null);
        } else {
          setError(errorText(e));
        }
      },
    );
    return () => {
      active = false;
    };
  }, [api]);

  const bumpTurn = (id: string) => {
    const next = (testTurns.current[id] ?? 0) + 1;
    testTurns.current[id] = next;
    return next;
  };

  if (!api) {
    return (
      <div className="integrations" data-server={props.link.key}>
        {props.named && <h4 title={props.link.key}>{props.link.name}</h4>}
        <p className="settings-note">Not connected.</p>
      </div>
    );
  }

  if (unsupported) {
    return (
      <div className="integrations" data-server={props.link.key}>
        {props.named && <h4 title={props.link.key}>{props.link.name}</h4>}
        <p className="settings-note">Update the server to manage shared integrations.</p>
      </div>
    );
  }

  const toggle = async (item: IntegrationView, enabled: boolean) => {
    setBusyId(item.id);
    setError("");
    setList((prev) => (prev ? prev.map((x) => (x.id === item.id ? { ...x, enabled } : x)) : prev));
    try {
      const updated = await api.toggleIntegration(item.id, enabled);
      setList((prev) => (prev ? sortViews(prev.map((x) => (x.id === item.id ? updated : x))) : [updated]));
    } catch (e) {
      setList((prev) => (prev ? prev.map((x) => (x.id === item.id ? { ...x, enabled: item.enabled } : x)) : prev));
      setError(errorText(e));
    } finally {
      setBusyId((cur) => (cur === item.id ? null : cur));
    }
  };

  const remove = async (id: string) => {
    setBusyId(id);
    setError("");
    bumpTurn(id);
    try {
      await api.removeIntegration(id);
      setList((prev) => (prev ? prev.filter((x) => x.id !== id) : []));
      setTestResults((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setForm((cur) => (cur?.mode === "edit" && cur.id === id ? null : cur));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusyId((cur) => (cur === id ? null : cur));
    }
  };

  const runTest = async (id: string) => {
    const turn = bumpTurn(id);
    setTestingId(id);
    setError("");
    setTestResults((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    try {
      const res = await api.testIntegration(id);
      if (testTurns.current[id] !== turn) return;
      setTestResults((prev) => ({ ...prev, [id]: res }));
    } catch (e) {
      if (testTurns.current[id] !== turn) return;
      setTestResults((prev) => ({ ...prev, [id]: { ok: false, error: errorText(e) } }));
    } finally {
      setTestingId((cur) => (cur === id && testTurns.current[id] === turn ? null : cur));
    }
  };

  const startAdd = () => {
    setFormError("");
    setForm(formFromIntegration());
  };

  const startEdit = (item: IntegrationView) => {
    setFormError("");
    setForm(formFromIntegration(item));
  };

  const cancelForm = () => {
    setFormError("");
    setForm(null);
  };

  const submit = async () => {
    if (!form || saving) return;
    const built = buildIntegrationInput(form);
    if (!built.ok) {
      setFormError(built.error);
      return;
    }
    setSaving(true);
    setFormError("");
    setError("");
    bumpTurn(built.id);
    try {
      const saved = await api.saveIntegration(built.id, built.input);
      setList((prev) => {
        const rest = (prev ?? []).filter((x) => x.id !== saved.id);
        return sortViews([...rest, saved]);
      });
      setTestResults((prev) => {
        if (!(saved.id in prev)) return prev;
        const next = { ...prev };
        delete next[saved.id];
        return next;
      });
      setForm(null);
    } catch (e) {
      setFormError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const remainingHeaders = form ? form.savedHeaderNames.filter((n) => !form.removedHeaders.includes(n)) : [];
  const remainingEnv = form ? form.savedEnvNames.filter((n) => !form.removedEnv.includes(n)) : [];

  return (
    <div className="integrations" data-server={props.link.key}>
      {props.named && <h4 title={props.link.key}>{props.link.name}</h4>}
      <div className="integration-intro">
        <p className="settings-note">Connect tools for your chats. Shared across Claude, GLM, Antigravity, and Codex.</p>
        {!form && list !== null && (
          <button type="button" className="primary" onClick={startAdd}>
            <span aria-hidden="true">+</span> Add integration
          </button>
        )}
      </div>
      {error && <p className="settings-error" role="alert">{error}</p>}
      {list === null && !error && <p className="settings-note" role="status">Loading integrations…</p>}
      {list !== null && list.length === 0 && !form && (
        <div className="integration-empty">
          <div className="integration-icon"><IntegrationIcon /></div>
          <strong>No integrations yet.</strong>
          <p>Add a remote MCP endpoint or a local command to give your chats access to more tools.</p>
        </div>
      )}
      {list !== null && list.length > 0 && (
        <div className="integration-list">
          {list.map((item) => {
            const summary = item.kind === "http" ? item.url : [item.command, ...item.args].join(" ");
            const secrets =
              item.kind === "http"
                ? [...(item.hasBearerToken ? ["Bearer token: Set"] : []), ...item.headerNames.map((h) => `${h}: Set`)]
                : item.envNames.map((n) => `${n}: Set`);
            const testResult = testResults[item.id];
            const rowBusy = busyId === item.id;
            const testing = testingId === item.id;
            return (
              <div key={item.id} className="integration-item" data-integration={item.id} data-enabled={item.enabled}>
                <div className="integration-row">
                  <div className="integration-icon"><IntegrationIcon kind={item.kind} /></div>
                  <div className="integration-main">
                    <div className="integration-head">
                      <span className="integration-name" title={item.id}>{item.id}</span>
                      <span className="integration-badge">{item.kind === "http" ? "Remote" : "Local"}</span>
                    </div>
                    <div className="integration-summary" title={summary}>
                      {summary}
                    </div>
                    {secrets.length > 0 && (
                      <div className="integration-secrets">
                        {secrets.map((label) => (
                          <span key={label} className="integration-secret">
                            {label}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <label className="integration-toggle">
                    <span>{item.enabled ? "On" : "Off"}</span>
                    <input
                      type="checkbox"
                      aria-label={`Enable ${item.id}`}
                      checked={item.enabled}
                      disabled={rowBusy}
                      onChange={(e) => void toggle(item, e.target.checked)}
                    />
                  </label>
                </div>
                <div className="integration-actions">
                  <button type="button" disabled={testing || rowBusy} onClick={() => void runTest(item.id)}>
                    {testing ? "Testing…" : "Test"}
                  </button>
                  <button type="button" disabled={rowBusy} onClick={() => startEdit(item)}>
                    Edit
                  </button>
                  <button type="button" className="danger" disabled={rowBusy} onClick={() => void remove(item.id)}>
                    Remove
                  </button>
                </div>
                {testResult &&
                  (testResult.ok ? (
                    <div className="integration-test-ok" role="status" title={testResult.names.join(", ")}>
                      <span>{formatTestSummary(testResult)}</span>
                      {testResult.names.length > 0 && (
                        <span className="integration-test-names">
                          {" "}
                          ({testResult.names.slice(0, 4).join(", ")}
                          {testResult.tools > 4 ? `, +${testResult.tools - 4} more` : ""})
                        </span>
                      )}
                    </div>
                  ) : (
                    <p className="settings-error integration-test-err" role="alert">{testResult.error}</p>
                  ))}
              </div>
            );
          })}
        </div>
      )}
      {list !== null && list.length > 0 && (
        <p className="settings-note integration-footer">
          Running chats pick up changes on their next start or model switch.
        </p>
      )}
      {form && (
        <form
          className="integration-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="integration-form-head">
            <h5>{form.mode === "edit" ? `Edit ${form.id}` : "Add integration"}</h5>
            <div className="integration-kind" role="group" aria-label="Integration type">
              <button
                type="button"
                aria-pressed={form.kind === "http"}
                disabled={saving}
                onClick={() => setForm((f) => f && { ...f, kind: "http" })}
              >
                Remote MCP (URL)
              </button>
              <button
                type="button"
                aria-pressed={form.kind === "stdio"}
                disabled={saving}
                onClick={() => setForm((f) => f && { ...f, kind: "stdio" })}
              >
                Local MCP (Command)
              </button>
            </div>
          </div>
          <label className="integration-field">
            <span>Name</span>
            <input
              type="text"
              aria-label="Integration name"
              placeholder="zapier"
              value={form.id}
              disabled={form.mode === "edit" || saving}
              autoFocus={form.mode === "add"}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              onChange={(e) => setForm((f) => f && { ...f, id: e.target.value })}
            />
          </label>
          {form.kind === "http" ? (
            <>
              <label className="integration-field">
                <span>Endpoint URL</span>
                <input
                  type="text"
                  inputMode="url"
                  aria-label="Endpoint URL"
                  placeholder="https://mcp.example.com/mcp"
                  value={form.url}
                  disabled={saving}
                  autoFocus={form.mode === "edit"}
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="off"
                  onChange={(e) => setForm((f) => f && { ...f, url: e.target.value })}
                />
              </label>
              <div className="integration-field">
                <label className="integration-field">
                  <span>Bearer token</span>
                  <input
                    type="password"
                    aria-label="Bearer token"
                    placeholder={form.mode === "edit" && form.hadBearerToken ? "Leave blank to keep saved token" : "Optional"}
                    value={form.bearerToken}
                    disabled={saving || form.clearBearerToken}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setForm((f) => f && { ...f, bearerToken: e.target.value })}
                  />
                </label>
                {form.mode === "edit" && form.hadBearerToken && (
                  <label className="integration-check">
                    <input
                      type="checkbox"
                      checked={form.clearBearerToken}
                      disabled={saving}
                      onChange={(e) =>
                        setForm((f) => f && { ...f, clearBearerToken: e.target.checked, bearerToken: e.target.checked ? "" : f.bearerToken })
                      }
                    />
                    <span>Clear token</span>
                  </label>
                )}
              </div>
              <div className="integration-field">
                <span>Custom headers</span>
                {remainingHeaders.length > 0 && (
                  <div className="integration-chips">
                    {remainingHeaders.map((name) => (
                      <span key={name} className="integration-chip">
                        <span>{name}: Set</span>
                        <button
                          type="button"
                          aria-label={`Remove header ${name}`}
                          disabled={saving}
                          onClick={() => setForm((f) => f && { ...f, removedHeaders: [...f.removedHeaders, name] })}
                        >
                          Remove
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                {form.headerRows.map((row, i) => (
                  <div key={i} className="integration-kv">
                    <input
                      type="text"
                      aria-label="Header name"
                      placeholder="X-Api-Key"
                      value={row.name}
                      disabled={saving}
                      autoComplete="off"
                      spellCheck={false}
                      autoCapitalize="off"
                      onChange={(e) => setForm((f) => f && { ...f, headerRows: updateRowAt(f.headerRows, i, { name: e.target.value }) })}
                    />
                    <input
                      type="password"
                      aria-label="Header value"
                      placeholder="Secret value"
                      value={row.value}
                      disabled={saving}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(e) => setForm((f) => f && { ...f, headerRows: updateRowAt(f.headerRows, i, { value: e.target.value }) })}
                    />
                    <button
                      type="button"
                      aria-label="Remove header row"
                      disabled={saving}
                      onClick={() => setForm((f) => f && { ...f, headerRows: f.headerRows.filter((_, idx) => idx !== i) })}
                    >
                      ×
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="integration-add-kv"
                  disabled={saving}
                  onClick={() => setForm((f) => f && { ...f, headerRows: [...f.headerRows, { name: "", value: "" }] })}
                >
                  + Add header
                </button>
              </div>
            </>
          ) : (
            <>
              <label className="integration-field">
                <span>Command</span>
                <input
                  type="text"
                  aria-label="Command"
                  placeholder="npx"
                  value={form.command}
                  disabled={saving}
                  autoFocus={form.mode === "edit"}
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="off"
                  onChange={(e) => setForm((f) => f && { ...f, command: e.target.value })}
                />
              </label>
              <label className="integration-field">
                <span>Arguments</span>
                <input
                  type="text"
                  aria-label="Arguments"
                  placeholder="-y @modelcontextprotocol/server-memory"
                  value={form.argsText}
                  disabled={saving}
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="off"
                  onChange={(e) => setForm((f) => f && { ...f, argsText: e.target.value })}
                />
              </label>
              <div className="integration-field">
                <span>Environment variables</span>
                {remainingEnv.length > 0 && (
                  <div className="integration-chips">
                    {remainingEnv.map((name) => (
                      <span key={name} className="integration-chip">
                        <span>{name}: Set</span>
                        <button
                          type="button"
                          aria-label={`Remove variable ${name}`}
                          disabled={saving}
                          onClick={() => setForm((f) => f && { ...f, removedEnv: [...f.removedEnv, name] })}
                        >
                          Remove
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                {form.envRows.map((row, i) => (
                  <div key={i} className="integration-kv">
                    <input
                      type="text"
                      aria-label="Variable name"
                      placeholder="API_KEY"
                      value={row.name}
                      disabled={saving}
                      autoComplete="off"
                      spellCheck={false}
                      autoCapitalize="off"
                      onChange={(e) => setForm((f) => f && { ...f, envRows: updateRowAt(f.envRows, i, { name: e.target.value }) })}
                    />
                    <input
                      type="password"
                      aria-label="Variable value"
                      placeholder="Secret value"
                      value={row.value}
                      disabled={saving}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(e) => setForm((f) => f && { ...f, envRows: updateRowAt(f.envRows, i, { value: e.target.value }) })}
                    />
                    <button
                      type="button"
                      aria-label="Remove variable row"
                      disabled={saving}
                      onClick={() => setForm((f) => f && { ...f, envRows: f.envRows.filter((_, idx) => idx !== i) })}
                    >
                      ×
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="integration-add-kv"
                  disabled={saving}
                  onClick={() => setForm((f) => f && { ...f, envRows: [...f.envRows, { name: "", value: "" }] })}
                >
                  + Add variable
                </button>
              </div>
            </>
          )}
          {formError && <p className="settings-error">{formError}</p>}
          <div className="integration-form-actions">
            <button type="button" disabled={saving} onClick={cancelForm}>
              Cancel
            </button>
            <button type="submit" className="primary" disabled={saving}>
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
