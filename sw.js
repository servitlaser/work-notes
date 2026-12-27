/* Work Notes — service worker: guarda a app no telemóvel para abrir sem internet. */
const VERSION = "wn-v3";
const CORE = ["./", "./index.html", "./config.js", "./wn-google.js", "./manifest.webmanifest", "./icons/icon-192.png", "./icons/icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

// Fotos guardadas no telemóvel (IndexedDB "wn-local", loja "images")
function imageFromDB(id) {
  return new Promise((res) => {
    const r = indexedDB.open("wn-local", 1);
    r.onupgradeneeded = () => { const d = r.result; ["docs", "images"].forEach((n) => { if (!d.objectStoreNames.contains(n)) d.createObjectStore(n, { keyPath: "id" }); }); if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv"); };
    r.onerror = () => res(null);
    r.onsuccess = () => {
      try { const q = r.result.transaction("images").objectStore("images").get(id); q.onsuccess = () => res(q.result ? q.result.blob : null); q.onerror = () => res(null); }
      catch { res(null); }
    };
  });
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  const m = url.origin === location.origin && /\/_blob\/([0-9a-f]+)$/.exec(url.pathname);
  if (m) {
    e.respondWith(imageFromDB(m[1]).then((b) => b ? new Response(b, { headers: { "Content-Type": b.type || "image/jpeg", "Cache-Control": "no-store" } }) : new Response("", { status: 404 })));
    return;
  }

  // Abrir a app: tenta a versão mais recente, senão usa a guardada
  if (req.mode === "navigate") {
    e.respondWith((async () => {
      try {
        const net = await Promise.race([fetch(req), new Promise((_, rej) => setTimeout(() => rej(new Error("lenta")), 4000))]);
        if (net && net.ok) { const c = await caches.open(VERSION); c.put("./index.html", net.clone()); }
        return net;
      } catch {
        return (await caches.match("./index.html")) || (await caches.match("./")) || new Response("Sem internet", { status: 503 });
      }
    })());
    return;
  }

  // Ficheiros da app: usa o guardado e atualiza em segundo plano
  if (url.origin === location.origin) {
    e.respondWith(caches.open(VERSION).then(async (c) => {
      const hit = await c.match(req, { ignoreSearch: true });
      const net = fetch(req).then((r) => { if (r && r.ok) c.put(req, r.clone()); return r; }).catch(() => null);
      return hit || (await net) || new Response("", { status: 504 });
    }));
    return;
  }

  // Letras (Google Fonts): guardadas depois da primeira vez
  if (/fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) {
    e.respondWith(caches.open(VERSION + "-fonts").then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      try { const r = await fetch(req); c.put(req, r.clone()); return r; } catch { return new Response("", { status: 504 }); }
    }));
  }
  // Tudo o resto (Google Drive, Calendar, login) vai sempre à rede.
});
