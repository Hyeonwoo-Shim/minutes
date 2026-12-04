// 음성인식 전용 작업자(Web Worker) — 화면이 멈추지 않도록 인식을 여기서 돌립니다.
//
// 엔진 두 가지
//  - fast  : Moonshine (한국어 전용·영어 전용 모델). 말한 길이만큼만 계산해서 폰 CPU에서도 빠름.
//            한/영 자동이면 한국어 모델의 '확신도'가 낮을 때만 영어 모델로도 받아 적어 더 그럴듯한 쪽을 씀.
//  - small : Whisper small. 정확하지만 무거움 — GPU가 좋은 PC·고성능 폰용.
//            (Whisper는 2초짜리 말도 항상 30초 분량을 계산해서 폰 CPU에서는 매우 느림)
import { pipeline, env, Tensor, LogitsProcessor } from "./vendor/transformers.min.js";
import { useOpfsCache } from "./opfs-cache.js";

env.allowLocalModels = false;            // 모델은 처음 한 번 인터넷에서 받아 폰에 저장
env.useBrowserCache = true;
useOpfsCache(env);
env.backends.onnx.wasm.wasmPaths = {     // 실행 엔진은 앱에 포함된 파일 사용
  mjs: new URL("./vendor/ort-wasm-simd-threaded.asyncify.mjs", import.meta.url).href,
  wasm: new URL("./vendor/ort-wasm-simd-threaded.asyncify.wasm", import.meta.url).href,
};
env.backends.onnx.wasm.numThreads = self.crossOriginIsolated
  ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;

const IDS = {
  moonKo: "onnx-community/moonshine-tiny-ko-ONNX",
  moonEn: "onnx-community/moonshine-tiny-ONNX",
  small: "onnx-community/whisper-small",
};

let models = {};          // 불러온 파이프라인들
let loadedKey = "";
let device = "wasm";
let engine = "fast";

function progressReporter() {
  const files = {};
  return (p) => {
    if (p.status === "progress" && p.total) {
      files[p.name + p.file] = [p.loaded, p.total];
      let a = 0, b = 0;
      for (const [l, t] of Object.values(files)) { a += l; b += t; }
      postMessage({ type: "progress", loaded: a, total: b });
    }
  };
}

async function gpuOptions() {
  try {
    const adapter = await navigator.gpu?.requestAdapter();
    if (adapter) {
      const f16 = adapter.features.has("shader-f16");
      return { device: "webgpu", dtype: { encoder_model: f16 ? "fp16" : "fp32", decoder_model_merged: "q4" } };
    }
  } catch { /* GPU 없음 */ }
  return { device: "wasm", dtype: { encoder_model: "q4", decoder_model_merged: "q4" } };
}

async function unloadAll() {
  for (const m of Object.values(models)) await m?.dispose?.();
  models = {};
  loadedKey = "";
}

async function load(eng, language) {
  const key = eng + ":" + (language || "auto");
  if (loadedKey === key) return;
  await unloadAll();
  engine = eng;
  const progress_callback = progressReporter();
  const asr = (id, opts) => pipeline("automatic-speech-recognition", id, { ...opts, progress_callback });

  if (eng === "small") {
    const opts = await gpuOptions();
    device = opts.device;
    models.small = await asr(IDS.small, opts);
    await models.small(new Float32Array(8000), { language: "ko", task: "transcribe" });   // 예열
  } else {
    device = "wasm";   // Moonshine은 GPU보다 CPU가 빠름 (확인 완료)
    const cpu = { device: "wasm", dtype: "fp32" };
    if (language !== "en") models.moonKo = await asr(IDS.moonKo, cpu);
    if (language !== "ko") models.moonEn = await asr(IDS.moonEn, cpu);
    const warm = new Float32Array(8000);
    for (const m of [models.moonKo, models.moonEn]) if (m) await m(warm, { max_new_tokens: 4 });
  }
  loadedKey = key;
}

/**
 * Whisper로 한국어/영어 판별: 음성 분석(인코더) 한 번 + 첫 토큰에서 <|ko|> 와 <|en|> 비교.
 * withText=true 이면 같은 분석 결과로 받아쓰기까지 (Whisper small 엔진).
 */
async function whisperKoEn(p, audio, withText) {
  const m = p.model, gc = m.generation_config;
  const { input_features } = await p.processor(audio);
  const out = await m.sessions.model.run({ input_features: input_features.ort_tensor });
  const enc = new Tensor(out.last_hidden_state);
  const sot = new Tensor("int64", BigInt64Array.from([BigInt(gc.decoder_start_token_id)]), [1, 1]);
  const { logits } = await m.forward({ encoder_outputs: enc, decoder_input_ids: sot });
  const V = logits.dims.at(-1), d = logits.data, base = d.length - V;
  const lang = d[base + gc.lang_to_id["<|ko|>"]] >= d[base + gc.lang_to_id["<|en|>"]] ? "ko" : "en";
  if (!withText) return { lang };
  const ids = await m.generate({ inputs: input_features, encoder_outputs: enc,
                                 language: lang, task: "transcribe", max_new_tokens: 220 });
  return { lang, text: p.tokenizer.batch_decode(ids, { skip_special_tokens: true })[0] };
}

/** 받아 적는 동안 고른 글자들의 평균 확률(log)을 기록 — 0에 가까울수록 모델이 확신함 */
class ScoreTracker extends LogitsProcessor {
  constructor() { super(); this.sum = 0; this.n = 0; }
  _call(inputIds, logits) {
    const d = logits.data;
    let mx = -Infinity;
    for (let i = 0; i < d.length; i++) if (d[i] > mx) mx = d[i];
    let se = 0;
    for (let i = 0; i < d.length; i++) se += Math.exp(d[i] - mx);
    this.sum -= Math.log(se);   // 가장 높은 글자의 log 확률
    this.n++;
    return logits;
  }
  get score() { return this.n ? this.sum / this.n : -Infinity; }
}

/** 같은 문장이 되풀이되면(모델이 헛도는 경우) 한 번만 남김. 되풀이됐는지도 알려 줌 */
function dedupe(text) {
  const parts = text.split(/(?<=[.?!])\s+/).filter(Boolean);
  const out = [];
  for (const p of parts) if (!out.includes(p)) out.push(p);
  return { text: out.join(" "), repeated: out.length < parts.length };
}

async function moonshine(p, audio) {
  const sec = audio.length / 16000;
  const inputs = await p.processor(audio);
  const tracker = new ScoreTracker();
  // 기본 글자 수 제한이 작아 문장이 잘리므로 길이에 맞게 넉넉히
  const ids = await p.model.generate({ ...inputs, max_new_tokens: Math.ceil(sec * 20) + 10,
                                       logits_processor: [tracker] });
  const { text, repeated } = dedupe(p.tokenizer.batch_decode(ids, { skip_special_tokens: true })[0].trim());
  return { text, score: tracker.score - (repeated ? 0.3 : 0) };
}

const KO_SURE = -0.12;   // 한국어 확신도가 이보다 높으면 영어 모델은 돌리지 않음 (시험값: 한국어 -0.01~-0.05, 영어 발언 -0.2)

async function transcribe(audio, language) {
  const sec = audio.length / 16000;
  if (engine === "small") {
    const p = models.small;
    if (!language && sec <= 30) return whisperKoEn(p, audio, true);
    const opts = { task: "transcribe", language: language || "ko" };
    if (sec > 30) { opts.chunk_length_s = 30; opts.stride_length_s = 5; }
    return { lang: opts.language, text: (await p(audio, opts)).text };
  }
  // Moonshine
  if (language === "en") return { lang: "en", text: (await moonshine(models.moonEn, audio)).text };
  const ko = await moonshine(models.moonKo, audio);
  if (language === "ko" || ko.score >= KO_SURE) return { lang: "ko", text: ko.text };
  const en = await moonshine(models.moonEn, audio);
  return en.text && en.score > ko.score ? { lang: "en", text: en.text } : { lang: "ko", text: ko.text };
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "unload") {
      await unloadAll();
      return;
    }
    if (data.type === "load") {
      await load(data.engine, data.language);
      postMessage({ type: "ready", threads: env.backends.onnx.wasm.numThreads, device, engine });
    } else if (data.type === "transcribe") {
      const t0 = performance.now();
      const { text, lang } = await transcribe(data.audio, data.language);
      postMessage({ type: "result", id: data.id, text: (text || "").trim(), lang,
                    sec: (performance.now() - t0) / 1000, audioSec: data.audio.length / 16000 });
    }
  } catch (e) {
    postMessage({ type: "error", id: data.id, message: String(e?.message || e) });
  }
};
