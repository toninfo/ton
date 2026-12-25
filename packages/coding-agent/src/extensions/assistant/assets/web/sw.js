const ICON = "/icon-192.png";

function toUint8(base64url) {
  const padding = "=".repeat((4 - (base64url.length % 4)) % 4);
  const base64 = (base64url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

async function applyBadge(raw) {
  const value = Math.max(0, Math.trunc(Number(raw) || 0));
  try {
    if (self.registration && typeof self.registration.setAppBadge === "function") {
      if (value > 0) await self.registration.setAppBadge(value);
      else if (typeof self.registration.clearAppBadge === "function") await self.registration.clearAppBadge();
      return;
    }
  } catch {
    // Badging API is optional.
  }
  try {
    if (self.navigator && typeof self.navigator.setAppBadge === "function") {
      if (value > 0) await self.navigator.setAppBadge(value);
      else if (typeof self.navigator.clearAppBadge === "function") await self.navigator.clearAppBadge();
    }
  } catch {
    // Badging API is optional.
  }
}

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = typeof data.title === "string" && data.title ? data.title : "Ton";
  const body = typeof data.body === "string" && data.body ? data.body : "有新消息";
  const options = {
    body,
    icon: ICON,
    badge: ICON,
    tag: typeof data.tag === "string" ? data.tag : undefined,
    renotify: true,
    data: { url: typeof data.url === "string" ? data.url : "/" },
  };
  event.waitUntil(
    (async () => {
      if (typeof data.badge === "number" && Number.isFinite(data.badge)) await applyBadge(data.badge);
      await self.registration.showNotification(title, options);
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = event.notification.data?.url || "/";
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        if (client.url.startsWith(self.location.origin)) {
          try {
            await client.navigate(target);
          } catch {
            // focus() below still brings the app forward.
          }
          return client.focus();
        }
      }
      return self.clients.openWindow(target);
    })(),
  );
});

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keyResponse = await fetch("/api/push/key", { credentials: "same-origin" });
        if (!keyResponse.ok) return;
        const { publicKey } = await keyResponse.json();
        const subscription = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: toUint8(publicKey),
        });
        await fetch("/api/push/subscribe", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ subscription: subscription.toJSON() }),
        });
      } catch {
        // The app will resubscribe the next time it opens.
      }
    })(),
  );
});
