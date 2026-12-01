// A site service worker answering navigations itself: `synthetic.html` is
// built here (no network request at all), `passthrough.html` is fetched by
// the worker (a worker request, not the tab's main frame). Neither gives the
// extension a main-frame response event for the navigation.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return;
  const path = new URL(event.request.url).pathname;
  if (path.endsWith('/synthetic.html')) {
    event.respondWith(
      new Response('<!doctype html><title>Synthetic</title><p>Built by the service worker.</p>', {
        headers: { 'content-type': 'text/html; charset=utf-8', 'x-e2e-served-by': 'worker' }
      })
    );
  } else if (path.endsWith('/passthrough.html')) {
    event.respondWith(fetch(event.request));
  }
});
