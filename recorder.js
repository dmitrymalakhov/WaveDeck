const sampleRate = 48000;
const waveformLength = 52;
const spectrumLength = 24;
const signalThreshold = 10 ** (-55 / 20);
const silenceDelay = 800;
const tabFallback = "Текущая вкладка";
let state = { phase: "idle" };
let session;
let pendingFile;

function notifyChanged() {
  chrome.runtime.sendMessage({
    target: "background",
    command: "recorder-changed",
  }).catch(console.warn);
}

function publish(phase, details = {}) {
  state = { ...details, phase };
  notifyChanged();
  return state;
}

function trackSignal(recording, peak) {
  if (peak < signalThreshold) return;
  recording.lastSignalAt = performance.now();
  if (recording.signalTimer !== undefined) return;

  function checkForSilence() {
    const remaining = silenceDelay - (performance.now() - recording.lastSignalAt);
    if (remaining > 0) {
      recording.signalTimer = setTimeout(checkForSilence, remaining);
      return;
    }
    recording.signalTimer = undefined;
    if (session === recording && state.phase === "recording") notifyChanged();
  }

  recording.signalTimer = setTimeout(checkForSilence, silenceDelay);
  notifyChanged();
}

function createSpectrumReader(source) {
  const context = source.context;
  const splitter = context.createChannelSplitter(2);
  source.connect(splitter);
  const channels = [0, 1].map(index => {
    const analyser = new AnalyserNode(context, { fftSize: 4096, smoothingTimeConstant: 0.45 });
    splitter.connect(analyser, index);
    return { analyser, bins: new Float32Array(analyser.frequencyBinCount) };
  });

  const firstFrequency = 55;
  const lastFrequency = 16000;
  const binsPerHertz = channels[0].analyser.fftSize / context.sampleRate;
  const bandEdges = Array.from({ length: spectrumLength + 1 }, (_, index) => Math.ceil(
    firstFrequency * (lastFrequency / firstFrequency) ** (index / spectrumLength) * binsPerHertz,
  ));

  return () => {
    for (const { analyser, bins } of channels) analyser.getFloatFrequencyData(bins);
    const [left, right] = channels.map(channel => channel.bins);
    return bandEdges.slice(0, -1).map((first, index) => {
      let peak = -82;
      for (let bin = first; bin < bandEdges[index + 1]; bin += 1) {
        peak = Math.max(peak, left[bin], right[bin]);
      }
      return Math.min(1, (peak + 82) / 70);
    });
  };
}

function status({ includeSpectrum }) {
  if (state.phase !== "recording") return state;

  const hasSignal = session.signalTimer !== undefined;
  const peak = hasSignal ? Math.max(0, ...session.waveform.slice(-3)) : 0;
  const spectrum = hasSignal && includeSpectrum ? session.readSpectrum() : undefined;
  return { ...state, hasSignal, peak, spectrum };
}

function filenameFor(title, startedAt) {
  const date = new Date(startedAt);
  const pad = (value) => String(value).padStart(2, "0");
  const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-");
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join("-");
  const cleaned = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim();
  const label = Array.from(cleaned).slice(0, 48).join("").replace(/[. ]+$/, "");
  return `${day}_${time} — ${label || tabFallback}.mp3`;
}

function releaseAudio(recording) {
  clearTimeout(recording.signalTimer);
  recording.stream?.getTracks().forEach((track) => track.stop());
  recording.processor?.disconnect();
  if (recording.context && recording.context.state !== "closed") {
    recording.context.close().catch(console.warn);
  }
}

function fail(recording, message, error) {
  if (session !== recording) return state;
  if (error) console.warn("Audio recording failed", error);
  clearTimeout(recording.flushTimeout);
  releaseAudio(recording);
  recording.encoder?.terminate();
  session = undefined;
  return publish("error", { message });
}

function receiveFile(recording, { blob, frames }) {
  if (session !== recording) return;
  if (frames === 0) {
    fail(recording, "Запись получилась слишком короткой. Попробуйте ещё раз.");
    return;
  }

  pendingFile = {
    url: URL.createObjectURL(blob),
    filename: filenameFor(recording.title, recording.startedAt),
  };
  session = undefined;
  publish("ready", { title: recording.title, duration: frames / sampleRate, waveform: recording.waveform });
}

function openEncoder(recording) {
  return new Promise((resolve, reject) => {
    const encoder = new Worker("mp3-worker.js");
    recording.encoder = encoder;
    encoder.onmessage = ({ data }) => {
      if (data.type === "ready") {
        resolve();
      } else if (data.type === "file") {
        receiveFile(recording, data);
      } else if (data.type === "error") {
        fail(recording, "Не удалось создать MP3. Попробуйте записать ещё раз.", data.message);
      }
    };
    encoder.onerror = (error) => {
      reject(error);
      fail(recording, "Не удалось запустить запись. Попробуйте ещё раз.", error.message);
    };
  });
}

function endInput(recording) {
  if (session !== recording || recording.inputEnded) return;
  recording.inputEnded = true;
  clearTimeout(recording.flushTimeout);
  releaseAudio(recording);
  recording.encoder.postMessage({ type: "finish" });
}

function beginStop() {
  if (state.phase !== "recording") return state;
  const recording = session;
  publish("saving", {
    title: recording.title,
    duration: (Date.now() - recording.startedAt) / 1000,
    waveform: recording.waveform,
  });
  recording.processor.port.postMessage("finish");
  // A suspended audio device may stop dispatching rendering callbacks.
  recording.flushTimeout = setTimeout(() => endInput(recording), 1000);
  return state;
}

async function start({ streamId, title = tabFallback }) {
  if (!["idle", "saved", "error"].includes(state.phase)) return state;

  const recording = { title: title || tabFallback, waveform: [] };
  session = recording;
  publish("starting", { title: recording.title });

  try {
    recording.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId },
      },
      video: false,
    });

    const context = new AudioContext({ sampleRate, latencyHint: "interactive" });
    recording.context = context;
    const source = context.createMediaStreamSource(recording.stream);
    source.connect(context.destination);
    await context.resume();

    await Promise.all([
      context.audioWorklet.addModule("pcm-worklet.js"),
      openEncoder(recording),
    ]);

    const track = recording.stream.getAudioTracks()[0];
    if (track?.readyState !== "live") {
      return fail(recording, "Вкладка закрылась до начала записи. Откройте её и попробуйте ещё раз.");
    }

    const processor = new AudioWorkletNode(context, "tab-audio-pcm", {
      channelCount: 2,
      channelCountMode: "explicit",
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    recording.processor = processor;
    processor.port.onmessage = ({ data }) => {
      if (session !== recording || recording.inputEnded) return;
      if (data.left.length) {
        recording.waveform.push(data.peak);
        if (recording.waveform.length > waveformLength) recording.waveform.shift();
        if (state.phase === "recording") trackSignal(recording, data.peak);
        recording.encoder.postMessage(
          { type: "samples", left: data.left, right: data.right },
          [data.left.buffer, data.right.buffer],
        );
      }
      if (data.type === "end") endInput(recording);
    };
    processor.onprocessorerror = () => {
      beginStop();
      endInput(recording);
    };
    track.addEventListener("ended", beginStop, { once: true });

    recording.readSpectrum = createSpectrumReader(source);
    source.connect(processor);
    processor.connect(context.destination);
    recording.startedAt = Date.now();
    return publish("recording", { title: recording.title, startedAt: recording.startedAt });
  } catch (error) {
    return fail(recording, "Не удалось получить звук вкладки. Обновите страницу и попробуйте ещё раз.", error);
  }
}

function prepareDownload() {
  if (!["ready", "retry"].includes(state.phase)) return null;
  publish("downloading", { ...state, downloadId: null });
  return pendingFile;
}

function downloadResult({ downloadId = null, complete }) {
  if (state.phase !== "downloading" || state.downloadId !== downloadId) return state;

  const { title, duration, waveform } = state;
  if (complete) {
    URL.revokeObjectURL(pendingFile.url);
    pendingFile = undefined;
    return publish("saved", { title, duration, waveform, downloadId });
  }

  return publish("retry", { title, duration, waveform });
}

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message.target !== "recorder") return false;

  const handlers = {
    status,
    start,
    stop: beginStop,
    "prepare-download": prepareDownload,
    "download-id": ({ downloadId }) => {
      state = { ...state, downloadId };
      return state;
    },
    "download-result": downloadResult,
  };
  const handler = Object.hasOwn(handlers, message.command) && handlers[message.command];
  if (!handler) return false;

  Promise.resolve().then(() => handler(message)).then(reply, (error) => {
    console.warn("Recorder command failed", error);
    reply({ error: "Возникла ошибка при записи. Попробуйте ещё раз." });
  });
  return true;
});
