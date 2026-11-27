const recorderUrl = chrome.runtime.getURL("recorder.html");
const idle = { phase: "idle" };
const { default_title: defaultTitle, default_icon: defaultIcon } = chrome.runtime.getManifest().action;
const quietIcon = Object.fromEntries(Object.keys(defaultIcon).map(size => [size, `icons/quiet-${size}.png`]));
let actionState;
let operations = Promise.resolve();

function serialize(operation) {
  const result = operations.then(operation);
  operations = result.catch(() => {});
  return result;
}

async function hasRecorder() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [recorderUrl],
  });
  return contexts.length > 0;
}

async function toRecorder(command, data = {}) {
  const reply = await chrome.runtime.sendMessage({ target: "recorder", command, ...data });
  if (reply?.error) throw new Error(reply.error);
  return reply;
}

async function status(includeSpectrum = false) {
  return (await hasRecorder()) ? toRecorder("status", { includeSpectrum }) : idle;
}

async function start({ tabId }) {
  const current = await status();
  if (!["idle", "saved", "error"].includes(current.phase)) return current;

  const tab = Number.isInteger(tabId) ? await chrome.tabs.get(tabId).catch(() => undefined) : undefined;
  if (!tab) throw new Error("Откройте вкладку, звук которой хотите записать.");

  if (!(await hasRecorder())) {
    await chrome.offscreen.createDocument({
      url: "recorder.html",
      reasons: ["USER_MEDIA", "BLOBS", "WORKERS"],
      justification: "Capture tab audio, encode it in a worker, and keep the MP3 available for download.",
    });
  }

  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
  } catch (error) {
    console.warn("Could not capture tab", error);
    throw new Error("Эту вкладку не удалось открыть для записи. Перейдите на обычную страницу со звуком и откройте расширение снова.");
  }

  return toRecorder("start", { streamId, title: tab.title });
}

async function checkDownload(downloadId) {
  const [item] = await chrome.downloads.search({ id: downloadId });
  if (item?.state === "in_progress") return;
  await toRecorder("download-result", {
    downloadId,
    complete: item?.state === "complete",
  });
}

async function save() {
  if (!(await hasRecorder())) return idle;
  const file = await toRecorder("prepare-download");
  if (!file) return status();

  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url: file.url,
      filename: file.filename,
      conflictAction: "uniquify",
    });
  } catch (error) {
    console.warn("Could not download MP3", error);
    return toRecorder("download-result", { complete: false });
  }

  await toRecorder("download-id", { downloadId });
  // A short file can finish before its ID reaches the recorder.
  await checkDownload(downloadId);
  return status();
}

async function updateAction({ phase, hasSignal }) {
  const recording = phase === "recording";
  const quiet = recording && !hasSignal;
  const title = recording
    ? (quiet ? "WaveDeck — идёт запись, звука пока нет" : "WaveDeck — идёт запись, звук поступает")
    : defaultTitle;
  if (actionState === title) return;

  await Promise.all([
    chrome.action.setIcon({ path: quiet ? quietIcon : defaultIcon }),
    chrome.action.setBadgeBackgroundColor({ color: quiet ? "#5d504b" : "#ad361b" }),
    chrome.action.setBadgeText({ text: recording ? "REC" : "" }),
    chrome.action.setTitle({ title }),
  ]);
  actionState = title;
}

chrome.downloads.onChanged.addListener(({ id, state }) => {
  if (!state || state.current === "in_progress") return;
  serialize(async () => {
    const current = await status();
    if (current.phase === "downloading" && current.downloadId === id) {
      await checkDownload(id);
    }
  }).catch(console.warn);
});

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.target !== "background") return false;

  const handlers = {
    status,
    start,
    stop: async () => (await hasRecorder()) ? toRecorder("stop") : idle,
    save,
    "show-file": async () => {
      const current = await status();
      if (current.phase !== "saved") return current;
      const [item] = await chrome.downloads.search({ id: current.downloadId });
      if (!item?.exists) throw new Error("Файл перемещён или удалён. Проверьте список загрузок Chrome.");
      await chrome.downloads.show(current.downloadId);
      return current;
    },
    "recorder-changed": async () => {
      if (sender.url !== recorderUrl) return idle;
      const current = await status();
      await updateAction(current).catch(console.warn);
      return current.phase === "ready" ? save() : current;
    },
  };

  const handler = Object.hasOwn(handlers, message.command) && handlers[message.command];
  if (!handler) return false;

  const result = message.command === "status" ? status(true) : serialize(() => handler(message));
  result.then(
    (state) => reply({ state }),
    (error) => reply({ error: error.message }),
  );
  return true;
});
