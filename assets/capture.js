// Collects the sound of a shared screen in pieces of about 20 ms. Silence is not sent.
registerProcessor('capture', class extends AudioWorkletProcessor {
  constructor() { super(); this.data = new Int16Array(1920); this.used = 0; }
  process([input]) {
    if (!input.length) return true;
    const left = input[0], right = input[1] || left;
    for (let i = 0; i < left.length; i++) {
      this.data[this.used++] = Math.max(-1, Math.min(1, left[i])) * 32767;
      this.data[this.used++] = Math.max(-1, Math.min(1, right[i])) * 32767;
      if (this.used < this.data.length) continue;
      if (this.data.some((v) => v)) this.port.postMessage(this.data.slice());
      this.used = 0;
    }
    return true;
  }
});
