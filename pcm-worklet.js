const batchFrames = 4608;

class TabAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.allocate();
    this.finished = false;
    this.port.onmessage = () => {
      this.finished = true;
      this.send("end");
    };
  }

  allocate() {
    this.left = new Int16Array(batchFrames);
    this.right = new Int16Array(batchFrames);
    this.used = 0;
    this.peak = 0;
  }

  send(type) {
    const left = this.left.subarray(0, this.used);
    const right = this.right.subarray(0, this.used);
    this.port.postMessage({ type, left, right, peak: this.peak }, [left.buffer, right.buffer]);
  }

  process(inputs, outputs) {
    if (this.finished) return false;

    const [left, right = left] = inputs[0];
    // The output remains silent. Playback uses a separate, direct connection.
    for (let frame = 0; frame < outputs[0][0].length; frame += 1) {
      const leftSample = left?.[frame] ?? 0;
      const rightSample = right?.[frame] ?? 0;
      this.peak = Math.max(this.peak, Math.abs(leftSample), Math.abs(rightSample));
      this.left[this.used] = toPcm(leftSample);
      this.right[this.used] = toPcm(rightSample);
      this.used += 1;
      if (this.used === batchFrames) {
        this.send("samples");
        this.allocate();
      }
    }

    return true;
  }
}

function toPcm(sample) {
  return Math.round(Math.max(-1, Math.min(1, sample)) * (sample < 0 ? 32768 : 32767));
}

registerProcessor("tab-audio-pcm", TabAudioProcessor);
