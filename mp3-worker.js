importScripts("vendor/lame.min.js");

const sampleRate = 48000;
const bitRate = 192;
const blockSize = 1152;
const chunkSize = 96 * 1024;
const encoder = new lamejs.Mp3Encoder(2, sampleRate, bitRate);
const chunks = [];
let chunk = new Uint8Array(chunkSize);
let used = 0;
let frames = 0;

function append(bytes) {
  if (used + bytes.length > chunk.length) {
    chunks.push(chunk.subarray(0, used));
    chunk = new Uint8Array(chunkSize);
    used = 0;
  }
  chunk.set(bytes, used);
  used += bytes.length;
}

self.onmessage = ({ data }) => {
  try {
    if (data.type === "samples") {
      const { left, right } = data;
      frames += left.length;
      for (let start = 0; start < left.length; start += blockSize) {
        append(encoder.encodeBuffer(
          left.subarray(start, start + blockSize),
          right.subarray(start, start + blockSize),
        ));
      }
    } else if (data.type === "finish") {
      append(encoder.flush());
      chunks.push(chunk.subarray(0, used));
      self.postMessage({ type: "file", blob: new Blob(chunks, { type: "audio/mpeg" }), frames });
      self.close();
    }
  } catch (error) {
    self.postMessage({ type: "error", message: error.message });
    self.close();
  }
};

self.postMessage({ type: "ready" });
