// Dual-language offline OCR worker (Russian + optional English/Math) built on tesseract-wasm.
// Supports fast PSM 11 line-box location, crisp upscaled RGBA OCR (with rusOnly fast path),
// and full-frame BGRA OCR.
const { parentPort } = require("node:worker_threads");
const { readFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { gunzipSync } = require("node:zlib");

// Convert Electron BGRA bitmap -> clean RGBA dark-ink-on-light-paper for Tesseract.
function prepareForOcr(bgra, width, height) {
  const count = width * height;
  const rgba = new Uint8Array(count * 4);
  let lumSum = 0;

  const gray = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const k = i * 4;
    const b = bgra[k];
    const g = bgra[k + 1];
    const r = bgra[k + 2];
    const y = (r * 30 + g * 59 + b * 11) / 100;
    gray[i] = y;
    lumSum += y;
  }

  const avgLum = lumSum / Math.max(1, count);
  const invert = avgLum < 118;

  for (let i = 0; i < count; i++) {
    let v = invert ? 255 - gray[i] : gray[i];
    if (v > 225) v = 255;
    else if (v < 90) v = Math.max(0, Math.round(v * 0.72));
    else v = Math.min(255, Math.max(0, Math.round((v - 20) * 1.12)));

    const k = i * 4;
    rgba[k] = v;
    rgba[k + 1] = v;
    rgba[k + 2] = v;
    rgba[k + 3] = 255;
  }
  return { data: rgba, width, height, inverted: invert };
}

let wasmBinaryCache = null;
let rusEngine = null;
let engEngine = null;
let rusLoading = null;
let engLoading = null;

async function getWasmBinary() {
  if (wasmBinaryCache) return wasmBinaryCache;
  const { supportsFastBuild } = await import("tesseract-wasm");
  const wasmName = supportsFastBuild()
    ? "tesseract-core.wasm"
    : "tesseract-core-fallback.wasm";
  wasmBinaryCache = readFileSync(
    join(dirname(require.resolve("tesseract-wasm")), wasmName),
  );
  return wasmBinaryCache;
}

async function getRusEngine() {
  if (rusEngine) return rusEngine;
  if (!rusLoading) {
    rusLoading = (async () => {
      const { createOCREngine } = await import("tesseract-wasm");
      const wasmBinary = await getWasmBinary();
      const rusModel = gunzipSync(
        readFileSync(
          require.resolve("@tesseract.js-data/rus/4.0.0_best_int/rus.traineddata.gz"),
        ),
      );
      const rus = await createOCREngine({ wasmBinary });
      rus.loadModel(rusModel);
      rus.setVariable("tessedit_pageseg_mode", "6");
      rus.setVariable("textord_tabfind_vertical_text", "0");
      rusEngine = rus;
      rusLoading = null;
      return rus;
    })().catch((err) => {
      rusLoading = null;
      throw err;
    });
  }
  return rusLoading;
}

async function getEngEngine() {
  if (engEngine) return engEngine;
  if (!engLoading) {
    engLoading = (async () => {
      const { createOCREngine } = await import("tesseract-wasm");
      const wasmBinary = await getWasmBinary();
      const engModel = gunzipSync(
        readFileSync(
          require.resolve("@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz"),
        ),
      );
      const eng = await createOCREngine({ wasmBinary });
      eng.loadModel(engModel);
      eng.setVariable("tessedit_pageseg_mode", "6");
      eng.setVariable("textord_tabfind_vertical_text", "0");
      engEngine = eng;
      engLoading = null;
      return eng;
    })().catch((err) => {
      engLoading = null;
      throw err;
    });
  }
  return engLoading;
}

async function getEngines(needEng = true) {
  const rus = await getRusEngine();
  const eng = needEng ? await getEngEngine() : null;
  return { rus, eng };
}

function resetRus() {
  const cur = rusEngine;
  rusEngine = null;
  try { cur?.destroy(); } catch {}
}

function resetEng() {
  const cur = engEngine;
  engEngine = null;
  try { cur?.destroy(); } catch {}
}

async function runLocate(job) {
  const t0 = Date.now();
  const rus = await getRusEngine();
  const img = { data: job.data, width: job.width, height: job.height };
  try {
    rus.setVariable("tessedit_pageseg_mode", job.psm || "11");
    rus.loadImage(img);
    const rawBoxes = rus.getTextBoxes("line") || [];
    const boxes = rawBoxes
      .filter((b) => b && b.text && b.text.trim().length > 0)
      .map((b) => ({ rect: b.rect, text: b.text.trim(), confidence: b.confidence }));
    return { boxes, ms: Date.now() - t0 };
  } catch {
    resetRus();
    throw new Error("Line locator OCR failed");
  } finally {
    try { rus.clearImage?.(); } catch {}
  }
}

async function runOcrRgba(job) {
  const t0 = Date.now();
  const needEng = !job.rusOnly;
  const { rus, eng } = await getEngines(needEng);
  const img = { data: job.data, width: job.width, height: job.height };
  const psm = String(job.psm || "6");

  let rusText = "";
  let engText = "";
  try {
    rus.setVariable("tessedit_pageseg_mode", psm);
    rus.loadImage(img);
    rusText = (rus.getText() || "").trim();
  } catch {
    resetRus();
    throw new Error("Russian OCR failed");
  } finally {
    try { rus.clearImage?.(); } catch {}
  }

  if (needEng && eng) {
    try {
      eng.setVariable("tessedit_pageseg_mode", psm);
      eng.loadImage(img);
      engText = (eng.getText() || "").trim();
    } catch {
      resetEng();
      throw new Error("English OCR failed");
    } finally {
      try { eng.clearImage?.(); } catch {}
    }
  }

  return { rus: rusText, eng: engText, ms: Date.now() - t0 };
}

async function runOcr(job) {
  const t0 = Date.now();
  const needEng = !job.rusOnly;
  const { rus, eng } = await getEngines(needEng);
  const prepared = prepareForOcr(job.data, job.width, job.height);
  const img = { data: prepared.data, width: prepared.width, height: prepared.height };
  const psm = String(job.psm || "6");

  let rusText = "";
  let engText = "";
  try {
    rus.setVariable("tessedit_pageseg_mode", psm);
    rus.loadImage(img);
    rusText = (rus.getText() || "").trim();
  } catch {
    resetRus();
    throw new Error("Russian OCR failed");
  } finally {
    try { rus.clearImage?.(); } catch {}
  }

  if (needEng && eng) {
    try {
      eng.setVariable("tessedit_pageseg_mode", psm);
      eng.loadImage(img);
      engText = (eng.getText() || "").trim();
    } catch {
      resetEng();
      throw new Error("English OCR failed");
    } finally {
      try { eng.clearImage?.(); } catch {}
    }
  }

  return {
    rus: rusText,
    eng: engText,
    inverted: prepared.inverted,
    ms: Date.now() - t0,
  };
}

let queue = Promise.resolve();
parentPort?.on("message", (job) => {
  if (job?.type === "warmup") {
    queue = queue
      .then(() => getEngines(!job.rusOnly))
      .then(() => parentPort.postMessage({ id: job.id, ready: true }))
      .catch((err) => parentPort.postMessage({ id: job.id, error: err.message }));
    return;
  }
  if (job?.type === "locate") {
    queue = queue
      .then(() => runLocate(job))
      .then((result) => parentPort.postMessage({ id: job.id, result }))
      .catch((err) => parentPort.postMessage({ id: job.id, error: err.message }));
    return;
  }
  if (job?.type === "ocr_rgba") {
    queue = queue
      .then(() => runOcrRgba(job))
      .then((result) => parentPort.postMessage({ id: job.id, result }))
      .catch((err) => parentPort.postMessage({ id: job.id, error: err.message }));
    return;
  }
  queue = queue
    .then(() => runOcr(job))
    .then((result) => parentPort.postMessage({ id: job.id, result }))
    .catch((err) => parentPort.postMessage({ id: job.id, error: err.message }));
});

module.exports = { runOcr, runLocate, runOcrRgba, getEngines, prepareForOcr };
