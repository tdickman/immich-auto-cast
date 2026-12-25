// Network-only: never retain guest photos or expired sessions offline.
self.addEventListener('fetch', event => event.respondWith(fetch(event.request)));
