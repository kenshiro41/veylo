const pushId =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}";
const mentionPath = new RegExp(`^/${pushId}/pages/${pushId}$`);

function pushTitle(data) {
  if (!data || typeof data.url !== "string" || Object.keys(data).length !== 2) return;
  if (data.type === "mention" && mentionPath.test(data.url)) return "ページでメンションされました";
  if (data.type === "device-approval" && data.url === "/?settings=devices") {
    return "新しい端末の承認待ちがあります";
  }
}

self.addEventListener("push", (event) => {
  let data;
  try {
    data = event.data?.json();
  } catch {
    return;
  }
  const title = pushTitle(data);
  if (title) event.waitUntil(self.registration.showNotification(title, { data }));
});

async function openPushTarget(url) {
  const windows = await self.clients.matchAll({ type: "window" });
  for (const client of windows) {
    const location = new URL(client.url);
    if (
      location.origin !== self.location.origin ||
      (location.pathname !== "/" && !mentionPath.test(location.pathname))
    ) {
      continue;
    }
    try {
      await client.focus();
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Service Worker Client.postMessage does not accept targetOrigin
      client.postMessage({ type: "veylo-push", url });
      return;
    } catch {
      // A matching tab may close before focus resolves.
    }
  }
  await self.clients.openWindow(url);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data;
  if (pushTitle(data)) event.waitUntil(openPushTarget(data.url));
});
