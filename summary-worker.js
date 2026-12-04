// 회의 요약 작업자 — 폰 안에서 도는 작은 AI 언어 모델(Gemma 3 1B)로 요약. 인터넷 전송 없음.
import { pipeline, env, TextStreamer } from "./vendor/transformers.min.js";
import { useOpfsCache } from "./opfs-cache.js";

env.allowLocalModels = false;
env.useBrowserCache = true;
useOpfsCache(env);
env.backends.onnx.wasm.wasmPaths = {
  mjs: new URL("./vendor/ort-wasm-simd-threaded.asyncify.mjs", import.meta.url).href,
  wasm: new URL("./vendor/ort-wasm-simd-threaded.asyncify.wasm", import.meta.url).href,
};
env.backends.onnx.wasm.numThreads = self.crossOriginIsolated
  ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;

const MODEL = "onnx-community/gemma-3-1b-it-ONNX";
const CHUNK_CHARS = 3000;   // 긴 회의는 나눠서 요약한 뒤 다시 합침
let gen = null, device = "wasm";

async function load() {
  if (gen) return;
  let dtype = "q4";
  try {
    const adapter = await navigator.gpu?.requestAdapter();
    if (adapter) { device = "webgpu"; dtype = adapter.features.has("shader-f16") ? "q4f16" : "q4"; }
  } catch { /* GPU 없음 */ }
  const files = {};
  gen = await pipeline("text-generation", MODEL, {
    device, dtype,
    progress_callback: (p) => {
      if (p.status === "progress" && p.total) {
        files[p.file] = [p.loaded, p.total];
        let a = 0, b = 0;
        for (const [l, t] of Object.values(files)) { a += l; b += t; }
        postMessage({ type: "progress", loaded: a, total: b });
      }
    },
  });
}

const FORMAT = `형식(이 형식 그대로):
[주요 논의]
- 내용
[결정 사항]
- 내용
[할 일]
- 내용 (담당자·기한이 나오면 함께)

규칙:
- 반드시 한국어로 쓰세요. 영어 발언도 한국어로 옮겨 요약하세요.
- 녹취록에 없는 내용은 절대 만들지 마세요. 해당 내용이 없으면 "- 없음"이라고 쓰세요.
- 각 줄은 한 문장으로 짧게 쓰세요.
- 제목, #, ** 같은 꾸밈 기호는 쓰지 마세요.
- 날짜·기한·담당자는 녹취록에 나온 표현 그대로 쓰세요.`;

async function ask(prompt, maxTokens, onText) {
  const streamer = new TextStreamer(gen.tokenizer, {
    skip_prompt: true, skip_special_tokens: true, callback_function: onText,
  });
  const out = await gen([{ role: "user", content: prompt }], {
    max_new_tokens: maxTokens, do_sample: false, repetition_penalty: 1.1, streamer,
  });
  return out[0].generated_text.at(-1).content.trim();
}

/** AI가 붙이는 마크다운 기호(##, **, * 목록)를 걷어내 회의록에 맞는 평문으로 */
function tidy(text) {
  const out = [];
  for (let l of text.split("\n")) {
    l = l.replace(/\*\*/g, "").replace(/__/g, "").trim();
    if (!l || /^#+\s/.test(l) && !/\[.+\]/.test(l)) continue;      // 빈 줄, "## 회의록 요약" 같은 제목
    l = l.replace(/^#+\s*/, "").replace(/^[*•·]\s+/, "- ").replace(/^-\s+/, "- ");
    if (/^\[.+\]$/.test(l) && out.length) out.push("");             // 항목 사이 한 줄 띄움
    out.push(l);
  }
  return out.join("\n").trim();
}

function chunksOf(lines) {
  const chunks = [];
  let cur = "";
  for (const l of lines) {
    if (cur && cur.length + l.length > CHUNK_CHARS) { chunks.push(cur); cur = ""; }
    cur += l + "\n";
  }
  if (cur) chunks.push(cur);
  return chunks;
}

self.onmessage = async ({ data }) => {
  if (data.type !== "summarize") return;
  try {
    postMessage({ type: "stage", text: "요약 모델 불러오는 중…" });
    await load();
    const agenda = data.agenda ? `안건: ${data.agenda}\n` : "";
    const chunks = chunksOf(data.lines);
    let source = chunks[0];
    if (chunks.length > 1) {   // 긴 회의: 부분별 핵심 메모 → 최종 요약
      const notes = [];
      for (let i = 0; i < chunks.length; i++) {
        postMessage({ type: "stage", text: `긴 회의라 나눠서 읽는 중… (${i + 1}/${chunks.length})` });
        notes.push(await ask(
          `다음은 회의 녹취록의 일부입니다. 논의 내용, 결정 사항, 할 일을 빠짐없이 한국어 메모(- 로 시작)로 정리하세요. ` +
          `녹취록에 없는 내용은 쓰지 마세요.\n\n${agenda}녹취록:\n${chunks[i]}`, 350, () => {}));
      }
      source = notes.join("\n");
    }
    postMessage({ type: "stage", text: "요약 작성 중…" });
    let live = "";
    const summary = await ask(
      `당신은 회의록 작성 도우미입니다. 아래 ${chunks.length > 1 ? "회의 메모" : "회의 녹취록"}를 읽고 요약하세요.\n\n` +
      `${FORMAT}\n\n${agenda}${chunks.length > 1 ? "회의 메모" : "녹취록"}:\n${source}`, 600,
      (t) => { live += t; postMessage({ type: "partial", text: tidy(live) }); });
    postMessage({ type: "done", id: data.id, text: tidy(summary), device });
  } catch (e) {
    postMessage({ type: "error", id: data.id, message: String(e?.message || e) });
  }
};
