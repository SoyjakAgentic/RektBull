/* RektBull service worker: shows risk monitor alerts as browser notifications, even with the site closed. */
self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { title: 'RektBull alert', body: event.data && event.data.text() }; }
  // A second action (New Graduations' "Review a buy") is a button, where the browser shows them; its link is in the body too.
  const actions = (Array.isArray(data.actions) ? data.actions : []).slice(0, 2).filter(a => a && typeof a.action === 'string' && typeof a.url === 'string');
  event.waitUntil(self.registration.showNotification(data.title || 'RektBull alert', {
    body: data.body || '', tag: data.tag, icon: '/favicon.ico',
    data: { url: data.url || '/safety', actions: Object.fromEntries(actions.map(a => [a.action, a.url])) },
    ...(actions.length ? { actions: actions.map(a => ({ action: a.action, title: String(a.title || 'Open') })) } : {}),
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const picked = event.action && event.notification.data?.actions?.[event.action];
  const url = new URL(picked || event.notification.data?.url || '/safety', self.location.origin);
  if (url.origin !== self.location.origin) return; // only ever opens RektBull itself
  event.waitUntil(self.clients.openWindow(url.href));
});
