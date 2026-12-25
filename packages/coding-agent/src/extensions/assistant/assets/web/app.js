import { renderMarkdown } from "/markdown.js";

const $ = (id) => document.getElementById(id);
const state = {
  name: "Shui",
  device: null,
  messages: [],
  tasks: [],
  hasMore: false,
  total: 0,
  sending: false,
  loadingHistory: false,
  events: null,
  reloadTimer: null,
  readTimer: null,
  lastReadAt: 0,
  pendingNew: 0,
  booted: false,
  bannerDismissed: false,
  pushBusy: false,
};

function timeLabel(iso, previousIso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const prev = previousIso ? new Date(previousIso) : null;
  const sameDay =
    prev &&
    prev.getFullYear() === date.getFullYear() &&
    prev.getMonth() === date.getMonth() &&
    prev.getDate() === date.getDate();
  if (sameDay) {
    return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }).format(date);
  }
  return new Intl.DateTimeFormat("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function dayKey(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function dayLabel(iso) {
  const date = new Date(iso);
  const now = new Date();
  const today = dayKey(now.toISOString());
  const yesterday = dayKey(new Date(now.getTime() - 24 * 3600_000).toISOString());
  const key = dayKey(iso);
  if (key === today) return "今天";
  if (key === yesterday) return "昨天";
  return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" }).format(date);
}

function toast(text) {
  const el = $("toast");
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    el.hidden = true;
  }, 2600);
}

async function api(path, options = {}) {
  const init = { credentials: "same-origin", ...options };
  if (options.body !== undefined && typeof options.body !== "string") {
    init.body = JSON.stringify(options.body);
    init.headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  } else if (options.method === "POST" && init.body === undefined) {
    init.body = "{}";
    init.headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  }
  const response = await fetch(path, init);
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  if (response.status === 401) {
    const error = new Error("unauthorized");
    error.unauthorized = true;
    throw error;
  }
  if (!response.ok) {
    throw new Error(typeof data.error === "string" ? data.error : `请求失败（${response.status}）`);
  }
  return data;
}

function showPair(message = "") {
  state.events?.close();
  state.events = null;
  $("chat-view").hidden = true;
  $("pair-view").hidden = false;
  const error = $("pair-error");
  error.hidden = !message;
  error.textContent = message;
  $("pair-code").focus();
  document.title = "连接 Shui";
}

function showChat() {
  $("pair-view").hidden = true;
  $("chat-view").hidden = false;
  document.title = state.name || "Shui";
  $("chat-name").textContent = state.name || "Shui";
}

function setConn(text) {
  $("conn-state").textContent = text;
}

function isStandalone() {
  return window.navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches;
}

function base64urlToUint8(value) {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return null;
  try {
    return await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  } catch {
    return null;
  }
}

async function syncPushSubscription(showErrors = false) {
  if (!isStandalone() || !("Notification" in window) || !("PushManager" in window)) return false;
  if (Notification.permission !== "granted") return false;
  try {
    const registration = await navigator.serviceWorker.ready;
    const keyData = await api("/api/push/key");
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64urlToUint8(keyData.publicKey),
      });
    }
    await api("/api/push/subscribe", {
      method: "POST",
      body: { subscription: subscription.toJSON() },
    });
    return true;
  } catch (error) {
    if (showErrors) toast(`开启通知失败：${error.message}`);
    return false;
  }
}

async function enablePush() {
  if (state.pushBusy) return;
  if (!isStandalone()) {
    updateBanner();
    return;
  }
  if (!("Notification" in window) || !("PushManager" in window)) {
    updateBanner();
    return;
  }
  state.pushBusy = true;
  try {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      updateBanner();
      return;
    }
    const ok = await syncPushSubscription(true);
    if (ok) toast("锁屏通知已开启");
    updateBanner();
  } finally {
    state.pushBusy = false;
  }
}

function setBanner(content, options = {}) {
  const banner = $("banner");
  banner.replaceChildren();
  if (!content) {
    banner.hidden = true;
    return;
  }
  const text = document.createElement("div");
  text.className = "banner-text";
  text.textContent = content;
  banner.append(text);
  if (options.button) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = options.button.label;
    button.addEventListener("click", options.button.onClick);
    banner.append(button);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.className = "banner-close";
  close.textContent = "×";
  close.setAttribute("aria-label", "关闭提示");
  close.addEventListener("click", () => {
    state.bannerDismissed = true;
    banner.hidden = true;
  });
  banner.append(close);
  banner.hidden = false;
}

function updateBanner() {
  if (state.bannerDismissed) {
    $("banner").hidden = true;
    return;
  }
  if (!isStandalone()) {
    setBanner("添加到主屏幕后，才能开启锁屏通知：点 Safari 的分享按钮 → 添加到主屏幕。");
    return;
  }
  if (!("Notification" in window) || !("PushManager" in window)) {
    setBanner("当前系统版本不支持网页推送，需要 iOS 16.4 或更新版本。");
    return;
  }
  if (Notification.permission === "default") {
    setBanner("开启锁屏通知，离开手机或锁屏时也能收到 Shui 的消息。", {
      button: { label: "开启", onClick: () => void enablePush() },
    });
    return;
  }
  if (Notification.permission === "denied") {
    setBanner("通知权限已关闭。请到 iPhone 设置 → 通知 → Shui 里重新允许通知。");
    return;
  }
  setBanner("");
}

const NEAR_BOTTOM_PX = 140;

function isNearBottom(threshold = NEAR_BOTTOM_PX) {
  const container = $("messages");
  return container.scrollHeight - container.scrollTop - container.clientHeight < threshold;
}

function updateJumpButton() {
  const button = $("jump-latest");
  if (!button) return;
  const show = state.messages.length > 0 && !isNearBottom();
  button.hidden = !show;
  if (show) {
    button.textContent = state.pendingNew > 0 ? `↓ ${state.pendingNew} 条新消息` : "↓ 最新消息";
  }
}

function jumpToLatest(smooth = false) {
  const container = $("messages");
  state.pendingNew = 0;
  if (smooth && typeof container.scrollTo === "function") {
    container.scrollTo({ top: container.scrollHeight, behavior: "smooth" });
  } else {
    container.scrollTop = container.scrollHeight;
  }
  requestAnimationFrame(updateJumpButton);
}

function scrollToBottom(force = false) {
  if (force || isNearBottom()) {
    requestAnimationFrame(() => {
      const container = $("messages");
      container.scrollTop = container.scrollHeight;
      updateJumpButton();
    });
  }
}

function renderMessages(options = {}) {
  const container = $("messages");
  const previousScrollHeight = container.scrollHeight;
  const previousScrollTop = container.scrollTop;
  const wasNearBottom = previousScrollHeight - previousScrollTop - container.clientHeight < 180;
  container.replaceChildren();
  const messages = state.messages;
  if (messages.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "还没有消息。\n和 Shui 说句话吧。";
    container.append(empty);
  } else {
    if (state.hasMore) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "load-more";
      more.textContent = "加载更早的消息";
      more.addEventListener("click", () => void loadOlder());
      container.append(more);
    }
    let lastDay = "";
    let previousAt = "";
    for (const message of messages) {
      const day = dayKey(message.at);
      if (day && day !== lastDay) {
        const sep = document.createElement("div");
        sep.className = "day-sep";
        sep.textContent = dayLabel(message.at);
        container.append(sep);
        lastDay = day;
        previousAt = "";
      }
      const row = document.createElement("div");
      row.className = `msg-row ${message.author === "user" ? "user" : "shui"}${message.local ? " local" : ""}`;
      row.dataset.id = message.id;
      const col = document.createElement("div");
      col.className = "msg-col";
      const head = document.createElement("div");
      head.className = "msg-head";
      if (message.author !== "user") {
        const avatar = document.createElement("img");
        avatar.className = "msg-avatar";
        avatar.src = "/icon-192.png";
        avatar.alt = "";
        head.append(avatar);
        const name = document.createElement("span");
        name.className = "msg-name";
        name.textContent = state.name || "Shui";
        head.append(name);
      }
      const label = timeLabel(message.at, previousAt);
      if (label) {
        const meta = document.createElement("span");
        meta.className = "msg-meta";
        meta.textContent = label;
        head.append(meta);
      }
      if (head.childNodes.length > 0) col.append(head);
      const bubble = document.createElement("div");
      bubble.className = "bubble";
      bubble.replaceChildren(renderMarkdown(message.text));
      col.append(bubble);
      const pendingQuestion =
        message.author === "shui" &&
        message.kind === "question" &&
        !message.answered_at &&
        !message.resolved_at &&
        !message.local;
      const approvalQuestion =
        pendingQuestion && (message.approval === true || /回复[「『"']?同意/.test(message.text || ""));
      if (approvalQuestion) {
        const quick = document.createElement("div");
        quick.className = "msg-quick";
        const approve = document.createElement("button");
        approve.type = "button";
        approve.className = "approve";
        approve.textContent = "同意";
        approve.addEventListener("click", () => void sendText("同意"));
        const reject = document.createElement("button");
        reject.type = "button";
        reject.textContent = "拒绝";
        reject.addEventListener("click", () => void sendText("拒绝"));
        quick.append(approve, reject);
        col.append(quick);
      }
      row.append(col);
      container.append(row);
      previousAt = message.at;
    }
  }
  for (const task of state.tasks) {
    const chip = document.createElement("div");
    chip.className = "task-chip";
    chip.textContent = `${task.kind === "look" ? "正在更新形象" : "后台任务进行中"}：${task.user_text}`;
    container.append(chip);
  }
  if (options.preserveScroll) {
    container.scrollTop = container.scrollHeight - previousScrollHeight + previousScrollTop;
  } else if (options.forceBottom || wasNearBottom) {
    container.scrollTop = container.scrollHeight;
  } else {
    container.scrollTop = previousScrollTop;
  }
  requestAnimationFrame(updateJumpButton);
}

function scheduleHistoryReload() {
  clearTimeout(state.reloadTimer);
  state.reloadTimer = setTimeout(() => {
    void loadHistory();
  }, 120);
}

async function markRead() {
  if (document.visibilityState !== "visible") return;
  const now = Date.now();
  if (now - state.lastReadAt < 1500) return;
  state.lastReadAt = now;
  try {
    await api("/api/read", { method: "POST" });
  } catch {
    state.lastReadAt = 0;
  }
}

async function loadHistory(options = {}) {
  if (state.loadingHistory) return;
  state.loadingHistory = true;
  try {
    const query = options.before ? `?limit=100&before=${encodeURIComponent(options.before)}` : "?limit=100";
    const container = $("messages");
    const wasNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 180;
    const previousLastId = state.messages.at(-1)?.id;
    const data = await api(`/api/history${query}`);
    state.name = data.name || state.name;
    state.device = data.device || state.device;
    const incoming = Array.isArray(data.messages) ? data.messages : [];
    if (options.before) {
      state.messages = [...incoming, ...state.messages];
    } else {
      state.messages = incoming;
      if (!options.forceBottom && !wasNearBottom && previousLastId) {
        const index = incoming.findIndex((message) => message.id === previousLastId);
        if (index >= 0) {
          state.pendingNew += incoming.slice(index + 1).filter((message) => message.author === "shui" && !message.local).length;
        }
      } else {
        state.pendingNew = 0;
      }
    }
    state.tasks = Array.isArray(data.tasks) ? data.tasks : [];
    state.hasMore = data.has_more === true;
    state.total = typeof data.total === "number" ? data.total : state.messages.length;
    state.working = data.working !== false;
    $("chat-name").textContent = state.name;
    document.title = state.name;
    renderMessages({
      preserveScroll: Boolean(options.before),
      forceBottom: options.forceBottom === true || (!options.before && (wasNearBottom || !previousLastId)),
    });
    if (!options.before) {
      void markRead();
    }
  } catch (error) {
    if (error.unauthorized) {
      showPair();
      return;
    }
    toast(error.message || "加载失败");
  } finally {
    state.loadingHistory = false;
  }
}

async function loadOlder() {
  if (state.loadingHistory || state.messages.length === 0) return;
  await loadHistory({ before: state.messages[0].id });
}

function connectEvents() {
  if (!("EventSource" in window)) return;
  state.events?.close();
  const source = new EventSource("/api/events");
  state.events = source;
  source.addEventListener("ready", () => setConn("在线"));
  source.onopen = () => setConn("在线");
  source.addEventListener("update", () => {
    setConn("在线");
    scheduleHistoryReload();
  });
  source.onerror = () => setConn("重连中…");
}

function sendMessageSocket() {
  if (state.events) {
    state.events.close();
    state.events = null;
  }
  connectEvents();
}

function resizeInput() {
  const input = $("input");
  input.style.height = "auto";
  input.style.height = `${Math.min(120, input.scrollHeight)}px`;
  $("send-btn").disabled = state.sending || input.value.trim().length === 0;
}

async function sendText(rawText) {
  const text = rawText.trim();
  if (!text || state.sending) return;
  const input = $("input");
  state.sending = true;
  const localId = `local-${Date.now()}`;
  state.messages = [...state.messages, { id: localId, at: new Date().toISOString(), author: "user", text, local: true }];
  renderMessages({ forceBottom: true });
  input.value = "";
  resizeInput();
  $("typing").hidden = false;
  try {
    await api("/api/messages", { method: "POST", body: { text } });
    await loadHistory({ forceBottom: true });
  } catch (error) {
    if (error.unauthorized) {
      showPair();
      return;
    }
    toast(error.message || "发送失败");
    await loadHistory({ forceBottom: true });
  } finally {
    state.sending = false;
    $("typing").hidden = true;
    resizeInput();
  }
}

async function boot() {
  await registerServiceWorker();
  try {
    const me = await api("/api/me");
    state.name = me.name || state.name;
    state.device = me.device || null;
    showChat();
    setConn("连接中…");
    await loadHistory();
    connectEvents();
    updateBanner();
    if (isStandalone() && "Notification" in window && Notification.permission === "granted") {
      void syncPushSubscription(false).then(() => updateBanner());
    }
    state.booted = true;
  } catch (error) {
    if (error.unauthorized) {
      showPair();
      return;
    }
    showPair(`连接失败：${error.message || error}`);
  }
}

wireEvents();
resizeInput();
void boot();

function wireEvents() {
  $("pair-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("pair-submit");
    const error = $("pair-error");
    error.hidden = true;
    button.disabled = true;
    try {
      await api("/api/pair", {
        method: "POST",
        body: { code: $("pair-code").value, name: $("pair-device").value },
      });
      $("pair-code").value = "";
      await boot();
    } catch (err) {
      error.hidden = false;
      error.textContent = err.message || "配对失败";
    } finally {
      button.disabled = false;
    }
  });
  $("composer").addEventListener("submit", (event) => {
    event.preventDefault();
    void sendText($("input").value);
  });
  const input = $("input");
  input.addEventListener("input", resizeInput);
  input.addEventListener("focus", () => {
    document.documentElement.classList.add("keyboard-open");
  });
  input.addEventListener("blur", () => {
    document.documentElement.classList.remove("keyboard-open");
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void sendText(input.value);
    }
  });
  $("refresh-btn").addEventListener("click", () => {
    void loadHistory();
    sendMessageSocket();
  });
  $("jump-latest").addEventListener("click", () => jumpToLatest(true));
  $("messages").addEventListener(
    "scroll",
    () => {
      if (isNearBottom()) state.pendingNew = 0;
      updateJumpButton();
    },
    { passive: true },
  );
  document.querySelector(".topbar")?.addEventListener("click", (event) => {
    if (event.target.closest("#refresh-btn")) return;
    jumpToLatest(true);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.booted) {
      void loadHistory();
    }
  });
  window.addEventListener("focus", () => {
    if (state.booted) void loadHistory();
  });
}

