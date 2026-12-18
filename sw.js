// Minimal service worker so the app is installable. It does not cache
// anything, so attendance data and backups always use the live app code.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
