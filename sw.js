/* Lets the installed app open offline. Raise VERSION whenever a file in vendor/ or icons/ changes. */
const VERSION = '3.3.0';
const CACHE = `gizmo-${VERSION}`;
const FONTS = ['AMS-Regular', 'Caligraphic-Bold', 'Caligraphic-Regular', 'Fraktur-Bold', 'Fraktur-Regular', 'Main-Bold', 'Main-BoldItalic',
    'Main-Italic', 'Main-Regular', 'Math-BoldItalic', 'Math-Italic', 'SansSerif-Bold', 'SansSerif-Italic', 'SansSerif-Regular',
    'Script-Regular', 'Size1-Regular', 'Size2-Regular', 'Size3-Regular', 'Size4-Regular', 'Typewriter-Regular'];
const FILES = [
    './', 'style.css', 'manifest.webmanifest',
    'js/theme.js', 'js/core.js', 'js/store.js', 'js/render.js', 'js/files.js', 'js/api.js', 'js/app.js',
    'vendor/marked.min.js', 'vendor/purify.min.js', 'vendor/highlight.min.js', 'vendor/pdf.min.js', 'vendor/pdf.worker.min.js',
    'vendor/mammoth.min.js', 'vendor/katex/katex.min.js', 'vendor/katex/katex.min.css',
    ...FONTS.map((f) => `vendor/katex/fonts/KaTeX_${f}.woff2`),
    'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png'
];

self.addEventListener('install', (event) => {
    event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
    event.waitUntil(caches.keys()
        .then((keys) => Promise.all(keys.filter((k) => k.startsWith('gizmo-') && k !== CACHE).map((k) => caches.delete(k))))
        .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
    const { request } = event;
    const url = new URL(request.url);
    // Requests to Google never pass through here.
    if (request.method !== 'GET' || url.origin !== location.origin || !request.url.startsWith(self.registration.scope)) return;

    const match = () => caches.match(request, { ignoreSearch: true });
    if (/\/(vendor|icons)\//.test(url.pathname)) {
        event.respondWith(match().then((hit) => hit || fetch(request)));
        return;
    }
    // App files: newest version when online, saved copy when not.
    event.respondWith(fetch(request).then((response) => {
        // The query string is left out of the key, because it can hold an API key.
        if (response.ok) { const copy = response.clone(); event.waitUntil(caches.open(CACHE).then((c) => c.put(url.origin + url.pathname, copy))); }
        return response;
    }).catch(async () => (await match()) || (request.mode === 'navigate' && (await caches.match('./'))) || Response.error()));
});
