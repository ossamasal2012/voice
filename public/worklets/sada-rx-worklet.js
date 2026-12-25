class SadaRxProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 16384;
    this.ring = new Float32Array(this.capacity);
    this.writeIdx = 0;
    this.readIdx = 0;
    this.available = 0;
    this.targetFrames = 0;
    this.primed = false;
    this.lastSample = 0;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (msg && msg.type === 'jitter') {
        this.targetFrames = Math.max(0, Math.min(12, msg.frames | 0));
        if (this.targetFrames === 0) this.primed = true;
        return;
      }
      if (msg && msg.type === 'reset') {
        this.writeIdx = 0;
        this.readIdx = 0;
        this.available = 0;
        this.primed = this.targetFrames === 0;
        this.lastSample = 0;
        return;
      }
      if (msg instanceof Float32Array) {
        if (this.available + msg.length > this.capacity) {
          const maxKeep = Math.max(128, (this.targetFrames + 1) * 128);
          const excess = this.available + msg.length - maxKeep;
          if (excess > 0 && excess <= this.available) {
            this.readIdx = (this.readIdx + excess) % this.capacity;
            this.available -= excess;
          }
        }
        for (let i = 0; i < msg.length; i++) {
          this.ring[this.writeIdx] = msg[i];
          this.writeIdx = (this.writeIdx + 1) % this.capacity;
        }
        this.available += msg.length;
        if (!this.primed && this.available >= this.targetFrames * 128) {
          this.primed = true;
        }
      }
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const out = output[0];

    if (!this.primed || this.available < out.length) {
      for (let i = 0; i < out.length; i++) {
        this.lastSample *= 0.92;
        out[i] = this.lastSample;
      }
      if (output[1]) output[1].set(out);
      return true;
    }

    for (let j = 0; j < out.length; j++) {
      const s = this.ring[this.readIdx];
      this.readIdx = (this.readIdx + 1) % this.capacity;
      this.lastSample = s;
      out[j] = s;
    }
    this.available -= out.length;
    if (output[1]) output[1].set(out);
    return true;
  }
}

registerProcessor('sada-rx-processor', SadaRxProcessor);
