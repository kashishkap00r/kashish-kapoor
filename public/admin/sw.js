// Notes admin service worker. Its only job is to make the admin installable,
// so Android lists it in the share menu. It caches nothing: the admin always
// loads fresh, and drafts live in the page's own storage.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
