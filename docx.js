// 회의록 양식(.docx)을 채워 새 파일을 만든다. (PC 버전 minutes.py 와 같은 규칙)
//  1) 자리표시: {{기록번호}} {{회의일자}} {{안건}} {{회의내용}}
//  2) 자동 인식: 표의 이름표 칸('기록번호', '회의일자', '회의주제', '회의내용' 등) 오른쪽 칸, 없으면 아래 칸
// '회의내용' 위치는 반드시 있어야 하고, 나머지는 없으면 건너뜀.
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const FONT = "맑은 고딕";

const SYNONYMS = {
  record: ["기록번호", "회의록번호", "문서번호", "관리번호", "recordno", "minutesno",
           "documentno", "docno", "recordnumber", "번호"],
  date: ["회의일자", "회의일시", "회의날짜", "일자", "일시", "날짜", "meetingdate", "date"],
  agenda: ["회의안건", "안건", "회의주제", "회의제목", "주제", "제목", "agenda", "subject", "title"],
  details: ["회의내용", "논의내용", "토의내용", "협의내용", "회의록내용", "주요내용", "내용",
            "meetingdetails", "minutesofmeeting", "discussion", "details", "minutes"],
  summary: ["회의요약", "요약", "회의결과", "결론", "summary", "conclusion"],
};
const PLACEHOLDERS = {
  record: ["기록번호", "번호", "record"],
  date: ["회의일자", "일자", "날짜", "date"],
  agenda: ["안건", "agenda"],
  details: ["회의내용", "내용", "details"],
  summary: ["요약", "회의요약", "summary"],
};
const PH_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;

const norm = (t) => (t || "").replace(/[\s.:：\-()[\]/·_*#※]/g, "").toLowerCase();
const kids = (el, name) => Array.from(el.childNodes).filter((n) => n.namespaceURI === W && n.localName === name);
const all = (el, name) => Array.from(el.getElementsByTagNameNS(W, name));
const textOf = (el) => all(el, "t").map((t) => t.textContent).join("");
const firstLine = (el) => kids(el, "p").map(textOf).find((s) => s.trim()) || textOf(el);

function labelField(text) {
  const n = norm(text);
  if (!n || n.length > 40) return null;
  let best = null;
  for (const [field, words] of Object.entries(SYNONYMS)) {
    const prio = words.findIndex((w) => n.startsWith(w));
    if (prio >= 0 && (!best || prio < best[1])) best = [field, prio];
  }
  return best;
}

// ---------------------------------------------------------------- 글자(run) 만들기
function makeRun(doc, text, { bold = false, color = null } = {}) {
  const r = doc.createElementNS(W, "w:r");
  const rPr = doc.createElementNS(W, "w:rPr");
  const fonts = doc.createElementNS(W, "w:rFonts");
  for (const a of ["ascii", "hAnsi", "eastAsia", "cs"]) fonts.setAttributeNS(W, "w:" + a, FONT);
  rPr.appendChild(fonts);
  if (bold) { rPr.appendChild(doc.createElementNS(W, "w:b")); rPr.appendChild(doc.createElementNS(W, "w:bCs")); }
  if (color) { const c = doc.createElementNS(W, "w:color"); c.setAttributeNS(W, "w:val", color); rPr.appendChild(c); }
  for (const tag of ["sz", "szCs"]) { const s = doc.createElementNS(W, "w:" + tag); s.setAttributeNS(W, "w:val", "18"); rPr.appendChild(s); }
  r.appendChild(rPr);
  const t = doc.createElementNS(W, "w:t");
  t.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
  t.textContent = text;
  r.appendChild(t);
  return r;
}

/** 회의내용 한 줄: "원문" 또는 {text, tr} (tr = 번역, 같은 문단에 줄바꿈 후 파란 글씨) */
function appendLine(p, item, afterRun = null) {
  const doc = p.ownerDocument;
  const { text, tr } = typeof item === "string" ? { text: item } : item;
  const runs = [];
  if (!afterRun) runs.push(makeRun(doc, text));
  if (tr) {
    const br = doc.createElementNS(W, "w:r");
    br.appendChild(doc.createElementNS(W, "w:br"));
    runs.push(br, makeRun(doc, "→ " + tr, { color: "1F4E79" }));
  }
  let anchor = afterRun;
  for (const r of runs) {
    if (anchor) { anchor.parentNode.insertBefore(r, anchor.nextSibling); anchor = r; } else p.appendChild(r);
  }
}

function setRunText(run, text) {
  for (const c of Array.from(run.childNodes)) if (c.localName !== "rPr") run.removeChild(c);
  const t = run.ownerDocument.createElementNS(W, "w:t");
  t.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
  t.textContent = text;
  run.appendChild(t);
}

const PPR_AFTER_SPACING = ["ind", "contextualSpacing", "mirrorIndents", "suppressOverlap", "jc",
  "textDirection", "textAlignment", "textboxTightWrap", "outlineLvl", "divId", "cnfStyle", "rPr", "sectPr", "pPrChange"];

function singleSpacing(p) {  // 줄 간격 1줄
  const doc = p.ownerDocument;
  let pPr = kids(p, "pPr")[0];
  if (!pPr) { pPr = doc.createElementNS(W, "w:pPr"); p.insertBefore(pPr, p.firstChild); }
  let sp = kids(pPr, "spacing")[0];
  if (!sp) {
    sp = doc.createElementNS(W, "w:spacing");
    const after = Array.from(pPr.childNodes).find((n) => PPR_AFTER_SPACING.includes(n.localName));
    pPr.insertBefore(sp, after || null);
  }
  sp.setAttributeNS(W, "w:line", "240");
  sp.setAttributeNS(W, "w:lineRule", "auto");
}

function clearParagraph(p) {
  for (const c of Array.from(p.childNodes)) if (c.localName !== "pPr") p.removeChild(c);
}

function emptyCopy(p) {
  const n = p.cloneNode(true);
  clearParagraph(n);
  return n;
}

// ---------------------------------------------------------------- 기록 위치
class CellTarget {
  constructor(tc, desc) { this.tc = tc; this.desc = desc; }
  _clear() {
    const paras = kids(this.tc, "p");
    let first = paras[0];
    if (!first) { first = this.tc.ownerDocument.createElementNS(W, "w:p"); this.tc.appendChild(first); }
    paras.slice(1).forEach((p) => this.tc.removeChild(p));
    clearParagraph(first);
    return first;
  }
  set(text, opt) { const p = this._clear(); if (text) p.appendChild(makeRun(p.ownerDocument, text, opt)); }
  setLines(lines) {
    const first = this._clear();
    let prev = null;
    for (const line of lines) {
      const p = prev ? emptyCopy(first) : first;
      if (prev) prev.parentNode.insertBefore(p, prev.nextSibling);
      singleSpacing(p);
      appendLine(p, line);
      prev = p;
    }
  }
}

class PlaceholderTarget {
  constructor(p, run, desc) { this.p = p; this.run = run; this.desc = desc; }
  set(text) { setRunText(this.run, text || ""); }
  setLines(lines) {
    const first = lines[0] || "";
    setRunText(this.run, typeof first === "string" ? first : first.text);
    appendLine(this.p, first, this.run);   // 첫 줄의 번역
    let prev = this.p;
    for (const line of lines.slice(1)) {
      const p = emptyCopy(this.p);
      singleSpacing(p);
      appendLine(p, line);
      prev.parentNode.insertBefore(p, prev.nextSibling);
      prev = p;
    }
  }
}

function splitOutPlaceholder(p, phText) {
  const runs = kids(p, "r");
  let r = runs.find((x) => textOf(x).includes(phText));
  let before, after;
  if (r) {
    [before, after] = splitOnce(textOf(r), phText);
  } else {  // 여러 run 에 걸쳐 있으면 첫 run 으로 합침
    const full = runs.map(textOf).join("");
    runs.slice(1).forEach((x) => p.removeChild(x));
    r = runs[0];
    [before, after] = splitOnce(full, phText);
  }
  setRunText(r, before);
  const ph = r.cloneNode(true);
  r.parentNode.insertBefore(ph, r.nextSibling);
  setRunText(ph, "");
  if (after) {
    const tail = r.cloneNode(true);
    setRunText(tail, after);
    ph.parentNode.insertBefore(tail, ph.nextSibling);
  }
  if (!before) r.parentNode.removeChild(r);
  return ph;
}

function splitOnce(s, sep) {
  const i = s.indexOf(sep);
  return [s.slice(0, i), s.slice(i + sep.length)];
}

function gridIndex(tr, tc) {
  let g = 0;
  for (const c of kids(tr, "tc")) {
    if (c === tc) return g;
    const span = c.getElementsByTagNameNS(W, "gridSpan")[0];
    g += span ? parseInt(span.getAttributeNS(W, "val") || span.getAttribute("w:val"), 10) || 1 : 1;
  }
  return -1;
}

function cellAtGrid(tr, g) {
  let pos = 0;
  for (const c of kids(tr, "tc")) {
    const span = c.getElementsByTagNameNS(W, "gridSpan")[0];
    const w = span ? parseInt(span.getAttributeNS(W, "val") || span.getAttribute("w:val"), 10) || 1 : 1;
    if (g >= pos && g < pos + w) return c;
    pos += w;
  }
  return null;
}

function isVMergeContinue(tc) {
  const tcPr = kids(tc, "tcPr")[0];
  const vm = tcPr && kids(tcPr, "vMerge")[0];
  if (!vm) return false;
  const v = vm.getAttributeNS(W, "val") || vm.getAttribute("w:val");
  return v !== "restart";
}

function findTargets(parts) {
  const targets = {};
  // 1) 자리표시
  for (const { doc } of parts) {
    for (const p of all(doc, "p")) {
      const text = textOf(p);
      if (!text.includes("{{")) continue;
      for (const m of text.matchAll(PH_RE)) {
        const key = norm(m[1]);
        for (const [field, names] of Object.entries(PLACEHOLDERS)) {
          if (!targets[field] && names.map(norm).includes(key)) {
            targets[field] = new PlaceholderTarget(p, splitOutPlaceholder(p, m[0]), `자리표시 ${m[0]}`);
          }
        }
      }
    }
  }
  // 2) 표의 이름표 자동 인식 (본문 표 먼저, 그다음 머리글/바닥글)
  const cands = {};
  for (const { doc, where } of parts) {
    all(doc, "tbl").forEach((tbl, ti) => {
      const rows = kids(tbl, "tr");
      rows.forEach((tr, ri) => {
        const cells = kids(tr, "tc");
        cells.forEach((tc, ci) => {
          const hit = labelField(textOf(tc));
          if (!hit) return;
          const [field, prio] = hit;
          let value = null, side = "";
          if (ci + 1 < cells.length && !labelField(textOf(cells[ci + 1]))) {
            value = cells[ci + 1]; side = "오른쪽";
          } else if (ri + 1 < rows.length) {
            const below = cellAtGrid(rows[ri + 1], gridIndex(tr, tc));
            if (below && !isVMergeContinue(below) && !labelField(textOf(below))) { value = below; side = "아래"; }
          }
          if (value) {
            (cands[field] ||= []).push({ prio, order: (cands[field] || []).length, tc: value,
              desc: `${where === "본문" ? `표${ti + 1}` : where + " 표"}의 '${firstLine(tc).trim()}' ${side} 칸` });
          }
        });
      });
    });
  }
  const used = Object.values(targets).filter((t) => t instanceof CellTarget).map((t) => t.tc);
  for (const field of ["details", "record", "date", "agenda", "summary"]) {
    if (targets[field]) continue;
    const list = (cands[field] || []).sort((a, b) => a.prio - b.prio || a.order - b.order);
    const c = list.find((c) => !used.includes(c.tc));
    if (c) { targets[field] = new CellTarget(c.tc, c.desc); used.push(c.tc); }
  }
  return targets;
}

async function loadParts(templateBuf) {
  const zip = await JSZip.loadAsync(templateBuf);
  const names = ["word/document.xml",
    ...Object.keys(zip.files).filter((n) => /^word\/header\d*\.xml$/.test(n)).sort(),
    ...Object.keys(zip.files).filter((n) => /^word\/footer\d*\.xml$/.test(n)).sort()];
  const parts = [];
  for (const name of names) {
    const xml = await zip.file(name).async("string");
    const where = name.includes("header") ? "머리글" : name.includes("footer") ? "바닥글" : "본문";
    parts.push({ name, where, doc: new DOMParser().parseFromString(xml, "application/xml") });
  }
  return { zip, parts };
}

/** 양식 점검: {기록번호: 위치설명|null, ...} */
export async function analyzeTemplate(templateBuf) {
  const { parts } = await loadParts(templateBuf);
  const t = findTargets(parts);
  const names = { record: "기록번호", date: "회의일자", agenda: "안건", details: "회의내용", summary: "요약" };
  return Object.fromEntries(Object.entries(names).map(([k, v]) => [v, t[k]?.desc || null]));
}

/**
 * 양식을 채운 회의록 Blob 을 만든다. lines = ["[10:00:00] [KO] ...", ...]
 * summary(요약)는 양식에 '요약' 칸·{{요약}} 이 있으면 거기에, 없으면 회의내용 맨 앞에 넣는다.
 */
export async function buildMinutesDocx(templateBuf, { record, date, agenda, lines, summary }) {
  const { zip, parts } = await loadParts(templateBuf);
  const t = findTargets(parts);
  if (!t.details) throw new Error("양식에서 '회의내용'을 기록할 위치를 찾지 못했습니다.");
  t.record?.set(record, { bold: true });
  t.date?.set(date);
  if (t.agenda) t.agenda.set((agenda || "").trim());
  const sumLines = (summary || "").split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
  if (sumLines.length && t.summary) {
    t.summary.setLines(sumLines);
  } else if (sumLines.length) {
    lines = ["■ 회의 요약", ...sumLines, "", "■ 회의 내용", ...lines];
  }
  t.details.setLines(lines.length ? lines : [""]);
  const ser = new XMLSerializer();
  for (const { name, doc } of parts) zip.file(name, ser.serializeToString(doc));
  return zip.generateAsync({
    type: "blob", compression: "DEFLATE",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  });
}
