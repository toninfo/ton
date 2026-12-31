import { renderMarkdown } from "/markdown.js";

const $ = (id) => document.getElementById(id);
const state = {
  name: "Shui",
  workAgentName: "",
  fullAuto: false,
  device: null,
  messages: [],
  tasks: [],
  hasMore: false,
  total: 0,
  sending: false,
  loadingHistory: false,
  loadingOlder: false,
  historyQueue: Promise.resolve(),
  events: null,
  reloadTimer: null,
  readTimer: null,
  markReadTimer: null,
  lastReadAt: 0,
  pendingNew: 0,
  followBottom: true,
  jumpTimer: null,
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
  uploads: [],
  uploadCounter: 0,
  search: { open: false, query: "", results: [], total: 0, loading: false, error: "" },
  searchHistory: loadSearchHistory(),
  latestTailId: null,
  presenceSent: null,
  presenceTimer: null,
  chatPollTimer: null,
  historySignature: "",
  latestStale: false,
  failedSend: null,
  queue: [],
  queueVersion: 0,
  editingQueueId: null,
  viewer: null,
  menuText: "",
  menuMessage: null,
  menuOpenedAt: 0,
  menuDeleteArmed: false,
  feedbackMessage: null,
  quote: null,
};

const DRAFT_KEY = "ton-web-chat-draft";
async function chatQueueRequest(action, body = {}, messageText = "") {
  try {
    const data = await api(`/api/queue/${action}`, { method: "POST", body });
    if (Array.isArray(data?.queue)) {
      state.queue = data.queue;
      state.queueVersion += 1;
      renderQueueBar();
      updateSendState();
    }
    if (messageText) toast(messageText);
  } catch (error) {
    if (error.unauthorized) {
      showPair();
      return;
    }
    toast(error.message || "队列操作失败");
  }
}

function renderQueueBar() {
  const bar = $("queue-bar");
  if (!bar) return;
  const queue = state.queue || [];
  bar.hidden = queue.length === 0;
  if (queue.length === 0) {
    bar.replaceChildren();
    return;
  }
  const head = document.createElement("div");
  head.className = "queue-head";
  const label = document.createElement("span");
  label.textContent = `排队中 ${queue.length} 条`;
  head.append(label);
  const actions = document.createElement("span");
  actions.className = "queue-head-actions";
  if (!state.sending) {
    const kick = document.createElement("button");
    kick.type = "button";
    kick.className = "queue-retry";
    kick.textContent = "继续";
    kick.addEventListener("click", () => void chatQueueRequest("kick"));
    actions.append(kick);
  }
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "queue-retry";
  clear.textContent = "清空";
  clear.addEventListener("click", () => void chatQueueRequest("clear", {}, "已清空队列"));
  actions.append(clear);
  head.append(actions);
  bar.replaceChildren(
    head,
    ...queue.map((item) => {
      const row = document.createElement("div");
      row.className = "queue-item";
      if (state.editingQueueId === item.id) {
        const input = document.createElement("input");
        input.className = "queue-edit-input";
        input.type = "text";
        input.value = item.text || "";
        input.setAttribute("aria-label", "编辑排队消息");
        const save = document.createElement("button");
        save.type = "button";
        save.className = "queue-retry";
        save.textContent = "保存";
        save.addEventListener("click", () => {
          const text = input.value.trim();
          if (!text && !(item.attachments || []).length) return;
          state.editingQueueId = null;
          void chatQueueRequest("edit", { id: item.id, text }, "已修改排队消息");
        });
        const cancel = document.createElement("button");
        cancel.type = "button";
        cancel.className = "queue-retry";
        cancel.textContent = "取消";
        cancel.addEventListener("click", () => {
          state.editingQueueId = null;
          renderQueueBar();
        });
        row.append(input, save, cancel);
        return row;
      }
      const text = document.createElement("span");
      text.className = "queue-text";
      text.textContent = item.text || `[附件：${(item.attachments || []).map((a) => a.name).join("、")}]`;
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "queue-op";
      edit.setAttribute("aria-label", "编辑排队消息");
      edit.textContent = "改";
      edit.addEventListener("click", () => {
        state.editingQueueId = item.id;
        renderQueueBar();
      });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "queue-remove";
      remove.setAttribute("aria-label", "移出队列");
      remove.textContent = "×";
      remove.addEventListener("click", () => void chatQueueRequest("remove", { id: item.id }));
      row.append(text, edit, remove);
      return row;
    }),
  );
}
let draftTimer = null;
let lastLongPressAt = 0;

function saveDraft() {
  const input = $("input");
  if (!input) return;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => saveDraftNow(), 120);
}

function saveDraftNow() {
  clearTimeout(draftTimer);
  draftTimer = null;
  const input = $("input");
  if (!input) return;
  try {
    if (input.value.trim()) localStorage.setItem(DRAFT_KEY, input.value);
    else localStorage.removeItem(DRAFT_KEY);
  } catch {
    // Draft storage is optional.
  }
}

function restoreDraft() {
  const input = $("input");
  if (!input || input.value) return;
  try {
    const value = localStorage.getItem(DRAFT_KEY);
    if (!value) return;
    input.value = value;
    resizeInput();
  } catch {
    // Draft storage is optional.
  }
}

function clearDraft() {
  clearTimeout(draftTimer);
  draftTimer = null;
  try {
    localStorage.removeItem(DRAFT_KEY);
  } catch {
    // Draft storage is optional.
  }
}

async function copyText(text) {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await Promise.race([
        navigator.clipboard.writeText(text),
        new Promise((_, reject) => setTimeout(() => reject(new Error("clipboard timeout")), 800)),
      ]);
      return true;
    }
  } catch {
    // Fall back to the legacy copy path.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function updateFeedbackSubmit() {
  const input = $("feedback-reason");
  const button = $("feedback-submit");
  if (button) button.disabled = !(input && input.value.trim());
}

function openFeedbackDialog(message) {
  state.feedbackMessage = message;
  const input = $("feedback-reason");
  if (input) input.value = "";
  updateFeedbackSubmit();
  const dialog = $("feedback-dialog");
  if (dialog) dialog.hidden = false;
  setTimeout(() => input?.focus(), 0);
}

function closeFeedbackDialog() {
  const dialog = $("feedback-dialog");
  if (dialog) dialog.hidden = true;
  state.feedbackMessage = null;
}

function showMessageMenu(message, anchor = null) {
  const text = (typeof message?.text === "string" ? message.text : "").trim();
  const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
  state.menuMessage = message || null;
  state.menuText = text || (attachments.length > 0 ? `[附件：${attachments.map((a) => a.name).join("、")}]` : "");
  state.menuDeleteArmed = false;
  state.menuOpenedAt = Date.now();
  const copyButton = $("menu-copy");
  if (copyButton) copyButton.hidden = !text;
  const feedbackButton = $("menu-feedback");
  if (feedbackButton) feedbackButton.hidden = message?.author !== "shui" || !text;
  const deleteLabel = $("menu-delete-label");
  if (deleteLabel) deleteLabel.textContent = "删除";
  const menu = $("message-menu");
  if (!menu) return;
  menu.hidden = false;
  const panel = $("message-menu-panel");
  if (!panel) return;
  panel.classList.remove("above", "below");
  panel.style.left = "0px";
  panel.style.top = "0px";
  const rect = panel.getBoundingClientRect();
  const margin = 10;
  const width = Math.max(rect.width, 200);
  let left = anchor ? anchor.x - width / 2 : (window.innerWidth - width) / 2;
  left = Math.max(margin, Math.min(left, window.innerWidth - width - margin));
  let top = anchor ? anchor.y - rect.height - 14 : (window.innerHeight - rect.height) / 2;
  let below = false;
  if (top < 54) {
    below = true;
    top = anchor ? anchor.y + 20 : 54;
  }
  if (top + rect.height > window.innerHeight - margin) {
    top = Math.max(margin, window.innerHeight - rect.height - margin);
  }
  panel.style.left = `${Math.round(left)}px`;
  panel.style.top = `${Math.round(top)}px`;
  const arrowX = anchor ? Math.max(20, Math.min(anchor.x - left, width - 20)) : width / 2;
  panel.style.setProperty("--arrow-x", `${Math.round(arrowX)}px`);
  panel.classList.add(below ? "below" : "above");
}

function hideMessageMenu() {
  state.menuText = "";
  state.menuMessage = null;
  state.menuDeleteArmed = false;
  const menu = $("message-menu");
  if (menu) menu.hidden = true;
}

function renderQuoteBar() {
  const bar = $("quote-bar");
  if (!bar) return;
  const quote = state.quote;
  if (!quote) {
    bar.hidden = true;
    return;
  }
  $("quote-label").textContent = quote.author === "user" ? "引用我" : `引用 ${state.name || "Shui"}`;
  $("quote-preview").textContent = quote.text.replace(/\s+/g, " ").slice(0, 120);
  bar.hidden = false;
}

function setQuote(message) {
  const text =
    (typeof message?.text === "string" ? message.text.trim() : "") ||
    (Array.isArray(message?.attachments) && message.attachments.length > 0
      ? `[附件：${message.attachments.map((attachment) => attachment.name).join("、")}]`
      : "");
  if (!text) return;
  state.quote = {
    ...(typeof message.id === "string" && message.id ? { id: message.id } : {}),
    author: message.author === "user" ? "user" : "shui",
    text: text.slice(0, 800),
  };
  renderQuoteBar();
  $("input")?.focus();
}

function clearQuote() {
  state.quote = null;
  renderQuoteBar();
}

async function deleteMessageById(messageId) {
  try {
    const data = await api("/api/messages/delete", { method: "POST", body: { id: messageId } });
    if (!data.deleted) toast("消息不存在");
    else toast("已删除");
    if (state.quote?.id === messageId) clearQuote();
    state.messages = state.messages.filter((message) => message.id !== messageId);
    state.search.results = state.search.results.filter((message) => message.id !== messageId);
    await loadHistory({ forceBottom: true, forceRender: true });
    if (state.search.open && state.search.query) await runSearch(state.search.query);
  } catch (error) {
    if (error.unauthorized) {
      showPair();
      return;
    }
    toast(error.message || "删除失败");
  }
}

function renderQuoteBlock(quote) {
  const box = document.createElement("div");
  box.className = "msg-quote";
  const label = document.createElement("span");
  label.className = "msg-quote-label";
  label.textContent = quote.author === "user" ? "引用我" : `引用 ${state.name || "Shui"}`;
  const text = document.createElement("span");
  text.className = "msg-quote-text";
  text.textContent = quote.text;
  box.append(label, text);
  return box;
}

function pendingQuestions() {
  return state.messages.filter(
    (message) =>
      message &&
      message.author === "shui" &&
      message.kind === "question" &&
      !message.answered_at &&
      !message.resolved_at &&
      !message.local,
  );
}

function updatePendingBar() {
  const bar = $("pending-bar");
  if (!bar) return;
  if (state.search.open) {
    bar.hidden = true;
    return;
  }
  const questions = pendingQuestions().length;
  const tasks = Array.isArray(state.tasks) ? state.tasks.length : 0;
  const total = questions + tasks;
  if (total === 0) {
    bar.hidden = true;
    bar.textContent = "";
    return;
  }
  bar.hidden = false;
  bar.textContent = `待处理 ${total}`;
}

function scrollToMessage(id) {
  const container = $("messages");
  if (!container) return false;
  const row = [...container.querySelectorAll(".msg-row")].find((node) => node.dataset.id === id);
  if (!row) return false;
  state.followBottom = false;
  const cRect = container.getBoundingClientRect();
  const rRect = row.getBoundingClientRect();
  const top = container.scrollTop + (rRect.top - cRect.top) - container.clientHeight / 2 + rRect.height / 2;
  if (typeof container.scrollTo === "function") {
    container.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  } else {
    container.scrollTop = Math.max(0, top);
  }
  state.pendingNew = 0;
  row.classList.remove("row-focus");
  void row.offsetWidth;
  row.classList.add("row-focus");
  setTimeout(() => row.classList.remove("row-focus"), 1500);
  updateJumpButton();
  return true;
}

function redactTaskText(raw) {
  const text = typeof raw === "string" ? raw : "";
  if (!text) return "";
  return text
    .replace(/((?:root\s*)?(?:密码|口令|password|passwd|pwd)\s*(?:是|为|is\b|[:：=])\s*)([^\s，。；;、,]+)/gi, "$1••••")
    .replace(/((?:密码|口令|password|passwd|pwd)\s+)(?!is\b|是|为)([\x21-\x7e]+)/gi, "$1••••");
}

function renderTaskDialog() {
  const list = $("task-dialog-list");
  if (!list) return;
  const tasks = Array.isArray(state.tasks) ? state.tasks : [];
  list.replaceChildren(
    ...(tasks.length === 0
      ? [Object.assign(document.createElement("div"), { className: "task-dialog-empty", textContent: "没有正在执行的任务" })]
      : tasks.map((task) => {
          const row = document.createElement("div");
          row.className = "task-dialog-row";
          const info = document.createElement("div");
          info.className = "task-dialog-info";
          const title = document.createElement("div");
          title.className = "task-dialog-title";
          title.textContent = redactTaskText(task.user_text) || "后台任务";
          const meta = document.createElement("div");
          meta.className = "task-dialog-meta";
          meta.textContent = [
            task.agent || (task.executor === "ton" ? "Ton Agent" : state.workAgentName || "工作 Agent"),
            task.started_at ? String(task.started_at).slice(11, 16) : "",
            task.log_path ? `日志：${task.log_path}` : "",
          ]
            .filter(Boolean)
            .join(" · ");
          info.append(title, meta);
          const stop = document.createElement("button");
          stop.type = "button";
          stop.className = "task-dialog-stop";
          stop.textContent = "停止";
          stop.addEventListener("click", async () => {
            stop.disabled = true;
            try {
              const assistantTask = task.source === "assistant";
              const endpoint = assistantTask ? "/api/assistant/stop" : "/api/tasks/cancel";
              const result = await api(endpoint, { method: "POST", body: { id: task.id } });
              toast(
                result?.cancelled || result?.stopped
                  ? assistantTask
                    ? "已停止任务"
                    : "已停止后台任务"
                  : result?.message || "任务已结束",
              );
              await loadHistory({ forceRender: true });
              renderTaskDialog();
              if (state.tasks.length === 0) $("task-dialog").hidden = true;
            } catch (error) {
              if (error.unauthorized) {
                showPair();
                return;
              }
              stop.disabled = false;
              toast(error.message || "停止失败");
            }
          });
          row.append(info, stop);
          return row;
        })),
  );
}

function openTaskDialog() {
  renderTaskDialog();
  $("task-dialog").hidden = false;
}

function updateRetryBar() {
  const bar = $("retry-bar");
  if (!bar) return;
  bar.hidden = !state.failedSend;
}

function openImageViewer(url, name) {
  if (!url) return;
  state.viewer = { url, name: name || "图片" };
  $("viewer-image").src = url;
  $("viewer-image").alt = state.viewer.name;
  $("viewer-title").textContent = state.viewer.name;
  const download = $("viewer-download");
  if (download) {
    download.href = url;
    download.download = state.viewer.name;
  }
  $("image-viewer").hidden = false;
}

function closeImageViewer() {
  state.viewer = null;
  const viewer = $("image-viewer");
  if (viewer) viewer.hidden = true;
  const image = $("viewer-image");
  if (image) image.removeAttribute("src");
}

async function saveViewerImage() {
  const viewer = state.viewer;
  if (!viewer) return;
  try {
    const response = await fetch(viewer.url, { credentials: "same-origin" });
    if (!response.ok) throw new Error(`保存失败（${response.status}）`);
    const blob = await response.blob();
    const file = new File([blob], viewer.name, { type: blob.type || "application/octet-stream" });
    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: viewer.name });
        return;
      } catch (error) {
        if (error?.name === "AbortError") return;
      }
    }
  } catch {
    // Fall through to a normal download.
  }
  const download = $("viewer-download");
  if (download) download.click();
}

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
  if (state.booted || state.presenceSent) sendPresenceBeacon(false);
  state.booted = false;
  state.presenceSent = null;
  setAppBadgeCount(0);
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

function setFullAuto(value) {
  state.fullAuto = value === true;
  const badge = $("full-auto-badge");
  if (badge) badge.hidden = !state.fullAuto;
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

function setAppBadgeCount(count) {
  const value = Math.max(0, Math.trunc(Number(count) || 0));
  try {
    if (value > 0 && typeof navigator.setAppBadge === "function") {
      void navigator.setAppBadge(value).catch(() => {});
    } else if (typeof navigator.clearAppBadge === "function") {
      void navigator.clearAppBadge().catch(() => {});
    } else if (typeof navigator.setAppBadge === "function") {
      void navigator.setAppBadge(0).catch(() => {});
    }
  } catch {
    // Badging API is optional.
  }
}

function presenceActive() {
  return state.booted && (state.view === "chat" || state.view === "profile") && document.visibilityState === "visible";
}

function sendPresenceBeacon(active) {
  state.presenceSent = active;
  try {
    void fetch("/api/presence", {
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ active }),
    }).catch(() => {});
  } catch {
    // Presence is best-effort.
  }
}

async function syncPresence(force = false) {
  const active = presenceActive();
  if (!force && state.presenceSent === active) return;
  if (!active) {
    sendPresenceBeacon(false);
    return;
  }
  state.presenceSent = true;
  try {
    await api("/api/presence", { method: "POST", body: { active: true } });
  } catch (error) {
    state.presenceSent = null;
    if (error.unauthorized) showPair();
  }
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
  const loadMore = h("button", "profile-moments-more", "更多");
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
  els.loadMore.textContent = "更多";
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
    }
  }
}

async function loadProfile(options = {}) {
  if (state.profileLoading || state.profileLoadingMore) return;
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
      const currentMoments = Array.isArray(state.profile?.moments) ? state.profile.moments : [];
      if (Array.isArray(data?.moments) && currentMoments.length > data.moments.length) {
        const freshIds = new Set(data.moments.map((moment) => moment.id));
        const extras = currentMoments.filter((moment) => !freshIds.has(moment.id));
        data.moments = [...data.moments, ...extras];
        data.moments_has_more = state.profile?.moments_has_more ?? data.moments_has_more;
      }
      state.profile = data;
      state.profileError = "";
      if (data?.name) state.name = data.name;
      if (data?.work_agent_name) state.workAgentName = data.work_agent_name;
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
  void syncPresence();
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
  void syncPresence();
  void acquireWakeLock();
  void loadHistory();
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
  const show = !state.search.open && state.messages.length > 0 && (state.latestStale || !isNearBottom());
  button.hidden = !show;
  if (show) {
    button.textContent =
      state.pendingNew > 0 ? `↓ ${state.pendingNew} 条新消息` : state.latestStale ? "↓ 回到最新" : "↓ 最新消息";
  }
}

function jumpToLatest(smooth = false) {
  const container = $("messages");
  state.pendingNew = 0;
  state.followBottom = true;
  if (smooth && typeof container.scrollTo === "function") {
    container.scrollTo({ top: container.scrollHeight, behavior: "smooth" });
    // 平滑滚动期间 scroll 事件会短暂处于非底部；结束后再补一次贴底，兜住期间加载的图片。
    if (state.jumpTimer) clearTimeout(state.jumpTimer);
    state.jumpTimer = setTimeout(() => {
      state.jumpTimer = null;
      pinToBottom();
    }, 400);
  } else {
    container.scrollTop = container.scrollHeight;
  }
  requestAnimationFrame(updateJumpButton);
}

async function jumpToHistoryLatest(smooth = true) {
  if (!state.latestStale) {
    jumpToLatest(smooth);
    return;
  }
  state.latestStale = false;
  const loaded = await loadHistory({
    reset: true,
    forceRender: true,
    forceBottom: true,
    returnToLatest: true,
  });
  if (!loaded) {
    state.latestStale = true;
    return;
  }
  jumpToLatest(smooth);
}

// 用户还停在底部（或刚发送/跳回最新）时，内容异步撑高或视口变化后重新贴底。
function pinToBottom() {
  if (!state.followBottom || state.view !== "chat" || state.search.open) return;
  const container = $("messages");
  if (!container) return;
  container.scrollTop = container.scrollHeight;
  updateJumpButton();
}

function scrollToBottom(force = false) {
  if (!force && !isNearBottom()) return;
  state.followBottom = true;
  requestAnimationFrame(pinToBottom);
}

// 图片加载/失败前高度为 0；settle 后补一次贴底，避免视图停在图片上方。
function settleImageLayout() {
  pinToBottom();
  requestAnimationFrame(pinToBottom);
}

function formatFileSize(bytes) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size <= 0) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function attachmentUrl(attachment) {
  return `/api/attachments/${encodeURIComponent(attachment.id)}`;
}

function renderMessageAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return null;
  const box = document.createElement("div");
  box.className = "msg-attachments";
  for (const attachment of attachments) {
    if (!attachment || typeof attachment.id !== "string" || !attachment.id) continue;
    const url = attachmentUrl(attachment);
    if (attachment.kind === "image") {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "msg-image-btn";
      button.setAttribute("aria-label", attachment.name || "查看图片");
      const image = document.createElement("img");
      image.className = "msg-image";
      image.loading = "lazy";
      image.addEventListener("load", settleImageLayout, { once: true });
      image.addEventListener("error", settleImageLayout, { once: true });
      image.src = url;
      image.alt = attachment.name || "图片";
      button.append(image);
      button.addEventListener("click", () => openImageViewer(url, attachment.name || "图片"));
      box.append(button);
    } else {
      const link = document.createElement("a");
      link.className = "msg-file";
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener";
      link.download = attachment.name || "file";
      const icon = document.createElement("span");
      icon.className = "msg-file-icon";
      icon.textContent = "附件";
      const name = document.createElement("span");
      name.className = "msg-file-name";
      name.textContent = attachment.name || "文件";
      const size = document.createElement("span");
      size.className = "msg-file-size";
      size.textContent = formatFileSize(attachment.size);
      link.append(icon, name, size);
      box.append(link);
    }
  }
  return box.childNodes.length > 0 ? box : null;
}

function buildMessageRow(message, previousAt) {
  const row = document.createElement("div");
  row.className = `msg-row ${message.author === "user" ? "user" : "shui"}${message.local ? " local" : ""}`;
  row.dataset.id = message.id;
  const rawMessageText = typeof message.text === "string" ? message.text : "";
  if (
    message.kind === "question_ack" &&
    (!rawMessageText.trim() || rawMessageText.includes("已经把回答转给"))
  ) {
    row.className += " msg-ack-row";
    const marker = document.createElement("div");
    marker.className = "msg-ack";
    marker.textContent = "已回复";
    row.append(marker);
    return row;
  }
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
  const feedbackLabel = message.feedback
    ? message.feedback.status === "done"
      ? message.feedback.summary || "已复盘"
      : message.feedback.status === "failed"
        ? "反馈未处理"
        : "反馈处理中"
    : "";
  const label = [
    timeLabel(message.at, previousAt),
    message.pending ? "处理中" : "",
    message.interrupted ? "处理中断" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  if (label) {
    const meta = document.createElement("span");
    meta.className = "msg-meta";
    meta.textContent = label;
    head.append(meta);
  }
  if (message.kind === "task_result") {
    const tag = document.createElement("span");
    tag.className = "msg-meta";
    tag.textContent =
      message.task_agent || (message.task_executor === "ton" ? "Ton Agent" : state.workAgentName || "工作 Agent");
    head.append(tag);
  }
  if (message.feedback && feedbackLabel) {
    if (message.feedback.status === "failed") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "msg-meta msg-feedback-retry";
      retry.textContent = feedbackLabel;
      retry.title = message.feedback.error || "点击重试";
      retry.addEventListener("click", async () => {
        retry.disabled = true;
        try {
          const result = await api("/api/messages/feedback/retry", { method: "POST", body: { id: message.id } });
          toast(result?.ok ? "已重新提交" : "重试失败");
          if (result?.ok) await loadHistory({ forceRender: true });
          else retry.disabled = false;
        } catch (error) {
          retry.disabled = false;
          if (error.unauthorized) {
            showPair();
            return;
          }
          toast(error.message || "重试失败");
        }
      });
      head.append(retry);
    } else {
      const tag = document.createElement("span");
      tag.className = "msg-meta msg-feedback-tag";
      tag.textContent = feedbackLabel;
      head.append(tag);
    }
  }
  if (head.childNodes.length > 0) col.append(head);
  const text = typeof message.text === "string" ? message.text : "";
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  const quote = message.quote && typeof message.quote.text === "string" && message.quote.text ? message.quote : null;
  if (text || quote || attachments.length === 0) {
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    if (quote) bubble.append(renderQuoteBlock(quote));
    if (text) bubble.append(renderMarkdown(text));
    else if (!quote) bubble.append(renderMarkdown(""));
    col.append(bubble);
  }
  const attachmentBox = renderMessageAttachments(attachments);
  if (attachmentBox) col.append(attachmentBox);
  if (message.interrupted && message.author === "user") {
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "msg-retry";
    retry.textContent = "重新发送";
    retry.addEventListener("click", () => {
      const item = {
        text: typeof message.text === "string" ? message.text : "",
        attachments: Array.isArray(message.attachments) ? message.attachments : [],
        quote: message.quote && typeof message.quote.text === "string" ? { ...message.quote } : null,
        questionId: "",
        quick: false,
      };
      void submitItem(item, {
        onQueueError: (error) => {
          if (error.unauthorized) showPair();
          else toast(error.message || "排队失败");
        },
      });
    });
    col.append(retry);
  }
  const pendingQuestion =
    message.author === "shui" &&
    message.kind === "question" &&
    !message.answered_at &&
    !message.resolved_at &&
    !message.local;
  const verificationQuestion = pendingQuestion && message.verification === true;
  const approvalQuestion =
    pendingQuestion &&
    !verificationQuestion &&
    (message.approval === true || /回复[「『"']?同意/.test(message.text || ""));
  if (approvalQuestion) {
    const quick = document.createElement("div");
    quick.className = "msg-quick";
    const approve = document.createElement("button");
    approve.type = "button";
    approve.className = "approve";
    approve.textContent = "同意";
    approve.addEventListener("click", () => void sendText("同意", { questionId: message.id }));
    const reject = document.createElement("button");
    reject.type = "button";
    reject.textContent = "拒绝";
    reject.addEventListener("click", () => void sendText("拒绝", { questionId: message.id }));
    quick.append(approve, reject);
    col.append(quick);
  }
  if (verificationQuestion) {
    const quick = document.createElement("div");
    quick.className = "msg-quick";
    const choices = [
      ["继续补缺项", "continue", true],
      ["接受已完成部分", "accept", false],
      ["关闭", "close", false],
    ];
    const buttons = [];
    const choose = async (decision, label) => {
      const itemId = message.ref_item_id;
      if (!itemId) return;
      for (const button of buttons) button.disabled = true;
      try {
        const result = await api("/api/verify-decision", { method: "POST", body: { itemId, decision } });
        toast(result?.message || label);
        await loadHistory({ forceRender: true });
        return;
      } catch (error) {
        if (error.unauthorized) {
          showPair();
          return;
        }
        toast(error.message || "操作失败");
      }
      for (const button of buttons) button.disabled = false;
    };
    for (const [label, decision, primary] of choices) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      if (primary) button.className = "approve";
      button.addEventListener("click", () => void choose(decision, label));
      buttons.push(button);
      quick.append(button);
    }
    col.append(quick);
  }
  row.append(col);
  const copyable = (typeof message.text === "string" ? message.text.trim() : "") || "";
  if (copyable || attachments.length > 0) {
    let pressTimer = null;
    let pressStart = null;
    const cancelPress = () => {
      if (pressTimer) clearTimeout(pressTimer);
      pressTimer = null;
      pressStart = null;
    };
    row.addEventListener(
      "touchstart",
      (event) => {
        if (event.touches.length !== 1) return;
        const target = event.target;
        if (target && typeof target.closest === "function" && target.closest("button, a, input, textarea")) return;
        const touch = event.touches[0];
        if (!touch) return;
        pressStart = { x: touch.clientX, y: touch.clientY };
        pressTimer = setTimeout(() => {
          const anchor = pressStart ? { x: pressStart.x, y: pressStart.y } : null;
          pressTimer = null;
          pressStart = null;
          lastLongPressAt = Date.now();
          showMessageMenu(message, anchor);
        }, 520);
      },
      { passive: true },
    );
    row.addEventListener(
      "touchmove",
      (event) => {
        if (!pressTimer || !pressStart) return;
        const touch = event.touches[0];
        if (!touch) return;
        if (Math.hypot(touch.clientX - pressStart.x, touch.clientY - pressStart.y) > 10) cancelPress();
      },
      { passive: true },
    );
    row.addEventListener("touchend", cancelPress, { passive: true });
    row.addEventListener("touchcancel", cancelPress, { passive: true });
  }
  return row;
}

const SEARCH_HISTORY_KEY = "ton-web-search-history";
const SEARCH_HISTORY_LIMIT = 8;

function loadSearchHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(SEARCH_HISTORY_KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const list = [];
    for (const entry of raw) {
      const value = typeof entry === "string" ? entry.trim() : "";
      if (!value || seen.has(value)) continue;
      seen.add(value);
      list.push(value);
      if (list.length >= SEARCH_HISTORY_LIMIT) break;
    }
    return list;
  } catch {
    return [];
  }
}

function persistSearchHistory() {
  try {
    if (state.searchHistory.length === 0) localStorage.removeItem(SEARCH_HISTORY_KEY);
    else localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(state.searchHistory));
  } catch {
    // Search history is best-effort.
  }
}

function rememberSearch(query) {
  const value = String(query || "").trim();
  if (!value) return;
  state.searchHistory = [value, ...state.searchHistory.filter((entry) => entry !== value)].slice(
    0,
    SEARCH_HISTORY_LIMIT,
  );
  persistSearchHistory();
}

function removeSearchHistory(query) {
  state.searchHistory = state.searchHistory.filter((entry) => entry !== query);
  persistSearchHistory();
  renderSearchHistory();
}

function clearSearchHistory() {
  state.searchHistory = [];
  persistSearchHistory();
  renderSearchHistory();
}

function renderSearchHistory() {
  const box = $("search-history");
  if (!box) return;
  const input = $("search-input");
  const show =
    state.search.open &&
    state.searchHistory.length > 0 &&
    !state.search.query &&
    !(input && input.value.trim());
  box.hidden = !show;
  if (!show) {
    box.replaceChildren();
    return;
  }
  const items = state.searchHistory.map((query) => {
    const item = document.createElement("span");
    item.className = "search-history-item";
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "search-history-chip";
    chip.textContent = query;
    chip.addEventListener("click", () => {
      if (input) input.value = query;
      void runSearch(query);
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "search-history-remove";
    remove.setAttribute("aria-label", `删除搜索记录 ${query}`);
    remove.textContent = "×";
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      removeSearchHistory(query);
    });
    item.append(chip, remove);
    return item;
  });
  if (state.searchHistory.length > 1) {
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "search-history-clear";
    clear.textContent = "清空";
    clear.setAttribute("aria-label", "清空搜索历史");
    clear.addEventListener("click", clearSearchHistory);
    items.push(clear);
  }
  box.replaceChildren(...items);
}

export function highlightSearchHits(root, rawQuery) {
  const needle = String(rawQuery || "").trim().toLowerCase();
  if (!root || !needle) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let combined = "";
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const parent = node.parentElement;
    if (!node.nodeValue) continue;
    if (parent?.closest?.("mark.search-hit, script, style")) continue;
    const start = combined.length;
    combined += node.nodeValue;
    nodes.push({ node, start, end: combined.length });
  }
  if (!combined) return;
  const lower = combined.toLowerCase();
  const matches = [];
  let index = lower.indexOf(needle);
  while (index >= 0) {
    matches.push({ start: index, end: index + needle.length });
    index = lower.indexOf(needle, index + needle.length);
  }
  if (matches.length === 0) return;
  const rangesByNode = new Map();
  for (const match of matches) {
    for (const entry of nodes) {
      if (entry.end <= match.start) continue;
      if (entry.start >= match.end) break;
      const localStart = Math.max(match.start, entry.start) - entry.start;
      const localEnd = Math.min(match.end, entry.end) - entry.start;
      if (localEnd <= localStart) continue;
      let ranges = rangesByNode.get(entry.node);
      if (!ranges) {
        ranges = [];
        rangesByNode.set(entry.node, ranges);
      }
      const previous = ranges[ranges.length - 1];
      if (previous && previous[1] >= localStart) previous[1] = Math.max(previous[1], localEnd);
      else ranges.push([localStart, localEnd]);
    }
  }
  for (const [node, ranges] of rangesByNode) {
    const text = node.nodeValue || "";
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    for (const [start, end] of ranges) {
      if (start > cursor) fragment.append(document.createTextNode(text.slice(cursor, start)));
      const mark = document.createElement("mark");
      mark.className = "search-hit";
      mark.textContent = text.slice(start, end);
      fragment.append(mark);
      cursor = end;
    }
    if (cursor < text.length) fragment.append(document.createTextNode(text.slice(cursor)));
    node.replaceWith(fragment);
  }
}

function renderSearchResults(container) {
  container.replaceChildren();
  const search = state.search;
  const query = search.query.trim();
  if (!query) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "输入关键词搜索对话";
    container.append(empty);
    return;
  }
  if (search.loading) {
    const summary = document.createElement("div");
    summary.className = "search-summary";
    summary.textContent = "搜索中…";
    container.append(summary);
    return;
  }
  if (search.error) {
    const summary = document.createElement("div");
    summary.className = "search-summary";
    summary.textContent = `搜索失败：${search.error}`;
    container.append(summary);
    return;
  }
  const summary = document.createElement("div");
  summary.className = "search-summary";
  summary.textContent = `找到 ${search.total} 条`;
  container.append(summary);
  if (search.results.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "没有找到相关消息";
    container.append(empty);
    return;
  }
  let lastDay = "";
  let previousAt = "";
  for (const message of search.results) {
    const day = dayKey(message.at);
    if (day && day !== lastDay) {
      const sep = document.createElement("div");
      sep.className = "day-sep";
      sep.textContent = dayLabel(message.at);
      container.append(sep);
      lastDay = day;
      previousAt = "";
    }
    const row = buildMessageRow(message, previousAt);
    highlightSearchHits(row.querySelector(".bubble"), query);
    row.classList.add("search-result");
    row.addEventListener("click", (event) => {
      if (Date.now() - lastLongPressAt < 500) return;
      if (event.target?.closest?.("button, a, input, textarea, select")) return;
      void jumpToSearchMessage(message);
    });
    container.append(row);
    previousAt = message.at;
  }
}

async function jumpToSearchMessage(message) {
  const id = typeof message?.id === "string" ? message.id : "";
  if (!id) return;
  const query = state.search.query.trim();
  if (!state.messages.some((entry) => entry.id === id)) {
    try {
      const data = await api(`/api/history?limit=100&around=${encodeURIComponent(id)}`);
      const messages = Array.isArray(data.messages) ? data.messages : [];
      if (!messages.some((entry) => entry.id === id)) {
        toast("消息已不存在");
        return;
      }
      if (!state.latestStale) state.latestTailId = state.messages.at(-1)?.id ?? null;
      state.messages = messages;
      state.tasks = Array.isArray(data.tasks) ? data.tasks : state.tasks;
      state.queue = Array.isArray(data.queue) ? data.queue : state.queue;
      state.hasMore = data.has_more === true;
      state.historySignature = "";
      state.latestStale = true;
      state.total = typeof data.total === "number" ? data.total : state.messages.length;
      renderQueueBar();
      updateSendState();
    } catch (error) {
      if (error.unauthorized) {
        showPair();
        return;
      }
      toast(error.message || "定位失败");
      return;
    }
  }
  closeSearch({ keepPosition: true });
  const targetRow = [...$("messages").querySelectorAll(".msg-row")].find((node) => node.dataset.id === id);
  if (targetRow && query) highlightSearchHits(targetRow.querySelector(".bubble"), query);
  requestAnimationFrame(() => {
    if (!scrollToMessage(id)) requestAnimationFrame(() => scrollToMessage(id));
  });
}

function renderMessages(options = {}) {
  const container = $("messages");
  if (state.search.open) {
    renderSearchResults(container);
    updatePendingBar();
    requestAnimationFrame(updateJumpButton);
    return;
  }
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
      container.append(buildMessageRow(message, previousAt));
      previousAt = message.at;
    }
  }
  for (const task of state.tasks) {
    const chip = document.createElement("div");
    chip.className = "task-chip";
    const label =
      task.kind === "look" ? "正在更新形象" : task.source === "assistant" ? "助理正在执行" : "后台任务进行中";
    const summary = redactTaskText(task.user_text);
    const text = document.createElement("span");
    text.className = "task-chip-text";
    text.textContent = summary ? `${label}：${summary}` : label;
    chip.append(text);
    container.append(chip);
  }
  updatePendingBar();
  const stickToBottom = !options.preserveScroll && (options.forceBottom || wasNearBottom);
  state.followBottom = stickToBottom;
  if (options.preserveScroll) {
    container.scrollTop = container.scrollHeight - previousScrollHeight + previousScrollTop;
  } else if (stickToBottom) {
    container.scrollTop = container.scrollHeight;
    requestAnimationFrame(pinToBottom);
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

function openSearch() {
  state.search.open = true;
  state.search.query = "";
  state.search.results = [];
  state.search.total = 0;
  state.search.loading = false;
  state.search.error = "";
  const bar = $("search-bar");
  if (bar) bar.hidden = false;
  const input = $("search-input");
  if (input) {
    input.value = "";
    input.focus();
  }
  renderSearchHistory();
  renderMessages();
  const container = $("messages");
  if (container) container.scrollTop = 0;
  updateJumpButton();
}

function closeSearch(options = {}) {
  state.search.open = false;
  state.search.query = "";
  state.search.results = [];
  state.search.total = 0;
  state.search.loading = false;
  state.search.error = "";
  const bar = $("search-bar");
  if (bar) bar.hidden = true;
  const input = $("search-input");
  if (input) {
    input.value = "";
    input.blur();
  }
  renderSearchHistory();
  renderMessages();
  if (options.keepPosition) {
    state.followBottom = false;
    updateJumpButton();
    return;
  }
  state.followBottom = true;
  requestAnimationFrame(pinToBottom);
}

async function runSearch(rawQuery) {
  const query = String(rawQuery || "").trim();
  state.search.query = query;
  state.search.error = "";
  renderSearchHistory();
  if (!query) {
    state.search.results = [];
    state.search.total = 0;
    state.search.loading = false;
    renderMessages();
    return;
  }
  state.search.loading = true;
  state.search.results = [];
  state.search.total = 0;
  renderMessages();
  try {
    const data = await api(`/api/search?query=${encodeURIComponent(query)}&limit=100`);
    if (state.search.query !== query) return;
    rememberSearch(query);
    state.search.results = Array.isArray(data.messages) ? data.messages : [];
    state.search.total = Number.isFinite(Number(data.total)) ? Number(data.total) : state.search.results.length;
  } catch (error) {
    if (error.unauthorized) {
      showPair();
      return;
    }
    if (state.search.query === query) state.search.error = error.message || "搜索失败";
  } finally {
    if (state.search.query === query) {
      state.search.loading = false;
      renderMessages();
    }
  }
}

function historySignature(messages, tasks, queue = []) {
  return JSON.stringify({
    messages: messages.map((message) => [
      message.id,
      message.answered_at || "",
      message.resolved_at || "",
      message.resolution || "",
      message.pending ? "p" : "",
      message.interrupted ? "i" : "",
      typeof message.text === "string" ? message.text : "",
      Array.isArray(message.attachments) ? message.attachments.map((attachment) => attachment.id) : [],
      message.quote?.text || "",
      message.feedback ? `${message.feedback.status}:${message.feedback.summary || ""}` : "",
    ]),
    tasks: tasks.map((task) => [task.id, task.status, task.source || ""]),
    queue: queue.map((item) => [item.id, item.text || ""]),
  });
}

async function markRead() {
  if (document.visibilityState !== "visible") return;
  const wait = 1500 - (Date.now() - state.lastReadAt);
  if (wait > 0) {
    if (!state.markReadTimer) {
      state.markReadTimer = setTimeout(() => {
        state.markReadTimer = null;
        if (state.unreadCount > 0) void markRead();
      }, wait + 20);
    }
    return;
  }
  if (state.markReadTimer) {
    clearTimeout(state.markReadTimer);
    state.markReadTimer = null;
  }
  state.lastReadAt = Date.now();
  try {
    await api("/api/read", { method: "POST" });
    state.unreadCount = 0;
    setAppBadgeCount(0);
  } catch {
    state.lastReadAt = 0;
  }
}

function loadHistory(options = {}) {
  const previous = state.historyQueue || Promise.resolve();
  const next = previous.catch(() => {}).then(() => loadHistoryNow(options));
  state.historyQueue = next.catch(() => {});
  return next;
}

async function loadHistoryNow(options = {}) {
  state.loadingHistory = true;
  try {
    const query = options.before ? `?limit=100&before=${encodeURIComponent(options.before)}` : "?limit=100";
    const container = $("messages");
    const wasNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 180;
    const previousLastId = state.messages.at(-1)?.id;
    const queueVersion = state.queueVersion;
    const data = await api(`/api/history${query}`);
    state.name = data.name || state.name;
    state.workAgentName = data.work_agent_name || state.workAgentName;
    setFullAuto(data.full_auto === true);
    state.device = data.device || state.device;
    const incoming = Array.isArray(data.messages) ? data.messages : [];
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];
    const incomingQueue = Array.isArray(data.queue) ? data.queue : [];
    const queue = state.queueVersion === queueVersion ? incomingQueue : state.queue;
    const signature = historySignature(incoming, tasks, queue);
    const readingAround = state.latestStale && !options.returnToLatest && !options.before;
    if (readingAround) {
      const freshTailId = incoming.at(-1)?.id ?? null;
      if (freshTailId && freshTailId !== state.latestTailId) {
        if (state.latestTailId) {
          const index = incoming.findIndex((message) => message.id === state.latestTailId);
          const arrivals = index >= 0 ? incoming.slice(index + 1) : incoming;
          state.pendingNew += arrivals.filter((message) => message.author === "shui" && !message.local).length;
        }
        state.latestTailId = freshTailId;
      }
      state.tasks = tasks;
      if (state.queueVersion === queueVersion) state.queue = queue;
      renderQueueBar();
      updateSendState();
      updatePendingBar();
      state.working = data.working !== false;
      state.unreadCount = Number.isFinite(Number(data.unread_count)) ? Number(data.unread_count) : 0;
      setAppBadgeCount(state.unreadCount);
      $("chat-name").textContent = state.name;
      document.title = state.name;
      requestAnimationFrame(updateJumpButton);
      return true;
    }
    const hasLocal = state.messages.some((message) => message.local);
    if (!options.before && !options.forceRender && !hasLocal && signature === state.historySignature) {
      state.queue = queue;
      renderQueueBar();
      updateSendState();
      state.total = typeof data.total === "number" ? data.total : state.messages.length;
      state.working = data.working !== false;
      state.unreadCount = Number.isFinite(Number(data.unread_count)) ? Number(data.unread_count) : 0;
      setAppBadgeCount(state.unreadCount);
      $("chat-name").textContent = state.name;
      document.title = state.name;
      if (state.unreadCount > 0 && state.view === "chat") void markRead();
      if (!options.before) state.latestStale = false;
      return true;
    }
    let older = [];
    if (options.before) {
      const existingIds = new Set(state.messages.map((message) => message.id));
      const freshOlder = incoming.filter((message) => !existingIds.has(message.id));
      state.messages = [...freshOlder, ...state.messages];
    } else if (options.reset) {
      state.messages = incoming;
      state.pendingNew = 0;
    } else {
      if (incoming.length > 0 && state.messages.length > 0) {
        const first = incoming[0];
        const index = state.messages.findIndex((message) => message.id === first.id);
        if (index > 0) {
          older = state.messages.slice(0, index).filter((message) => !message.local);
        } else if (index < 0) {
          const ids = new Set(incoming.map((message) => message.id));
          older = state.messages.filter(
            (message) => !message.local && message.at && first.at && message.at < first.at && !ids.has(message.id),
          );
        }
      }
      state.messages = [...older, ...incoming];
      if (!options.forceBottom && !wasNearBottom && previousLastId) {
        const index = incoming.findIndex((message) => message.id === previousLastId);
        if (index >= 0) {
          state.pendingNew += incoming.slice(index + 1).filter((message) => message.author === "shui" && !message.local).length;
        }
      } else {
        state.pendingNew = 0;
      }
    }
    state.tasks = tasks;
    state.queue = queue;
    renderQueueBar();
    updateSendState();
    state.hasMore = options.before ? data.has_more === true : older.length > 0 ? state.hasMore : data.has_more === true;
    if (!options.before) {
      state.historySignature = signature;
      state.latestStale = false;
      state.latestTailId = null;
    }
    state.total = typeof data.total === "number" ? data.total : state.messages.length;
    state.working = data.working !== false;
    if (!options.before) {
      state.unreadCount = Number.isFinite(Number(data.unread_count)) ? Number(data.unread_count) : 0;
      setAppBadgeCount(state.unreadCount);
    }
    $("chat-name").textContent = state.name;
    document.title = state.name;
    renderMessages({
      preserveScroll: Boolean(options.before),
      forceBottom: options.forceBottom === true || (!options.before && (wasNearBottom || !previousLastId)),
    });
    if (!options.before && state.view === "chat") {
      void markRead();
    }
    return true;
  } catch (error) {
    if (error.unauthorized) {
      showPair();
      return false;
    }
    toast(error.message || "加载失败");
    return false;
  } finally {
    state.loadingHistory = false;
  }
}

async function loadOlder() {
  if (state.loadingOlder || state.messages.length === 0) return;
  state.loadingOlder = true;
  try {
    await loadHistory({ before: state.messages[0].id });
  } finally {
    state.loadingOlder = false;
  }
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

function setStopVisible(visible) {
  const stop = $("stop-btn");
  const send = $("send-btn");
  if (stop) stop.hidden = !visible;
  if (send) send.hidden = false;
}

function updateSendState() {
  const input = $("input");
  const button = $("send-btn");
  if (!input || !button) return;
  const ready = state.uploads.filter((item) => item.status === "ready" && item.attachment).length;
  const busy = state.uploads.some((item) => item.status === "uploading" || item.status === "error");
  button.disabled = busy || (input.value.trim().length === 0 && ready === 0);
}

function resizeInput() {
  const input = $("input");
  input.style.height = "auto";
  input.style.height = `${Math.min(120, input.scrollHeight)}px`;
  updateSendState();
}

const PENDING_MOVE_ICON = {
  left: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>',
  right:
    '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
};

function pendingMoveButton(direction, disabled, onclick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "pending-move";
  button.disabled = disabled;
  button.setAttribute("aria-label", direction === "left" ? "前移附件" : "后移附件");
  button.innerHTML = PENDING_MOVE_ICON[direction];
  button.addEventListener("click", onclick);
  return button;
}

function movePendingFile(item, delta) {
  const from = state.uploads.indexOf(item);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= state.uploads.length) return;
  state.uploads.splice(from, 1);
  state.uploads.splice(to, 0, item);
  renderPendingFiles();
}

function renderPendingFiles() {
  const box = $("pending-files");
  if (!box) return;
  box.hidden = state.uploads.length === 0;
  const chips = state.uploads.map((item, index) => {
    const chip = document.createElement("div");
    chip.className = `pending-file${item.status === "error" ? " error" : item.status === "ready" ? " ready" : ""}`;
    chip.dataset.localId = item.localId || "";
    if (item.previewUrl) {
      const image = document.createElement("img");
      image.className = "pending-thumb";
      image.src = item.previewUrl;
      image.alt = item.name || "图片";
      image.addEventListener("click", () => openImageViewer(item.previewUrl, item.name || "图片"));
      chip.append(image);
    } else {
      const icon = document.createElement("span");
      icon.className = "pending-icon";
      icon.textContent = "附件";
      chip.append(icon);
    }
    const name = document.createElement("span");
    name.className = "pending-name";
    name.textContent = item.name;
    chip.append(name);
    let statusText = "";
    let statusTitle = "";
    if (item.status === "uploading") {
      statusText = item.stage === "compress" ? "压缩中…" : "上传中…";
    } else if (item.status === "ready") {
      if (item.compressed && item.originalSize) {
        statusText = `${formatFileSize(item.originalSize)}→${formatFileSize(item.size)}`;
        statusTitle = `已压缩：${formatFileSize(item.originalSize)} → ${formatFileSize(item.size)}`;
      } else {
        statusText = formatFileSize(item.attachment?.size ?? item.size);
      }
    }
    if (statusText) {
      const status = document.createElement("span");
      status.className = "pending-status";
      status.textContent = statusText;
      if (statusTitle) status.title = statusTitle;
      chip.append(status);
    }
    if (item.status === "error") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "pending-retry";
      retry.textContent = "重试";
      retry.addEventListener("click", () => {
        if (!item.file) return;
        item.status = "uploading";
        item.error = "";
        item.stage = canCompressImage(item.file) && !item.compressed ? "compress" : "upload";
        renderPendingFiles();
        void uploadAttachment(item, item.file);
      });
      chip.append(retry);
    }
    const actions = document.createElement("span");
    actions.className = "pending-actions";
    if (state.uploads.length > 1) {
      actions.append(
        pendingMoveButton("left", index === 0, () => movePendingFile(item, -1)),
        pendingMoveButton("right", index === state.uploads.length - 1, () => movePendingFile(item, 1)),
      );
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "pending-remove";
    remove.setAttribute("aria-label", "移除附件");
    remove.textContent = "×";
    remove.addEventListener("click", () => removeUpload(item));
    actions.append(remove);
    chip.append(actions);
    return chip;
  });
  if (state.uploads.length > 1) {
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "pending-clear";
    clear.textContent = "清空";
    clear.setAttribute("aria-label", "清空附件");
    clear.addEventListener("click", clearUploads);
    chips.push(clear);
  }
  box.replaceChildren(...chips);
  updateSendState();
}

function removeUpload(item) {
  const index = state.uploads.indexOf(item);
  if (index >= 0) state.uploads.splice(index, 1);
  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
  renderPendingFiles();
}

function clearUploads() {
  for (const item of state.uploads) {
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
  }
  state.uploads = [];
  renderPendingFiles();
}

const IMAGE_COMPRESS_MAX_EDGE = 2048;
const IMAGE_COMPRESS_MIN_BYTES = 1024 * 1024;
const IMAGE_COMPRESS_QUALITY = 0.86;

function canCompressImage(file) {
  return Boolean(
    file &&
      (file.type || "").startsWith("image/") &&
      !/^image\/(?:gif|svg\+xml)$/i.test(file.type) &&
      Number(file.size) > IMAGE_COMPRESS_MIN_BYTES,
  );
}

function loadImageForCompression(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => resolve({ image, url });
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("decode failed"));
    };
    image.src = url;
  });
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), type, quality));
}

async function compressImageFile(file) {
  if (!canCompressImage(file)) return file;
  let source = null;
  let release = () => {};
  let width = 0;
  let height = 0;
  try {
    if (typeof createImageBitmap === "function") {
      try {
        source = await createImageBitmap(file);
        release = () => source?.close?.();
        width = source.width;
        height = source.height;
      } catch {
        source = null;
      }
    }
    if (!source) {
      const loaded = await loadImageForCompression(file);
      source = loaded.image;
      width = loaded.image.naturalWidth || loaded.image.width;
      height = loaded.image.naturalHeight || loaded.image.height;
      release = () => URL.revokeObjectURL(loaded.url);
    }
    if (!width || !height) return file;
    const scale = Math.min(1, IMAGE_COMPRESS_MAX_EDGE / Math.max(width, height));
    if (scale >= 1) return file;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d");
    if (!context) return file;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    const outputType = file.type === "image/png" ? "image/png" : "image/jpeg";
    const blob = await canvasToBlob(canvas, outputType, IMAGE_COMPRESS_QUALITY);
    if (!blob || blob.size >= file.size) return file;
    const base = file.name.replace(/\.[^./\\]+$/, "");
    const name =
      outputType === file.type
        ? file.name
        : `${base || "image"}${outputType === "image/png" ? ".png" : ".jpg"}`;
    return new File([blob], name, { type: outputType, lastModified: file.lastModified });
  } catch {
    return file;
  } finally {
    release();
  }
}

async function uploadAttachment(item, file) {
  const original = file || item.file;
  if (!original) return;
  try {
    const needsCompress = !item.compressed && canCompressImage(original);
    if (needsCompress && item.stage !== "compress") {
      item.stage = "compress";
      if (state.uploads.includes(item)) renderPendingFiles();
    }
    const uploadFile = needsCompress ? await compressImageFile(original) : original;
    if (!state.uploads.includes(item)) return;
    if (uploadFile !== original) {
      item.file = uploadFile;
      item.name = uploadFile.name;
      item.size = uploadFile.size;
      item.type = uploadFile.type;
      item.compressed = true;
      if (item.previewUrl) {
        try {
          URL.revokeObjectURL(item.previewUrl);
        } catch {
          // Object URLs are best-effort.
        }
      }
      item.previewUrl = (uploadFile.type || "").startsWith("image/") ? URL.createObjectURL(uploadFile) : "";
    }
    if (item.stage !== "upload") {
      item.stage = "upload";
      renderPendingFiles();
    }
    const response = await fetch(
      `/api/uploads?name=${encodeURIComponent(uploadFile.name || "file")}&type=${encodeURIComponent(uploadFile.type || "")}`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/octet-stream" },
        body: uploadFile,
      },
    );
    let data = {};
    try {
      data = await response.json();
    } catch {
      data = {};
    }
    if (response.status === 401) {
      item.status = "error";
      item.error = "请重新配对";
      if (state.uploads.includes(item)) renderPendingFiles();
      showPair();
      return;
    }
    if (!response.ok) throw new Error(data.error || `上传失败（${response.status}）`);
    if (!state.uploads.includes(item)) return;
    item.attachment = data.attachment;
    item.kind = data.attachment?.kind || item.kind;
    item.status = "ready";
  } catch (error) {
    if (!state.uploads.includes(item)) return;
    item.status = "error";
    item.error = error.message || "上传失败";
  }
  if (state.uploads.includes(item)) renderPendingFiles();
}

function addFiles(fileList) {
  const files = Array.from(fileList || []);
  for (const file of files) {
    if (state.uploads.length >= 8) {
      toast("最多 8 个附件");
      break;
    }
    if (!file || file.size === 0) {
      toast("文件为空");
      continue;
    }
    if (file.size > 20 * 1024 * 1024) {
      toast("文件太大");
      continue;
    }
    const isImage = (file.type || "").startsWith("image/");
    const item = {
      localId: `up-${Date.now()}-${(state.uploadCounter += 1)}`,
      name: file.name || "file",
      size: file.size,
      type: file.type || "",
      kind: isImage ? "image" : "file",
      status: "uploading",
      stage: canCompressImage(file) ? "compress" : "upload",
      attachment: null,
      file,
      compressed: false,
      originalSize: file.size,
      previewUrl: isImage ? URL.createObjectURL(file) : "",
      error: "",
    };
    state.uploads.push(item);
    void uploadAttachment(item, file);
  }
  renderPendingFiles();
}

function restoreFailedAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0 || state.uploads.length > 0) return;
  state.uploads = attachments.map((attachment) => ({
    localId: `up-${Date.now()}-${(state.uploadCounter += 1)}`,
    name: attachment.name || "file",
    size: attachment.size || 0,
    type: attachment.mime || "",
    kind: attachment.kind || "file",
    status: "ready",
    attachment,
    file: null,
    previewUrl: "",
    error: "",
  }));
  renderPendingFiles();
}

async function runQueuedSend(item) {
  const { text, attachments, quote, questionId, quick } = item;
  const input = $("input");
  state.failedSend = null;
  updateRetryBar();
  const localId = `local-${Date.now()}`;
  state.messages = [
    ...state.messages,
    {
      id: localId,
      at: new Date().toISOString(),
      author: "user",
      text,
      local: true,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(quote ? { quote } : {}),
    },
  ];
  renderMessages({ forceBottom: true });
  $("typing").hidden = false;
  const typingStatus = $("typing-status");
  let progressStopped = false;
  const refreshProgress = async () => {
    try {
      const data = await api("/api/progress");
      if (progressStopped || !state.sending || !typingStatus) return;
      const progress = data?.progress;
      if (!progress || progress.phase === "done" || progress.phase === "error") {
        typingStatus.hidden = true;
        return;
      }
      const partial = typeof progress.partialText === "string" ? progress.partialText : "";
      typingStatus.textContent = partial || progress.activity || "正在思考…";
      typingStatus.hidden = false;
      if (partial) $("typing").hidden = true;
    } catch {
      // Progress is best-effort only.
    }
  };
  if (typingStatus) typingStatus.hidden = true;
  const progressTimer = setInterval(() => void refreshProgress(), 600);
  void refreshProgress();
  let delivered = false;
  try {
    const sent = await api("/api/messages", {
      method: "POST",
      body: {
        text,
        attachments: attachments.map((attachment) => ({ id: attachment.id })),
        ...(quote ? { quote } : {}),
        ...(questionId ? { questionId } : {}),
      },
    });
    if (sent?.queued) {
      if (Array.isArray(sent.queue)) {
        state.queue = sent.queue;
        state.queueVersion += 1;
        renderQueueBar();
        updateSendState();
      }
      delivered = true;
      state.failedSend = null;
      updateRetryBar();
      await loadHistory({ forceBottom: true, returnToLatest: true });
      return true;
    }
    if (sent?.question?.id) {
      state.messages = state.messages.map((message) =>
        message.id === sent.question.id ? { ...message, ...sent.question } : message,
      );
    }
    delivered = true;
    state.failedSend = null;
    updateRetryBar();
    await loadHistory({ forceBottom: true, returnToLatest: true });
    return true;
  } catch (error) {
    if (error.unauthorized) {
      showPair();
      return false;
    }
    if (!delivered) {
      state.failedSend = {
        text,
        attachments,
        quote,
        ...(questionId ? { questionId } : {}),
      };
      updateRetryBar();
      if (!quick && !input.value && text) {
        input.value = text;
        saveDraftNow();
      }
      if (!quick) {
        restoreFailedAttachments(attachments);
        if (quote && !state.quote) {
          state.quote = quote;
          renderQuoteBar();
        }
      }
      toast(error.message || "发送失败");
    } else {
      toast(error.message || "加载失败");
    }
    await loadHistory({ forceBottom: true, returnToLatest: true });
    return false;
  } finally {
    progressStopped = true;
    clearInterval(progressTimer);
    if (typingStatus) typingStatus.hidden = true;
    $("typing").hidden = true;
  }
}

async function enqueueChatOnServer(item) {
  const data = await api("/api/queue/add", {
    method: "POST",
    body: {
      text: item.text || "",
      attachments: (item.attachments || []).map((attachment) => ({ id: attachment.id })),
      ...(item.quote ? { quote: item.quote } : {}),
      ...(item.questionId ? { questionId: item.questionId } : {}),
    },
  });
  if (Array.isArray(data?.queue)) {
    state.queue = data.queue;
    state.queueVersion += 1;
    renderQueueBar();
    updateSendState();
  }
}

function restoreComposerInput(text) {
  const input = $("input");
  if (!input || input.value.trim() || !text) return;
  input.value = text;
  saveDraftNow();
  resizeInput();
}

async function submitItem(item, handlers = {}) {
  if (state.sending || state.queue.length > 0) {
    try {
      await enqueueChatOnServer(item);
      return true;
    } catch (error) {
      if (handlers.onQueueError) handlers.onQueueError(error);
      return false;
    }
  }
  state.sending = true;
  setStopVisible(true);
  updateSendState();
  try {
    return await runQueuedSend(item);
  } finally {
    state.sending = false;
    setStopVisible(false);
    $("typing").hidden = true;
    const typingStatus = $("typing-status");
    if (typingStatus) typingStatus.hidden = true;
    resizeInput();
    renderQueueBar();
    updateSendState();
  }
}

async function sendText(rawText, options = {}) {
  const quickQuestionId = typeof options.questionId === "string" ? options.questionId : "";
  const quick = Boolean(quickQuestionId);
  const text = rawText.trim();
  if (!quick) {
    if (state.uploads.some((item) => item.status === "uploading")) {
      toast("附件还在上传");
      return;
    }
    if (state.uploads.some((item) => item.status === "error")) {
      toast("有附件上传失败");
      return;
    }
  }
  const attachments = quick
    ? []
    : state.uploads.filter((item) => item.status === "ready" && item.attachment).map((item) => item.attachment);
  if (!text && attachments.length === 0) return;
  if (state.search.open) closeSearch();
  const quote = quick ? null : state.quote ? { ...state.quote } : null;
  const input = $("input");
  if (!quick) {
    input.value = "";
    clearDraft();
    clearUploads();
    if (state.quote) clearQuote();
    resizeInput();
  }
  const item = { text, attachments, quote, questionId: quickQuestionId, quick };
  await submitItem(item, {
    onQueueError: (error) => {
      if (error.unauthorized) {
        showPair();
        return;
      }
      if (!quick) {
        restoreComposerInput(text);
        restoreFailedAttachments(attachments);
        if (quote && !state.quote) {
          state.quote = quote;
          renderQuoteBar();
        }
      }
      toast(error.message || "排队失败");
    },
  });
}

function retryFailedSend() {
  const failed = state.failedSend;
  if (!failed) return;
  state.failedSend = null;
  updateRetryBar();
  const text = String(failed.text || "");
  const item = {
    text,
    attachments: Array.isArray(failed.attachments) ? failed.attachments : [],
    quote: failed.quote || null,
    questionId: failed.questionId || "",
    quick: Boolean(failed.questionId),
  };
  const input = $("input");
  if (!item.quick) {
    if (input.value.trim() === item.text.trim()) {
      input.value = "";
      clearDraft();
      resizeInput();
    }
    if (state.uploads.length > 0) clearUploads();
    if (state.quote && state.quote.text === item.quote?.text) clearQuote();
  }
  void submitItem(item, {
    onQueueError: (error) => {
      if (error.unauthorized) showPair();
      else toast(error.message || "排队失败");
    },
  });
}

async function boot() {
  await registerServiceWorker();
  try {
    const me = await api("/api/me");
    state.name = me.name || state.name;
    state.workAgentName = me.work_agent_name || state.workAgentName;
    setFullAuto(me.full_auto === true);
    state.device = me.device || null;
    showChat();
    restoreDraft();
    state.queue = [];
    renderQueueBar();
    resizeInput();
    setConn("连接中…");
    await loadHistory();
    connectEvents();
    updateBanner();
    if (isStandalone() && "Notification" in window && Notification.permission === "granted") {
      void syncPushSubscription(false).then(() => updateBanner());
    }
    state.booted = true;
    if (state.presenceTimer) clearInterval(state.presenceTimer);
    state.presenceTimer = setInterval(() => {
      if (presenceActive()) void syncPresence(true);
    }, 30000);
    if (state.chatPollTimer) clearInterval(state.chatPollTimer);
    state.chatPollTimer = setInterval(() => {
      if (!state.booted || state.view !== "chat" || document.visibilityState !== "visible" || state.sending) return;
      void loadHistory();
    }, 10000);
    void syncPresence(true);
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

function bindSwipeNavigation() {
  let start = null;
  const ignoredSelector =
    "a, button, input, textarea, select, .pending-files, .msg-image, .msg-file, .profile-reply-form, .profile-moments-more";
  document.addEventListener(
    "touchstart",
    (event) => {
      if (event.touches.length !== 1) {
        start = null;
        return;
      }
      const active = document.activeElement;
      if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) {
        start = null;
        return;
      }
      const target = event.target;
      if (target && typeof target.closest === "function" && target.closest(ignoredSelector)) {
        start = null;
        return;
      }
      const touch = event.touches[0];
      if (!touch) {
        start = null;
        return;
      }
      start = {
        x: touch.clientX,
        y: touch.clientY,
        view: state.view,
        searchOpen: state.search.open,
      };
    },
    { passive: true },
  );
  document.addEventListener(
    "touchend",
    (event) => {
      if (!start) return;
      const touch = event.changedTouches[0];
      const gesture = start;
      start = null;
      if (!touch || gesture.view !== state.view) return;
      if (Date.now() - lastLongPressAt < 350) return;
      const dx = touch.clientX - gesture.x;
      const dy = touch.clientY - gesture.y;
      if (Math.abs(dx) < 72 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      if (gesture.view === "chat" && dx > 0 && !gesture.searchOpen) showProfile();
      else if (gesture.view === "profile" && dx < 0) hideProfile();
    },
    { passive: true },
  );
  document.addEventListener("touchcancel", () => {
    start = null;
  });
}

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
  const stopButton = $("stop-btn");
  stopButton?.addEventListener("click", async () => {
    stopButton.disabled = true;
    try {
      const result = await api("/api/cancel", { method: "POST" });
      toast(result?.cancelled ? "正在停止…" : "当前没有正在进行的回复");
    } catch (error) {
      if (error.unauthorized) {
        showPair();
        return;
      }
      toast(error.message || "停止失败");
    } finally {
      stopButton.disabled = false;
    }
  });
  const input = $("input");
  const sendButton = $("send-btn");
  let lastTouchSendAt = 0;
  const sendFromButton = (event) => {
    event?.preventDefault?.();
    if (sendButton?.disabled) return;
    void sendText(input.value);
  };
  // iOS Safari blurs the textarea on the first tap of a submit button, closing the IME
  // and swallowing the tap. Keep focus while the finger is down and send on release.
  sendButton?.addEventListener(
    "touchstart",
    (event) => {
      event.preventDefault();
    },
    { passive: false },
  );
  sendButton?.addEventListener(
    "touchend",
    (event) => {
      event.preventDefault();
      lastTouchSendAt = Date.now();
      sendFromButton(event);
    },
    { passive: false },
  );
  sendButton?.addEventListener("click", (event) => {
    event.preventDefault();
    if (Date.now() - lastTouchSendAt < 700) return;
    sendFromButton(event);
  });
  input.addEventListener("input", () => {
    resizeInput();
    saveDraft();
  });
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
  $("search-btn")?.addEventListener("click", () => {
    if (state.search.open) closeSearch();
    else openSearch();
  });
  $("search-close")?.addEventListener("click", closeSearch);
  $("search-input")?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void runSearch(event.target.value);
      event.target.blur();
    } else if (event.key === "Escape") {
      closeSearch();
    }
  });
  $("search-input")?.addEventListener("input", (event) => {
    if (!event.target.value.trim() && state.search.query) {
      state.search.query = "";
      state.search.results = [];
      state.search.total = 0;
      state.search.loading = false;
      state.search.error = "";
      renderMessages();
    }
    renderSearchHistory();
  });
  $("attach-btn")?.addEventListener("click", () => $("file-input")?.click());
  $("file-input")?.addEventListener("change", (event) => {
    addFiles(event.target.files);
    event.target.value = "";
  });
  $("retry-send")?.addEventListener("click", () => {
    retryFailedSend();
  });
  $("retry-close")?.addEventListener("click", () => {
    state.failedSend = null;
    updateRetryBar();
  });
  $("pending-bar")?.addEventListener("click", async () => {
    if (state.search.open) closeSearch();
    await loadHistory();
    const questions = pendingQuestions();
    if (questions.length > 0) {
      const target = questions[questions.length - 1];
      requestAnimationFrame(() => {
        if (!scrollToMessage(target.id)) jumpToLatest(true);
      });
    } else if (state.tasks.length > 0) {
      openTaskDialog();
    }
  });
  $("task-dialog-close")?.addEventListener("click", () => {
    $("task-dialog").hidden = true;
  });
  $("task-dialog")?.addEventListener("click", (event) => {
    if (event.target === $("task-dialog")) $("task-dialog").hidden = true;
  });
  $("menu-copy")?.addEventListener("click", async () => {
    const text = state.menuText;
    hideMessageMenu();
    const ok = await copyText(text);
    toast(ok ? "已复制" : "复制失败");
  });
  $("menu-quote")?.addEventListener("click", () => {
    const message = state.menuMessage;
    hideMessageMenu();
    if (message) setQuote(message);
  });
  $("menu-feedback")?.addEventListener("click", () => {
    const message = state.menuMessage;
    hideMessageMenu();
    if (message) openFeedbackDialog(message);
  });
  $("feedback-dialog-close")?.addEventListener("click", closeFeedbackDialog);
  $("feedback-dialog")?.addEventListener("click", (event) => {
    if (event.target === $("feedback-dialog")) closeFeedbackDialog();
  });
  $("feedback-reason")?.addEventListener("input", updateFeedbackSubmit);
  document.querySelectorAll("#feedback-dialog .feedback-chips button").forEach((button) => {
    button.addEventListener("click", () => {
      const input = $("feedback-reason");
      if (!input) return;
      input.value = button.dataset.reason || "";
      updateFeedbackSubmit();
      input.focus();
    });
  });
  $("feedback-submit")?.addEventListener("click", async () => {
    const message = state.feedbackMessage;
    const input = $("feedback-reason");
    const button = $("feedback-submit");
    const reason = input ? input.value.trim() : "";
    if (!message) return;
    if (!reason) {
      toast("先写一下哪里不对");
      input?.focus();
      return;
    }
    if (button) button.disabled = true;
    try {
      const result = await api("/api/messages/feedback", { method: "POST", body: { id: message.id, text: reason } });
      toast(result?.ok ? "已记下" : "反馈写入失败");
      closeFeedbackDialog();
      if (result?.ok) void loadHistory({ forceRender: true });
    } catch (error) {
      if (error.unauthorized) {
        showPair();
        return;
      }
      if (button) button.disabled = false;
      toast(error.message || "反馈失败");
    }
  });
  $("menu-delete")?.addEventListener("click", () => {
    const message = state.menuMessage;
    if (!message) return;
    if (!state.menuDeleteArmed) {
      state.menuDeleteArmed = true;
      const label = $("menu-delete-label");
      if (label) label.textContent = "确认删除";
      return;
    }
    hideMessageMenu();
    void deleteMessageById(message.id);
  });
  $("menu-cancel")?.addEventListener("click", hideMessageMenu);
  $("quote-close")?.addEventListener("click", clearQuote);
  $("message-menu")?.addEventListener("pointerdown", (event) => {
    if (event.target === $("message-menu")) hideMessageMenu();
  });
  $("message-menu")?.addEventListener("click", (event) => {
    if (event.target === $("message-menu") && Date.now() - state.menuOpenedAt > 350) hideMessageMenu();
  });
  $("viewer-close")?.addEventListener("click", closeImageViewer);
  $("viewer-save")?.addEventListener("click", () => void saveViewerImage());
  $("image-viewer")?.addEventListener("click", (event) => {
    if (event.target === $("image-viewer") || event.target.closest?.(".image-viewer-body")) {
      closeImageViewer();
    }
  });
  $("jump-latest").addEventListener("click", () => void jumpToHistoryLatest(true));
  $("messages").addEventListener(
    "scroll",
    () => {
      if (isNearBottom()) {
        state.pendingNew = 0;
        state.followBottom = true;
      } else if (!state.jumpTimer) {
        state.followBottom = false;
      }
      updateJumpButton();
    },
    { passive: true },
  );
  // 输入框、banner、加载提示等改变消息区高度时，贴底状态下保持底部可见。
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(() => {
      if (state.followBottom) pinToBottom();
    }).observe($("messages"));
  }
  window.visualViewport?.addEventListener("resize", () => {
    if (state.followBottom) requestAnimationFrame(pinToBottom);
  });
  document.querySelector("#chat-view .topbar")?.addEventListener("click", (event) => {
    if (
      event.target.closest("#refresh-btn") ||
      event.target.closest("#search-btn") ||
      event.target.closest("#chat-avatar")
    ) {
      return;
    }
    void jumpToHistoryLatest(true);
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
  bindSwipeNavigation();
  document.addEventListener("pointerdown", () => {
    if (document.visibilityState === "visible") void acquireWakeLock();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") {
      saveDraftNow();
      void releaseWakeLock();
      void syncPresence();
      return;
    }
    void acquireWakeLock();
    void syncPresence();
    if (!state.booted) return;
    if (state.view === "profile") void loadProfile({ silent: true });
    else if (state.view === "chat") void loadHistory();
  });
  window.addEventListener("focus", () => {
    void acquireWakeLock();
    void syncPresence();
    if (!state.booted) return;
    if (state.view === "profile") void loadProfile({ silent: true });
    else if (state.view === "chat") void loadHistory();
  });
  window.addEventListener("pagehide", () => {
    saveDraftNow();
    if (state.presenceSent) sendPresenceBeacon(false);
    state.presenceSent = null;
    void releaseWakeLock();
  });
}

