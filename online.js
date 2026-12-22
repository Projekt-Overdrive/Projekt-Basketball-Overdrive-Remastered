import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
const SUPABASE_URL = "https://gbwbguzwukgkgsudlexd.supabase.co";
const SUPABASE_KEY = "sb_publishable_lbneeoQPgFhu5ThzHt_WTg_X9tVbwCB";
const ONLINE_MODES = ["arena", "streetball", "sudden", "shootout", "rush"];
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ROOM_CODE_RE = /^[A-Z2-9]{6}$/;
const USERNAME_RE = /^[a-zA-Z0-9_]{3,20}$/;
function cleanUsername(raw) {
  return String(raw ?? "").trim().replace(/^@+/, "");
}
function cleanName(raw, fallback = "Baller") {
  const s = String(raw ?? "").replace(/[\u0000-\u001F\u007F]/g, "").trim().slice(0, 20);
  return s.length >= 2 ? s : fallback;
}
function makeRoomCode() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < 6; i++) out += CODE_CHARS[bytes[i] % CODE_CHARS.length];
  return out;
}
function isOnlineMode(m) {
  return ONLINE_MODES.includes(m);
}
function el(tag, opts) {
  const node = document.createElement(tag);
  if (opts?.className) node.className = opts.className;
  if (opts?.text !== void 0) node.textContent = opts.text;
  if (opts?.type && node instanceof HTMLButtonElement) node.type = opts.type;
  return node;
}
function friendlyAuthError(err) {
  const code = String(err?.code || "");
  const msg = String(err?.message || err || "").trim();
  if (code === "PGRST202" || /could not find the function.*bor_(signup|signin|update_profile)/i.test(msg)) {
    return "Run supabase/username_auth.sql in your Supabase SQL Editor once to enable username accounts.";
  }
  if (!msg) return "Something went wrong. Please try again.";
  if (/wrong username or password/i.test(msg)) return "Wrong username or password.";
  if (/already taken/i.test(msg)) return "That username is already taken. Try signing in.";
  if (/3-20|letters, numbers/i.test(msg)) return "Username must be 3–20 letters, numbers, or underscores.";
  if (/password.*at least/i.test(msg)) return "Password must be at least 6 characters.";
  if (/session expired/i.test(msg)) return "Session expired — please sign in again.";
  if (/rate limit/i.test(msg)) return "Too many attempts — wait a moment and try again.";
  return msg;
}
const MODE_LABELS = {
  arena: "Arena 21",
  streetball: "Streetball 11",
  sudden: "Sudden Death",
  shootout: "3-Pt Shootout",
  rush: "Arcade Rush"
};
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false
  },
  realtime: {
    params: { eventsPerSecond: 40 }
  }
});
let currentUser = null;
let sessionToken = null;
let hasEnteredApp = false;
let authMode = "signin";
let draftUsername = "";
let authBusy = false;
let authMsg = "";
let authMsgKind = "info";
let role = null;
let roomCode = "";
let roomMode = "streetball";
let roomIsPublic = true;
let inMatch = false;
let roomMsg = "";
let roomMsgKind = "info";
let opponentConnected = false;
let guestReady = false;
let hostRematchReady = false;
let guestRematchReady = false;
let roomPeers = [];
let lobbyRooms = [];
let roomChannel = null;
let lobbyChannel = null;
let hostSnapSeq = 0;
let lastHostSnapMs = 0;
let lastGuestInputSeq = -1;
let lastGuestActSeq = 0;
let guestInputSeq = 0;
let guestActSeq = 0;
let lastSentHeld = null;
let lastSentDir = 0;
let latestSnap = null;
let latestSnapRecvMs = 0;
let lastAppliedSnapSeq = -1;
let winnerShownForMatch = false;
let cloudSaveTimer = null;
let lastCloudLoadUid = null;
function getDisplayName() {
  if (!currentUser) return "Guest";
  if (typeof currentUser.display_name === "string" && currentUser.display_name.trim().length >= 2) {
    return cleanName(currentUser.display_name);
  }
  return cleanName(currentUser.username || "Baller");
}
function getHandle() {
  if (!currentUser || !currentUser.username) return "";
  return "@" + currentUser.username.toLowerCase();
}
function getNames() {
  const host = roomPeers.find((p) => p.role === "host");
  const guest = roomPeers.find((p) => p.role === "guest");
  return {
    blue: cleanName(host?.name, role === "host" ? getDisplayName() : "Blue"),
    red: cleanName(guest?.name, role === "guest" ? getDisplayName() : "Waiting...")
  };
}
function setAuthStatus(msg, kind = "info") {
  authMsg = msg;
  authMsgKind = kind;
  renderEntryGateUI();
  renderAccountUI();
}
function setRoomStatus(msg, kind = "info") {
  roomMsg = msg;
  roomMsgKind = kind;
  renderOnlineUI();
}
function bridge() {
  return window.BORGameBridge;
}
function enterApp() {
  hasEnteredApp = true;
  document.body.classList.remove("entry-locked");
  const gate = document.getElementById("entryGate");
  if (gate) gate.hidden = true;
  bridge()?.openMenu();
  bridge()?.setMenuTab("play");
  renderAccountUI();
  renderOnlineUI();
  syncRoomBar();
}
function showEntryGate() {
  hasEnteredApp = false;
  document.body.classList.add("entry-locked");
  const gate = document.getElementById("entryGate");
  if (gate) gate.hidden = false;
  renderEntryGateUI();
}
function syncRoomBar() {
  const bar = document.getElementById("onlineBar");
  if (!bar) return;
  if (!roomCode || !inMatch) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const codeEl = document.getElementById("onlineBarCode");
  const roleEl = document.getElementById("onlineBarRole");
  const stateEl = document.getElementById("onlineBarState");
  if (codeEl) codeEl.textContent = roomCode;
  if (roleEl) roleEl.textContent = role === "host" ? "BLUE (HOST)" : "RED (GUEST)";
  if (stateEl) {
    stateEl.textContent = opponentConnected ? "LIVE" : "OPPONENT LEFT";
    stateEl.classList.toggle("disc", !opponentConnected);
  }
}
function buildAuthForm(onSuccess, noteText) {
  const frag = document.createDocumentFragment();
  const toggleRow = el("div", { className: "onl-seg" });
  const signInTab = el("button", { className: authMode === "signin" ? "active" : "", text: "Sign In", type: "button" });
  const signUpTab = el("button", { className: authMode === "signup" ? "active" : "", text: "Create Account", type: "button" });
  signInTab.onclick = () => {
    authMode = "signin";
    authMsg = "";
    renderEntryGateUI();
    renderAccountUI();
  };
  signUpTab.onclick = () => {
    authMode = "signup";
    authMsg = "";
    renderEntryGateUI();
    renderAccountUI();
  };
  toggleRow.append(signInTab, signUpTab);
  const form = el("form", { className: "onl-form" });
  form.noValidate = true;
  const fUser = el("label", { className: "onl-field" });
  fUser.append(el("span", { text: "Username" }));
  const userInput = el("input");
  userInput.type = "text";
  userInput.maxLength = 20;
  userInput.value = draftUsername;
  userInput.oninput = () => {
    draftUsername = userInput.value;
  };
  userInput.placeholder = authMode === "signup" ? "3–20 letters, numbers, or _" : "Your username";
  userInput.setAttribute("autocomplete", "username");
  userInput.setAttribute("autocapitalize", "none");
  userInput.setAttribute("spellcheck", "false");
  userInput.required = true;
  fUser.append(userInput);
  const fPass = el("label", { className: "onl-field" });
  fPass.append(el("span", { text: "Password" }));
  const passInput = el("input");
  passInput.type = "password";
  passInput.placeholder = authMode === "signup" ? "At least 6 characters" : "Your password";
  passInput.setAttribute("autocomplete", authMode === "signup" ? "new-password" : "current-password");
  passInput.required = true;
  fPass.append(passInput);
  const submit = el("button", {
    className: "onl-primary",
    type: "submit",
    text: authBusy ? "Please wait..." : authMode === "signup" ? "Create Account" : "Sign In"
  });
  submit.disabled = authBusy;
  form.append(fUser, fPass, submit);
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const rawUser = cleanUsername(userInput.value);
    const password = passInput.value;
    if (!USERNAME_RE.test(rawUser)) {
      setAuthStatus("Username must be 3–20 letters, numbers, or underscores.", "err");
      return;
    }
    if (password.length < 6) {
      setAuthStatus("Password must be at least 6 characters.", "err");
      return;
    }
    authBusy = true;
    setAuthStatus("", "info");
    try {
      const rpcName = authMode === "signup" ? "bor_signup" : "bor_signin";
      const { data, error } = await supabase.rpc(rpcName, {
        p_username: rawUser,
        p_password: password
      });
      if (error) throw error;
      const payload = data;
      if (!payload?.token || !payload?.user?.id) {
        throw new Error("Could not start session. Please try again.");
      }
      sessionToken = payload.token;
      currentUser = payload.user;
      draftUsername = "";
      maybeHydrateCloudSave(currentUser);
      setAuthStatus(authMode === "signup" ? "Account created and signed in!" : "Signed in! Cloud loadout synced.", "ok");
      void ensureLobby();
      if (typeof window._onBorAuthChange === "function") window._onBorAuthChange();
      onSuccess();
    } catch (err) {
      setAuthStatus(friendlyAuthError(err), "err");
    } finally {
      authBusy = false;
      renderEntryGateUI();
      renderAccountUI();
      renderOnlineUI();
    }
  };
  frag.append(toggleRow, form);
  if (authMsg) frag.append(el("p", { className: "onl-status " + authMsgKind, text: authMsg }));
  if (noteText) frag.append(el("p", { className: "onl-note", text: noteText }));
  return frag;
}
function renderEntryGateUI() {
  const gate = document.getElementById("entryGate");
  const body = document.getElementById("entryGateBody");
  if (!gate || !body) return;
  if (hasEnteredApp) {
    gate.hidden = true;
    document.body.classList.remove("entry-locked");
    return;
  }
  gate.hidden = false;
  document.body.classList.add("entry-locked");
  body.replaceChildren();
  body.append(buildAuthForm(() => enterApp(), ""));
  const divider = el("div", { className: "entry-divider", text: "or" });
  const guestBtn = el("button", {
    className: "entry-guest",
    type: "button",
    text: "Play as Guest"
  });
  guestBtn.onclick = () => {
    authMsg = "";
    draftUsername = "";
    bridge()?.resetToGuestDefaults?.();
    enterApp();
  };
  const guestNote = el("p", {
    className: "onl-note",
    text: "Guests can play all solo and local 2P modes right away. Sign in anytime from the top bar for Online 1v1."
  });
  body.append(divider, guestBtn, guestNote);
}
function renderAccountUI() {
  const chip = document.getElementById("accountChip");
  if (chip) {
    chip.classList.toggle("signed-in", !!currentUser);
    chip.replaceChildren();
    const dot = el("span", { className: "acct-dot" });
    const label = el("span", { text: currentUser ? getDisplayName() : "Guest · Sign In" });
    chip.append(dot, label);
  }
  const root = document.getElementById("settingsAccountBody");
  if (!root) return;
  root.replaceChildren();
  if (!currentUser) {
    const card2 = el("div", { className: "onl-card" });
    const head2 = el("div", { className: "onl-profile-head" });
    const badge2 = el("div", { className: "onl-avatar", text: "G" });
    const info2 = el("div", { className: "onl-profile-info" });
    info2.append(
      el("div", { className: "onl-profile-name", text: "Guest Mode" }),
      el("div", { className: "onl-profile-email", text: "Sign in for Online 1v1 & cloud saves" })
    );
    head2.append(badge2, info2);
    const actions2 = el("div", { className: "onl-actions-row" });
    const backBtn = el("button", {
      className: "onl-primary",
      type: "button",
      text: "Go to Sign In Screen"
    });
    backBtn.onclick = () => {
      authMsg = "";
      showEntryGate();
    };
    actions2.append(backBtn);
    card2.append(head2, actions2);
    root.append(card2);
    if (authMsg) root.append(el("p", { className: "onl-status " + authMsgKind, text: authMsg }));
    return;
  }
  const card = el("div", { className: "onl-card" });
  const head = el("div", { className: "onl-profile-head" });
  const badge = el("div", { className: "onl-avatar", text: getDisplayName().slice(0, 2).toUpperCase() });
  const info = el("div", { className: "onl-profile-info" });
  info.append(
    el("div", { className: "onl-profile-name", text: getDisplayName() }),
    el("div", { className: "onl-profile-email", text: getHandle() })
  );
  head.append(badge, info);
  const form = el("form", { className: "onl-inline-form" });
  const nameIn = el("input");
  nameIn.type = "text";
  nameIn.maxLength = 20;
  nameIn.value = getDisplayName();
  nameIn.placeholder = "Court name";
  const saveBtn = el("button", { className: "onl-secondary", type: "submit", text: authBusy ? "Saving..." : "Update Name" });
  saveBtn.disabled = authBusy;
  form.append(nameIn, saveBtn);
  form.onsubmit = async (ev) => {
    ev.preventDefault();
    const nextName = cleanName(nameIn.value, "");
    if (nextName.length < 2) {
      setAuthStatus("Name must be 2–20 characters.", "err");
      return;
    }
    if (!sessionToken) {
      setAuthStatus("Session expired — please sign in again.", "err");
      return;
    }
    authBusy = true;
    renderAccountUI();
    try {
      const { data, error } = await supabase.rpc("bor_update_profile", {
        p_token: sessionToken,
        p_display_name: nextName
      });
      if (error) throw error;
      if (data && typeof data === "object") currentUser = data;
      if (roomChannel) await trackRoomPresence();
      setAuthStatus("Court name updated.", "ok");
    } catch (err) {
      setAuthStatus(friendlyAuthError(err), "err");
    } finally {
      authBusy = false;
      renderAccountUI();
      renderOnlineUI();
    }
  };
  const actions = el("div", { className: "onl-actions-row" });
  const signOutBtn = el("button", { className: "onl-danger", type: "button", text: "Sign Out / Switch Account" });
  signOutBtn.onclick = async () => {
    const tok = sessionToken;
    if (cloudSaveTimer != null) {
      window.clearTimeout(cloudSaveTimer);
      cloudSaveTimer = null;
    }
    await leaveRoom(true);
    sessionToken = null;
    currentUser = null;
    draftUsername = "";
    lastCloudLoadUid = null;
    bridge()?.resetToGuestDefaults?.();
    if (typeof window._onBorAuthChange === "function") window._onBorAuthChange();
    if (tok) {
      try {
        await supabase.rpc("bor_signout", { p_token: tok });
      } catch {
      }
    }
    setAuthStatus("Signed out.", "info");
    renderOnlineUI();
    showEntryGate();
  };
  actions.append(signOutBtn);
  card.append(head, form, actions);
  root.append(card);
  if (authMsg) root.append(el("p", { className: "onl-status " + authMsgKind, text: authMsg }));
}
function renderOnlineUI() {
  const root = document.getElementById("onlinePanelBody");
  if (!root) return;
  root.replaceChildren();
  if (!currentUser) {
    const gate = el("div", { className: "onl-card onl-center" });
    gate.append(
      el("div", { className: "onl-gate-title", text: "Sign in to play Online 1v1" }),
      el("p", {
        className: "onl-note",
        text: "Create a free account or sign in to host rooms, join friends by 6-letter code, or jump into open lobby games."
      })
    );
    const goAuth = el("button", { className: "onl-primary", type: "button", text: "Sign In / Create Account" });
    goAuth.onclick = () => {
      authMsg = "";
      showEntryGate();
    };
    gate.append(goAuth);
    root.append(gate);
    return;
  }
  if (roomCode) {
    const card = el("div", { className: "onl-card" });
    const top = el("div", { className: "onl-room-top" });
    const codeBox = el("div", { className: "onl-code-box" });
    codeBox.append(
      el("span", { className: "onl-code-lbl", text: "ROOM CODE" }),
      el("span", { className: "onl-code-val", text: roomCode })
    );
    const copyBtn = el("button", { className: "onl-secondary", type: "button", text: "Copy Code" });
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(roomCode);
        setRoomStatus("Copied room code " + roomCode + "!", "ok");
      } catch {
        setRoomStatus("Share code: " + roomCode, "info");
      }
    };
    top.append(codeBox, copyBtn);
    const modeRow = el("div", { className: "onl-mode-row" });
    modeRow.append(el("span", { className: "onl-small-lbl", text: "Mode:" }));
    if (role === "host" && !inMatch) {
      const sel = el("select", { className: "onl-select" });
      for (const m of ONLINE_MODES) {
        const opt = new Option(MODE_LABELS[m], m);
        if (m === roomMode) opt.selected = true;
        sel.add(opt);
      }
      sel.onchange = async () => {
        const next = sel.value;
        if (!isOnlineMode(next)) return;
        roomMode = next;
        guestReady = false;
        await broadcastEvent("mode", { mode: roomMode });
        await trackLobbyPresence();
        await trackRoomPresence();
        renderOnlineUI();
      };
      modeRow.append(sel);
    } else {
      modeRow.append(el("strong", { text: MODE_LABELS[roomMode] }));
    }
    modeRow.append(
      el("span", {
        className: "onl-vis-tag",
        text: roomIsPublic ? "Public Lobby" : "Private Code"
      })
    );
    const slots = el("div", { className: "onl-slots" });
    const hostPeer = roomPeers.find((p) => p.role === "host");
    const guestPeer = roomPeers.find((p) => p.role === "guest");
    const slotHost = el("div", { className: "onl-slot blue" });
    slotHost.append(
      el("span", { className: "onl-slot-role", text: "BLUE · HOST" }),
      el("span", { className: "onl-slot-name", text: hostPeer ? hostPeer.name : "Host" }),
      el("span", { className: "onl-slot-sub", text: "Ready" })
    );
    const slotGuest = el("div", { className: "onl-slot red" });
    slotGuest.append(
      el("span", { className: "onl-slot-role", text: "RED · CHALLENGER" }),
      el("span", { className: "onl-slot-name", text: guestPeer ? guestPeer.name : "Waiting for opponent..." }),
      el("span", {
        className: "onl-slot-sub",
        text: guestPeer ? guestPeer.ready ? "Ready!" : "Joined" : "Share room code"
      })
    );
    slots.append(slotHost, slotGuest);
    const actions = el("div", { className: "onl-actions-row" });
    if (role === "host") {
      const startBtn = el("button", {
        className: "onl-primary",
        type: "button",
        text: inMatch ? "Return to Match" : guestPeer ? "Start Match" : "Waiting for Player 2..."
      });
      startBtn.disabled = !guestPeer && !inMatch;
      startBtn.onclick = () => {
        if (inMatch) {
          bridge()?.openMenu();
          return;
        }
        hostStartMatch();
      };
      actions.append(startBtn);
    } else {
      const readyBtn = el("button", {
        className: guestReady ? "onl-secondary" : "onl-primary",
        type: "button",
        text: inMatch ? "Return to Match" : guestReady ? "Unready" : "Ready Up"
      });
      readyBtn.onclick = async () => {
        if (inMatch) {
          bridge()?.openMenu();
          return;
        }
        guestReady = !guestReady;
        await trackRoomPresence();
        renderOnlineUI();
      };
      actions.append(readyBtn);
    }
    const leaveBtn = el("button", { className: "onl-danger", type: "button", text: "Leave Room" });
    leaveBtn.onclick = () => void leaveRoom(false);
    actions.append(leaveBtn);
    card.append(top, modeRow, slots, actions);
    root.append(card);
    if (roomMsg) root.append(el("p", { className: "onl-status " + roomMsgKind, text: roomMsg }));
    return;
  }
  const grid = el("div", { className: "onl-split" });
  const hostCard = el("div", { className: "onl-card" });
  hostCard.append(el("div", { className: "onl-card-title", text: "Host a Match" }));
  const mSel = el("select", { className: "onl-select" });
  for (const m of ONLINE_MODES) {
    const opt = new Option(MODE_LABELS[m], m);
    if (m === roomMode) opt.selected = true;
    mSel.add(opt);
  }
  mSel.onchange = () => {
    if (isOnlineMode(mSel.value)) roomMode = mSel.value;
  };
  const visLabel = el("label", { className: "onl-check" });
  const visChk = el("input");
  visChk.type = "checkbox";
  visChk.checked = roomIsPublic;
  visChk.onchange = () => {
    roomIsPublic = visChk.checked;
  };
  visLabel.append(visChk, el("span", { text: "List in Open Lobby" }));
  const createBtn = el("button", { className: "onl-primary", type: "button", text: "Create Room" });
  createBtn.onclick = () => void createRoom(roomMode, roomIsPublic);
  hostCard.append(mSel, visLabel, createBtn);
  const joinCard = el("div", { className: "onl-card" });
  joinCard.append(el("div", { className: "onl-card-title", text: "Join by Code" }));
  const codeForm = el("form", { className: "onl-form" });
  const codeInput = el("input");
  codeInput.type = "text";
  codeInput.maxLength = 6;
  codeInput.placeholder = "6-LETTER CODE";
  codeInput.className = "onl-code-input";
  codeInput.oninput = () => {
    codeInput.value = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6);
  };
  const joinBtn = el("button", { className: "onl-primary", type: "submit", text: "Join Room" });
  codeForm.append(codeInput, joinBtn);
  codeForm.onsubmit = (ev) => {
    ev.preventDefault();
    const code = codeInput.value.trim().toUpperCase();
    if (!ROOM_CODE_RE.test(code)) {
      setRoomStatus("Enter a valid 6-character room code (no 0, O, 1, or I).", "err");
      return;
    }
    void joinRoom(code);
  };
  joinCard.append(codeForm);
  grid.append(hostCard, joinCard);
  root.append(grid);
  const lobbyWrap = el("div", { className: "onl-card" });
  const lHead = el("div", { className: "onl-lobby-head" });
  lHead.append(
    el("span", { className: "onl-card-title", text: "Open Rooms" }),
    el("span", { className: "onl-small-lbl", text: lobbyRooms.length ? lobbyRooms.length + " waiting" : "Live" })
  );
  lobbyWrap.append(lHead);
  if (!lobbyRooms.length) {
    lobbyWrap.append(el("p", { className: "onl-note", text: "No open rooms right now — create one and list it here!" }));
  } else {
    const list = el("div", { className: "onl-lobby-list" });
    for (const r of lobbyRooms) {
      const row = el("div", { className: "onl-lobby-row" });
      const info = el("div", { className: "onl-lobby-info" });
      info.append(
        el("strong", { text: r.hostName }),
        el("span", { text: MODE_LABELS[r.mode] + " · " + r.code })
      );
      const btn = el("button", { className: "onl-secondary", type: "button", text: "Join" });
      btn.onclick = () => void joinRoom(r.code);
      row.append(info, btn);
      list.append(row);
    }
    lobbyWrap.append(list);
  }
  root.append(lobbyWrap);
  if (roomMsg) root.append(el("p", { className: "onl-status " + roomMsgKind, text: roomMsg }));
  root.append(
    el("p", {
      className: "onl-note",
      text: "Online 1v1: Jump with W / Up / Space (or button), move with A/D or arrows, and Cross/Steal with S / Shift (Blue as Host, Red as Guest)."
    })
  );
}
async function ensureLobby() {
  if (lobbyChannel) return;
  const key = currentUser?.id || "anon-" + Math.random().toString(36).slice(2, 8);
  const ch = supabase.channel("bor-lobby", {
    config: { presence: { key } }
  });
  ch.on("presence", { event: "sync" }, () => {
    const state = ch.presenceState();
    const rooms = [];
    for (const entries of Object.values(state)) {
      for (const item of entries) {
        if (item && typeof item.code === "string" && ROOM_CODE_RE.test(item.code) && item.hostId !== currentUser?.id && isOnlineMode(item.mode)) {
          rooms.push({
            code: item.code,
            hostId: item.hostId,
            hostName: cleanName(item.hostName),
            mode: item.mode,
            createdAt: Number(item.createdAt) || 0
          });
        }
      }
    }
    rooms.sort((a, b) => b.createdAt - a.createdAt);
    lobbyRooms = rooms.slice(0, 12);
    renderOnlineUI();
  });
  lobbyChannel = ch;
  await ch.subscribe(async (status) => {
    if (status === "SUBSCRIBED") await trackLobbyPresence();
  });
}
async function trackLobbyPresence() {
  if (!lobbyChannel || !currentUser) return;
  if (role === "host" && roomCode && roomIsPublic && !inMatch) {
    await lobbyChannel.track({
      code: roomCode,
      hostId: currentUser.id,
      hostName: getDisplayName(),
      mode: roomMode,
      createdAt: Date.now()
    });
  } else {
    try {
      await lobbyChannel.untrack();
    } catch {
    }
  }
}
async function trackRoomPresence() {
  if (!roomChannel || !currentUser || !role) return;
  const prof = bridge()?.getLocalProfile() || { color: role === "host" ? "#1f6fd1" : "#d1402f", playStyle: "baseline" };
  await roomChannel.track({
    userId: currentUser.id,
    name: getDisplayName(),
    role,
    color: role === "host" ? prof.color : "#d1402f",
    playStyle: prof.playStyle,
    ready: role === "host" ? true : guestReady
  });
}
async function broadcastEvent(event, payload) {
  if (!roomChannel) return;
  try {
    await roomChannel.send({ type: "broadcast", event, payload });
  } catch {
  }
}
function readPeersFromChannel(ch) {
  const st = ch.presenceState();
  const peers = [];
  for (const list of Object.values(st)) {
    for (const p of list) {
      if (p && (p.role === "host" || p.role === "guest")) {
        peers.push({
          userId: String(p.userId || ""),
          name: cleanName(p.name),
          role: p.role,
          color: typeof p.color === "string" && /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : p.role === "host" ? "#1f6fd1" : "#d1402f",
          playStyle: String(p.playStyle || "baseline"),
          ready: !!p.ready
        });
      }
    }
  }
  return peers;
}
async function attachRoomChannel(code, nextRole) {
  await leaveRoom(true);
  role = nextRole;
  roomCode = code;
  inMatch = false;
  guestReady = false;
  hostRematchReady = false;
  guestRematchReady = false;
  lastGuestInputSeq = -1;
  lastGuestActSeq = 0;
  lastAppliedSnapSeq = -1;
  winnerShownForMatch = false;
  latestSnap = null;
  const ch = supabase.channel("bor-room-" + code, {
    config: {
      presence: { key: currentUser.id },
      broadcast: { self: false, ack: false }
    }
  });
  ch.on("presence", { event: "sync" }, () => {
    const prevPeers = roomPeers;
    roomPeers = readPeersFromChannel(ch);
    const otherRole = role === "host" ? "guest" : "host";
    const other = roomPeers.find((p) => p.role === otherRole);
    const wasConnected = opponentConnected;
    opponentConnected = !!other;
    const names = getNames();
    bridge()?.setOpponentTag(names.blue, names.red);
    if (inMatch && wasConnected && !opponentConnected) {
      setRoomStatus("Opponent disconnected.", "err");
    } else if (!inMatch && role === "host" && other && !prevPeers.find((p) => p.role === "guest")) {
      setRoomStatus(other.name + " joined! Click Start Match.", "ok");
    }
    syncRoomBar();
    renderOnlineUI();
  });
  ch.on("broadcast", { event: "mode" }, ({ payload }) => {
    if (role !== "guest") return;
    const m = String(payload?.mode || "");
    if (isOnlineMode(m)) {
      roomMode = m;
      renderOnlineUI();
    }
  });
  ch.on("broadcast", { event: "start" }, ({ payload }) => {
    if (role !== "guest") return;
    const p = payload;
    const m = isOnlineMode(String(p?.mode || "")) ? String(p.mode) : roomMode;
    roomMode = m;
    inMatch = true;
    winnerShownForMatch = false;
    hostRematchReady = false;
    guestRematchReady = false;
    lastAppliedSnapSeq = -1;
    latestSnap = null;
    lastSentHeld = null;
    lastSentDir = 0;
    guestActSeq = 0;
    const names = getNames();
    bridge()?.setOpponentTag(names.blue, names.red);
    bridge()?.startOnlineMatch(
      roomMode,
      typeof p?.hostColor === "string" ? p.hostColor : "#1f6fd1",
      typeof p?.guestColor === "string" ? p.guestColor : "#d1402f"
    );
    syncRoomBar();
    renderOnlineUI();
  });
  ch.on("broadcast", { event: "input" }, ({ payload }) => {
    if (role !== "host" || !inMatch) return;
    const inp = payload;
    const seq = Number(inp?.seq);
    if (!Number.isFinite(seq) || seq <= lastGuestInputSeq) return;
    lastGuestInputSeq = seq;
    if (typeof inp.held === "boolean") {
      if (inp.held) {
        bridge()?.triggerPress(1);
      } else {
        bridge()?.setPlayerHeld(1, false);
      }
    }
    if (inp.dir === -1 || inp.dir === 0 || inp.dir === 1) {
      bridge()?.setPlayerMove(1, inp.dir);
    }
    const aSeq = Number(inp?.actSeq);
    if (Number.isFinite(aSeq) && aSeq > lastGuestActSeq && (inp.actKind === "cross" || inp.actKind === "steal" || inp.actKind === "lob")) {
      lastGuestActSeq = aSeq;
      bridge()?.triggerAction(1, inp.actKind);
    }
  });
  ch.on("broadcast", { event: "req_state" }, () => {
    if (role === "host" && inMatch) sendHostSnapshot(true);
  });
  ch.on("broadcast", { event: "state" }, ({ payload }) => {
    if (role !== "guest" || !inMatch) return;
    const snap = payload;
    if (!snap || typeof snap.seq !== "number" || snap.seq <= lastAppliedSnapSeq) return;
    lastAppliedSnapSeq = snap.seq;
    latestSnap = snap;
    latestSnapRecvMs = performance.now();
    bridge()?.applyState(snap);
    if (snap.matchWinner != null && !winnerShownForMatch) {
      winnerShownForMatch = true;
      bridge()?.openWinner();
    }
  });
  ch.on("broadcast", { event: "fx" }, ({ payload }) => {
    if (role !== "guest" || !inMatch) return;
    const fx = payload;
    if (fx.kind === "sfx" && fx.name) bridge()?.playSfx(fx.name, fx.arg);
    else if (fx.kind === "burst" && Number.isFinite(fx.x) && Number.isFinite(fx.y)) {
      bridge()?.triggerBurst(Number(fx.x), Number(fx.y), Number(fx.n) || 16, fx.col || null);
    } else if (fx.kind === "ankle" && Number.isFinite(fx.x) && Number.isFinite(fx.y)) {
      bridge()?.triggerAnkleFx(Number(fx.x), Number(fx.y), Number(fx.attIdx) || 0, Number(fx.vicIdx) || 1);
    }
  });
  ch.on("broadcast", { event: "rematch" }, ({ payload }) => {
    const r = payload?.role;
    if (r === "host") hostRematchReady = true;
    if (r === "guest") guestRematchReady = true;
    updateRematchButtonText();
    if (role === "host" && hostRematchReady && guestRematchReady) {
      hostStartMatch();
    }
  });
  ch.on("broadcast", { event: "leave" }, () => {
    opponentConnected = false;
    setRoomStatus("Opponent left the room.", "err");
    syncRoomBar();
    renderOnlineUI();
  });
  roomChannel = ch;
  await ch.subscribe(async (status) => {
    if (status === "SUBSCRIBED") {
      await trackRoomPresence();
      await trackLobbyPresence();
      if (role === "guest") {
        setRoomStatus("Joined room " + code + "! Waiting for host to start.", "ok");
        await broadcastEvent("req_state", {});
      } else {
        setRoomStatus(
          roomIsPublic ? "Room " + code + " is live in the Open Lobby!" : "Private room " + code + " ready — share the code!",
          "ok"
        );
      }
      renderOnlineUI();
    } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
      setRoomStatus("Connection issue — retrying...", "err");
    }
  });
}
async function createRoom(mode, isPublic) {
  if (!currentUser) {
    authMsg = "";
    showEntryGate();
    return;
  }
  roomMode = mode;
  roomIsPublic = isPublic;
  const code = makeRoomCode();
  setRoomStatus("Creating room...", "info");
  await attachRoomChannel(code, "host");
}
async function joinRoom(code) {
  if (!currentUser) {
    authMsg = "";
    showEntryGate();
    return;
  }
  roomIsPublic = false;
  setRoomStatus("Joining room " + code + "...", "info");
  await attachRoomChannel(code, "guest");
}
function hostStartMatch() {
  if (role !== "host" || !roomChannel) return;
  const hostPeer = roomPeers.find((p) => p.role === "host");
  const guestPeer = roomPeers.find((p) => p.role === "guest");
  const hostColor = hostPeer?.color || bridge()?.getLocalProfile().color || "#1f6fd1";
  const guestColor = guestPeer?.color || "#d1402f";
  inMatch = true;
  winnerShownForMatch = false;
  hostRematchReady = false;
  guestRematchReady = false;
  lastGuestInputSeq = -1;
  lastGuestActSeq = 0;
  hostSnapSeq = 0;
  const names = getNames();
  bridge()?.setOpponentTag(names.blue, names.red);
  bridge()?.startOnlineMatch(roomMode, hostColor, guestColor);
  void broadcastEvent("start", { mode: roomMode, hostColor, guestColor });
  void trackLobbyPresence();
  syncRoomBar();
  renderOnlineUI();
  sendHostSnapshot(true);
}
function sendHostSnapshot(force = false) {
  if (role !== "host" || !inMatch || !roomChannel) return;
  const now = performance.now();
  if (!force && now - lastHostSnapMs < 33) return;
  lastHostSnapMs = now;
  const st = bridge()?.getState();
  if (!st) return;
  const snap = { seq: ++hostSnapSeq, ts: Date.now(), ...st };
  void broadcastEvent("state", snap);
}
function sendInput(held) {
  if (role !== "guest" || !inMatch || !roomChannel) return;
  if (held === lastSentHeld) return;
  lastSentHeld = held;
  void broadcastEvent("input", { held, dir: lastSentDir, seq: ++guestInputSeq });
}
function sendMove(dir) {
  if (role !== "guest" || !inMatch || !roomChannel) return;
  if (dir === lastSentDir) return;
  lastSentDir = dir;
  void broadcastEvent("input", { held: lastSentHeld === true, dir, seq: ++guestInputSeq });
}
function sendAction(kind) {
  if (role !== "guest" || !inMatch || !roomChannel) return;
  guestActSeq++;
  void broadcastEvent("input", { held: lastSentHeld === true, dir: lastSentDir, actSeq: guestActSeq, actKind: kind, seq: ++guestInputSeq });
}
function tickHost() {
  if (role !== "host" || !inMatch) return;
  sendHostSnapshot(false);
}
function tickGuest() {
  if (role !== "guest" || !inMatch || !latestSnap) return;
  const dtFrames = Math.min(3, Math.max(0, (performance.now() - latestSnapRecvMs) / (1e3 / 60)));
  if (dtFrames <= 0.1) return;
  const b = bridge();
  if (!b) return;
  const copy = {
    ...latestSnap,
    players: [
      { ...latestSnap.players[0] },
      { ...latestSnap.players[1] }
    ],
    ball: { ...latestSnap.ball }
  };
  for (const p of copy.players) {
    if (p.air) {
      p.x = Math.max(30, Math.min(1470, p.x + p.vx * dtFrames * 0.6));
      p.y = Math.min(354, p.y + p.vy * dtFrames * 0.6);
    }
  }
  if (!copy.ball.scored && copy.ball.ownerIdx === -1) {
    copy.ball.x = Math.max(16, Math.min(1484, copy.ball.x + copy.ball.vx * dtFrames * 0.7));
    copy.ball.y = Math.min(384, copy.ball.y + copy.ball.vy * dtFrames * 0.7);
  }
  b.applyState(copy);
}
function updateRematchButtonText() {
  const btn = document.getElementById("playAgain");
  if (!btn || !inMatch) return;
  if (role === "host") {
    btn.textContent = hostRematchReady ? "Waiting for Opponent..." : guestRematchReady ? "Accept Rematch" : "Rematch";
  } else if (role === "guest") {
    btn.textContent = guestRematchReady ? "Waiting for Host..." : hostRematchReady ? "Accept Rematch" : "Rematch";
  }
}
function requestRematch() {
  if (!inMatch || !role) return;
  if (role === "host") hostRematchReady = true;
  else guestRematchReady = true;
  void broadcastEvent("rematch", { role });
  updateRematchButtonText();
  if (role === "host" && hostRematchReady && guestRematchReady) {
    hostStartMatch();
  }
}
async function leaveRoom(silent = false) {
  const hadRoom = !!roomChannel;
  if (roomChannel && !silent) {
    await broadcastEvent("leave", {});
  }
  if (roomChannel) {
    try {
      await supabase.removeChannel(roomChannel);
    } catch {
    }
    roomChannel = null;
  }
  role = null;
  roomCode = "";
  inMatch = false;
  opponentConnected = false;
  guestReady = false;
  hostRematchReady = false;
  guestRematchReady = false;
  roomPeers = [];
  latestSnap = null;
  lastSentHeld = null;
  lastSentDir = 0;
  guestActSeq = 0;
  winnerShownForMatch = false;
  bridge()?.setOpponentTag("", "");
  await trackLobbyPresence();
  syncRoomBar();
  if (!silent && hadRoom) {
    setRoomStatus("Left room.", "info");
  }
  renderOnlineUI();
}
function scheduleCloudSave() {
  if (!currentUser || !sessionToken) return;
  if (cloudSaveTimer != null) window.clearTimeout(cloudSaveTimer);
  cloudSaveTimer = window.setTimeout(async () => {
    cloudSaveTimer = null;
    if (!currentUser || !sessionToken) return;
    const snap = bridge()?.getSaveSnapshot();
    if (!snap) return;
    try {
      await supabase.rpc("bor_update_profile", {
        p_token: sessionToken,
        p_save: snap
      });
    } catch {
    }
  }, 1800);
}
function maybeHydrateCloudSave(user) {
  if (lastCloudLoadUid === user.id) return;
  lastCloudLoadUid = user.id;
  const cloudSave = user.bor_save;
  if (cloudSave && typeof cloudSave === "object" && Object.keys(cloudSave).length > 0) {
    bridge()?.applySaveSnapshot(cloudSave);
  } else {
    scheduleCloudSave();
  }
}
function initDomHooks() {
  const chip = document.getElementById("accountChip");
  if (chip) {
    chip.onclick = () => {
      if (currentUser) {
        bridge()?.openMenu();
        bridge()?.setMenuTab("settings");
      } else {
        authMsg = "";
        showEntryGate();
      }
    };
  }
  const onlineBtn = document.getElementById("onlineBtn");
  if (onlineBtn) {
    onlineBtn.onclick = () => {
      if (currentUser) bridge()?.setMenuTab("online");
      else {
        authMsg = "";
        showEntryGate();
      }
    };
  }
  const barLeave = document.getElementById("onlineBarLeave");
  if (barLeave) {
    barLeave.onclick = async () => {
      await leaveRoom(false);
      bridge()?.openMenu();
      bridge()?.setMenuTab("online");
    };
  }
  renderEntryGateUI();
  renderAccountUI();
  renderOnlineUI();
  syncRoomBar();
}
function getUsername() {
  return currentUser && typeof currentUser.username === "string"
    ? currentUser.username.trim().toLowerCase()
    : "";
}
function isAdmin() {
  return getUsername() === "admin";
}
function isMissingAiRpc(err) {
  const code = String(err?.code || "");
  const msg = String(err?.message || err || "");
  return code === "PGRST202" || /could not find the function.*bor_(get|publish)_ai_bot/i.test(msg);
}
async function fetchPublishedAiBot() {
  try {
    const { data, error } = await supabase.rpc("bor_get_ai_bot");
    if (error) {
      return { ok: false, bot: null, updatedAt: null, missing: isMissingAiRpc(error), error: friendlyAuthError(error) };
    }
    return {
      ok: true,
      bot: data && typeof data === "object" && data.bot && typeof data.bot === "object" ? data.bot : null,
      updatedAt: data?.updated_at || null,
      missing: false
    };
  } catch (err) {
    return { ok: false, bot: null, updatedAt: null, missing: isMissingAiRpc(err), error: friendlyAuthError(err) };
  }
}
async function publishAiBot(botPayload) {
  if (!isAdmin() || !sessionToken) {
    return { ok: false, missing: false, error: "Only the signed-in admin account can publish the AI bot." };
  }
  try {
    const { data, error } = await supabase.rpc("bor_publish_ai_bot", {
      p_token: sessionToken,
      p_bot: botPayload
    });
    if (error) {
      return { ok: false, missing: isMissingAiRpc(error), error: isMissingAiRpc(error) ? "Run supabase/ai_bot.sql in Supabase once to enable live publishing." : friendlyAuthError(error) };
    }
    return { ok: true, updatedAt: data?.updated_at || new Date().toISOString(), missing: false };
  } catch (err) {
    return { ok: false, missing: isMissingAiRpc(err), error: isMissingAiRpc(err) ? "Run supabase/ai_bot.sql in Supabase once to enable live publishing." : friendlyAuthError(err) };
  }
}
const api = {
  isAuthenticated: () => !!currentUser,
  getUsername,
  isAdmin,
  fetchPublishedAiBot,
  publishAiBot,
  isInRoom: () => !!roomCode,
  isInMatch: () => inMatch,
  isHost: () => role === "host",
  isGuest: () => role === "guest",
  getRoomCode: () => roomCode,
  getNames,
  getStatus: () => opponentConnected ? "LIVE" : "WAITING",
  sendInput,
  sendMove,
  sendAction,
  tickHost,
  tickGuest,
  requestRematch,
  leaveRoom,
  scheduleCloudSave,
  emitFx: (fx) => {
    if (role !== "host" || !inMatch || !roomChannel) return;
    void broadcastEvent("fx", fx);
  },
  onGameWinnerOpened: () => {
    winnerShownForMatch = true;
    updateRematchButtonText();
  },
  refreshUI: () => {
    renderEntryGateUI();
    renderAccountUI();
    renderOnlineUI();
    syncRoomBar();
    if (typeof window._onBorAuthChange === "function") window._onBorAuthChange();
  }
};
window.BOROnline = api;
initDomHooks();
void ensureLobby();
window.addEventListener("beforeunload", () => {
  if (roomChannel) void roomChannel.send({ type: "broadcast", event: "leave", payload: {} });
});
