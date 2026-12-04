// 음성인식 전용 작업자(Web Worker) — 화면이 멈추지 않도록 Whisper를 여기서 돌립니다.
import { pipeline, env, Tensor } from "./vendor/transformers.min.js";
import { useOpfsCache } from "./opfs-cache.js";

env.allowLocalModels = false;            // 모델은 처음 한 번 인터넷에서 받아 폰에 저장(캐시)
env.useBrowserCache = true;
useOpfsCache(env);
env.backends.onnx.wasm.wasmPaths = {     // 실행 엔진은 앱에 포함된 파일 사용
  mjs: new URL("./vendor/ort-wasm-simd-threaded.asyncify.mjs", import.meta.url).href,
  wasm: new URL("./vendor/ort-wasm-simd-threaded.asyncify.wasm", import.meta.url).href,
};
env.backends.onnx.wasm.numThreads = self.crossOriginIsolated
  ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;

const MODEL_IDS = { base: "onnx-community/whisper-base", small: "onnx-community/whisper-small" };
let asr = null;
let loaded = "";

let device = "wasm";

async function pickDevice() {
  try {
    const adapter = await navigator.gpu?.requestAdapter();
    if (adapter) {
      const f16 = adapter.features.has("shader-f16");
      return { device: "webgpu", dtype: { encoder_model: f16 ? "fp16" : "fp32", decoder_model_merged: "q4" } };
    }
  } catch { /* GPU 없음 */ }
  return { device: "wasm", dtype: { encoder_model: "q4", decoder_model_merged: "q4" } };
}

async function load(model) {
  if (asr && loaded === model) return;
  if (asr) { await asr.dispose?.(); asr = null; }
  const files = {};
  // GPU(WebGPU)가 되면 약 10배 빠름. 안 되는 폰은 CPU(wasm)로.
  const opts = await pickDevice();
  device = opts.device;
  asr = await pipeline("automatic-speech-recognition", MODEL_IDS[model], {
    ...opts,
    progress_callback: (p) => {
      if (p.status === "progress" && p.total) {
        files[p.file] = [p.loaded, p.total];
        let a = 0, b = 0;
        for (const [l, t] of Object.values(files)) { a += l; b += t; }
        postMessage({ type: "progress", loaded: a, total: b });
      }
    },
  });
  loaded = model;
  // 첫 인식이 느리지 않도록 0.5초 무음으로 예열
  await asr(new Float32Array(8000), { language: "ko", task: "transcribe" });
}

/**
 * 한국어/영어 자동: 음성 분석(인코더)을 한 번만 돌린 뒤
 *  ① 첫 토큰으로 <|ko|> 와 <|en|> 중 더 그럴듯한 언어를 고르고 ② 그 언어로 받아쓴다.
 * (언어를 지정하지 않으면 라이브러리가 영어로 고정해 한국어가 영어로 번역되어 나옴)
 */
async function transcribeKoEn(audio) {
  const m = asr.model, gc = m.generation_config;
  const { input_features } = await asr.processor(audio);
  const out = await m.sessions.model.run({ input_features: input_features.ort_tensor });
  const enc = new Tensor(out.last_hidden_state);
  const sot = new Tensor("int64", BigInt64Array.from([BigInt(gc.decoder_start_token_id)]), [1, 1]);
  const { logits } = await m.forward({ encoder_outputs: enc, decoder_input_ids: sot });
  const V = logits.dims.at(-1), d = logits.data, base = d.length - V;
  const lang = d[base + gc.lang_to_id["<|ko|>"]] >= d[base + gc.lang_to_id["<|en|>"]] ? "ko" : "en";
  const ids = await m.generate({ inputs: input_features, encoder_outputs: enc,
                                 language: lang, task: "transcribe", max_new_tokens: 220 });
  const text = asr.tokenizer.batch_decode(ids, { skip_special_tokens: true })[0];
  return { text, lang };
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "unload") {
      if (asr) { await asr.dispose?.(); asr = null; loaded = ""; }
      return;
    }
    if (data.type === "load") {
      await load(data.model);
      postMessage({ type: "ready", threads: env.backends.onnx.wasm.numThreads, device });
    } else if (data.type === "transcribe") {
      const t0 = performance.now();
      let text, lang = data.language;
      if (!lang && data.audio.length <= 30 * 16000) {
        ({ text, lang } = await transcribeKoEn(data.audio));
      } else {
        const opts = { task: "transcribe", language: lang || "ko" };
        if (data.audio.length > 30 * 16000) { opts.chunk_length_s = 30; opts.stride_length_s = 5; }
        text = (await asr(data.audio, opts)).text;
        lang = opts.language;
      }
      postMessage({ type: "result", id: data.id, text: (text || "").trim(), lang,
                    sec: (performance.now() - t0) / 1000 });
    }
  } catch (e) {
    postMessage({ type: "error", id: data.id, message: String(e?.message || e) });
  }
};
