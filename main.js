// 핸드폰 회의록 변환기 — 화면, 녹음, 음성 구간 분리, 회의록 저장
import { buildMinutesDocx, analyzeTemplate } from "./docx.js";

// ---------------------------------------------------------------- 상수 (PC 버전과 동일)
const SAMPLE_RATE = 16000;
const BLOCK = 512;                 // 32ms
const PRE_ROLL_SEC = 0.3;          // 말 시작 전 포함할 오디오
const END_SILENCE_SEC = 0.7;       // 이 시간 이상 조용하면 문장 확정
const MAX_SEGMENT_SEC = 15.0;      // 한 구간 최대 길이
const MIN_SEGMENT_SEC = 0.4;       // 이보다 짧은 소리는 무시
const HALLUCINATIONS = ["시청해 주셔서 감사합니다", "시청해주셔서 감사합니다", "구독과 좋아요",
  "MBC 뉴스", "KBS 뉴스", "자막 제공", "Thank you for watching", "Thanks for watching",
  "자막 by", "구독 부탁"];

const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, "0");
const hms = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const sec2hms = (s) => `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(Math.floor(s % 60))}`;

// ---------------------------------------------------------------- 설정 (폰에 저장)
const settings = Object.assign(
  { departments: ["QA"], dept: "QA", engine: "auto", language: "auto", timestamps: true, sensitivity: 60,
    fontSize: 16 },
  JSON.parse(localStorage.getItem("pm-settings") || "{}"));
delete settings.model;   // 예전 설정(Whisper 모델 이름)은 쓰지 않음

// 인식 엔진: 폰은 '빠름'(Moonshine), PC는 '정확'(Whisper small)이 기본
const IS_PHONE = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
const ENGINE_NAME = { fast: "빠름", small: "정확" };
const currentEngine = () => (settings.engine === "auto" ? (IS_PHONE ? "fast" : "small") : settings.engine);
const loadKey = () => currentEngine();
const saveSettings = () => localStorage.setItem("pm-settings", JSON.stringify(settings));

// ---------------------------------------------------------------- 저장소 (IndexedDB)
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open("phone-minutes", 2);
  r.onupgradeneeded = () => {
    if (!r.result.objectStoreNames.contains("meetings")) r.result.createObjectStore("meetings", { keyPath: "id" });
    if (!r.result.objectStoreNames.contains("files")) r.result.createObjectStore("files");
  };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
async function store(mode, fn, name = "meetings") {
  const db = await dbp;
  return new Promise((res, rej) => {
    const tx = db.transaction(name, mode);
    const req = fn(tx.objectStore(name));
    tx.oncomplete = () => res(req?.result);
    tx.onerror = () => rej(tx.error);
  });
}
const allMeetings = () => store("readonly", (s) => s.getAll());
const putMeeting = (m) => store("readwrite", (s) => s.put(m));
const deleteMeeting = (id) => store("readwrite", (s) => s.delete(id));

const sanitizeDept = (d) => (d || "").trim().replace(/[<>:"/\\|?*]/g, "").replace(/ /g, "_");

async function nextRecordNo(dept, when = new Date()) {
  const day = `${when.getFullYear()}${pad(when.getMonth() + 1)}${pad(when.getDate())}`;
  dept = sanitizeDept(dept);
  const re = new RegExp(`^${dept.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-${day}-(\\d+)$`, "i");
  const used = (await allMeetings()).map((m) => re.exec(m.id)).filter(Boolean).map((m) => +m[1]);
  return `${dept}-${day}-${pad(Math.max(0, ...used) + 1)}`;
}

// ---------------------------------------------------------------- 음성인식 작업자
const worker = new Worker(new URL("./asr-worker.js", import.meta.url), { type: "module" });
let modelState = "none";     // none | loading | ready | error
let loadingModel = "";
let loadWaiters = [];
const jobs = new Map();
let jobId = 0;

worker.onmessage = ({ data }) => {
  if (data.type === "progress") {
    const pct = Math.floor((data.loaded / data.total) * 100);
    showProgress(pct);
    setBadge(`모델 준비 중 ${pct}%`);
    setStatus(`음성인식 모델 준비 중… ${pct}% (${(data.loaded / 1e6).toFixed(0)}/${(data.total / 1e6).toFixed(0)}MB)` +
      " — 처음 한 번은 인터넷으로 받습니다.");
  } else if (data.type === "ready") {
    modelState = "ready";
    localStorage.setItem("pm-ready-" + loadingModel, "1");
    showProgress(null);
    setBadge(`${ENGINE_NAME[data.engine]} 모드 · ${data.device === "webgpu" ? "GPU" : "CPU"}`);
    speed = [];
    setStatus(recording ? "듣는 중…" : "준비되었습니다.");
    loadWaiters.forEach((w) => w.res()); loadWaiters = [];
  } else if (data.type === "result" || data.type === "error") {
    const job = jobs.get(data.id);
    if (data.type === "result") noteSpeed(data.sec, data.audioSec);
    if (job) { jobs.delete(data.id); data.type === "result" ? job.res(data) : job.rej(new Error(data.message)); }
    else if (data.type === "error") {  // 모델 불러오기 실패
      modelState = "error";
      showProgress(null);
      setBadge("모델 오류");
      setStatus("모델을 불러오지 못했습니다: " + data.message + " (인터넷 연결을 확인하세요)");
      loadWaiters.forEach((w) => w.rej(new Error(data.message))); loadWaiters = [];
    }
  }
};

function ensureModel() {
  if (modelState === "ready" && loadingModel === loadKey()) return Promise.resolve();
  const p = new Promise((res, rej) => loadWaiters.push({ res, rej }));
  if (modelState !== "loading" || loadingModel !== loadKey()) {
    modelState = "loading";
    loadingModel = loadKey();
    setBadge("모델 불러오는 중");
    setStatus("음성인식 모델 불러오는 중…");
    worker.postMessage({ type: "load", engine: currentEngine() });
  }
  return p;
}

// 처리 속도: 최근 구간들의 (처리 시간 ÷ 말한 시간). 1보다 크면 말보다 늦게 따라감
let speed = [];
function noteSpeed(sec, audioSec) {
  if (!audioSec) return;
  speed.push([sec, audioSec]);
  if (speed.length > 8) speed.shift();
  const r = speed.reduce((a, [s]) => a + s, 0) / speed.reduce((a, [, x]) => a + x, 0);
  $("speed").textContent = `처리 속도: 말 1초에 ${r.toFixed(1)}초` + (r > 1 ? " (말보다 느림)" : "");
  $("speed").className = "speed " + (r > 1 ? "slow" : "ok");
  if (r > 1.3 && speed.length >= 4 && currentEngine() === "small" && !slowWarned) {
    slowWarned = true;
    banner("이 기기에서는 '정확' 모드가 느립니다. 설정 → 인식 모드를 '빠름'으로 바꾸면 훨씬 빨라집니다.");
  }
}
let slowWarned = false;

function reloadModel() {
  modelState = "none"; setBadge("모델 준비 전");
  if (localStorage.getItem("pm-ready-" + loadKey())) ensureModel().catch(() => {});
}

function transcribe(audio) {
  const id = ++jobId;
  const language = settings.language === "auto" ? null : settings.language;
  return new Promise((res, rej) => {
    jobs.set(id, { res, rej });
    worker.postMessage({ type: "transcribe", id, audio, language }, [audio.buffer]);
  });
}

// ---------------------------------------------------------------- 음성 구간 분리 (에너지 기반)
class Segmenter {
  constructor(onSegment, onLevel) {
    this.onSegment = onSegment; this.onLevel = onLevel || (() => {});
    this.blockSec = BLOCK / SAMPLE_RATE;
    this.preMax = Math.floor(PRE_ROLL_SEC / this.blockSec);
    this.pre = []; this.buf = []; this.inSpeech = false; this.silence = 0;
    this.noise = 0.005; this.samples = 0; this.segStart = 0;
  }
  push(block) {
    let s = 0;
    for (let i = 0; i < block.length; i++) s += block[i] * block[i];
    const rms = Math.sqrt(s / block.length);
    // 말소리 기준: 주변 소음의 3배 이상이면서, 감도 바로 정한 최소 크기 이상
    const thr = Math.max(this.noise * 3, vadFloor());
    const loud = rms > thr;
    this.onLevel(rms, thr, loud);
    this.samples += block.length;
    if (!this.inSpeech) {
      if (!loud) this.noise = 0.95 * this.noise + 0.05 * rms;
      this.pre.push(block);
      if (this.pre.length > this.preMax) this.pre.shift();
      if (loud) {
        this.inSpeech = true; this.buf = this.pre; this.pre = []; this.silence = 0;
        this.segStart = (this.samples - this.buf.length * BLOCK) / SAMPLE_RATE;
      }
      return;
    }
    this.buf.push(block);
    this.silence = loud ? 0 : this.silence + 1;
    const dur = this.buf.length * this.blockSec;
    if (this.silence * this.blockSec >= END_SILENCE_SEC || dur >= MAX_SEGMENT_SEC) this._emit();
  }
  _emit() {
    const dur = this.buf.length * this.blockSec;
    if (dur - this.silence * this.blockSec >= MIN_SEGMENT_SEC) {
      const out = new Float32Array(this.buf.length * BLOCK);
      this.buf.forEach((b, i) => out.set(b, i * BLOCK));
      this.onSegment(out, this.segStart);
    }
    this.inSpeech = false; this.buf = []; this.silence = 0;
  }
  flush() { if (this.inSpeech) this._emit(); }
}

// ---------------------------------------------------------------- 인식 대기열
const queue = [];
const NOISE_SCORE = -0.45;   // 정상 말소리 -0.01~-0.1, 잡음을 받아 적은 헛문장 -0.6 (시험값)
let skipped = 0;
function showSkipped() { $("skipped").textContent = skipped ? `잡음으로 보여 건너뛴 소리 ${skipped}개` : ""; }
let lastError = "";
let busy = false;
function enqueue(audio, label) {
  queue.push({ audio, label });
  updatePending();
  pump();
}
async function pump() {
  if (busy) return;
  busy = true;
  try {
    while (queue.length) {
      const { audio, label } = queue[0];
      updatePending();
      try {
        await ensureModel();
        const { text, lang, score } = await transcribe(audio);
        console.debug("인식", { text, lang, score });
        // 모델이 거의 확신하지 못한 결과 = 잡음을 억지로 받아 적은 것 → 버림
        if (score !== undefined && score < NOISE_SCORE) { skipped++; showSkipped(); }
        else if (text && !(text.length < 40 && HALLUCINATIONS.some((h) => text.includes(h)))) {
          await addEntry(label, text, lang);
        }
      } catch (e) {
        console.error("인식 오류", e);
        lastError = e.message;
        setStatus("인식 오류: " + e.message);
      }
      queue.shift();
    }
  } finally {
    busy = false;
    updatePending();
    if (!recording && !importing) setStatus(lastError ? "일부 구간 인식 오류: " + lastError
      : current ? "정지됨. [회의록 파일 저장]으로 파일을 받으세요." : "");
    lastError = "";
  }
}
function updatePending() {
  const n = queue.length;
  $("pending").hidden = n === 0;
  $("pending").textContent = n > 1 ? `인식 중… (대기 ${n - 1}개)` : "인식 중…";
}

// ---------------------------------------------------------------- 회의록 (현재)
let current = null;   // {id, dept, date, day, agenda, entries:[{t, lang, text}], createdAt}
let template = null;

// 회의록 양식: 사용자가 넣은 양식(.docx)을 이 폰에 저장해 두고 씀.
// (회사 양식이 공개 주소에 올라가지 않도록 앱에는 양식을 넣지 않음)
async function getTemplate() {
  if (!template) {
    const saved = await store("readonly", (s) => s.get("template"), "files");
    template = saved?.data || null;
    $("tplName").textContent = saved?.name || "아직 없음";
    $("tplCard").hidden = !!template;
  }
  return template;
}

async function chooseTemplate(file) {
  if (!file) return;
  try {
    const data = await file.arrayBuffer();
    const r = await analyzeTemplate(data);
    if (!r["회의내용"]) throw new Error("양식에서 '회의내용' 칸을 찾지 못했습니다. 표에 '회의내용' 이름표 칸을 두거나 {{회의내용}} 을 적어 주세요.");
    await store("readwrite", (s) => s.put({ name: file.name, data }, "template"), "files");
    template = null;
    await getTemplate();
    const NL = String.fromCharCode(10);
    alert("양식을 바꿨습니다." + NL + NL + Object.entries(r).map(([k, v]) => `${k}: ${v || "(없음 — 건너뜀)"}`).join(NL));
  } catch (e) {
    alert("양식을 쓸 수 없습니다: " + e.message);
  } finally {
    $("tplFile").value = "";
  }
}

function langTag(text, lang) {
  if (lang) return lang.toUpperCase();
  return /[가-힣]/.test(text) ? "KO" : "EN";
}
const lineOf = (e) => ({ text: `${settings.timestamps && e.t ? `[${e.t}] ` : ""}[${e.lang}] ${e.text}`, tr: e.tr });

async function addEntry(label, text, lang) {
  if (!current) return;
  const e = { t: label, lang: langTag(text, lang), text };
  current.entries.push(e);
  current.updatedAt = Date.now();
  await putMeeting(current);
  renderEntry(e, current.entries.length - 1);
  if (settings.translate) requestTranslation(current, e);
  $("count").textContent = `${current.entries.length}줄`;
  if (!summarizing) $("sumBtn").disabled = false;
  $("entries").lastElementChild?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function renderEntry(e, i) {
  const li = document.createElement("li");
  li.innerHTML = `<span class="meta"></span><div class="body"><span class="text" contenteditable="true"></span>` +
    `<div class="tr"></div></div><button class="del" title="삭제">×</button>`;
  trEl.set(e, li.querySelector(".tr"));
  showTranslation(e);
  li.querySelector(".meta").textContent = `${settings.timestamps && e.t ? e.t + " " : ""}${e.lang}`;
  const t = li.querySelector(".text");
  t.textContent = e.text;
  t.addEventListener("blur", async () => {   // 고친 내용 저장
    const v = t.textContent.trim();
    if (v !== e.text) {
      e.text = v; current.updatedAt = Date.now(); await putMeeting(current);
      if (settings.translate && e.tr !== undefined) requestTranslation(current, e);   // 고친 문장 다시 번역
    }
  });
  li.querySelector(".del").addEventListener("click", async () => {
    if (!confirm("이 줄을 지울까요?")) return;
    current.entries.splice(current.entries.indexOf(e), 1);
    await putMeeting(current);
    renderAll();
  });
  $("entries").appendChild(li);
}

function renderAll() {
  $("entries").innerHTML = "";
  $("recordNo").textContent = current ? current.id : "-";
  $("agenda").value = current ? current.agenda || "" : "";
  $("agenda").disabled = !current;
  $("saveBtn").disabled = !current;
  if (current) current.entries.forEach(renderEntry);
  $("summary").value = current?.summary || "";
  $("summary").disabled = !current;
  $("sumBtn").disabled = !current || !current.entries.length || summarizing;
  $("count").textContent = current ? `${current.entries.length}줄` : "";
  if (!current) showNextNo();
}

async function showNextNo() {
  if (!current) $("recordNo").textContent = "다음: " + await nextRecordNo(settings.dept);
}

async function createMeeting() {
  const now = new Date();
  const id = await nextRecordNo(settings.dept, now);
  current = {
    id, dept: sanitizeDept(settings.dept), createdAt: Date.now(), updatedAt: Date.now(),
    day: id.split("-").slice(-2, -1)[0],
    date: `${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(now.getDate())}`,  // 회의일자 YYYY.MM.DD
    agenda: "", entries: [],
  };
  await putMeeting(current);
  localStorage.setItem("pm-current", id);
  renderAll();
  renderHistory();
  $("agenda").focus();
  setStatus(`${id} 생성됨. 안건을 입력하고 [시작]을 누르세요.`);
  ensureModel().catch(() => {});
}

async function openMeeting(id) {
  const m = (await allMeetings()).find((x) => x.id === id);
  if (!m) return;
  current = m;
  localStorage.setItem("pm-current", id);
  renderAll();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function exportMeeting(m) {
  const tpl = await getTemplate();
  if (!tpl) {
    alert("회의록 양식이 아직 없습니다. 화면 위의 [양식 넣기]로 회사 회의록 양식(.docx)을 먼저 넣어 주세요.");
    window.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  const blob = await buildMinutesDocx(tpl, {
    record: m.id, date: m.date, agenda: m.agenda, lines: m.entries.map(lineOf), summary: m.summary,
  });
  const name = m.id + ".docx";
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare?.({ files: [file] }) && /Android|iPhone|iPad/i.test(navigator.userAgent)) {
    try { await navigator.share({ files: [file], title: name }); return; }
    catch (e) { if (e.name === "AbortError") return; }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
}

async function renderHistory() {
  const list = (await allMeetings()).sort((a, b) => b.createdAt - a.createdAt);
  const ul = $("history");
  ul.innerHTML = list.length ? "" : '<li class="muted">아직 없습니다.</li>';
  for (const m of list) {
    const li = document.createElement("li");
    li.innerHTML = `<span class="name"></span><button class="btn ghost small" data-a="open">열기</button>
      <button class="btn ghost small" data-a="save">저장</button><button class="btn ghost small" data-a="del">삭제</button>`;
    li.querySelector(".name").innerHTML = "";
    li.querySelector(".name").append(m.id, Object.assign(document.createElement("small"),
      { textContent: `${m.agenda || "(안건 없음)"} · ${m.entries.length}줄` }));
    li.querySelector('[data-a="open"]').onclick = () => openMeeting(m.id);
    li.querySelector('[data-a="save"]').onclick = () => exportMeeting(m).catch((e) => alert(e.message));
    li.querySelector('[data-a="del"]').onclick = async () => {
      if (!confirm(`${m.id} 회의록을 이 폰에서 지울까요? 되돌릴 수 없습니다.`)) return;
      await deleteMeeting(m.id);
      if (current?.id === m.id) { current = null; localStorage.removeItem("pm-current"); renderAll(); }
      renderHistory();
    };
    ul.appendChild(li);
  }
}

// ---------------------------------------------------------------- 녹음
let recording = false, importing = false;
let ctx = null, stream = null, node = null, seg = null, startedAt = 0, wakeLock = null;

async function startRecording() {
  if (summarizing) { alert("요약이 끝난 뒤에 녹음하세요."); return; }
  if (!current) await createMeeting();
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true },
    });
  } catch (e) {
    setStatus("마이크를 쓸 수 없습니다: " + (e.name === "NotAllowedError"
      ? "마이크 권한을 허용해 주세요 (브라우저 주소창 옆 설정 또는 폰 설정 > 앱 권한)." : e.message));
    return;
  }
  ctx = new AudioContext();
  await ctx.audioWorklet.addModule("recorder-worklet.js");
  const src = ctx.createMediaStreamSource(stream);
  node = new AudioWorkletNode(ctx, "recorder");
  startedAt = Date.now();
  seg = new Segmenter((audio, offset) => enqueue(audio, hms(new Date(startedAt + offset * 1000))), setLevel);
  node.port.onmessage = ({ data }) => seg.push(data);
  src.connect(node);
  // 일부 브라우저는 출력에 연결해야 처리기가 돌아감 (소리는 0으로)
  const mute = ctx.createGain(); mute.gain.value = 0; node.connect(mute).connect(ctx.destination);
  if (ctx.state === "suspended") await ctx.resume();
  recording = true;
  $("recBtn").textContent = "■ 정지"; $("recBtn").classList.add("on");
  $("newBtn").disabled = true; $("importLabel").classList.add("disabled");
  setStatus(modelState === "ready" ? "듣는 중…" : "듣는 중… (모델 준비가 끝나면 인식 결과가 나옵니다)");
  ensureModel().catch(() => {});
  try { wakeLock = await navigator.wakeLock?.request("screen"); } catch { /* 지원 안 함 */ }
}

async function stopRecording() {
  recording = false;
  seg?.flush();
  node?.disconnect();
  stream?.getTracks().forEach((t) => t.stop());
  await ctx?.close().catch(() => {});
  ctx = stream = node = null;
  setLevel(0);
  try { await wakeLock?.release(); } catch { /* 무시 */ }
  wakeLock = null;
  $("recBtn").textContent = "● 시작"; $("recBtn").classList.remove("on");
  $("newBtn").disabled = false; $("importLabel").classList.remove("disabled");
  setStatus(queue.length ? "남은 구간 인식 중…" : "정지됨. [회의록 파일 저장]으로 파일을 받으세요.");
}

// ---------------------------------------------------------------- 녹음 파일 불러오기
async function importFile(file) {
  if (!file) return;
  if (recording || importing) { alert("녹음/불러오기가 끝난 뒤에 다시 시도하세요."); $("importFile").value = ""; return; }
  if (!current) await createMeeting();
  importing = true;
  setStatus(`${file.name} 읽는 중…`);
  try {
    const buf = await file.arrayBuffer();
    const tmp = new AudioContext();
    const decoded = await tmp.decodeAudioData(buf);
    await tmp.close();
    const off = new OfflineAudioContext(1, Math.ceil(decoded.duration * SAMPLE_RATE), SAMPLE_RATE);
    const s = off.createBufferSource(); s.buffer = decoded; s.connect(off.destination); s.start();
    const pcm = (await off.startRendering()).getChannelData(0);
    setStatus(`${file.name} (${sec2hms(decoded.duration)}) 구간 나누는 중…`);
    const sg = new Segmenter((audio, offset) => enqueue(audio, sec2hms(offset)));
    for (let i = 0; i + BLOCK <= pcm.length; i += BLOCK) sg.push(pcm.slice(i, i + BLOCK));
    sg.flush();
    setStatus(`${file.name}: ${queue.length}개 구간 인식 중… (화면을 켜 둔 채 기다려 주세요)`);
  } catch (e) {
    setStatus("파일을 읽지 못했습니다: " + e.message);
  } finally {
    importing = false;
    $("importFile").value = "";
  }
}

// ---------------------------------------------------------------- 실시간 번역 (한국어↔영어)
let trWorker = null, trReady = false, trWaiters = [], trId = 0;
const trJobs = new Map();
let trPending = 0;

function startTrWorker() {
  if (trWorker) return;
  trWorker = new Worker(new URL("./translate-worker.js", import.meta.url), { type: "module" });
  trWorker.onmessage = async ({ data }) => {
    if (data.type === "progress") {
      const pct = Math.floor((data.loaded / data.total) * 100);
      $("trStatus").textContent = `번역 모델 준비 중… ${pct}% (${(data.loaded / 1e6).toFixed(0)}/${(data.total / 1e6).toFixed(0)}MB)` +
        " — 처음 한 번은 인터넷으로 받습니다.";
    } else if (data.type === "ready") {
      trReady = true;
      localStorage.setItem("pm-ready-translate", "1");
      updateTrStatus();
      trWaiters.forEach((w) => w.res()); trWaiters = [];
    } else if (data.type === "result" || data.type === "error") {
      const job = trJobs.get(data.id);
      trJobs.delete(data.id);
      trPending = Math.max(0, trPending - 1);
      if (job && data.type === "result" && job.e.text === job.text) {
        job.e.tr = data.text;
        job.m.updatedAt = Date.now();
        await putMeeting(job.m);
        showTranslation(job.e);
      } else if (data.type === "error" && !job) {
        $("trStatus").textContent = "번역 모델을 불러오지 못했습니다: " + data.message;
        trWaiters.forEach((w) => w.rej(new Error(data.message))); trWaiters = [];
      }
      updateTrStatus();
    }
  };
}

function ensureTranslator() {
  startTrWorker();
  if (trReady) return Promise.resolve();
  const p = new Promise((res, rej) => trWaiters.push({ res, rej }));
  if (trWaiters.length === 1) {
    $("trStatus").textContent = "번역 모델 불러오는 중…";
    trWorker.postMessage({ type: "load" });
  }
  return p;
}

function requestTranslation(m, e) {
  if (!e.text) return;
  startTrWorker();
  const id = ++trId;
  trJobs.set(id, { m, e, text: e.text });
  trPending++;
  e.tr = e.tr || "";
  showTranslation(e, true);
  trWorker.postMessage({ type: "translate", id, text: e.text, src: e.lang === "EN" ? "en" : "ko" });
  updateTrStatus();
}

const trEl = new WeakMap();   // 줄 → 번역 표시 칸 (화면 요소는 저장 데이터에 넣지 않음)
function showTranslation(e, waiting = false) {
  const el = trEl.get(e);
  if (!el) return;
  el.textContent = e.tr ? "→ " + e.tr : waiting ? "→ 번역 중…" : "";
  el.classList.toggle("wait", !e.tr && waiting);
}

function updateTrStatus() {
  if (!settings.translate) { $("trStatus").textContent = ""; return; }
  $("trStatus").textContent = trPending > 1 ? `번역 대기 ${trPending - 1}개` : trReady ? "번역 켜짐 (한국어↔영어)" : $("trStatus").textContent;
}

// ---------------------------------------------------------------- 회의 요약 (폰 안의 AI)
let sumWorker = null, summarizing = false;

function summarize() {
  if (!current || !current.entries.length || summarizing) return;
  if (current.summary?.trim() && !confirm("지금 요약을 새로 만든 요약으로 바꿀까요?")) return;
  if (recording) { alert("녹음을 정지한 뒤에 요약하세요."); return; }
  if (queue.length) { alert("음성 인식이 끝난 뒤에 요약하세요."); return; }
  const m = current;
  summarizing = true;
  $("sumBtn").disabled = true;
  $("sumStatus").textContent = "준비 중…";
  // 폰 메모리를 아끼려고 음성인식 모델을 잠시 내림 (다음 녹음 때 다시 불러옴)
  worker.postMessage({ type: "unload" });
  trWorker?.postMessage({ type: "unload" }); trReady = false;
  modelState = "none"; setBadge("모델 준비 전");
  sumWorker ||= new Worker(new URL("./summary-worker.js", import.meta.url), { type: "module" });
  const t0 = Date.now();
  sumWorker.onmessage = async ({ data }) => {
    if (data.type === "progress") {
      const pct = Math.floor((data.loaded / data.total) * 100);
      $("sumProgress").hidden = false;
      $("sumProgress").firstElementChild.style.width = pct + "%";
      $("sumStatus").textContent = `요약 모델 준비 중… ${pct}% (${(data.loaded / 1e6).toFixed(0)}/${(data.total / 1e6).toFixed(0)}MB) — 처음 한 번은 인터넷으로 받습니다.`;
    } else if (data.type === "stage") {
      $("sumProgress").hidden = true;
      $("sumStatus").textContent = data.text;
    } else if (data.type === "partial") {
      if (current === m) $("summary").value = data.text;
    } else if (data.type === "done" || data.type === "error") {
      summarizing = false;
      $("sumProgress").hidden = true;
      if (data.type === "done") {
        m.summary = data.text; m.updatedAt = Date.now();
        await putMeeting(m);
        if (current === m) $("summary").value = data.text;
        $("sumStatus").textContent = `요약 완료 (${Math.round((Date.now() - t0) / 1000)}초, ${data.device === "webgpu" ? "GPU" : "CPU"}). 확인 후 필요하면 고치세요.`;
      } else {
        $("sumStatus").textContent = "요약 실패: " + data.message;
        if (current === m) $("summary").value = m.summary || "";
      }
      $("sumBtn").disabled = !current || !current.entries.length;
    }
  };
  sumWorker.postMessage({ type: "summarize", agenda: m.agenda,
    lines: m.entries.map((e) => e.text).filter(Boolean) });
}

// ---------------------------------------------------------------- 화면 도우미
function setStatus(t) { $("status").textContent = t; }
function setBadge(t) { $("modelBadge").textContent = t; }
// 소리 막대: 작은 소리도 보이도록 데시벨(-60~-10dB) 눈금
const meterPos = (rms) => Math.min(1, Math.max(0, (20 * Math.log10(Math.max(rms, 1e-6)) + 60) / 50));
function setLevel(rms = 0, thr = vadFloor(), loud = false) {
  $("level").style.width = `${Math.round(meterPos(rms) * 100)}%`;
  $("level").classList.toggle("loud", loud);
  $("thr").style.left = `${(meterPos(thr) * 100).toFixed(1)}%`;
}

// 감도(0~100) → 말소리로 볼 최소 크기. 100=아주 민감(-50dB), 0=큰 소리만(-15dB). 기본 60
const vadFloor = () => Math.pow(10, (-50 + (100 - settings.sensitivity) * 0.35) / 20);
function showSensitivity() {
  $("sens").value = settings.sensitivity;
  $("sensVal").textContent = settings.sensitivity;
  if (!recording) setLevel(0);
}
function showProgress(pct) {
  $("progress").hidden = pct == null;
  if (pct != null) $("progress").firstElementChild.style.width = pct + "%";
}
function banner(t) { $("banner").hidden = !t; $("banner").textContent = t || ""; }

function fillDepts() {
  $("dept").innerHTML = "";
  for (const d of settings.departments) $("dept").append(new Option(d, d, false, d === settings.dept));
}

// ---------------------------------------------------------------- 연결
$("newBtn").onclick = () => {
  if (current && current.entries.length === 0 && !confirm("지금 회의록이 비어 있습니다. 새로 만들까요?")) return;
  createMeeting();
};
$("recBtn").onclick = () => (recording ? stopRecording() : startRecording());
$("saveBtn").onclick = async () => {
  if (!current) return;
  if (queue.length && !confirm(`아직 인식 중인 구간이 ${queue.length}개 있습니다. 지금까지 내용으로 저장할까요?`)) return;
  try { await exportMeeting(current); } catch (e) { alert("저장 실패: " + e.message); }
};
$("agenda").addEventListener("input", async () => {
  if (!current) return;
  current.agenda = $("agenda").value; current.updatedAt = Date.now();
  await putMeeting(current);
});
$("sumBtn").onclick = summarize;
$("summary").addEventListener("input", async () => {
  if (!current || summarizing) return;
  current.summary = $("summary").value; current.updatedAt = Date.now();
  await putMeeting(current);
});
$("importFile").addEventListener("change", (e) => importFile(e.target.files[0]));
$("dept").onchange = () => { settings.dept = $("dept").value; saveSettings(); showNextNo(); };
$("addDept").onclick = () => {
  const d = sanitizeDept(prompt("추가할 부서 이름 (예: QC, RA)") || "");
  if (!d) return;
  if (!settings.departments.includes(d)) settings.departments.push(d);
  settings.dept = d; saveSettings(); fillDepts(); showNextNo();
};
$("model").value = settings.engine;
$("model").onchange = () => {
  if (recording) { alert("녹음을 정지한 뒤에 바꾸세요."); $("model").value = settings.engine; return; }
  settings.engine = $("model").value; saveSettings();
  reloadModel();
};
// 언어 버튼 (녹음 중에도 바로 바꿀 수 있음 — 다음 문장부터 적용)
function showLang() {
  for (const b of document.querySelectorAll("#langBtns button")) b.classList.toggle("on", b.dataset.lang === settings.language);
}
for (const b of document.querySelectorAll("#langBtns button")) {
  b.onclick = () => { settings.language = b.dataset.lang; saveSettings(); showLang(); };
}
showLang();
$("translate").checked = !!settings.translate;
$("translate").onchange = () => {
  settings.translate = $("translate").checked; saveSettings();
  if (settings.translate) ensureTranslator().catch(() => {});
  else $("trStatus").textContent = "";
};
// 회의내용 글자 크기
function showFontSize() {
  $("fontSize").value = settings.fontSize;
  $("fontVal").textContent = settings.fontSize;
  $("entries").style.setProperty("--entry-size", settings.fontSize + "px");
}
$("fontSize").addEventListener("input", () => {
  settings.fontSize = +$("fontSize").value; saveSettings(); showFontSize();
});
showFontSize();
$("sens").addEventListener("input", () => {
  settings.sensitivity = +$("sens").value; saveSettings(); showSensitivity();
});
showSensitivity();
$("timestamps").checked = settings.timestamps;
$("timestamps").onchange = () => { settings.timestamps = $("timestamps").checked; saveSettings(); renderAll(); };
$("tplFile").addEventListener("change", (e) => chooseTemplate(e.target.files[0]));
$("loadModel").onclick = () => ensureModel().catch(() => {});
$("checkTpl").onclick = async () => {
  const tpl = await getTemplate();
  if (!tpl) { alert("회의록 양식이 아직 없습니다. [양식 넣기]로 먼저 넣어 주세요."); return; }
  const r = await analyzeTemplate(tpl);
  alert(Object.entries(r).map(([k, v]) => `${k}: ${v || "(없음 — 건너뜀)"}`).join("\n"));
};

document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState === "visible" && recording) {
    if (ctx?.state !== "running") await ctx?.resume().catch(() => {});
    try { wakeLock = await navigator.wakeLock?.request("screen"); } catch { /* 무시 */ }
  } else if (document.visibilityState === "hidden" && recording) {
    banner("녹음 중에 다른 앱으로 가거나 화면을 끄면 녹음이 멈출 수 있습니다. 회의 중에는 이 화면을 켜 두세요.");
  }
});

// ---------------------------------------------------------------- 시작
(async () => {
  fillDepts();
  getTemplate().catch(() => {});
  const id = localStorage.getItem("pm-current");
  if (id) current = (await allMeetings()).find((m) => m.id === id) || null;
  renderAll();
  renderHistory();
  $("recBtn").disabled = false;
  if (!window.isSecureContext || !navigator.mediaDevices) {
    banner("이 주소에서는 마이크를 쓸 수 없습니다. https:// 주소로 열어 주세요.");
  }
  if (localStorage.getItem("pm-ready-" + loadKey())) ensureModel().catch(() => {});
  if (settings.translate && localStorage.getItem("pm-ready-translate")) ensureTranslator().catch(() => {});
  navigator.storage?.persist?.().catch(() => {});   // 받은 모델이 저절로 지워지지 않게 요청
  // 오프라인 동작 + 빠른 인식(멀티스레드)을 위한 서비스워커
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").then(() => {
      if (!window.crossOriginIsolated && !sessionStorage.getItem("pm-coi")) {
        const reload = () => { sessionStorage.setItem("pm-coi", "1"); if (!recording) location.reload(); };
        if (navigator.serviceWorker.controller) reload();
        else navigator.serviceWorker.addEventListener("controllerchange", reload, { once: true });
      }
    }).catch(() => {});
  }
})();
