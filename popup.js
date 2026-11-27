const $ = (id) => document.getElementById(id);
const primary = $("primary");
const showFile = $("show-file");
const waveform = $("waveform");
const spectrum = $("spectrum");
const spectrumBars = Array.from({ length: 24 }, () => spectrum.appendChild(document.createElement("span")));
const inputMeter = $("input-meter");
const signalMeter = $("signal-meter");
const bars = Array.from({ length: 52 }, () => waveform.appendChild(document.createElement("span")));
const sourceTab = chrome.tabs.query({ active: true, currentWindow: true })
  .then(([tab]) => tab, () => undefined);
let sourceTitle;

const views = {
  loading: ["Проверяем состояние", "Включите звук во вкладке. Вы будете слышать его во время записи.", "Начать запись"],
  idle: ["Готово к записи", "Включите звук во вкладке. Вы будете слышать его во время записи.", "Начать запись", "start"],
  starting: ["Подключаем вкладку", "Звук останется слышен во время записи.", "Подключаемся…"],
  recording: ["Идёт запись", "Можно закрыть это окно или переключить вкладку.", "Остановить и сохранить", "stop"],
  saving: ["Готовим MP3", "Запись остановлена. Файл появится в загрузках Chrome.", "Сохраняем…"],
  ready: ["MP3 готов", "Файл готов к скачиванию.", "Сохранить MP3", "save"],
  downloading: ["Сохраняем MP3", "Файл появится в загрузках Chrome.", "Сохраняем…"],
  saved: ["MP3 сохранён", "Файл в загрузках Chrome.", "Новая запись", "start"],
  retry: ["Загрузка прервана", "Запись ещё доступна. Попробуйте сохранить её снова.", "Сохранить ещё раз", "save"],
  error: ["Запись не удалась", "", "Попробовать снова", "start"],
};

let state = { phase: "loading" };
let busy = false;
let notice = "";
let version = 0;

function send(command, details = {}) {
  return chrome.runtime.sendMessage({ target: "background", command, ...details }).then((reply) => {
    if (!reply || reply.error) throw new Error(reply?.error || "Связь с расширением потеряна. Откройте его снова.");
    return reply.state;
  });
}

function timeLabel(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const parts = [minutes, total % 60].map((value) => String(value).padStart(2, "0"));
  if (hours) parts.unshift(String(hours));
  return parts.join(":");
}

function setText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

function render() {
  const { phase, title, startedAt, duration, waveform: samples = [] } = state;
  const recording = phase === "recording";
  const [label, hint, buttonLabel, command] = views[phase];
  document.body.dataset.phase = phase;

  setText($("state"), label);
  setText($("hint"), hint);
  $("hint").hidden = !hint;
  const tabTitle = title || sourceTitle || "Текущая вкладка";
  setText($("tab-title"), tabTitle);
  $("tab-title").title = tabTitle;
  setText($("timer"), timeLabel(startedAt ? (Date.now() - startedAt) / 1000 : duration || 0));

  const offset = bars.length - samples.length;
  bars.forEach((bar, index) => {
    const peak = samples[index - offset] ?? 0;
    const level = peak > 0 ? (20 * Math.log10(peak) + 42) / 42 : 0;
    const height = Math.max(0.045, Math.min(1, level));
    bar.classList.toggle("lit", level > 0.045);
    bar.style.setProperty("--wave-height", height.toFixed(3));
  });

  waveform.hidden = recording;
  spectrum.hidden = !recording;
  inputMeter.hidden = !recording;
  if (recording) {
    spectrumBars.forEach((bar, index) => {
      const level = state.spectrum?.[index] ?? 0;
      bar.style.setProperty("--band-height", Math.max(0.045, level).toFixed(3));
      bar.classList.toggle("lit", level > 0.045);
    });

    const decibels = state.peak > 0 ? 20 * Math.log10(state.peak) : -55;
    signalMeter.value = Math.max(0, Math.min(1, (decibels + 55) / 55));
    inputMeter.classList.toggle("has-signal", Boolean(state.hasSignal));
    setText($("signal-status"), state.hasSignal ? "Звук поступает" : "Пока нет звука");
  }

  const error = notice || state.message || "";
  setText($("error"), error);
  $("error").hidden = !error;
  setText($("button-label"), buttonLabel);
  primary.dataset.command = command || "";
  primary.setAttribute("aria-disabled", String(busy || !command));
  showFile.hidden = phase !== "saved";
  showFile.disabled = busy;
}

async function run(command) {
  if (busy || !command) return;
  busy = true;
  notice = "";
  version += 1;
  render();

  try {
    const details = command === "start" ? { tabId: (await sourceTab)?.id } : {};
    state = await send(command, details);
  } catch (error) {
    notice = error.message;
  } finally {
    version += 1;
    busy = false;
    render();
  }
}

async function refresh() {
  const requestVersion = version;
  try {
    const updated = await send("status");
    if (requestVersion === version) {
      if (updated.phase !== state.phase) notice = "";
      state = updated;
    }
  } catch (error) {
    if (requestVersion === version) notice = error.message;
  } finally {
    render();
    setTimeout(refresh, state.phase === "recording" ? 90 : 260);
  }
}

primary.addEventListener("click", () => run(views[state.phase][3]));
showFile.addEventListener("click", () => run("show-file"));
sourceTab.then((tab) => {
  sourceTitle = tab?.title;
  render();
});
render();
refresh();
