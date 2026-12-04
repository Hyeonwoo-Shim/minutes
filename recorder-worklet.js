// 마이크 소리를 16kHz로 낮춰 512개(32ms)씩 묶어 보내는 오디오 처리기
class Recorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;
    this.buf = new Float32Array(512);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    // 단순 평균 방식 다운샘플 (음성인식에 충분)
    while (this.pos < ch.length) {
      const start = Math.floor(this.pos), end = Math.min(ch.length, Math.floor(this.pos + this.ratio));
      let s = 0, c = 0;
      for (let i = start; i < Math.max(end, start + 1); i++) { s += ch[i]; c++; }
      this.buf[this.n++] = s / c;
      if (this.n === 512) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
      this.pos += this.ratio;
    }
    this.pos -= ch.length;
    return true;
  }
}
registerProcessor("recorder", Recorder);
