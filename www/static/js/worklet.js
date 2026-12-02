// Posts each 128-frame input block to the main thread. Its output stays silent.
class Capture extends AudioWorkletProcessor {
  process([[input]]) {
    if (input) this.port.postMessage(input.slice());
    return true;
  }
}

// Buffered audio to start from, and the most to let build up before skipping ahead.
const START = sampleRate / 50; // 20 ms
const LIMIT = (3 * sampleRate) / 50; // 60 ms

// Plays samples posted from the main thread out of a one-second ring buffer.
class Playback extends AudioWorkletProcessor {
  buffer = new Float32Array(sampleRate);
  read = 0;
  write = 0;
  waiting = true;

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      for (const sample of data) this.buffer[this.write++ % this.buffer.length] = sample;
    };
  }

  process(inputs, [[output]]) {
    if (this.write - this.read > LIMIT) this.read = this.write - START;
    const available = this.write - this.read;
    this.waiting = available < output.length || (this.waiting && available < START);

    if (!this.waiting) {
      for (let i = 0; i < output.length; i++) output[i] = this.buffer[this.read++ % this.buffer.length];
    }
    return true;
  }
}

registerProcessor("capture", Capture);
registerProcessor("playback", Playback);
