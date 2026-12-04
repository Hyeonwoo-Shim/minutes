// 서비스워커: ① 앱 파일을 폰에 저장해 인터넷 없이 실행 ② 빠른 인식(멀티스레드)을 위한 보안 헤더 추가
const VERSION = "20261204032926";
const CACHE = "pm-app-" + VERSION;
const SHELL = [
  "./", "index.html", "style.css", "main.js", "docx.js", "asr-worker.js", "summary-worker.js", "translate-worker.js", "opfs-cache.js", "recorder-worklet.js",
  "manifest.webmanifest", "icon-192.png", "icon-512.png",
  "vendor/transformers.min.js", "vendor/jszip.min.js",
  "vendor/ort-wasm-simd-threaded.asyncify.mjs", "vendor/ort-wasm-simd-threaded.asyncify.wasm",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith("pm-app-") && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

function isolate(res) {
  if (!res || res.status === 0 || res.type === "opaque") return res;
  const h = new Headers(res.headers);
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Cross-Origin-Embedder-Policy", "require-corp");
  h.set("Cross-Origin-Resource-Policy", "same-origin");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;  // 모델 다운로드 등은 그대로
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const key = url.pathname.endsWith("/") ? "index.html" : e.request;
    const hit = await cache.match(key, { ignoreSearch: true });
    if (hit) return isolate(hit);
    try {
      return isolate(await fetch(e.request));
    } catch (err) {
      return new Response("오프라인", { status: 503 });
    }
  })());
});
