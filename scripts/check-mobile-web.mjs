import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = process.env.TON_REPO || resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEB_DIR = resolve(ROOT, "packages/coding-agent/src/extensions/assistant/assets/web");
const CHROME = process.env.CHROME_BIN || "google-chrome";
if (spawnSync(CHROME, ["--version"], { stdio: "ignore" }).status !== 0) {
	console.log("mobile-web: skip (Chrome not available)");
	process.exit(0);
}
const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createMock() {
  const sseClients = new Set();
  let seq = 0;
  const state = {};
  const reset = (overrides = {}) => {
    Object.assign(state, {
      auth: true,
      pageSize: 100,
      messages: [
        { id: "m1", at: "2026-12-25T08:00:00.000Z", author: "user", text: "你好" },
        { id: "m2", at: "2026-12-25T08:00:05.000Z", author: "shui", text: "在呢，怎么了？" },
      ],
      tasks: [],
      queue: [],
      unreadCount: 0,
      readCalls: 0,
      presenceCalls: [],
      historyCalls: [],
      messagePosts: [],
      deleteCalls: [],
      verifyDecisions: [],
      assistantStops: [],
      fullAuto: false,
      feedbackCalls: [],
      feedbackRetryCalls: [],
      searchCalls: [],
      uploads: new Map(),
      delays: {},
      failNextMessage: false,
      failNextUpload: false,
      unauthorizedNextUpload: false,
      profile: {
        name: "Shui",
        role: "特助",
        intro: "我是 Shui，先查清再下结论。",
        image_url: "/api/profile/image",
        moments: [],
        moments_total: 0,
        moments_has_more: false,
      },
      markReplyUnread: false,
      likeCalls: [],
      replyCalls: [],
      profileCalls: [],
      momentsCalls: [],
      uploadData: new Map(),
      ...overrides,
    });
    if (Array.isArray(state.profile?.moments)) {
      state.profile.moments_total = state.profile.moments_total ?? state.profile.moments.length;
    }
  };
  reset();
  const broadcastUpdate = () => {
    for (const client of sseClients) {
      try {
        client.write(`event: update\ndata: {"at":"${new Date().toISOString()}"}\n\n`);
      } catch {
        sseClients.delete(client);
      }
    }
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { "Cache-Control": "no-store", ...headers });
      res.end(body);
    };
    const json = (status, data) => send(status, JSON.stringify(data), { "Content-Type": "application/json" });
    const delay = async (key) => {
      if (state.delays[key]) await sleep(state.delays[key]);
    };
    const readBody = async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      return Buffer.concat(chunks);
    };
    try {
      if (req.method === "GET" && url.pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write("event: ready\ndata: {}\n\n");
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/me") {
        if (!state.auth) return json(401, { ok: false, error: "unauthorized" });
        return json(200, { ok: true, name: "Shui", full_auto: state.fullAuto === true, device: { id: "d-test", name: "iPhone" } });
      }
      if (req.method === "POST" && url.pathname === "/api/pair") {
        const body = JSON.parse((await readBody()).toString() || "{}");
        if (body.code !== "TEST-CODE") return json(400, { ok: false, error: "配对码不正确" });
        state.auth = true;
        return json(200, { ok: true, device: { id: "d-test", name: body.name || "iPhone" } });
      }
      if (req.method === "GET" && url.pathname === "/api/history") {
        state.historyCalls.push(url.search);
        await delay("history");
        const before = url.searchParams.get("before");
        const around = url.searchParams.get("around");
        const all = state.messages;
        let end = all.length;
        let start = Math.max(0, end - state.pageSize);
        if (around) {
          const index = all.findIndex((message) => message.id === around);
          if (index >= 0) {
            start = Math.max(0, index - Math.floor(state.pageSize / 2));
            end = Math.min(all.length, start + state.pageSize);
            start = Math.max(0, end - state.pageSize);
          }
        } else if (before) {
          const index = all.findIndex((message) => message.id === before);
          end = index >= 0 ? index : 0;
          start = Math.max(0, end - state.pageSize);
        }
        const messages = all.slice(start, end);
        return json(200, {
          ok: true,
          name: "Shui",
          full_auto: state.fullAuto === true,
          working: true,
          device: { id: "d-test", name: "iPhone" },
          messages,
          tasks: state.tasks,
          queue: state.queue,
          pending: state.tasks.length > 0,
          unread_count: state.unreadCount,
          total: all.length,
          has_more: start > 0,
        });
      }
      if (req.method === "POST" && url.pathname === "/api/read") {
        state.readCalls += 1;
        state.unreadCount = 0;
        return json(200, { ok: true, count: 0, read_id: "" });
      }
      if (req.method === "POST" && url.pathname === "/api/presence") {
        const body = JSON.parse((await readBody()).toString() || "{}");
        state.presenceCalls.push(body);
        return json(200, { ok: true });
      }
      if (req.method === "GET" && url.pathname === "/api/search") {
        const query = (url.searchParams.get("query") || "").toLowerCase();
        state.searchCalls.push(query);
        const messages = state.messages.filter((message) =>
          (message.text || "").toLowerCase().includes(query),
        );
        return json(200, { ok: true, query, messages, total: messages.length });
      }
      if (req.method === "POST" && url.pathname === "/api/tasks/cancel") {
        const body = JSON.parse((await readBody()).toString() || "{}");
        const before = state.tasks.length;
        state.tasks = state.tasks.filter((task) => task.id !== body.id);
        return json(200, { ok: true, cancelled: state.tasks.length !== before });
      }
      if (req.method === "POST" && url.pathname === "/api/assistant/stop") {
        const body = JSON.parse((await readBody()).toString() || "{}");
        state.assistantStops.push(body.id);
        const before = state.tasks.length;
        state.tasks = state.tasks.filter((task) => task.id !== body.id);
        return json(200, { ok: true, stopped: before !== state.tasks.length, message: "已停止这次运行" });
      }
      if (req.method === "POST" && url.pathname === "/api/verify-decision") {
        const body = JSON.parse((await readBody()).toString() || "{}");
        state.verifyDecisions.push(`${body.itemId}:${body.decision}`);
        for (const message of state.messages) {
          if (message.kind !== "question" || message.ref_item_id !== body.itemId || message.answered_at || message.resolved_at) continue;
          message.resolved_at = new Date().toISOString();
          message.resolution = body.decision === "close" ? "closed" : "handled";
        }
        return json(200, { ok: true, message: "已处理" });
      }
      if (req.method === "POST" && url.pathname.startsWith("/api/queue/")) {
        const action = url.pathname.slice("/api/queue/".length);
        const body = JSON.parse((await readBody()).toString() || "{}");
        if (action === "add") {
          const item = {
            id: `cq-${++seq}`,
            at: new Date().toISOString(),
            text: String(body.text || ""),
            attachments: (Array.isArray(body.attachments) ? body.attachments : [])
              .map((entry) => state.uploads.get(entry?.id))
              .filter(Boolean),
            ...(body.quote ? { quote: body.quote } : {}),
            ...(body.questionId ? { questionId: body.questionId } : {}),
          };
          state.queue.push(item);
          return json(200, { ok: true, item, queue: state.queue });
        }
        if (action === "edit") {
          const item = state.queue.find((entry) => entry.id === body.id);
          if (!item) return json(404, { ok: false, error: "队列中没有这条消息" });
          item.text = String(body.text || "");
          return json(200, { ok: true, queue: state.queue });
        }
        if (action === "remove") {
          const before = state.queue.length;
          state.queue = state.queue.filter((entry) => entry.id !== body.id);
          return json(200, { ok: true, removed: state.queue.length !== before, queue: state.queue });
        }
        if (action === "clear") {
          state.queue = [];
          return json(200, { ok: true, cleared: 0, queue: state.queue });
        }
        if (action === "kick") return json(200, { ok: true });
      }
      if (req.method === "POST" && url.pathname === "/api/messages/feedback") {
        const body = JSON.parse((await readBody()).toString() || "{}");
        state.feedbackCalls.push(body);
        const target = state.messages.find((message) => message.id === body.id);
        if (target) target.feedback = { status: "done", summary: "调整了自我" };
        return json(200, { ok: true, entry: { id: `fb-${state.feedbackCalls.length}`, feedback: body.text || "" } });
      }
      if (req.method === "POST" && url.pathname === "/api/messages/feedback/retry") {
        const body = JSON.parse((await readBody()).toString() || "{}");
        state.feedbackRetryCalls.push(body.id);
        const target = state.messages.find((message) => message.id === body.id);
        if (!target?.feedback || target.feedback.status !== "failed") {
          return json(400, { ok: false, error: "反馈不需要重试" });
        }
        target.feedback = { status: "pending", attempts: 1 };
        return json(200, { ok: true, entry: { id: "fb-retry", feedback: "" } });
      }
      if (req.method === "POST" && url.pathname === "/api/messages/delete") {
        const body = JSON.parse((await readBody()).toString() || "{}");
        state.deleteCalls.push(body.id);
        const before = state.messages.length;
        state.messages = state.messages.filter((message) => message.id !== body.id);
        return json(200, { ok: true, deleted: state.messages.length < before });
      }
      if (req.method === "POST" && url.pathname === "/api/messages") {
        let body;
        try {
          body = JSON.parse((await readBody()).toString() || "{}");
        } catch {
          return json(400, { ok: false, error: "请求格式不正确" });
        }
        state.messagePosts.push(body);
        if (state.failNextMessage) {
          state.failNextMessage = false;
          return json(500, { ok: false, error: "模拟发送失败" });
        }
        await delay("message");
        const now = new Date().toISOString();
        const text = String(body.text || "");
        if (body.questionId) {
          const question = state.messages.find((message) => message.id === body.questionId);
          if (!question || question.kind !== "question" || question.answered_at || question.resolved_at) {
            return json(400, { ok: false, error: "这条问题已经处理过了" });
          }
          question.answered_at = now;
          question.resolved_at = now;
          question.resolution = "approved";
          const user = { id: `u-${++seq}`, at: now, author: "user", text };
          const ack = {
            id: `a-${++seq}`,
            at: now,
            author: "shui",
            text: "已同意，开始执行。",
            kind: "question_ack",
            ref_item_id: question.ref_item_id,
          };
          state.messages.push(user, ack);
          broadcastUpdate();
          return json(200, {
            ok: true,
            routed: "approval",
            verdict: "approve",
            item_id: question.ref_item_id,
            question,
            user,
            ack,
          });
        }
        const attachments = (Array.isArray(body.attachments) ? body.attachments : [])
          .map((entry) => state.uploads.get(entry?.id))
          .filter(Boolean);
        const user = {
          id: `u-${++seq}`,
          at: now,
          author: "user",
          text,
          ...(attachments.length ? { attachments } : {}),
          ...(body.quote ? { quote: body.quote } : {}),
        };
        const reply = { id: `r-${++seq}`, at: now, author: "shui", text: `收到：${text}` };
        state.messages.push(user, reply);
        if (state.markReplyUnread) state.unreadCount += 1;
        broadcastUpdate();
        return json(200, { ok: true, user, reply });
      }
      if (req.method === "POST" && url.pathname === "/api/uploads") {
        const raw = await readBody();
        if (state.unauthorizedNextUpload) {
          state.unauthorizedNextUpload = false;
          return json(401, { ok: false, error: "unauthorized" });
        }
        if (state.failNextUpload) {
          state.failNextUpload = false;
          return json(500, { ok: false, error: "模拟上传失败" });
        }
        await delay("upload");
        const name = url.searchParams.get("name") || "file";
        const type = url.searchParams.get("type") || "application/octet-stream";
        const id = `att-${String(++seq).padStart(16, "0")}`;
        const kind = type.startsWith("image/") ? "image" : "file";
        const attachment = { id, name, mime: type, size: raw.length, kind };
        state.uploads.set(id, attachment);
        state.uploadData ??= new Map();
        state.uploadData.set(id, { ...attachment, data: raw });
        return json(200, { ok: true, attachment });
      }
      if (req.method === "GET" && url.pathname.startsWith("/api/attachments/")) {
        const id = decodeURIComponent(url.pathname.slice("/api/attachments/".length));
        const stored = state.uploadData?.get(id) || state.uploads.get(id);
        if (!stored) return send(404, "not found");
        const data = stored.data || PNG_1X1;
        return send(200, data, {
          "Content-Type": stored.mime || "application/octet-stream",
          "Content-Disposition": `${stored.kind === "image" ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(stored.name || "file")}`,
        });
      }
      if (req.method === "GET" && url.pathname === "/api/profile") {
        state.profileCalls.push(url.search);
        await delay("profile");
        const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") || 5)));
        const moments = state.profile.moments.slice(0, limit);
        return json(200, {
          ...state.profile,
          moments,
          moments_total: state.profile.moments.length,
          moments_has_more: state.profile.moments.length > limit,
        });
      }
      if (req.method === "GET" && url.pathname === "/api/profile/moments") {
        state.momentsCalls.push(url.search);
        await delay("moments");
        const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
        const limit = Math.max(1, Number(url.searchParams.get("limit") || 5));
        const items = state.profile.moments.slice(offset, offset + limit);
        return json(200, {
          ok: true,
          items,
          total: state.profile.moments.length,
          has_more: offset + items.length < state.profile.moments.length,
        });
      }
      if (req.method === "POST" && url.pathname === "/api/profile/moment/like") {
        const body = JSON.parse((await readBody()).toString() || "{}");
        state.likeCalls.push(body.id);
        const moment = state.profile.moments.find((entry) => entry.id === body.id);
        if (moment) moment.likes = (moment.likes || 0) + 1;
        return json(200, { ok: true, likes: moment?.likes || 1 });
      }
      if (req.method === "POST" && url.pathname === "/api/profile/moment/reply") {
        const body = JSON.parse((await readBody()).toString() || "{}");
        state.replyCalls.push(body);
        const reply = { id: `rep-${++seq}`, author: "user", text: body.text, at: new Date().toISOString() };
        const moment = state.profile.moments.find((entry) => entry.id === body.id);
        if (moment) {
          moment.replies = [...(moment.replies || []), reply];
          moment.pending = true;
        }
        return json(200, { ok: true, reply });
      }
      if (req.method === "GET" && url.pathname === "/api/profile/image") {
        return send(200, PNG_1X1, { "Content-Type": "image/png" });
      }
      if (req.method === "GET" && url.pathname === "/api/push/key") {
        return json(200, { ok: true, publicKey: Buffer.alloc(65, 1).toString("base64url") });
      }
      if (req.method === "POST" && url.pathname === "/api/push/subscribe") {
        return json(200, { ok: true });
      }
      if (url.pathname.startsWith("/api/")) return json(404, { ok: false, error: "not found" });
      let file = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
      const path = resolve(WEB_DIR, file);
      if (!path.startsWith(`${WEB_DIR}/`) || !existsSync(path)) return send(404, "not found");
      return send(200, readFileSync(path), { "Content-Type": mime[extname(path)] || "application/octet-stream" });
    } catch (error) {
      return json(500, { ok: false, error: String(error?.message || error) });
    }
  });
  return { server, state, reset, broadcastUpdate };
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

async function waitForDevTools(profileDir, state, timeout = 30000) {
  const portFile = join(profileDir, "DevToolsActivePort");
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (state.exit) {
      throw new Error(`Chrome exited before DevTools was ready (${state.exit}): ${state.stderr.trim() || "no stderr"}`);
    }
    try {
      const port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
      if (port > 0) {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (res.ok) return port;
      }
    } catch {}
    await sleep(100);
  }
  throw new Error(`Chrome DevTools did not start within ${timeout}ms: ${state.stderr.trim() || "no stderr"}`);
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.logs = [];
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method === "Runtime.exceptionThrown") {
        this.exceptions.push(
          msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || "exception",
        );
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        this.logs.push(msg.params.args?.map((arg) => arg.value ?? arg.description).join(" "));
      } else if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") {
        this.logs.push(msg.params.entry.text);
      }
    };
  }
  static async connect(port) {
    const target = await (
      await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })
    ).json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    const cdp = new Cdp(ws);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Log.enable");
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    return cdp;
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result?.value;
  }
  async waitFor(expression, label = expression, timeout = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      try {
        if (await this.eval(`Boolean(${expression})`)) return true;
      } catch {}
      await sleep(50);
    }
    throw new Error(`waitFor timeout: ${label}`);
  }
  async navigate(url) {
    const token = new URL(url).search;
    await this.send("Page.navigate", { url });
    await this.waitFor(
      `location.search === ${JSON.stringify(token)} && document.readyState === 'complete'`,
      "page load",
    );
  }
  async center(selector) {
    return this.eval(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
  }
  async touchStart(x, y) {
    await this.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y, id: 1, radiusX: 2, radiusY: 2, force: 1 }],
    });
  }
  async touchMove(x, y) {
    await this.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y, id: 1, radiusX: 2, radiusY: 2, force: 1 }],
    });
  }
  async touchEnd() {
    await this.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  async tap(selector) {
    const point = await this.center(selector);
    if (!point) throw new Error(`tap target missing: ${selector}`);
    await this.touchStart(point.x, point.y);
    await this.touchEnd();
  }
  async swipe(fromX, toX, y = 400) {
    await this.touchStart(fromX, y);
    for (let i = 1; i <= 5; i++) {
      await this.touchMove(fromX + ((toX - fromX) * i) / 5, y);
      await sleep(16);
    }
    await this.touchEnd();
  }
  async setInput(selector, value) {
    await this.eval(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      node.focus();
      node.value = ${JSON.stringify(value)};
      node.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  }
  async click(selector) {
    const ok = await this.eval(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)});
      if (!node) return false;
      node.click();
      return true;
    })()`);
    if (!ok) throw new Error(`click target missing: ${selector}`);
  }
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`FAIL ${name}: ${error?.message || error}`);
  }
}
function check(condition, message) {
  if (!condition) throw new Error(message);
}
function eq(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}: expected ${e}, got ${a}`);
}

const mock = createMock();
const port = await listen(mock.server);
const baseUrl = `http://127.0.0.1:${port}`;
const profileDir = mkdtempSync(join(tmpdir(), "ton-mobile-e2e-"));
const chromeState = { exit: null, stderr: "" };
const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--autoplay-policy=no-user-gesture-required",
    "--disable-features=OverscrollHistoryNavigation",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "pipe"] },
);
chrome.stderr.on("data", (chunk) => {
  if (chromeState.stderr.length < 4000) chromeState.stderr += chunk;
});
chrome.on("exit", (code, signal) => {
  chromeState.exit = `code=${code} signal=${signal}`;
});

let cdp;
const bootScenario = async (overrides = {}) => {
  mock.reset(overrides);
  await cdp.eval("localStorage.clear()");
  await cdp.navigate(`${baseUrl}/?t=${Date.now()}`);
  await cdp.waitFor("!document.getElementById('chat-view').hidden", "chat view visible");
  await cdp.waitFor("document.getElementById('conn-state').textContent === '在线'", "SSE ready", 5000);
  await sleep(120);
};
const makeMoments = (count) =>
  Array.from({ length: count }, (_, index) => ({
    id: `mom-${index + 1}`,
    at: new Date(Date.parse("2026-12-25T12:00:00Z") - index * 3600_000).toISOString(),
    mood: `心情${index + 1}`,
    narrative: `自述内容 ${index + 1}`,
    image_url: index % 2 === 0 ? "/api/profile/image" : "",
    likes: index,
    replies: [],
  }));

try {
  const debugPort = await waitForDevTools(profileDir, chromeState);
  cdp = await Cdp.connect(debugPort);

  await test("配对页、启动、历史渲染、待处理条和跳转", async () => {
    mock.reset({ auth: false });
    await cdp.navigate(`${baseUrl}/?t=${Date.now()}`);
    await cdp.waitFor("!document.getElementById('pair-view').hidden", "pair view");
    await cdp.setInput("#pair-code", "BAD-CODE");
    await cdp.click("#pair-submit");
    await cdp.waitFor("!document.getElementById('pair-error').hidden", "pair error shown");
    await cdp.setInput("#pair-code", "TEST-CODE");
    await cdp.click("#pair-submit");
    await cdp.waitFor("!document.getElementById('chat-view').hidden", "chat after pair");
    await cdp.waitFor("document.getElementById('conn-state').textContent === '在线'", "connection status");
    await cdp.waitFor("Boolean(document.querySelector('.msg-row'))", "history rendered");
    await sleep(150);
    eq(await cdp.eval("document.getElementById('conn-state').textContent"), "在线", "connection status");
  });

  await test("全自主标记同步到手机端", async () => {
    await bootScenario({ fullAuto: true });
    await cdp.waitFor("!document.getElementById('full-auto-badge').hidden", "full auto badge visible");
    eq(await cdp.eval("document.getElementById('full-auto-badge').textContent"), "全自主", "full auto badge text");
    await bootScenario({ fullAuto: false });
    await cdp.waitFor("document.getElementById('full-auto-badge').hidden", "full auto badge hidden");
  });

  await test("待处理条显示、点击刷新并定位问题消息", async () => {
    await bootScenario({
      messages: [
        { id: "q1", at: "2026-12-25T09:00:00.000Z", author: "shui", text: "要执行吗？", kind: "question", approval: true, ref_item_id: "itm1" },
      ],
      tasks: [{ id: "ct1", kind: "task", status: "queued", user_text: "后台任务" }],
    });
    await cdp.waitFor("!document.getElementById('pending-bar').hidden", "pending bar visible");
    eq(await cdp.eval("document.getElementById('pending-bar').textContent"), "待处理 2", "pending count");
    await cdp.click("#pending-bar");
    await cdp.waitFor("document.querySelector('.row-focus') !== null", "question focused", 3000);
    eq(await cdp.eval("document.querySelector('.row-focus')?.dataset.id"), "q1", "focused message");
  });

  await test("任务条打开任务列表并可停止", async () => {
    await bootScenario({
      tasks: [
        {
          id: "ct1",
          kind: "task",
          status: "running",
          executor: "work",
          agent: "Claude Code",
          started_at: "2026-12-25T09:00:00.000Z",
          log_path: "/tmp/ct1.log",
          user_text: "后台任务详情",
        },
      ],
    });
    await cdp.waitFor("!document.getElementById('pending-bar').hidden", "task pending bar visible");
    await cdp.click("#pending-bar");
    await cdp.waitFor("!document.getElementById('task-dialog').hidden", "task dialog visible");
    check(
      (await cdp.eval("document.getElementById('task-dialog').textContent")).includes("后台任务详情"),
      "task title shown",
    );
    check(
      (await cdp.eval("document.getElementById('task-dialog').textContent")).includes("Claude Code"),
      "task agent shown",
    );
    await cdp.click(".task-dialog-stop");
    await cdp.waitFor("document.getElementById('task-dialog').hidden", "task dialog closes after cancel");
    eq(mock.state.tasks.length, 0, "task cancelled");
  });

  await test("验收三选一与停止助理任务", async () => {
    await bootScenario({
      messages: [
        {
          id: "v1",
          at: "2026-12-25T08:10:00.000Z",
          author: "shui",
          text: "验收未通过：缺少 P0-5\n\n已完成的部分继续保留。你想怎么继续？",
          kind: "question",
          verification: true,
          ref_item_id: "itm-v1",
          ref_title: "节前巡检",
        },
      ],
      tasks: [
        {
          id: "itm-w1",
          kind: "work",
          status: "running",
          executor: "work",
          source: "assistant",
          agent: "工作 Agent",
          started_at: "2026-12-25T09:00:00.000Z",
          user_text: "正在执行的助理任务",
        },
      ],
    });
    await cdp.setInput("#input", "保留草稿");
    await sleep(150);
    const buttons = await cdp.eval(
      "([...document.querySelectorAll(\".msg-row[data-id='v1'] .msg-quick button\")].map((node) => node.textContent))",
    );
    eq(buttons, ["继续补缺项", "接受已完成部分", "关闭"], "verification choices");
    await cdp.click(".msg-row[data-id='v1'] .msg-quick .approve");
    await cdp.waitFor("document.querySelector(\".msg-row[data-id='v1'] .msg-quick\") === null", "verification buttons gone", 4000);
    eq(mock.state.verifyDecisions, ["itm-v1:continue"], "verification decision posted");
    eq(await cdp.eval("document.getElementById('input').value"), "保留草稿", "draft kept after decision");
    await cdp.waitFor("!document.getElementById('pending-bar').hidden", "assistant task pending");
    await cdp.click("#pending-bar");
    await cdp.waitFor("!document.getElementById('task-dialog').hidden", "task dialog open");
    check(
      (await cdp.eval("document.getElementById('task-dialog').textContent")).includes("正在执行的助理任务"),
      "assistant task shown",
    );
    await cdp.click(".task-dialog-stop");
    await cdp.waitFor("document.getElementById('task-dialog').hidden", "task dialog closes after stop");
    eq(mock.state.assistantStops, ["itm-w1"], "assistant stop called");
  });

  await test("发送消息、草稿保存与恢复、引用回复、长按删除", async () => {
    await bootScenario({
      messages: [
        { id: "m1", at: "2026-12-25T08:00:00.000Z", author: "user", text: "第一条" },
        { id: "m2", at: "2026-12-25T08:00:05.000Z", author: "shui", text: "第二条" },
      ],
    });
    await cdp.setInput("#input", "你好世界");
    await sleep(180);
    eq(await cdp.eval("localStorage.getItem('ton-web-chat-draft')"), "你好世界", "draft saved");
    await cdp.click("#send-btn");
    await cdp.waitFor("document.querySelectorAll('.msg-row').length >= 4", "reply rendered");
    eq(mock.state.messagePosts[0].text, "你好世界", "posted text");
    eq(await cdp.eval("document.getElementById('input').value"), "", "input cleared");
    eq(await cdp.eval("localStorage.getItem('ton-web-chat-draft')"), null, "draft cleared");

    await cdp.setInput("#input", "恢复草稿");
    await sleep(200);
    await cdp.send("Page.reload", { ignoreCache: true });
    await cdp.waitFor("!document.getElementById('chat-view').hidden", "chat after reload");
    await cdp.waitFor("document.getElementById('input').value === '恢复草稿'", "draft restored");
    eq(await cdp.eval("document.getElementById('input').value"), "恢复草稿", "restored value");
    await cdp.setInput("#input", "");
    await sleep(160);

    const rowPoint = await cdp.center(".msg-row[data-id='m1']");
    await cdp.touchStart(rowPoint.x, rowPoint.y);
    await sleep(620);
    await cdp.touchEnd();
    await cdp.waitFor("!document.getElementById('message-menu').hidden", "message menu");
    await cdp.click("#menu-quote");
    await cdp.waitFor("!document.getElementById('quote-bar').hidden", "quote bar");
    check((await cdp.eval("document.getElementById('quote-preview').textContent")).includes("第一条"), "quote preview");
    await cdp.setInput("#input", "引用回复");
    await cdp.click("#send-btn");
    await cdp.waitFor("document.getElementById('quote-bar').hidden", "quote cleared after send");
    eq(mock.state.messagePosts.at(-1).quote?.text, "第一条", "quote sent");
    await cdp.waitFor("document.querySelectorAll('.msg-row').length >= 6", "quote reply rendered");

    const row2 = await cdp.center(".msg-row[data-id='m2']");
    await cdp.touchStart(row2.x, row2.y);
    await sleep(620);
    await cdp.touchEnd();
    await cdp.waitFor("!document.getElementById('message-menu').hidden", "menu for delete");
    await cdp.click("#menu-delete");
    eq(await cdp.eval("document.getElementById('menu-delete-label').textContent"), "确认删除", "delete armed");
    await cdp.click("#menu-delete");
    await cdp.waitFor("!document.querySelector(\".msg-row[data-id='m2']\")", "deleted row gone");
    check(mock.state.deleteCalls.includes("m2"), "delete API called");
  });

  await test("首页反馈先选择原因再提交", async () => {
    await bootScenario({
      messages: [
        { id: "fb1", at: "2026-12-25T08:00:00.000Z", author: "user", text: "问个问题" },
        { id: "fb2", at: "2026-12-25T08:00:05.000Z", author: "shui", text: "答错内容" },
      ],
    });
    const row = await cdp.center(".msg-row[data-id='fb2']");
    await cdp.touchStart(row.x, row.y);
    await sleep(620);
    await cdp.touchEnd();
    await cdp.waitFor("!document.getElementById('message-menu').hidden", "feedback menu");
    await cdp.click("#menu-feedback");
    await cdp.waitFor("!document.getElementById('feedback-dialog').hidden", "feedback dialog visible");
    await cdp.eval(`document.querySelector('#feedback-dialog .feedback-chips button[data-reason="事实不对"]').click()`);
    await cdp.waitFor("!document.getElementById('feedback-submit').disabled", "feedback submit enabled");
    await cdp.click("#feedback-submit");
    await cdp.waitFor("document.getElementById('feedback-dialog').hidden", "feedback dialog closes");
    eq(mock.state.feedbackCalls.at(-1)?.id, "fb2", "feedback targets the reply");
    eq(mock.state.feedbackCalls.at(-1)?.text, "事实不对", "feedback includes concrete reason");
    await cdp.waitFor(
      "document.querySelector(\".msg-row[data-id='fb2']\")?.textContent?.includes('调整了自我')",
      "feedback status shown",
    );
  });

  await test("反馈失败可点击重试", async () => {
    await bootScenario({
      messages: [
        { id: "u1", at: "2026-12-25T08:00:00.000Z", author: "user", text: "问个问题" },
        {
          id: "f1",
          at: "2026-12-25T08:00:05.000Z",
          author: "shui",
          text: "答错内容",
          feedback: { status: "failed", error: "模型超时" },
        },
      ],
    });
    await cdp.waitFor(
      "document.querySelector(\".msg-row[data-id='f1'] .msg-feedback-retry\") !== null",
      "failed feedback tag visible",
    );
    check(
      (await cdp.eval("document.querySelector(\".msg-row[data-id='f1'] .msg-feedback-retry\").textContent")).includes(
        "反馈未处理",
      ),
      "failed feedback label",
    );
    await cdp.click(".msg-row[data-id='f1'] .msg-feedback-retry");
    await cdp.waitFor(
      "document.querySelector(\".msg-row[data-id='f1']\")?.textContent?.includes('反馈处理中')",
      "feedback pending after retry",
    );
    eq(mock.state.feedbackRetryCalls.at(-1), "f1", "feedback retry called");
  });

  await test("触摸发送按钮保持输入框焦点并一次发送", async () => {
    await bootScenario();
    await cdp.eval(`(() => {
      window.__blurs = 0;
      const input = document.getElementById('input');
      input.addEventListener('blur', () => { window.__blurs += 1; });
      input.value = '触摸发送';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    })()`);
    const point = await cdp.center("#send-btn");
    await cdp.touchStart(point.x, point.y);
    await cdp.touchEnd();
    await cdp.waitFor("document.querySelectorAll('.msg-row').length >= 4", "touch send rendered");
    eq(mock.state.messagePosts.length, 1, "single send from touch");
    eq(mock.state.messagePosts[0].text, "触摸发送", "touch sent text");
    eq(await cdp.eval("window.__blurs"), 0, "input not blurred");
    eq(await cdp.eval("document.activeElement.id"), "input", "input keeps focus");
  });

  await test("发送失败、重试、去重本地气泡、发送中保留新草稿", async () => {
    await bootScenario({ failNextMessage: true });
    await cdp.setInput("#input", "失败消息");
    await cdp.click("#send-btn");
    await cdp.waitFor("!document.getElementById('retry-bar').hidden", "retry bar");
    await cdp.waitFor("document.querySelectorAll('.msg-row.local').length === 0", "local bubble cleared");
    eq(await cdp.eval("document.getElementById('input').value"), "失败消息", "input restored");
    eq(await cdp.eval("localStorage.getItem('ton-web-chat-draft')"), "失败消息", "draft restored");
    await cdp.click("#retry-send");
    await cdp.waitFor("document.getElementById('retry-bar').hidden", "retry success");
    eq(mock.state.messagePosts.length, 2, "retry posted");
    eq(await cdp.eval("document.getElementById('input').value"), "", "input cleared after retry");

    await bootScenario({ delays: { message: 400 } });
    await cdp.setInput("#input", "第一条");
    await cdp.click("#send-btn");
    await sleep(60);
    await cdp.setInput("#input", "第二条草稿");
    await sleep(200);
    await cdp.waitFor("document.querySelectorAll('.msg-row').length >= 4", "first sent rendered", 3000);
    eq(await cdp.eval("document.getElementById('input').value"), "第二条草稿", "new draft kept");
    eq(await cdp.eval("localStorage.getItem('ton-web-chat-draft')"), "第二条草稿", "new draft stored");
  });

  await test("处理中继续发送会写入服务端队列并支持编辑移除", async () => {
    await bootScenario({ delays: { message: 300 } });
    await cdp.setInput("#input", "队列第一条");
    await cdp.click("#send-btn");
    await sleep(60);
    await cdp.setInput("#input", "队列第二条");
    await cdp.click("#send-btn");
    await cdp.waitFor("!document.getElementById('queue-bar').hidden", "queue bar visible");
    check(
      (await cdp.eval("document.getElementById('queue-bar').textContent")).includes("队列第二条"),
      "queued message shown",
    );
    eq(await cdp.eval("document.getElementById('input').value"), "", "queued input cleared");
    eq(mock.state.messagePosts.length, 1, "second message waits for the first turn");
    eq(mock.state.queue.length, 1, "message stored in server queue");
    eq(mock.state.queue[0].text, "队列第二条", "server queue text");
    await cdp.waitFor(
      "document.querySelectorAll('.msg-row.local').length === 0 && document.querySelectorAll('.msg-row').length >= 4",
      "first message done",
      4000,
    );
    await cdp.eval(`(() => {
      const edit = document.querySelector("#queue-bar .queue-op");
      if (!edit) throw new Error("queue edit button missing");
      edit.click();
    })()`);
    await cdp.waitFor("document.querySelector('.queue-edit-input') !== null", "queue edit input");
    await cdp.eval(`(() => {
      const input = document.querySelector('.queue-edit-input');
      const save = document.querySelector('#queue-bar .queue-item .queue-retry');
      if (!input || !save) throw new Error("queue edit controls missing");
      input.value = '队列改过';
      save.click();
    })()`);
    await cdp.waitFor(
      "!document.querySelector('.queue-edit-input') && document.querySelector('#queue-bar .queue-text')?.textContent === '队列改过'",
      "queue edit applied",
    );
    eq(mock.state.queue[0].text, "队列改过", "server queue edited");
    await cdp.eval(`(() => {
      const remove = document.querySelector("#queue-bar .queue-remove");
      if (!remove) throw new Error("queue remove button missing");
      remove.click();
    })()`);
    await cdp.waitFor("document.getElementById('queue-bar').hidden", "queue cleared by remove");
    eq(mock.state.queue.length, 0, "server queue empty after remove");
  });

  await test("审批快捷按钮绑定具体问题且不吞草稿/引用", async () => {
    await bootScenario({
      messages: [
        { id: "q1", at: "2026-12-25T08:10:00.000Z", author: "shui", text: "要执行 A 吗？", kind: "question", approval: true, ref_item_id: "itm-a" },
        { id: "q2", at: "2026-12-25T08:11:00.000Z", author: "shui", text: "要执行 B 吗？", kind: "question", approval: true, ref_item_id: "itm-b" },
      ],
    });
    await cdp.setInput("#input", "保留我的草稿");
    await sleep(160);
    const q1Approve = ".msg-row[data-id='q1'] .msg-quick .approve";
    const point = await cdp.center(q1Approve);
    await cdp.click(q1Approve);
    await cdp.waitFor(`!document.querySelector("${q1Approve}")`, "approval buttons removed after refresh", 4000);
    eq(mock.state.messagePosts[0].questionId, "q1", "question id sent");
    check(!mock.state.messagePosts[0].quote && !mock.state.messagePosts[0].attachments?.length, "no quote/attachments on quick approval");
    eq(await cdp.eval("document.getElementById('input').value"), "保留我的草稿", "draft input preserved");
    eq(await cdp.eval("localStorage.getItem('ton-web-chat-draft')"), "保留我的草稿", "draft storage preserved");
    check(Boolean(point), "quick button visible");
    check(await cdp.eval("document.querySelector(\".msg-row[data-id='q2'] .msg-quick\") !== null"), "other question buttons remain");
  });

  await test("图片/文件上传、未发送前重试、图片查看器与发送", async () => {
    await bootScenario({ failNextUpload: true });
    await cdp.eval(`(() => {
      const input = document.getElementById('file-input');
      const bytes = Uint8Array.from(atob(${JSON.stringify(PNG_1X1.toString("base64"))}), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], "截图.png", { type: "image/png" }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitFor("document.querySelector('.pending-file.error .pending-retry') !== null", "upload retry shown");
    await cdp.click(".pending-file.error .pending-retry");
    await cdp.waitFor("document.querySelector('.pending-file.ready') !== null", "upload retry success");
    await cdp.eval(`(() => {
      const input = document.getElementById('file-input');
      const dt = new DataTransfer();
      dt.items.add(new File(['hello'], '日志.txt', { type: 'text/plain' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitFor("document.querySelectorAll('.pending-file.ready').length === 2", "two uploads ready");
    await cdp.click(".pending-thumb");
    await cdp.waitFor("!document.getElementById('image-viewer').hidden", "pending thumbnail preview");
    eq(await cdp.eval("document.getElementById('viewer-title').textContent"), "截图.png", "pending preview title");
    await cdp.click("#viewer-close");
    await cdp.waitFor("document.getElementById('image-viewer').hidden", "pending preview closed");
    eq(await cdp.eval("document.getElementById('send-btn').disabled"), false, "send enabled with attachments");
    await cdp.click("#send-btn");
    await cdp.waitFor("document.querySelector('.msg-image') !== null && document.querySelector('.msg-file') !== null", "attachments rendered");
    const sentAttachments = mock.state.messagePosts.at(-1).attachments;
    eq(
      sentAttachments.map((entry) => mock.state.uploads.get(entry.id)?.name),
      ["截图.png", "日志.txt"],
      "attachment order",
    );
    await cdp.click(".msg-image-btn");
    await cdp.waitFor("!document.getElementById('image-viewer').hidden", "viewer open");
    eq(await cdp.eval("document.getElementById('viewer-title').textContent"), "截图.png", "viewer title");
    await cdp.click("#viewer-close");
    await cdp.waitFor("document.getElementById('image-viewer').hidden", "viewer closed");
  });

  await test("手机原图上传前按长边压缩", async () => {
    await bootScenario();
    mock.state.delays.upload = 300;
    const originalSize = await cdp.eval(`(async () => {
      window.__originalCreateImageBitmap = window.createImageBitmap;
      if (window.__originalCreateImageBitmap) {
        window.createImageBitmap = async (...args) => {
          await new Promise((resolve) => setTimeout(resolve, 250));
          return window.__originalCreateImageBitmap(...args);
        };
      }
      const canvas = document.createElement('canvas');
      canvas.width = 3200;
      canvas.height = 2400;
      const context = canvas.getContext('2d');
      const image = context.createImageData(canvas.width, canvas.height);
      const data = image.data;
      let seed = 123456789;
      for (let i = 0; i < data.length; i += 4) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        data[i] = seed & 255;
        data[i + 1] = (seed >>> 8) & 255;
        data[i + 2] = (seed >>> 16) & 255;
        data[i + 3] = 255;
      }
      context.putImageData(image, 0, 0);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.95));
      const file = new File([blob], '原图.jpg', { type: 'image/jpeg' });
      const input = document.getElementById('file-input');
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return file.size;
    })()`);
    check(originalSize > 1024 * 1024, `compression fixture should exceed 1MB (got ${originalSize})`);
    await cdp.waitFor(
      "document.querySelector('.pending-status')?.textContent === '压缩中…'",
      "compression stage shown",
      3000,
    );
    await cdp.waitFor(
      "document.querySelector('.pending-status')?.textContent === '上传中…'",
      "upload stage shown",
      5000,
    );
    await cdp.waitFor("document.querySelector('.pending-file.ready') !== null", "compressed photo uploaded", 10000);
    await cdp.eval("window.createImageBitmap = window.__originalCreateImageBitmap");
    const uploaded = [...mock.state.uploadData.values()].at(-1);
    check(uploaded && uploaded.mime === "image/jpeg", "compressed image keeps image/jpeg");
    check(uploaded.size < originalSize, `compressed size ${uploaded.size} should be below original ${originalSize}`);
    check(
      (await cdp.eval("document.querySelector('.pending-status')?.title || ''")).includes("已压缩："),
      "pending compressed size hint shown",
    );
    check(
      (await cdp.eval("document.querySelector('.pending-status')?.textContent || ''")).includes("→"),
      "pending compressed before/after sizes shown",
    );
    const dims = await cdp.eval(`(async () => {
      const image = new Image();
      image.src = '/api/attachments/${uploaded.id}';
      await image.decode();
      return [image.naturalWidth, image.naturalHeight];
    })()`);
    eq(dims.join("x"), "2048x1536", "long edge compressed to 2048");
  });

  await test("手机附件支持调序与一键清空", async () => {
    await bootScenario();
    await cdp.eval(`(() => {
      const input = document.getElementById('file-input');
      const dt = new DataTransfer();
      for (const name of ['a.txt', 'b.txt', 'c.txt']) {
        dt.items.add(new File([name], name, { type: 'text/plain' }));
      }
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitFor("document.querySelectorAll('.pending-file.ready').length === 3", "three pending files ready");
    eq(
      await cdp.eval("[...document.querySelectorAll('.pending-file .pending-name')].map((n) => n.textContent).join(',')"),
      "a.txt,b.txt,c.txt",
      "initial pending order",
    );
    await cdp.eval("document.querySelector('.pending-file:first-child .pending-actions button:nth-child(2)').click()");
    eq(
      await cdp.eval("[...document.querySelectorAll('.pending-file .pending-name')].map((n) => n.textContent).join(',')"),
      "b.txt,a.txt,c.txt",
      "move right reorders pending file",
    );
    eq(
      await cdp.eval("document.querySelector('.pending-file:first-child .pending-actions button:nth-child(1)').disabled"),
      true,
      "first move-left disabled",
    );
    await cdp.eval("document.querySelector('.pending-file:nth-child(2) .pending-actions button:nth-child(1)').click()");
    eq(
      await cdp.eval("[...document.querySelectorAll('.pending-file .pending-name')].map((n) => n.textContent).join(',')"),
      "a.txt,b.txt,c.txt",
      "move left restores pending order",
    );
    eq(await cdp.eval("document.querySelector('.pending-clear')?.textContent"), "清空", "clear action present");
    await cdp.click(".pending-clear");
    await cdp.waitFor("document.getElementById('pending-files').hidden", "pending files cleared");
    eq(await cdp.eval("document.querySelectorAll('.pending-file').length"), 0, "no pending chips after clear");
  });

  await test("上传 401 后可恢复并保留重试按钮", async () => {
    await bootScenario({ unauthorizedNextUpload: true });
    await cdp.eval(`(() => {
      const input = document.getElementById('file-input');
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'a.png', { type: 'image/png' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await cdp.waitFor("!document.getElementById('pair-view').hidden", "pair view after 401");
    eq(await cdp.eval("document.querySelectorAll('.pending-file.error .pending-retry').length"), 1, "upload error retry available");
  });

  await test("搜索、搜索结果删除并刷新结果", async () => {
    await bootScenario({
      messages: [
        { id: "s1", at: "2026-12-25T08:00:00.000Z", author: "user", text: "部署脚本" },
        { id: "s2", at: "2026-12-25T08:01:00.000Z", author: "shui", text: "部署脚本好了" },
        { id: "s3", at: "2026-12-25T08:02:00.000Z", author: "shui", text: "其他内容" },
      ],
    });
    await cdp.click("#search-btn");
    await cdp.waitFor("!document.getElementById('search-bar').hidden", "search bar");
    await cdp.eval(`(() => {
      const input = document.getElementById('search-input');
      input.value = '部署';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    await cdp.waitFor("document.querySelectorAll('.msg-row').length === 2", "search results");
    eq(mock.state.searchCalls.at(-1), "部署", "search query");
    const result = await cdp.center(".msg-row[data-id='s2']");
    await cdp.touchStart(result.x, result.y);
    await sleep(620);
    await cdp.touchEnd();
    await cdp.waitFor("!document.getElementById('message-menu').hidden", "search menu");
    await cdp.click("#menu-delete");
    await cdp.click("#menu-delete");
    await cdp.waitFor("document.querySelectorAll('.msg-row').length === 1", "search result removed");
    check(mock.state.searchCalls.length >= 2, "search refreshed after delete");
    check(mock.state.deleteCalls.includes("s2"), "delete called");
  });

  await test("搜索结果点击跳转到原消息并高亮", async () => {
    const all = Array.from({ length: 30 }, (_, index) => ({
      id: `search-jump-${index + 1}`,
      at: new Date(Date.parse("2026-12-25T03:00:00Z") + index * 1000).toISOString(),
      author: index % 2 === 0 ? "user" : "shui",
      text:
        index === 0
          ? "久远的部署记录，这条消息用来测试从搜索结果跳转到旧消息并重新拉取最新一页。"
          : `普通消息 ${index + 1}，这是一段比较长的内容用来撑开消息列表高度方便测试滚动与定位行为。`,
    }));
    await bootScenario({ messages: all, pageSize: 10 });
    await cdp.click("#search-btn");
    await cdp.waitFor("!document.getElementById('search-bar').hidden", "search bar");
    await cdp.eval(`(() => {
      const input = document.getElementById('search-input');
      input.value = '部署';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    await cdp.waitFor("document.querySelector('.msg-row.search-result[data-id=\"search-jump-1\"]') !== null", "search result rendered");
    eq(
      await cdp.eval("document.querySelector('.msg-row.search-result[data-id=\"search-jump-1\"] .search-hit')?.textContent"),
      "部署",
      "search hit highlighted in results",
    );
    await cdp.click(".msg-row.search-result[data-id='search-jump-1'] .bubble");
    await cdp.waitFor("document.getElementById('search-bar').hidden", "search closed after jump");
    await cdp.waitFor("document.querySelector('.msg-row[data-id=\"search-jump-1\"]') !== null", "old message loaded around target");
    await cdp.waitFor(
      "document.querySelector('.msg-row[data-id=\"search-jump-1\"]')?.classList.contains('row-focus') === true",
      "jumped message highlighted",
      3000,
    );
    eq(
      await cdp.eval("document.querySelector('.msg-row[data-id=\"search-jump-1\"] .search-hit')?.textContent"),
      "部署",
      "search hit highlighted after jump",
    );
    await cdp.waitFor("!document.getElementById('jump-latest').hidden", "jump latest button visible after jump");
    mock.state.messages.push({
      id: "search-jump-31",
      at: new Date(Date.parse("2026-12-25T03:10:00Z")).toISOString(),
      author: "shui",
      text: "刚到的新消息",
    });
    mock.broadcastUpdate();
    await cdp.waitFor(
      "document.getElementById('jump-latest')?.textContent?.includes('1 条新消息')",
      "background refresh hints new messages while reading old context",
    );
    check(
      await cdp.eval(
        "document.querySelector('.msg-row[data-id=\"search-jump-1\"]') !== null && document.querySelector('.msg-row[data-id=\"search-jump-31\"]') === null",
      ),
      "background refresh keeps around context",
    );
    const historyCallsBefore = mock.state.historyCalls.length;
    await cdp.click("#jump-latest");
    await cdp.waitFor(
      "document.querySelector('.msg-row[data-id=\"search-jump-30\"]') !== null && document.querySelector('.msg-row[data-id=\"search-jump-31\"]') !== null",
      "latest page loaded directly",
      3000,
    );
    check(mock.state.historyCalls.length > historyCallsBefore, "jump latest should request the latest page");
    check(
      mock.state.historyCalls.at(-1).startsWith("?limit=100") && !mock.state.historyCalls.at(-1).includes("around="),
      "jump latest should load the latest window",
    );
    await cdp.waitFor("document.getElementById('jump-latest').hidden", "jump latest button hidden");
  });

  await test("搜索历史可一键复用", async () => {
    await bootScenario({
      messages: [
        { id: "sh1", at: "2026-12-25T04:00:00.000Z", author: "user", text: "部署脚本" },
        { id: "sh2", at: "2026-12-25T04:01:00.000Z", author: "shui", text: "其他内容" },
      ],
    });
    await cdp.click("#search-btn");
    await cdp.waitFor("!document.getElementById('search-bar').hidden", "search bar");
    await cdp.eval(`(() => {
      const input = document.getElementById('search-input');
      input.value = '部署';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    await cdp.waitFor("document.querySelectorAll('.msg-row.search-result').length === 1", "search result");
    check(
      (await cdp.eval("localStorage.getItem('ton-web-search-history') || ''")).includes("部署"),
      "search query persisted",
    );
    await cdp.click("#search-close");
    await cdp.waitFor("document.getElementById('search-bar').hidden", "search closed");
    await cdp.click("#search-btn");
    await cdp.waitFor("!document.getElementById('search-history').hidden", "search history visible");
    eq(await cdp.eval("document.querySelector('.search-history-chip')?.textContent"), "部署", "recent query shown");
    const callsBefore = mock.state.searchCalls.length;
    await cdp.click(".search-history-chip");
    await cdp.waitFor("document.querySelectorAll('.msg-row.search-result').length === 1", "reused search results");
    check(mock.state.searchCalls.length > callsBefore, "history chip should rerun search");
    check(await cdp.eval("document.getElementById('search-history').hidden"), "history hides while results show");
  });

  await test("搜索历史可删除单条与清空", async () => {
    await bootScenario({
      messages: [
        { id: "sh1", at: "2026-12-25T04:00:00.000Z", author: "user", text: "部署脚本" },
        { id: "sh2", at: "2026-12-25T04:01:00.000Z", author: "shui", text: "发布记录" },
      ],
    });
    const submitSearch = async (query) => {
      await cdp.click("#search-btn");
      await cdp.waitFor("!document.getElementById('search-bar').hidden", "search bar");
      await cdp.eval(`(() => {
        const input = document.getElementById('search-input');
        input.value = ${JSON.stringify(query)};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      })()`);
      await cdp.waitFor("document.querySelectorAll('.msg-row.search-result').length === 1", "search result");
      await cdp.click("#search-close");
      await cdp.waitFor("document.getElementById('search-bar').hidden", "search closed");
    };
    await submitSearch("部署");
    await submitSearch("发布");
    await cdp.click("#search-btn");
    await cdp.waitFor("document.querySelectorAll('.search-history-item').length === 2", "two history entries");
    eq(
      await cdp.eval("[...document.querySelectorAll('.search-history-chip')].map((n) => n.textContent).join(',')"),
      "发布,部署",
      "recent searches listed newest first",
    );
    await cdp.eval("document.querySelector('.search-history-item:first-child .search-history-remove').click()");
    await cdp.waitFor("document.querySelectorAll('.search-history-item').length === 1", "single entry left");
    eq(await cdp.eval("document.querySelector('.search-history-chip')?.textContent"), "部署", "remaining history entry");
    check(
      !(await cdp.eval("localStorage.getItem('ton-web-search-history') || ''")).includes("发布"),
      "removed query dropped from storage",
    );
    await cdp.eval(`(() => {
      const input = document.getElementById('search-input');
      input.value = '发布';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    })()`);
    await cdp.waitFor("document.querySelectorAll('.msg-row.search-result').length === 1", "second search result");
    await cdp.click("#search-close");
    await cdp.click("#search-btn");
    await cdp.waitFor("document.querySelectorAll('.search-history-item').length === 2", "two history entries again");
    await cdp.click(".search-history-clear");
    await cdp.waitFor("document.getElementById('search-history').hidden", "history cleared");
    eq(await cdp.eval("localStorage.getItem('ton-web-search-history')"), null, "history storage cleared");
  });

  await test("搜索高亮支持跨 Markdown 节点", async () => {
    await bootScenario();
    const result = await cdp.eval(`(async () => {
      const module = await import('/app.js');
      const root = document.createElement('div');
      root.innerHTML = '<strong>部署</strong>脚本 <em>部署</em>脚本';
      const before = root.textContent;
      module.highlightSearchHits(root, '部署脚本');
      return {
        text: root.textContent,
        before,
        marks: [...root.querySelectorAll('mark.search-hit')].map((node) => node.textContent),
      };
    })()`);
    eq(result.text, result.before, "highlight preserves visible text");
    eq(result.marks.join(","), "部署,脚本,部署,脚本", "highlight spans markdown nodes");
  });

  await test("加载更早与并发刷新合并且不丢历史", async () => {
    const all = Array.from({ length: 25 }, (_, index) => ({
      id: `h${index + 1}`,
      at: new Date(Date.parse("2026-12-25T01:00:00Z") + index * 1000).toISOString(),
      author: index % 2 === 0 ? "user" : "shui",
      text: `历史消息 ${index + 1}`,
    }));
    await bootScenario({ messages: all, pageSize: 20 });
    eq(await cdp.eval("document.querySelectorAll('.msg-row').length"), 20, "initial page");
    mock.state.delays.history = 300;
    mock.broadcastUpdate();
    await sleep(150);
    await cdp.click(".load-more");
    await cdp.waitFor("document.querySelectorAll('.msg-row').length === 25", "older loaded", 5000);
    eq(await cdp.eval("document.querySelector('.msg-row')?.dataset.id"), "h1", "oldest row visible");
    eq(await cdp.eval("new Set([...document.querySelectorAll('.msg-row')].map(n => n.dataset.id)).size"), 25, "no duplicate rows");
    mock.state.delays.history = 0;
    await cdp.eval("document.getElementById('messages').scrollTop = 0");
    await sleep(120);
    const oldPoint = await cdp.center(".msg-row[data-id='h1']");
    await cdp.touchStart(oldPoint.x, oldPoint.y);
    await sleep(620);
    await cdp.touchEnd();
    await cdp.waitFor("!document.getElementById('message-menu').hidden", "archived menu");
    await cdp.click("#menu-delete");
    await cdp.click("#menu-delete");
    await cdp.waitFor("document.querySelectorAll('.msg-row').length === 24", "archived row removed");
    check(mock.state.deleteCalls.includes("h1"), "archived delete called");
    check(!(await cdp.eval("document.querySelector(\".msg-row[data-id='h1']\") !== null")), "archived row gone from DOM");
  });

  await test("滚离底部时新消息提示与跳回最新", async () => {
    const all = Array.from({ length: 30 }, (_, index) => ({
      id: `j${index + 1}`,
      at: new Date(Date.parse("2026-12-25T02:00:00Z") + index * 1000).toISOString(),
      author: index % 2 === 0 ? "user" : "shui",
      text: `滚动测试消息 ${index + 1}，这是一条比较长的消息用来撑开高度方便测试滚动位置。`,
    }));
    await bootScenario({ messages: all });
    await cdp.eval("document.getElementById('messages').scrollTop = 0");
    await sleep(120);
    mock.state.messages.push({
      id: "j-new",
      at: new Date(Date.parse("2026-12-25T02:10:00Z")).toISOString(),
      author: "shui",
      text: "最新到达的消息",
    });
    mock.broadcastUpdate();
    await cdp.waitFor("document.querySelector(\".msg-row[data-id='j-new']\") !== null", "new row in state");
    await cdp.waitFor("!document.getElementById('jump-latest').hidden", "jump button visible");
    check((await cdp.eval("document.getElementById('jump-latest').textContent")).includes("1 条新消息"), "jump count");
    await cdp.click("#jump-latest");
    await cdp.waitFor("document.getElementById('jump-latest').hidden", "jump hidden after latest");
    check(await cdp.eval("document.querySelector(\".msg-row[data-id='j-new']\") !== null"), "new row rendered");
  });

  await test("SSE 新消息与问题结算后待处理条消失", async () => {
    await bootScenario({
      messages: [
        { id: "base", at: "2026-12-25T08:00:00.000Z", author: "shui", text: "开始" },
        { id: "q-live", at: "2026-12-25T08:01:00.000Z", author: "shui", text: "要确认吗？", kind: "question", approval: true, ref_item_id: "itm-live" },
      ],
    });
    await cdp.waitFor("!document.getElementById('pending-bar').hidden", "pending visible");
    mock.state.messages.find((m) => m.id === "q-live").resolved_at = new Date().toISOString();
    mock.state.messages.find((m) => m.id === "q-live").resolution = "approved";
    mock.state.messages.push({ id: "new-1", at: new Date().toISOString(), author: "shui", text: "新消息来了" });
    mock.broadcastUpdate();
    await cdp.waitFor("document.querySelector(\".msg-row[data-id='new-1']\") !== null", "SSE new message");
    await cdp.waitFor("document.getElementById('pending-bar').hidden", "pending bar cleared");
  });

  await test("左右滑动切换会话/助理页", async () => {
    await bootScenario({
      messages: [{ id: "sw1", at: "2026-12-25T08:00:00.000Z", author: "shui", text: "滑动测试" }],
      profile: {
        name: "Shui",
        role: "特助",
        intro: "介绍",
        image_url: "/api/profile/image",
        moments: makeMoments(8),
      },
    });
    await cdp.swipe(150, 340, 400);
    await cdp.waitFor("!document.getElementById('profile-view').hidden", "swipe to profile");
    await cdp.waitFor("document.querySelectorAll('.profile-moment').length === 5", "profile first page");
    await cdp.swipe(300, 90, 500);
    await cdp.waitFor("!document.getElementById('chat-view').hidden", "swipe back to chat");
  });

  await test("助理页分页不被轮询覆盖、点赞与回复", async () => {
    await bootScenario({
      profile: {
        name: "Shui",
        role: "特助",
        intro: "介绍文本",
        image_url: "/api/profile/image",
        moments: makeMoments(8),
      },
    });
    await cdp.click("#chat-avatar");
    await cdp.waitFor("!document.getElementById('profile-view').hidden", "avatar opens profile");
    await cdp.waitFor("document.querySelectorAll('.profile-moment').length === 5", "profile moments 5");
    eq(await cdp.eval("document.getElementById('profile-title').textContent"), "Shui", "profile title");
    check((await cdp.eval("document.querySelector('.profile-moment-body')?.textContent || ''")).includes("自述内容 1"), "profile narrative");
    mock.state.delays.moments = 250;
    await cdp.eval("document.querySelector('.profile-moments-more').click()");
    await sleep(40);
    mock.broadcastUpdate();
    await cdp.waitFor("document.querySelectorAll('.profile-moment').length === 8", "profile moments 8", 5000);
    await sleep(300);
    eq(await cdp.eval("document.querySelectorAll('.profile-moment').length"), 8, "poll did not drop more moments");
    eq(await cdp.eval("document.querySelectorAll('.profile-moments-more:not([hidden])').length"), 0, "more hidden at end");
    mock.state.delays.moments = 0;

    await cdp.click(".profile-like");
    await cdp.waitFor("document.querySelector('.profile-like-count').textContent === '1'", "like count updated");
    eq(mock.state.likeCalls.at(-1), "mom-1", "like id");
    await cdp.click(".profile-reply-toggle");
    await cdp.setInput(".profile-reply-form input", "回复一下");
    eq(await cdp.eval("document.querySelector('.profile-reply-form button').disabled"), false, "reply send enabled");
    await cdp.click(".profile-reply-form button");
    await cdp.waitFor("document.querySelector('.profile-reply.user') !== null", "reply appears");
    eq(mock.state.replyCalls.at(-1), { id: "mom-1", text: "回复一下" }, "reply request");
    await cdp.click("#profile-back");
    await cdp.waitFor("!document.getElementById('chat-view').hidden", "profile back");
  });

  await test("未读角标与已读清理、打开助理页时仍在线", async () => {
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        window.__badges = [];
        try {
          Object.defineProperty(navigator, 'setAppBadge', {
            configurable: true,
            value: (n) => { window.__badges.push(n); return Promise.resolve(); },
          });
          Object.defineProperty(navigator, 'clearAppBadge', {
            configurable: true,
            value: () => { window.__badges.push(0); return Promise.resolve(); },
          });
        } catch {}
      })();`,
    });
    await bootScenario({ unreadCount: 1 });
    await cdp.waitFor("window.__badges && window.__badges.includes(0)", "badge cleared");
    check(mock.state.readCalls >= 1, "read called on boot");
    await cdp.click("#chat-avatar");
    await cdp.waitFor("!document.getElementById('profile-view').hidden", "profile open");
    await sleep(100);
    check(mock.state.presenceCalls.some((call) => call.active === true), "presence active");
    await cdp.click("#profile-back");
    await cdp.waitFor("!document.getElementById('chat-view').hidden", "back to chat");
    mock.state.markReplyUnread = true;
    const readsBefore = mock.state.readCalls;
    await cdp.setInput("#input", "未读测试");
    await cdp.click("#send-btn");
    await cdp.waitFor("document.querySelectorAll('.msg-row').length >= 4", "sent rendered");
    await cdp.waitFor("window.__badges.includes(1)", "badge shows unread");
    await sleep(1900);
    const badges = await cdp.eval("window.__badges");
    check(badges.lastIndexOf(0) > badges.lastIndexOf(1), `badge cleared after throttle: ${JSON.stringify(badges)}`);
    check(mock.state.readCalls > readsBefore, "read called again");
  });

  await test("页面运行时无未捕获异常", async () => {
    check(cdp.exceptions.length === 0, `exceptions: ${cdp.exceptions.join(" | ")}`);
  });
} finally {
  try {
    cdp?.ws?.close();
  } catch {}
  chrome.kill("SIGKILL");
  await new Promise((resolve) => mock.server.close(resolve));
  try {
    rmSync(profileDir, { recursive: true, force: true });
  } catch {}
}

const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) process.exit(1);
