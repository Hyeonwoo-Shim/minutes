// 모델 파일 저장소: 폰의 앱 전용 저장 공간(OPFS)에 파일로 저장.
// 브라우저 기본 캐시는 수백 MB짜리 파일 하나를 넣다가 실패하는 경우가 있어(요약 모델 760MB)
// 조각조각 나눠 쓰는 이 방식을 씀. (작업자(Worker) 안에서만 사용)
const DIR = "models";
const nameOf = (key) => encodeURIComponent(typeof key === "string" ? key : key.url);

async function dir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DIR, { create: true });
}

async function exists(d, name) {
  try { await d.getFileHandle(name); return true; } catch { return false; }
}

export const opfsCache = {
  async match(key) {
    try {
      const d = await dir();
      const name = nameOf(key);
      if (!(await exists(d, name + ".ok"))) {
        // 예전 방식(브라우저 캐시)에 있던 파일은 그대로 사용
        const old = await (await caches.open("transformers-cache")).match(key);
        return old || undefined;
      }
      const file = await (await d.getFileHandle(name)).getFile();
      return new Response(file, { headers: { "content-length": String(file.size) } });
    } catch {
      return undefined;
    }
  },

  async put(key, response) {
    const d = await dir();
    const name = nameOf(key);
    const fh = await d.getFileHandle(name, { create: true });
    const h = await fh.createSyncAccessHandle();
    try {
      h.truncate(0);
      let at = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        // 큰 조각은 8MB씩 나눠 씀
        for (let i = 0; i < value.byteLength; i += 8 << 20) {
          const part = value.subarray(i, Math.min(value.byteLength, i + (8 << 20)));
          at += h.write(part, { at });
        }
      }
      h.flush();
    } finally {
      h.close();
    }
    await d.getFileHandle(name + ".ok", { create: true });   // 다 쓴 파일 표시
  },
};

/** OPFS를 쓸 수 있으면 transformers.js가 이 저장소를 쓰게 함 */
export function useOpfsCache(env) {
  if (navigator.storage?.getDirectory && typeof FileSystemFileHandle !== "undefined"
      && "createSyncAccessHandle" in FileSystemFileHandle.prototype) {
    env.useCustomCache = true;
    env.customCache = opfsCache;
  }
}
