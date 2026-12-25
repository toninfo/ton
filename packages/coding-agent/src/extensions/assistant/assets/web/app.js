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
  view: "chat",
  profile: null,
  profileError: "",
  profileLoading: false,
  profileLoadingMore: false,
  profileTimer: null,
  profileEls: null,
  profileReplyOpenId: null,
  profileReplyBusy: {},
  profileLikeBusy: {},
  profileReplyWatches: {},
  wakeLock: null,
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
  stopProfilePolling();
  void releaseWakeLock();
  state.view = "pair";
  const profileView = $("profile-view");
  if (profileView) profileView.hidden = true;
  $("chat-view").hidden = true;
  $("pair-view").hidden = false;
  const error = $("pair-error");
  error.hidden = !message;
  error.textContent = message;
  $("pair-code").focus();
  document.title = "连接 Shui";
}

function showChat() {
  stopProfilePolling();
  state.view = "chat";
  $("pair-view").hidden = true;
  const profileView = $("profile-view");
  if (profileView) profileView.hidden = true;
  $("chat-view").hidden = false;
  document.title = state.name || "Shui";
  $("chat-name").textContent = state.name || "Shui";
  void acquireWakeLock();
}

function setConn(text) {
  $("conn-state").textContent = text;
}

function h(tag, className = "", text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function updateProfileLike(refs, likes) {
  if (!refs) return;
  const count = Math.max(0, Math.min(9999, Math.trunc(Number(likes) || 0)));
  refs.likeCount.textContent = count > 0 ? String(count) : "";
  refs.likeBtn.classList.toggle("liked", count > 0);
  refs.likeBtn.setAttribute("aria-pressed", count > 0 ? "true" : "false");
  refs.likeBtn.title = count > 0 ? `已喜欢 ${count} 次` : "喜欢";
  refs.likeBtn.setAttribute("aria-label", count > 0 ? `喜欢，已点 ${count} 次` : "喜欢");
}

function profileWatchPending(moment) {
  const watch = state.profileReplyWatches[moment.id];
  if (!watch) return false;
  if (Date.now() - watch.startedAt > 180000) {
    delete state.profileReplyWatches[moment.id];
    return false;
  }
  const replies = Array.isArray(moment.replies) ? moment.replies : [];
  if (watch.userReplyId) {
    const index = replies.findIndex((reply) => reply.id === watch.userReplyId);
    if (index >= 0 && replies.slice(index + 1).some((reply) => reply.author === "shui")) {
      delete state.profileReplyWatches[moment.id];
      return false;
    }
  } else if (replies.at(-1)?.author === "shui") {
    delete state.profileReplyWatches[moment.id];
    return false;
  }
  if (!moment.pending && Date.now() - watch.startedAt > 10000) {
    delete state.profileReplyWatches[moment.id];
    return false;
  }
  return true;
}

function updateProfileReplyForms() {
  const els = state.profileEls;
  if (!els) return;
  for (const refs of els.momentRefs.values()) {
    const open = state.profileReplyOpenId === refs.id;
    refs.form.hidden = !open;
    refs.replyToggle.setAttribute("aria-expanded", open ? "true" : "false");
    refs.replyToggle.disabled = Boolean(state.profileReplyBusy[refs.id]);
  }
}

async function submitProfileReply(momentId, text) {
  const els = state.profileEls;
  const moment = state.profile?.moments?.find((entry) => entry.id === momentId);
  const message = text.trim();
  if (!els || !moment || state.profileReplyBusy[momentId] || !message) return;
  const refs = els.momentRefs.get(momentId);
  state.profileReplyBusy[momentId] = true;
  if (refs) {
    refs.send.disabled = true;
    refs.replyToggle.disabled = true;
  }
  try {
    const data = await api("/api/profile/moment/reply", {
      method: "POST",
      body: { id: momentId, text: message },
    });
    const current = state.profile?.moments?.find((entry) => entry.id === momentId);
    if (current) {
      const replies = Array.isArray(current.replies) ? current.replies : [];
      if (data?.reply && !replies.some((reply) => reply.id === data.reply.id)) {
        current.replies = [...replies, data.reply];
      }
    }
    state.profileReplyWatches[momentId] = {
      userReplyId: data?.reply?.id || "",
      startedAt: Date.now(),
    };
    if (state.profileReplyOpenId === momentId) state.profileReplyOpenId = null;
    if (refs) refs.input.value = "";
    updateProfileReplyForms();
    renderProfile();
    toast(`已发送，等 ${state.name || "Shui"} 回你…`);
    setTimeout(() => {
      if (state.view === "profile") void loadProfile({ silent: true });
    }, 700);
  } catch (error) {
    if (error.unauthorized) {
      showPair();
      return;
    }
    toast(error.message || "回复失败");
  } finally {
    state.profileReplyBusy[momentId] = false;
    if (refs) {
      refs.replyToggle.disabled = false;
      refs.send.disabled = refs.input.value.trim().length === 0;
    }
    updateProfileReplyForms();
  }
}

function createMomentNode(moment) {
  const refs = { id: moment.id };
  const node = h("article", "profile-moment");
  node.dataset.momentId = moment.id;
  const head = h("div", "profile-moment-head");
  const thumb = h("img", "profile-moment-thumb");
  thumb.alt = "";
  thumb.loading = "lazy";
  thumb.addEventListener("error", () => {
    thumb.hidden = true;
  });
  const meta = h("div", "profile-moment-meta");
  const mood = h("span", "profile-moment-mood");
  const time = h("span", "profile-moment-time");
  meta.append(mood, time);
  head.append(thumb, meta);
  const narrative = h("div", "profile-moment-body");
  const replies = h("div", "profile-replies");
  const typing = h("div", "profile-typing");
  const typingLabel = h("span");
  const dots = h("span", "profile-typing-dots");
  for (let i = 0; i < 3; i += 1) dots.append(h("i"));
  typing.append(typingLabel, dots);
  typing.hidden = true;
  const actions = h("div", "profile-actions");
  const likeBtn = h("button", "profile-action-btn profile-like");
  likeBtn.type = "button";
  likeBtn.setAttribute("aria-label", "喜欢");
  const heart = h("span", "heart", "♥");
  const likeCount = h("span", "profile-like-count");
  likeBtn.append(heart, likeCount);
  const replyToggle = h("button", "profile-action-btn profile-reply-toggle", "回复");
  replyToggle.type = "button";
  replyToggle.setAttribute("aria-expanded", "false");
  actions.append(likeBtn, replyToggle);
  const form = h("form", "profile-reply-form");
  form.hidden = true;
  const input = h("input");
  input.type = "text";
  input.maxLength = 1000;
  input.autocomplete = "off";
  input.enterKeyHint = "send";
  input.placeholder = `回复 ${state.name || "Shui"}…`;
  input.setAttribute("aria-label", `回复 ${state.name || "Shui"}`);
  const send = h("button", "", "发送");
  send.type = "submit";
  send.disabled = true;
  form.append(input, send);
  node.append(head, narrative, replies, typing, actions, form);
  Object.assign(refs, {
    node,
    thumb,
    mood,
    time,
    narrative,
    replies,
    typing,
    typingLabel,
    likeBtn,
    likeCount,
    replyToggle,
    form,
    input,
    send,
    narrativeKey: "",
    repliesKey: "",
    imageUrl: "",
  });
  likeBtn.addEventListener("click", async () => {
    const current = state.profile?.moments?.find((entry) => entry.id === refs.id);
    if (!current || state.profileLikeBusy[refs.id]) return;
    state.profileLikeBusy[refs.id] = true;
    likeBtn.disabled = true;
    try {
      const data = await api("/api/profile/moment/like", {
        method: "POST",
        body: { id: refs.id },
      });
      current.likes = Number(data?.likes ?? (Number(current.likes) || 0) + 1);
      updateProfileLike(refs, current.likes);
    } catch (error) {
      if (error.unauthorized) {
        showPair();
        return;
      }
      toast(error.message || "点赞失败");
    } finally {
      state.profileLikeBusy[refs.id] = false;
      likeBtn.disabled = false;
    }
  });
  replyToggle.addEventListener("click", () => {
    const opening = state.profileReplyOpenId !== refs.id;
    state.profileReplyOpenId = opening ? refs.id : null;
    updateProfileReplyForms();
    if (opening) {
      input.focus();
      setTimeout(() => {
        try {
          input.scrollIntoView({ block: "nearest", behavior: "smooth" });
        } catch {
          // Older WebKit may not support smooth scrolling here.
        }
      }, 120);
    } else {
      input.blur();
    }
  });
  input.addEventListener("input", () => {
    send.disabled = Boolean(state.profileReplyBusy[refs.id]) || input.value.trim().length === 0;
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void submitProfileReply(refs.id, input.value);
  });
  return refs;
}

function updateMomentNode(refs, moment, name) {
  if (moment.image_url) {
    if (refs.imageUrl !== moment.image_url) {
      refs.imageUrl = moment.image_url;
      refs.thumb.src = moment.image_url;
    }
    refs.thumb.hidden = false;
  } else {
    refs.thumb.hidden = true;
  }
  refs.mood.textContent = moment.mood || "";
  refs.mood.hidden = !moment.mood;
  refs.time.textContent = timeLabel(moment.at);
  const text = String(moment.narrative || "").trim();
  const narrativeKey = `${moment.id}:${text}`;
  if (refs.narrativeKey !== narrativeKey) {
    refs.narrativeKey = narrativeKey;
    const paragraphs = text
      .split(/\n+/)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean);
    refs.narrative.replaceChildren(
      ...(paragraphs.length > 0
        ? paragraphs.map((paragraph) => h("p", "", paragraph))
        : [h("p", "profile-moment-empty", "这一刻没有留下文字")]),
    );
  }
  const replies = Array.isArray(moment.replies) ? moment.replies : [];
  const pending = Boolean(moment.pending) || profileWatchPending(moment);
  const repliesKey = `${replies.map((reply) => `${reply.id}:${reply.author}:${reply.text}`).join("|")}|${pending}`;
  if (refs.repliesKey !== repliesKey) {
    refs.repliesKey = repliesKey;
    refs.replies.replaceChildren(
      ...replies.map((reply) => {
        const row = h("div", `profile-reply${reply.author === "user" ? " user" : ""}`);
        const head = h("div", "profile-reply-head");
        head.append(
          h("strong", "", reply.author === "user" ? "我" : name),
          h("span", "profile-reply-time", timeLabel(reply.at)),
        );
        row.append(head, h("div", "profile-reply-text", reply.text));
        return row;
      }),
    );
  }
  refs.replies.hidden = replies.length === 0;
  refs.typing.hidden = !pending;
  refs.typingLabel.textContent = `${name} 正在输入…`;
  updateProfileLike(refs, moment.likes || 0);
  const busy = Boolean(state.profileReplyBusy[moment.id]);
  refs.replyToggle.disabled = busy;
  const open = state.profileReplyOpenId === moment.id;
  refs.replyToggle.setAttribute("aria-expanded", open ? "true" : "false");
  refs.form.hidden = !open;
  refs.send.disabled = busy || refs.input.value.trim().length === 0;
}

function ensureProfileDom() {
  if (state.profileEls) return state.profileEls;
  const content = $("profile-content");
  const loading = h("div", "profile-loading", "加载中…");
  const error = h("div", "profile-loading");
  error.hidden = true;
  const main = h("div", "profile-content");
  main.hidden = true;
  const hero = h("img", "profile-hero");
  hero.alt = state.name || "Shui";
  hero.addEventListener("error", () => {
    if (!hero.src.endsWith("/icon-512.png")) hero.src = "/icon-512.png";
  });
  const identity = h("div", "profile-identity");
  const name = h("h2", "profile-name");
  const role = h("span", "profile-role");
  identity.append(name, role);
  const intro = h("p", "profile-intro");
  const divider = h("div", "profile-divider");
  const emptyMoment = h("div", "profile-moment-empty", "还没有自述");
  const momentsList = h("div", "profile-moments");
  const loadMore = h("button", "profile-moments-more", "加载更早的自述");
  loadMore.type = "button";
  loadMore.hidden = true;
  loadMore.addEventListener("click", () => {
    void loadMoreMoments();
  });
  main.append(hero, identity, intro, divider, emptyMoment, momentsList, loadMore);
  content.replaceChildren(loading, error, main);
  state.profileEls = {
    content,
    loading,
    error,
    main,
    hero,
    name,
    role,
    intro,
    divider,
    emptyMoment,
    momentsList,
    loadMore,
    momentRefs: new Map(),
    imageUrl: "",
  };
  return state.profileEls;
}

function renderProfile() {
  const els = state.profileEls;
  if (!els) return;
  const profile = state.profile;
  if (!profile) {
    els.main.hidden = true;
    const hasError = Boolean(state.profileError);
    els.loading.hidden = hasError;
    els.loading.textContent = "加载中…";
    els.error.hidden = !hasError;
    els.error.textContent = state.profileError || "";
    return;
  }
  els.loading.hidden = true;
  els.error.hidden = true;
  els.main.hidden = false;
  const name = profile.name || state.name || "Shui";
  state.name = name;
  els.name.textContent = name;
  els.role.textContent = profile.role || "特助";
  els.role.hidden = !profile.role;
  els.intro.textContent = profile.intro || "";
  els.intro.hidden = !profile.intro;
  const imageUrl = profile.image_url || "";
  if (imageUrl && els.imageUrl !== imageUrl) {
    els.imageUrl = imageUrl;
    els.hero.src = imageUrl;
  }
  if (!els.hero.getAttribute("src")) els.hero.src = "/icon-512.png";
  els.hero.alt = name;
  const moments = Array.isArray(profile.moments) ? profile.moments : [];
  const ids = new Set(moments.map((moment) => moment.id));
  for (const [id, refs] of els.momentRefs) {
    if (!ids.has(id)) {
      refs.node.remove();
      els.momentRefs.delete(id);
    }
  }
  const nodes = [];
  for (const moment of moments) {
    let refs = els.momentRefs.get(moment.id);
    if (!refs) {
      refs = createMomentNode(moment);
      els.momentRefs.set(moment.id, refs);
    }
    updateMomentNode(refs, moment, name);
    nodes.push(refs.node);
  }
  const currentNodes = [...els.momentsList.children];
  if (currentNodes.length !== nodes.length || nodes.some((node, index) => currentNodes[index] !== node)) {
    els.momentsList.replaceChildren(...nodes);
  }
  els.emptyMoment.hidden = moments.length > 0;
  els.momentsList.hidden = moments.length === 0;
  els.loadMore.hidden = !profile.moments_has_more || moments.length === 0;
  els.loadMore.disabled = false;
  els.loadMore.textContent = "加载更早的自述";
}

const PROFILE_MOMENT_PAGE_SIZE = 5;

async function loadMoreMoments() {
  if (state.profileLoading || state.profileLoadingMore || !state.profile) return;
  const offset = Array.isArray(state.profile.moments) ? state.profile.moments.length : 0;
  if (!state.profile.moments_has_more) return;
  state.profileLoadingMore = true;
  const els = state.profileEls;
  if (els) {
    els.loadMore.disabled = true;
    els.loadMore.textContent = "加载中…";
  }
  try {
    const data = await api(
      `/api/profile/moments?offset=${offset}&limit=${PROFILE_MOMENT_PAGE_SIZE}`,
    );
    if (state.view === "profile" && state.profile) {
      const existing = Array.isArray(state.profile.moments) ? state.profile.moments : [];
      const known = new Set(existing.map((moment) => moment.id));
      const fresh = Array.isArray(data?.items) ? data.items : [];
      const appended = fresh.filter((moment) => !known.has(moment.id));
      state.profile.moments = [...existing, ...appended];
      state.profile.moments_total = Number(data?.total ?? state.profile.moments_total ?? 0);
      state.profile.moments_has_more = Boolean(data?.has_more);
      renderProfile();
    }
  } catch (error) {
    if (error.unauthorized) {
      showPair();
      return;
    }
    toast(error.message || "加载失败");
  } finally {
    state.profileLoadingMore = false;
    if (state.profileEls) {
      state.profileEls.loadMore.disabled = false;
      state.profileEls.loadMore.textContent = "加载更早的自述";
    }
  }
}

async function loadProfile(options = {}) {
  if (state.profileLoading) return;
  state.profileLoading = true;
  if (!options.silent && !state.profile) {
    state.profileError = "";
    renderProfile();
  }
  try {
    const loaded = Array.isArray(state.profile?.moments) ? state.profile.moments.length : 0;
    const limit = Math.max(PROFILE_MOMENT_PAGE_SIZE, Math.min(100, loaded || PROFILE_MOMENT_PAGE_SIZE));
    const data = await api(`/api/profile?limit=${limit}`);
    if (state.view === "profile" || options.force) {
      if (Array.isArray(data?.moments) && loaded > data.moments.length) {
        const freshIds = new Set(data.moments.map((moment) => moment.id));
        const extras = (state.profile?.moments || []).filter((moment) => !freshIds.has(moment.id));
        data.moments = [...data.moments, ...extras];
      }
      state.profile = data;
      state.profileError = "";
      if (data?.name) state.name = data.name;
      const title = data?.name || state.name || "Shui";
      if ($("profile-title")) $("profile-title").textContent = title;
      document.title = title;
      renderProfile();
    }
  } catch (error) {
    if (error.unauthorized) {
      showPair();
      return;
    }
    if (state.view === "profile" && !state.profile) {
      state.profileError = error.message || "加载失败";
      renderProfile();
    }
  } finally {
    state.profileLoading = false;
  }
}

function stopProfilePolling() {
  if (state.profileTimer) {
    clearInterval(state.profileTimer);
    state.profileTimer = null;
  }
}

function startProfilePolling() {
  stopProfilePolling();
  state.profileTimer = setInterval(() => {
    if (state.view !== "profile" || document.visibilityState !== "visible") return;
    void loadProfile({ silent: true });
  }, 2500);
}

function showProfile() {
  if (!$("profile-view") || !$("profile-content")) return;
  const els = ensureProfileDom();
  state.view = "profile";
  state.profileError = "";
  state.profileReplyOpenId = null;
  updateProfileReplyForms();
  void acquireWakeLock();
  $("pair-view").hidden = true;
  $("chat-view").hidden = true;
  $("profile-view").hidden = false;
  const name = state.profile?.name || state.name || "Shui";
  $("profile-title").textContent = name;
  document.title = name;
  $("profile-scroll").scrollTop = 0;
  renderProfile();
  startProfilePolling();
  void loadProfile();
}

function hideProfile() {
  if (state.view !== "profile") return;
  stopProfilePolling();
  state.view = "chat";
  state.profileReplyOpenId = null;
  updateProfileReplyForms();
  for (const refs of state.profileEls?.momentRefs?.values?.() || []) refs.input.blur();
  const profileView = $("profile-view");
  if (profileView) profileView.hidden = true;
  $("chat-view").hidden = false;
  document.title = state.name || "Shui";
  void acquireWakeLock();
}

async function acquireWakeLock() {
  if (!("wakeLock" in navigator)) return;
  if (document.visibilityState !== "visible") return;
  if (state.view !== "chat" && state.view !== "profile") return;
  if (state.wakeLock && !state.wakeLock.released) return;
  try {
    const lock = await navigator.wakeLock.request("screen");
    state.wakeLock = lock;
    lock.addEventListener("release", () => {
      if (state.wakeLock === lock) state.wakeLock = null;
    });
  } catch {
    state.wakeLock = null;
  }
}

async function releaseWakeLock() {
  const lock = state.wakeLock;
  state.wakeLock = null;
  try {
    await lock?.release?.();
  } catch {
    // Already released.
  }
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
        avatar.setAttribute("role", "button");
        avatar.setAttribute("aria-label", "查看助理介绍");
        avatar.addEventListener("click", showProfile);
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
    if (state.view === "profile") void loadProfile({ silent: true });
    else scheduleHistoryReload();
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
  document.querySelector("#chat-view .topbar")?.addEventListener("click", (event) => {
    if (event.target.closest("#refresh-btn") || event.target.closest("#chat-avatar")) return;
    jumpToLatest(true);
  });
  const chatAvatar = $("chat-avatar");
  if (chatAvatar) {
    chatAvatar.addEventListener("click", showProfile);
    chatAvatar.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      showProfile();
    });
  }
  $("profile-back")?.addEventListener("click", hideProfile);
  document.addEventListener("pointerdown", () => {
    if (document.visibilityState === "visible") void acquireWakeLock();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") {
      void releaseWakeLock();
      return;
    }
    void acquireWakeLock();
    if (!state.booted) return;
    if (state.view === "profile") void loadProfile({ silent: true });
    else if (state.view === "chat") void loadHistory();
  });
  window.addEventListener("focus", () => {
    void acquireWakeLock();
    if (!state.booted) return;
    if (state.view === "profile") void loadProfile({ silent: true });
    else if (state.view === "chat") void loadHistory();
  });
  window.addEventListener("pagehide", () => void releaseWakeLock());
}

