// 번역 작업자 — 한국어↔영어 (Meta m2m100 418M, 무료). 폰 안에서만 처리.
// 음성인식과 따로 돌아서, 번역이 늦어도 받아쓰기는 밀리지 않음.
// (opus-mt-ko-en은 "이물 불량"→"water fires"처럼 품질이 낮고, en→ko 변환본은 문장이 깨져서 탈락 — 시험 완료)
import { pipeline, env } from "./vendor/transformers.min.js";
import { useOpfsCache } from "./opfs-cache.js";

env.allowLocalModels = false;
env.useBrowserCache = true;
useOpfsCache(env);
env.backends.onnx.wasm.wasmPaths = {
  mjs: new URL("./vendor/ort-wasm-simd-threaded.asyncify.mjs", import.meta.url).href,
  wasm: new URL("./vendor/ort-wasm-simd-threaded.asyncify.wasm", import.meta.url).href,
};
// 음성인식과 CPU를 나눠 씀
env.backends.onnx.wasm.numThreads = self.crossOriginIsolated
  ? Math.max(1, Math.min(2, Math.floor((navigator.hardwareConcurrency || 2) / 3))) : 1;

const MODEL = "Xenova/m2m100_418M";
let tr = null;

async function load() {
  if (tr) return;
  const files = {};
  tr = await pipeline("translation", MODEL, {
    device: "wasm", dtype: "q8",
    progress_callback: (p) => {
      if (p.status === "progress" && p.total) {
        files[p.file] = [p.loaded, p.total];
        let a = 0, b = 0;
        for (const [l, t] of Object.values(files)) { a += l; b += t; }
        postMessage({ type: "progress", loaded: a, total: b });
      }
    },
  });
  await tr("안녕하세요.", { src_lang: "ko", tgt_lang: "en" });   // 예열
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "unload") {
      await tr?.dispose?.();
      tr = null;
      return;
    }
    if (data.type === "load") {
      await load();
      postMessage({ type: "ready" });
    } else if (data.type === "translate") {
      await load();
      const tgt = data.src === "ko" ? "en" : "ko";
      const out = await tr(data.text, { src_lang: data.src, tgt_lang: tgt,
                                        max_new_tokens: Math.ceil(data.text.length * 2) + 20 });
      postMessage({ type: "result", id: data.id, text: (out[0]?.translation_text || "").trim() });
    }
  } catch (e) {
    postMessage({ type: "error", id: data.id, message: String(e?.message || e) });
  }
};
