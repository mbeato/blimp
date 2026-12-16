import { desktop, pilot, address, loadDevice, saveDevice } from "./device.js";
import { Timeline } from "./timeline.js";

const $ = id => document.getElementById(id);
const dialog = document.querySelector("dialog");
const main = document.querySelector("main");
const feed = $("feed");
const draft = $("draft");
let origin = location.origin;
let token = pilot ? null : sessionStorage.getItem("device");
let enrolling = false;
let current, timer;

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text, click, className) {
  const node = element("button", text, className);
  node.type = "button";
  node.onclick = click;
  return node;
}
function notice(message) {
  $("notice").textContent = message;
  $("notice").hidden = false;
  clearTimeout(timer);
  timer = setTimeout(() => $("notice").hidden = true, 4500);
}
function modal(title, ...nodes) {
  $("heading").textContent = title;
  $("content").replaceChildren(...nodes);
  dialog.showModal();
}
$("close").onclick = () => dialog.close();
dialog.onclose = () => { $("content").replaceChildren(); markRead(); };

async function api(path, body, method = body ? "POST" : "GET") {
  const response = await fetch(new URL(path, origin), {
    method, redirect: "error", headers: { "Content-Type": "application/json",
      ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
  return data;
}
function reset() {
  const old = current;
  current = null;
  old?.socket?.close();
  clearShares();
  dialog.close();
  main.hidden = true;
  main.classList.remove("expanded");
  for (const id of ["feed", "people", "channels", "spaces", "targets", "content", "title", "self", "heading", "count"])
    $(id).replaceChildren();
  $("notice").hidden = true;
  draft.value = draft.placeholder = "";
  $("join").reset();
}
function login(message) {
  reset();
  $("login").hidden = false;
  $("intro").textContent = message || "Join a workspace to chat with friends.";
  $("serverLabel").hidden = !desktop || !!token;
  $("enroll").hidden = !pilot || !!token;
  $("nameLabel").hidden = $("name").disabled = !!token || enrolling;
  $("codeLabel").textContent = enrolling ? "Single-use device code" : "Single-use invite";
  $("join").querySelector("button").textContent = enrolling ? "Connect device" : "Join workspace";
  $("enroll").textContent = enrolling ? "Join with an invite" : "Use a device code";
  $("forget").hidden = !token;
}
$("enroll").onclick = () => {
  const value = $("server").value;
  enrolling = !enrolling;
  login(enrolling ? "Enter the code from your administrator." : "");
  $("server").value = value;
};
async function signOut(revoked = false) {
  let warning;
  if (pilot) {
    if (!revoked) {
      try {
        const { device } = await api("/me");
        await api("/devices/" + device.id, undefined, "DELETE");
      } catch (error) {
        if (error.status !== 401) return notice("Reconnect to revoke this device and sign out.");
      }
    }
    try { await saveDevice(null); }
    catch { warning = "Could not clear the saved device."; }
  } else sessionStorage.removeItem("device");
  enrolling = false;
  token = null;
  login(warning);
}
$("exit").onclick = $("forget").onclick = () => signOut();
$("devices").onclick = async () => {
  const state = current;
  try {
    const { devices } = await api("/devices");
    if (state !== current) return;
    modal("Your devices", element("p", "Your account ID for private setup"), element("code", state.user.id),
      ...devices.map(device => {
        const here = device.id === state.device;
        const name = device.name + " · " + device.id.slice(0, 6);
        return button(here ? name + " (this device)" : "Revoke " + name, async () => {
          if (here) return;
          try {
            await api("/devices/" + device.id, undefined, "DELETE");
            if (current === state) { dialog.close(); notice("Device revoked."); }
          } catch { notice("Could not revoke this device."); }
        });
      }), element("p", "Signing out revokes this device. You’ll need a fresh device code to return to this account."));
  } catch { notice("Reconnect to manage devices."); }
};
$("open").onclick = () => $("profile").click();
$("profile").onchange = async e => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const profile = JSON.parse(await file.text());
    if (!/^bc_dev_[0-9a-f]{64}$/.test(profile.token)) throw new Error();
    token = profile.token;
    start(profile.workspace?.id || profile.workspaceId);
  } catch { notice("Choose a Blimp collaboration profile."); }
};
$("join").onsubmit = async e => {
  e.preventDefault();
  try {
    if (desktop && !token) origin = address($("server").value.trim());
    const joined = enrolling ? await api("/devices/redeem", { code: $("code").value.trim() })
      : await api(token ? "/me/join" : "/invites/redeem",
      { name: $("name").value, invite: $("code").value.trim() });
    token = joined.token || token;
    enrolling = false;
    let warning;
    if (pilot && joined.token) {
      try { await saveDevice({ origin, token }); }
      catch { warning = "Device storage unavailable. This login lasts until you close Dev."; }
    }
    start(joined.workspaceId, warning);
  } catch (error) { notice(error.message); }
};
async function start(preferred, reason) {
  reset();
  $("login").hidden = true;
  if (!pilot) sessionStorage.setItem("device", token);
  const state = current = { selected: new Set(), people: [], channels: [] };
  try {
    const me = await api("/me");
    if (current !== state) return;
    const space = me.workspaces.find(w => w.id === preferred) || me.workspaces[0];
    if (!space) return login(reason || "You have no workspaces. Enter an invite to join one.");
    state.user = me.user;
    state.device = me.device.id;
    state.space = space;
    state.owner = space.role === "owner";
    state.path = "/workspaces/" + space.id;
    for (const w of me.workspaces) $("spaces").add(new Option(w.name, w.id));
    $("spaces").add(new Option("Join another…", "join"));
    $("spaces").value = space.id;
    $("spaces").onchange = () => {
      const id = $("spaces").value;
      $("spaces").value = space.id;
      if (id !== "join") return start(id);
      const input = element("input");
      input.placeholder = "Single-use invite";
      input.type = "password";
      modal("Join another workspace", input, button("Join", async () => {
        try {
          const joined = await api("/me/join", { invite: input.value.trim() });
          if (state === current) start(joined.workspaceId);
        } catch (error) { notice(error.message); }
      }, "primary"));
    };
    $("self").textContent = me.user.name;
    $("invite").hidden = $("create").hidden = !state.owner;
    main.hidden = false;
    if (reason) notice(reason);
    connect(state);
  } catch (error) {
    if (current !== state) return;
    if (error.status === 401) { await signOut(true); notice("This device no longer has access."); }
    else {
      notice("Reconnecting…");
      setTimeout(() => { if (current === state) start(preferred, reason); }, 1500);
    }
  }
}
function enabled(state, ready) {
  state.ready = ready;
  $("status").textContent = ready ? "" : "Reconnecting…";
  $("send").disabled = $("share").disabled = !ready;
  if (!ready) {
    state.snapshot = null;
    clearShares();
    if (dialog.open && $("content").querySelector(".publish")) dialog.close();
  }
}
function lost(state) {
  if (state === current) start(undefined, "You no longer have access to that workspace.");
}
async function connect(state) {
  enabled(state, false);
  const attempt = state.connection = {};
  const active = () => current === state && state.connection === attempt;
  function retry(error) {
    if (!active()) return;
    if ([401, 404, 4001].includes(error.status || error.code)) return lost(state);
    enabled(state, false);
    state.connection = null;
    state.socket?.close();
    setTimeout(() => { if (state === current) connect(state); }, 1200);
  }
  try {
    const path = state.path + "/events";
    const { ticket } = await api(path, {});
    if (!active()) return;
    const url = new URL(path, origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = state.socket = new WebSocket(url, ["blimp", "events." + ticket]);
    ws.onclose = retry;
    ws.onmessage = async e => {
      if (!active()) return;
      const event = JSON.parse(e.data);
      try {
        if (event.type === "ready") {
          await Promise.all([refreshPeople(state), refreshChannels(state)]);
          if (active()) await openChannel(state, state.channel || state.channels[0]);
        } else if (event.type === "shares") {
          if (state.channel?.id === event.channelId && state.ready) {
            if (event.ended) {
              if (state.watching === event.ended) {
                if (event.disconnected) notice("Session disconnected. Sharing ended.");
                state.watching = null;
                clearView();
              }
              document.getElementById(event.ended)?.remove();
            }
            await refreshShares(state);
          }
        } else if (event.type === "presence" || event.type === "membership") {
          await refreshPeople(state);
        } else {
          if (event.type === "message" && event.message.channelId === state.channel?.id) {
            state.timeline.add([event.message]);
            if (state.ready) render(state);
          }
          await refreshChannels(state);
        }
      } catch (error) { retry(error); }
    };
  } catch (error) { retry(error); }
}

function label(state, person) {
  return state.people.some(p => p.id !== person.id && p.name === person.name)
    ? person.name + " · " + person.id.slice(0, 6) : person.name;
}
async function refreshPeople(state) {
  const request = state.roster = {};
  const { people } = await api(state.path + "/people");
  if (current !== state || (request !== state.roster && state.people.length)) return;
  state.people = people;
  $("count").textContent = people.filter(p => p.online).length + " online";
  $("people").replaceChildren();
  for (const p of people) {
    const row = element("div", "", "person");
    const name = label(state, p);
    const tag = button(name, () => select(state, p), p.online ? "online" : "offline");
    tag.title = "Mention " + name + (p.online ? " (online)" : " (offline)");
    row.append(tag);
    if (state.owner && p.id !== state.user.id) {
      const remove = button("×", () => {
        modal("Remove " + name + "?", element("p", "They will lose access to this workspace immediately."),
          button("Remove member", async () => {
            await action(state, "/members/" + p.id, undefined, "DELETE");
          }, "danger"));
      });
      remove.setAttribute("aria-label", "Remove " + name);
      row.append(remove);
    }
    $("people").append(row);
  }
  for (const id of state.selected) if (!people.some(p => p.id === id)) state.selected.delete(id);
  targets(state);
}
async function refreshChannels(state) {
  const request = state.list = {};
  const { channels } = await api(state.path + "/channels");
  // A newer request can still be in flight when the initial ready snapshot arrives.
  if (current !== state || (request !== state.list && state.channels.length)) return;
  state.channels = channels;
  const active = channels.find(c => c.id === state.channel?.id);
  if (active) state.read = Math.max(state.read, active.readSeq);
  channelList(state);
}
function channelList(state) {
  $("channels").replaceChildren();
  for (const channel of state.channels) {
    const row = button("", () => openChannel(state, channel).catch(() => {
      if (current === state) state.socket.close();
    }), state.channel?.id === channel.id ? "active" : "");
    row.append(element("span", "# " + channel.name));
    if (channel.unread) row.append(element("b", channel.unread));
    $("channels").append(row);
  }
}
async function openChannel(state, channel) {
  main.classList.remove("expanded");
  if (current !== state || !state.connection || !channel) return;
  const connection = state.connection;
  const loading = state.loading = {};
  const same = state.channel?.id === channel.id;
  if (!same) {
    state.watching = null;
    state.timeline = new Timeline();
    state.channel = channel;
    state.read = channel.readSeq;
    state.rendered = 0;
    state.selected.clear();
    state.sending = false;
    targets(state);
    draft.value = "";
    feed.replaceChildren();
  }
  enabled(state, false);
  state.divider = state.read;
  $("title").textContent = "# " + channel.name;
  draft.placeholder = "Message #" + channel.name;
  channelList(state);
  const timeline = state.timeline;
  for (;;) {
    const page = await api(state.path + "/channels/" + channel.id + "/messages?after=" + timeline.messages.length);
    if (current !== state || state.loading !== loading || state.connection !== connection) return;
    timeline.add(page.messages);
    if (!page.more) break;
  }
  enabled(state, true);
  render(state, true);
  await refreshShares(state);
}

function render(state, opening = false) {
  const bottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 32;
  const messages = state.timeline.messages;
  if (!state.rendered) feed.replaceChildren();
  if (!messages.length) feed.append(element("p", "Start the conversation in #" + state.channel.name + ".", "empty"));
  let divider;
  for (const m of messages.slice(state.rendered)) {
    if (m.seq === state.divider + 1 && m.authorId !== state.user.id && opening) {
      divider = element("div", "New messages", "divider");
      feed.append(divider);
    }
    const article = element("article");
    const avatar = element("span", Array.from(m.authorName)[0].toUpperCase(),
      m.authorId === state.user.id ? "avatar mine" : "avatar");
    const body = element("div");
    const date = new Date(m.createdAt);
    const time = element("time", date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
    time.title = date.toLocaleString();
    body.append(element("strong", label(state, { id: m.authorId, name: m.authorName })), time);
    const text = element("p");
    for (const p of m.mentions) {
      const tag = element("mark", "@" + label(state, p), p.id === state.user.id ? "direct" : "");
      text.append(tag, " ");
    }
    text.append(m.text);
    body.append(text);
    article.append(avatar, body);
    feed.append(article);
  }
  state.rendered = messages.length;
  if (divider) divider.scrollIntoView({ block: "start" });
  else if (opening || bottom) feed.scrollTop = feed.scrollHeight;
  requestAnimationFrame(markRead);
}
function markRead() {
  const state = current;
  if (!state?.ready || !document.hasFocus() || document.hidden || dialog.open || main.classList.contains("expanded") ||
      feed.scrollHeight - feed.scrollTop - feed.clientHeight > 3 || state.rendered <= state.read) return;
  const timeline = state.timeline;
  const previous = state.read;
  state.read = state.rendered;
  api(state.path + "/channels/" + state.channel.id + "/read", { seq: state.read }).catch(error => {
    if (current !== state || timeline !== state.timeline) return;
    if ([401, 404].includes(error.status)) return lost(state);
    state.read = previous;
    state.socket.close();
  });
}
feed.onscroll = window.onfocus = document.onvisibilitychange = markRead;
function targets(state) {
  $("targets").replaceChildren();
  for (const p of state.people.filter(p => state.selected.has(p.id)))
    $("targets").append(button("@" + label(state, p) + " ×", () => {
      state.selected.delete(p.id);
      targets(state);
    }));
}
function select(state, person) {
  dialog.close();
  main.classList.remove("expanded");
  state.selected.add(person.id);
  targets(state);
  draft.focus();
}
$("mention").onclick = () => {
  const state = current;
  modal("Mention someone", ...state.people.map(p => button(label(state, p), () => select(state, p))));
};
$("menu").onclick = () => { main.classList.toggle("expanded"); markRead(); };
async function action(state, path, body, method) {
  try {
    const data = await api(state.path + path, body, method);
    if (current !== state) return;
    dialog.close();
    return data;
  } catch (error) {
    if (current !== state) return;
    if (error.status === 401) return lost(state);
    notice(error.message);
  }
}
$("invite").onclick = async () => {
  const invite = await action(current, "/invites", {});
  if (!invite) return;
  const input = element("input");
  input.readOnly = true;
  input.value = invite.secret;
  input.setAttribute("aria-label", "Invite code");
  modal("Invite a friend", element("p", "Share this code privately. It works once and expires in 24 hours."),
    input, button("Copy code", async () => {
      try { await navigator.clipboard.writeText(input.value); dialog.close(); notice("Code copied"); }
      catch { input.select(); }
    }, "primary"));
};
$("create").onclick = () => {
  const state = current;
  const input = element("input");
  input.placeholder = "Channel name";
  input.maxLength = 80;
  modal("Create channel", input, button("Create", async () => {
    const channel = await action(state, "/channels", { name: input.value });
    if (channel) openChannel(state, { ...channel, readSeq: 0 }).catch(() => state.socket.close());
  }, "primary"));
  input.focus();
};
draft.onkeydown = e => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("composer").requestSubmit();
  }
};
$("composer").onsubmit = async e => {
  e.preventDefault();
  const state = current;
  if (!state.ready || state.sending || !draft.value.trim()) return;
  const timeline = state.timeline;
  const text = draft.value;
  state.sending = true;
  try {
    const message = await api(state.path + "/channels/" + state.channel.id + "/messages",
      { text, mentions: [...state.selected] });
    if (current !== state || timeline !== state.timeline) return;
    timeline.add([message]);
    render(state);
    if (draft.value === text) draft.value = "";
    state.selected.clear();
    targets(state);
    draft.focus();
  } catch (error) {
    if (current !== state) return;
    if ([401, 404].includes(error.status)) return lost(state);
    notice("Send unconfirmed. Check the conversation before retrying.");
  } finally { if (timeline === state.timeline) state.sending = false; }
};
if (pilot) {
  document.title = document.querySelector("h1").textContent = "Blimp Dev";
  $("open").remove();
  $("profile").remove();
  $("devices").hidden = false;
  $("login").hidden = true;
  let warning;
  try {
    const saved = await loadDevice();
    if (saved && (desktop || saved.origin === location.origin)) {
      origin = address(saved.origin);
      token = saved.token;
    }
  } catch { warning = "Unable to load this device."; }
  if (!token) login(warning);
}
if (token) start();

const resultText = {
  connecting: "Connecting…", working: "Working", waiting: "Waiting for input", done: "Idle", unknown: "No activity signal",
  rerunning: "Rerunning on request", running: "Running tests", passed: "Tests passed", failed: "Tests failed",
};
function clearView() {
  $("watch").hidden = true;
  $("results").replaceChildren();
  $("detail").replaceChildren();
}
function clearShares() {
  $("cards").replaceChildren();
  clearView();
}
function sharePath(state) {
  return "/channels/" + state.channel.id + "/shares";
}
$("share").onclick = async () => {
  const state = current;
  const channel = state.channel;
  try {
    const { sessions } = await api("/sessions");
    if (current !== state || state.channel !== channel || !state.ready) return;
    const available = sessions.filter(s => !s.sharing);
    if (pilot && !available.length) {
      if (sessions.length) return notice("Stop the current share before starting another.");
      const { code } = await api("/pair", {});
      if (current !== state || state.channel !== channel || !state.ready) return;
      const input = element("input");
      input.readOnly = true;
      input.setAttribute("aria-label", "Pairing code");
      input.value = code;
      return modal("Connect your session",
        element("p", "Open your private Codex session and check that the account below matches. Use the pairing prompt in your developer terminal."),
        element("code", state.user.id), element("p", "Enter this private code there within two minutes. Nothing is shared yet."),
        input, button("Review audience", () => { dialog.close(); $("share").click(); }, "primary"));
    }
    if (!available.length) return notice("No private session is available on this device.");
    const select = element("select");
    select.setAttribute("aria-label", "Session");
    for (const session of available) {
      const suffix = available.length > 1 ? " · " + session.sessionId.slice(0, 6) : "";
      select.add(new Option(session.title + suffix, session.sessionId));
    }
    const mode = element("select");
    mode.setAttribute("aria-label", "What to share");
    mode.add(new Option("Activity only", "activity"));
    mode.add(new Option("Live prompts and replies", "conversation"));
    mode.hidden = !pilot;
    const audience = element("p");
    mode.onchange = select.onchange = () => {
      const sample = available[select.selectedIndex].kind === "sample";
      audience.textContent = "Everyone in " + state.space.name + ", including future members, can watch " +
        (sample ? "new test results. " : mode.value === "conversation" ?
          "new prompts and completed Codex replies, including any private details they contain. Earlier messages and tool output stay hidden. " :
          "the current state and future changes. No terminal text or controls are shared. ") +
        "Stop sharing at any time without stopping the task.";
    };
    select.onchange();
    modal("Share in #" + channel.name + "?", select, mode, audience,
      element("p", state.people.map(p => label(state, p)).join(", ")),
      button("Start sharing", () => {
        if (current !== state || state.channel !== channel || !state.ready) return dialog.close();
        return action(state, sharePath(state), { sessionId: select.value, conversation: mode.value === "conversation" });
      }, "primary publish"));
  } catch (error) { if (state === current) notice(error.message); }
};
$("dismiss").onclick = () => {
  current.watching = null;
  clearView();
  updateShares(current);
};
function updateShares(state) {
  refreshShares(state).catch(() => { if (current === state) state.socket.close(); });
}
function testControl(state, s, path) {
  const control = s.control;
  const row = element("div", "", "control");
  const command = (text, actionName) => button(text, () =>
    action(state, path + "/" + s.id + "/control", { action: actionName, requestId: control?.requestId }));
  const until = control && new Date(control.expires).toLocaleTimeString();
  if (s.owner && control) {
    const name = label(state, control.person);
    if (control.status === "pending")
      row.append(element("span", name + " wants to rerun these tests."), command("Deny", "deny"), command("Allow for 15s", "allow"));
    if (control.status === "allowed")
      row.append(element("span", name + " can rerun tests until " + until), command("Revoke", "revoke"));
  } else if (s.author.id !== state.user.id && state.watching === s.id) {
    if (control?.status === "pending") row.append("Waiting for approval to rerun tests");
    else if (control?.status === "allowed") {
      const rerun = command("Run tests", "rerun");
      rerun.disabled = ["running", "rerunning"].includes(s.state);
      row.append(element("span", "Test control until " + until), rerun);
    } else {
      if (control) row.append(element("span", "Test control " + control.status));
      row.append(command("Request test control", "request"));
    }
  }
  return row;
}
async function refreshShares(state) {
  const snapshot = state.snapshot = {};
  const active = () => state === current && state.ready && state.snapshot === snapshot;
  const path = sharePath(state);
  const { shares } = await api(state.path + path);
  if (!active()) return;
  const atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 32;
  $("cards").replaceChildren(...shares.map(s => {
    const card = element("div", "", "card");
    card.id = s.id;
    const info = element("div");
    info.append(element("strong", s.conversation ? s.title + " · Live conversation" : s.title), element("p", label(state, s.author) + " · " + resultText[s.state]));
    card.append(info);
    if (s.owner) card.append(button("Stop sharing", () => action(state, path + "/" + s.id, undefined, "DELETE"), "stop"));
    if (state.watching !== s.id) card.append(button("Watch", () => {
      clearView();
      state.watching = s.id;
      updateShares(state);
    }, "primary"));
    if (s.kind === "sample") card.append(testControl(state, s, path));
    return card;
  }));
  if (atBottom) feed.scrollTop = feed.scrollHeight;
  const id = state.watching;
  if (!shares.some(s => s.id === id)) {
    state.watching = null;
    return clearView();
  }
  let live;
  try { live = await api(state.path + path + "/" + id); }
  catch (error) {
    if (error.status !== 404) throw error;
    if (active()) clearView();
    return;
  }
  if (!active() || state.watching !== id) return;
  const follow = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 32;
  $("watch").hidden = false;
  $("detail").replaceChildren(element("strong", live.title), element("p", label(state, live.author) + " · Read only"));
  const list = $("results");
  const pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 32;
  list.classList.toggle("conversation", !!live.messages);
  if (live.messages) {
    const messages = live.messages.map(({ role, text }) => {
      const row = element("li", "", role);
      row.append(element("strong", role === "prompt" ? label(state, live.author) : "Codex"), element("p", text));
      return row;
    });
    if (!messages.length) messages.push(element("li", "Waiting for the next prompt…"));
    list.replaceChildren(...messages);
  } else {
    list.start = live.results[0]?.seq || 1;
    list.replaceChildren(...live.results.map(row => element("li", resultText[row.result], row.result)));
  }
  if (pinned) list.scrollTop = list.scrollHeight;
  if (follow) feed.scrollTop = feed.scrollHeight;
}
