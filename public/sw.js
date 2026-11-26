const CACHE_NAME = 'neptune-farm-v3';

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  // Pass through API calls
  if (event.request.url.includes('/api/')) {
    return;
  }
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});

// Web Push Notification handler (sent from server via Google FCM / Web Push)
self.addEventListener('push', (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch (e) {
      data = { title: 'Neptune Print Farm', body: event.data.text() };
    }
  }

  event.waitUntil(showFarmPush(data));
});

// Pushes can arrive late (phone asleep / offline) and out of order, so:
// - show when it actually happened, not when it arrived
// - one notification per printer: the newest event replaces the older one
// - late arrivals are marked "earlier" and don't buzz the phone
// - an older event never replaces a newer one for the same printer
const LATE_MS = 5 * 60 * 1000;
function eventTimeLabel(ts) {
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ', ' + time;
}
async function showFarmPush(data) {
  const ts = Date.parse(data.time) || Date.now();
  const late = Date.now() - ts > LATE_MS;
  const when = eventTimeLabel(ts);
  let tag = data.tag || 'farm-update';
  if (data.printerId) {
    const shown = await self.registration.getNotifications({ tag });
    const newer = shown.some((n) => Date.parse(n.data?.time || 0) > ts);
    // Keep the newer one in place; show this older event separately and quietly
    if (newer) tag = tag + '-earlier-' + ts;
  }
  const quiet = late || tag.includes('-earlier-');
  const title = (data.title || 'Neptune Print Farm') + (quiet ? ' (earlier)' : '');
  return self.registration.showNotification(title, {
    body: (data.body || 'Farm update notification') + '\n' + (quiet ? 'Happened at ' : '') + when,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    timestamp: ts,
    tag,
    renotify: !quiet,
    silent: quiet,
    ...(quiet ? {} : { vibrate: [200, 100, 200, 100, 200] }),
    data: { url: data.url || '/', time: new Date(ts).toISOString(), printerId: data.printerId || null }
  });
}

// The dashboard asks to clear the tray once the user is looking at live status
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CLEAR_NOTIFICATIONS') {
    event.waitUntil(self.registration.getNotifications().then((list) => list.forEach((n) => n.close())));
  }
});

// Local notification triggered from client via postMessage
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SHOW_NOTIFICATION') {
    const { title, options } = event.data;
    self.registration.showNotification(title, {
      body: options?.body || '',
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      vibrate: [200, 100, 200],
      tag: options?.tag || 'farm-alert',
      renotify: true,
      data: options?.data || { url: '/' }
    });
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const urlToOpen = event.notification.data?.url || '/';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (let client of windowClients) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(urlToOpen);
      }
    })
  );
});
