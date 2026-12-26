// 試しのページだけを取っておく(範囲は test/offline/ の中だけ)。本番のページの取っておき("pad")には触らない。
const CACHE = "pad-offline-test-1";
const FILES = ["./", "index.html", "manifest.json", "../../icon.png"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith("pad-offline-test-") && k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  // ?net= は「本当に通信できるか」を見る分。取っておいたものを返さない
  if (e.request.method !== "GET" || u.origin !== location.origin || u.searchParams.has("net")) return;
  e.respondWith(caches.open(CACHE).then((c) => c.match(e.request, { ignoreSearch: true })).then((r) => r || fetch(e.request)));
});
