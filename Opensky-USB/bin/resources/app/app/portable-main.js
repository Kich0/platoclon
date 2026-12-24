// Opensky Portable — Offline Screen Q&A Assistant (adapted from saadkamal/opensky)
// 100% offline, USB-portable, fast local-TEMP userData (works even on read-only USB drives!),
// no-sandbox AppContainer resilience, HD/Full HD/4K adaptive layout & floating answer overlay.
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  globalShortcut,
  ipcMain,
  screen,
  desktopCapturer,
  dialog,
  shell,
} = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { QADatabase } = require("./portable-qa");
const {
  bgraToInk,
  locateQuestionBox,
  isolateQuestionStrip,
  extractOptionsBlockInk,
  extractOptionStrips,
  makeOcrRgbaFromStrip,
  prerenderTemplates,
  rankCandidatesHybrid,
} = require("./portable-visual");

// Disable Chromium AppContainer sandbox so portable USB launches NEVER crash on NTFS / non-admin PCs
app.commandLine.appendSwitch("no-sandbox");
app.commandLine.appendSwitch("disable-gpu-sandbox");

// ==========================================================================
// 1. Portable Root, Fast Local UserData & Diagnostic Logger
// ==========================================================================
function resolvePortableRoot() {
  if (process.env.OPENSKY_PORTABLE_DIR) {
    return path.resolve(process.env.OPENSKY_PORTABLE_DIR);
  }
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    return path.resolve(process.env.PORTABLE_EXECUTABLE_DIR);
  }
  if (app.isPackaged) {
    const exeDir = path.dirname(app.getPath("exe"));
    if (
      path.basename(exeDir).toLowerCase() === "bin" &&
      fs.existsSync(path.join(exeDir, "..", "data"))
    ) {
      return path.resolve(exeDir, "..");
    }
    return exeDir;
  }
  return path.resolve(__dirname, "..");
}

const PORTABLE_ROOT = resolvePortableRoot();
const DATA_DIR = path.join(PORTABLE_ROOT, "data");
const USB_USER_DATA_DIR = path.join(PORTABLE_ROOT, "userdata");
// Always store heavy Chromium caches/SQLite/lockfile in local %TEMP% so USB 2.0 startup is fast
// AND read-only university USB policies NEVER cause requestSingleInstanceLock() to fail!
const LOCAL_USER_DATA_DIR = path.join(os.tmpdir(), "opensky-portable-userdata");
const USB_CONFIG_PATH = path.join(USB_USER_DATA_DIR, "config.json");
const LOCAL_CONFIG_PATH = path.join(LOCAL_USER_DATA_DIR, "config.json");
const LOCAL_LOG_PATH = path.join(LOCAL_USER_DATA_DIR, "opensky.log");
const USB_LOG_PATH = path.join(PORTABLE_ROOT, "opensky.log");

function logInfo(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === "object" ? JSON.stringify(a) : String(a))).join(" ")}\n`;
  try {
    fs.mkdirSync(LOCAL_USER_DATA_DIR, { recursive: true });
    if (fs.existsSync(LOCAL_LOG_PATH) && fs.statSync(LOCAL_LOG_PATH).size > 200000) {
      fs.writeFileSync(LOCAL_LOG_PATH, "", "utf8");
    }
    fs.appendFileSync(LOCAL_LOG_PATH, line, "utf8");
  } catch {}
  try {
    if (fs.existsSync(USB_LOG_PATH) && fs.statSync(USB_LOG_PATH).size > 200000) {
      fs.writeFileSync(USB_LOG_PATH, "", "utf8");
    }
    fs.appendFileSync(USB_LOG_PATH, line, "utf8");
  } catch {}
}

try {
  fs.mkdirSync(LOCAL_USER_DATA_DIR, { recursive: true });
  app.setPath("userData", LOCAL_USER_DATA_DIR);
} catch (err) {
  logInfo("Failed to init local userData:", err.message);
}

try {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
} catch {}

logInfo("Startup", {
  portableRoot: PORTABLE_ROOT,
  dataDir: DATA_DIR,
  userData: LOCAL_USER_DATA_DIR,
  disableGpu: process.env.OPENSKY_DISABLE_GPU === "1",
  platform: process.platform,
  arch: process.arch,
});

// Disable GPU hardware acceleration fallback on very old/weak office PCs when requested
if (process.env.OPENSKY_DISABLE_GPU === "1") {
  app.disableHardwareAcceleration();
}

// Single instance lock (now backed by writable local %TEMP% so read-only USB never fails!)
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  logInfo("Second instance detected, exiting.");
  app.quit();
}

// ==========================================================================
// 2. Settings Persistence (USB config.json with automatic local %TEMP% fallback)
// ==========================================================================
const DEFAULT_CONFIG = {
  hotkey: "`", // Ё / ` (VK_OEM_3 — works across RU, KZ, EN layouts)
  region: null, // Optional { x, y, width, height } in screen DIPs
  regionScreenSize: null, // { width, height } of screen when region was selected
  alwaysOnTop: true,
  windowBounds: null,
  overlayPosition: "bottom-left-bar",
  overlayDurationMs: 8000,
  showWindowOnStart: false,
};

function loadConfig() {
  for (const p of [USB_CONFIG_PATH, LOCAL_CONFIG_PATH]) {
    try {
      if (fs.existsSync(p)) {
        return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(p, "utf8")) };
      }
    } catch {}
  }
  return { ...DEFAULT_CONFIG };
}

function saveConfig(cfg) {
  const payload = JSON.stringify(cfg, null, 2);
  try {
    fs.mkdirSync(LOCAL_USER_DATA_DIR, { recursive: true });
    fs.writeFileSync(LOCAL_CONFIG_PATH, payload, "utf8");
  } catch {}
  try {
    fs.mkdirSync(USB_USER_DATA_DIR, { recursive: true });
    fs.writeFileSync(USB_CONFIG_PATH, payload, "utf8");
  } catch {
    // USB may be read-only on university PCs — local fallback already saved
  }
}

function getEffectiveRegion() {
  if (!config.region || config.region.width <= 30 || config.region.height <= 30) return null;
  const { width: dipW, height: dipH } = screen.getPrimaryDisplay().size;
  // Auto-ignore saved region if moved to a monitor with a different resolution (e.g. 4K -> HD)
  if (
    config.regionScreenSize &&
    (Math.abs(config.regionScreenSize.width - dipW) > 80 ||
      Math.abs(config.regionScreenSize.height - dipH) > 80)
  ) {
    return null;
  }
  if (config.region.x >= dipW - 40 || config.region.y >= dipH - 40) return null;
  return config.region;
}

function formatHotkeyLabel(acc) {
  if (!acc) return "—";
  if (acc === "`") return "Ё";
  if (acc === "Alt+`") return "Alt+Ё";
  if (acc === "Control+Space") return "Ctrl+Space";
  return acc;
}

let config = loadConfig();
const db = new QADatabase();
let mainWin = null;
let overlayWin = null;
let overlayReadyPromise = null;
let verifierWin = null;
let verifierReadyPromise = null;
let visualTemplates = null;
let templatesPromise = null;
let regionWin = null;
let tray = null;
let ocrWorker = null;
let ocrReadyState = { ready: false, message: "Загрузка оффлайн OCR..." };
let workerReqId = 0;
const workerPending = new Map();
let isScanning = false;
let isQuitting = false;
let activeHotkey = null;
let lastMatches = [];

// ==========================================================================
// 3. Background OCR Worker (tesseract-wasm, rus + optional eng)
// ==========================================================================
function ensureOcrWorker() {
  if (ocrWorker) return ocrWorker;
  const workerPath = path.join(__dirname, "portable-ocr-worker.js");
  ocrWorker = new Worker(workerPath);
  ocrWorker.on("message", (msg) => {
    const entry = workerPending.get(msg.id);
    if (!entry) return;
    workerPending.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error));
    else entry.resolve(msg.result ?? msg);
  });
  ocrWorker.on("error", (err) => {
    logInfo("OCR worker error:", err.message);
    for (const entry of workerPending.values()) entry.reject(err);
    workerPending.clear();
    ocrWorker = null;
  });
  ocrWorker.on("exit", (code) => {
    if (code !== 0 && !isQuitting) logInfo("OCR worker exited with code:", code);
    ocrWorker = null;
  });
  return ocrWorker;
}

function callOcrWorker(payload) {
  return new Promise((resolve, reject) => {
    const id = ++workerReqId;
    workerPending.set(id, { resolve, reject });
    const worker = ensureOcrWorker();
    worker.postMessage({ id, ...payload });
  });
}

// ==========================================================================
// 4. Global Hotkey Registration (Ё / ` default, with safe fallbacks)
// ==========================================================================
const HOTKEY_CANDIDATES = ["`", "Alt+`", "F9", "F8", "Control+Space"];

function registerAppHotkey(preferred) {
  globalShortcut.unregisterAll();
  const list = [preferred, ...HOTKEY_CANDIDATES.filter((k) => k !== preferred)].filter(Boolean);
  for (const acc of list) {
    try {
      const ok = globalShortcut.register(acc, () => {
        triggerScreenScan("hotkey");
      });
      if (ok) {
        activeHotkey = acc;
        logInfo("Hotkey registered:", acc);
        if (config.hotkey !== acc) {
          config.hotkey = acc;
          saveConfig(config);
        }
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send("hotkey-changed", { hotkey: activeHotkey });
        }
        updateTrayMenu();
        return { ok: true, hotkey: activeHotkey };
      }
    } catch (err) {
      logInfo("Hotkey register threw for", acc, err.message);
    }
  }
  activeHotkey = null;
  logInfo("Failed to register ANY hotkey!");
  updateTrayMenu();
  return { ok: false, hotkey: null };
}

// ==========================================================================
// 5. Floating Screen Answer Overlay Window (resilient against renderer crash)
// ==========================================================================
function ensureOverlayWindow() {
  if (overlayWin && !overlayWin.isDestroyed()) {
    return overlayReadyPromise || Promise.resolve(overlayWin);
  }
  const workArea = screen.getPrimaryDisplay().workArea;
  const defaultX = workArea.width < 1200 ? workArea.x + 12 : workArea.x + 92;
  overlayWin = new BrowserWindow({
    x: defaultX,
    y: workArea.y + workArea.height - 38,
    width: 240,
    height: 36,
    frame: false,
    transparent: true,
    thickFrame: false,
    resizable: true,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "portable-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  overlayWin.setAlwaysOnTop(true, "screen-saver");
  try {
    overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } catch {}

  overlayReadyPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (why) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (why !== "ok") logInfo("overlayWin finish:", why);
      resolve(overlayWin);
    };
    const timer = setTimeout(() => finish("timeout"), 4000);
    overlayWin.webContents.once("did-finish-load", () => finish("ok"));
    overlayWin.webContents.once("did-fail-load", (_e, code, desc) => finish(`fail:${code}:${desc}`));
    overlayWin.webContents.on("render-process-gone", (_e, details) => {
      logInfo("overlayWin render-process-gone:", details);
      finish("render-gone");
      try { overlayWin?.destroy(); } catch {}
      overlayWin = null;
      overlayReadyPromise = null;
    });
  });

  overlayWin.loadFile(path.join(__dirname, "portable-overlay.html"));

  overlayWin.on("closed", () => {
    overlayWin = null;
    overlayReadyPromise = null;
  });

  return overlayReadyPromise;
}

function positionOverlayWindow(width, height) {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  const workArea = screen.getPrimaryDisplay().workArea;
  const maxW = Math.min(480, Math.max(240, workArea.width - 32));
  const w = Math.max(44, Math.min(maxW, Math.round(width || 240)));
  const h = Math.max(32, Math.min(200, Math.round(height || 36)));
  const margin = 14;
  const pos = config.overlayPosition || "bottom-left-bar";

  // Adaptive bottom-left: next to Platonus 80px sidebar when >=1200px, or cleanly at left edge on narrow HD screens
  let x = workArea.width < 1200 ? workArea.x + 12 : workArea.x + 92;
  let y = workArea.y + workArea.height - h - 2;

  if (pos === "bottom-right") {
    x = workArea.x + workArea.width - w - margin;
    y = workArea.y + workArea.height - h - margin;
  } else if (pos === "top-right") {
    x = workArea.x + workArea.width - w - margin;
    y = workArea.y + margin;
  } else if (pos === "bottom-left") {
    x = workArea.x + margin;
    y = workArea.y + workArea.height - h - margin;
  } else if (pos === "top-left") {
    x = workArea.x + margin;
    y = workArea.y + margin;
  } else if (pos === "top-center") {
    x = workArea.x + Math.round((workArea.width - w) / 2);
    y = workArea.y + margin;
  }

  overlayWin.setBounds({ x, y, width: w, height: h }, false);
}

async function sendOverlay(payload) {
  try {
    await ensureOverlayWindow();
    if (!overlayWin || overlayWin.isDestroyed()) return;
    overlayWin.webContents.send("overlay-payload", payload);
  } catch (err) {
    logInfo("Failed to send overlay payload:", err.message);
  }
}

function hideOverlayNow() {
  if (overlayWin && !overlayWin.isDestroyed()) {
    overlayWin.setOpacity(0);
    if (overlayWin.isVisible()) overlayWin.hide();
  }
}

// Hidden offscreen KaTeX renderer (ONLY created when the loaded database actually has $...$ formulas!)
function ensureVerifierWindow() {
  if (verifierWin && !verifierWin.isDestroyed()) {
    return verifierReadyPromise || Promise.resolve(verifierWin);
  }
  verifierWin = new BrowserWindow({
    width: 1400,
    height: 1000,
    show: false,
    webPreferences: {
      offscreen: true,
      backgroundThrottling: false,
      contextIsolation: false,
      nodeIntegration: false,
    },
  });
  verifierReadyPromise = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(verifierWin), 5000);
    verifierWin.webContents.once("did-finish-load", () => {
      clearTimeout(timer);
      resolve(verifierWin);
    });
  });
  verifierWin.loadFile(path.join(__dirname, "portable-verifier.html"));
  verifierWin.on("closed", () => {
    verifierWin = null;
    verifierReadyPromise = null;
  });
  return verifierReadyPromise;
}

function rebuildVisualTemplates() {
  visualTemplates = null;
  if (!db.hasFormulas) {
    logInfo("Database has no LaTeX formulas — skipping KaTeX template prerender (instant startup!)");
    templatesPromise = Promise.resolve(null);
    return templatesPromise;
  }
  templatesPromise = (async () => {
    const t0 = Date.now();
    try {
      await ensureVerifierWindow();
      if (!verifierWin || verifierWin.isDestroyed()) return null;
      visualTemplates = await prerenderTemplates(verifierWin, db.questions);
      logInfo("KaTeX templates ready in", Date.now() - t0, "ms");
      return visualTemplates;
    } catch (err) {
      logInfo("Failed to prerender visual templates:", err.message);
      return null;
    }
  })();
  return templatesPromise;
}

// ==========================================================================
// 6. Screen Capture & Offline OCR Matching (HD / Full HD / 4K Adaptive)
// ==========================================================================
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function captureScreenBitmap() {
  const primary = screen.getPrimaryDisplay();
  const { width: dipW, height: dipH } = primary.size;
  const sf = primary.scaleFactor || 1;

  // Capture at sharp native resolution (cap at 2400px wide so even 4K stays fast & crisp)
  const physW = Math.round(dipW * sf);
  const physH = Math.round(dipH * sf);
  const capScale = Math.min(1, 2400 / Math.max(physW, physH));
  const capW = Math.max(1280, Math.round(physW * capScale));
  const capH = Math.max(720, Math.round(physH * capScale));

  let mainWasVisible = false;
  let needWait = false;

  if (overlayWin && !overlayWin.isDestroyed() && overlayWin.isVisible()) {
    overlayWin.setOpacity(0);
    needWait = true;
  }
  if (mainWin && !mainWin.isDestroyed() && mainWin.isVisible()) {
    mainWasVisible = true;
    mainWin.setOpacity(0);
    needWait = true;
  }
  if (needWait) {
    await sleep(65);
  }

  let thumb = null;
  try {
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: capW, height: capH },
    });
    const source =
      sources.find((s) => String(s.display_id) === String(primary.id)) || sources[0];
    if (!source) throw new Error("Не удалось захватить экран");
    thumb = source.thumbnail;
  } finally {
    if (mainWasVisible && mainWin && !mainWin.isDestroyed()) {
      mainWin.setOpacity(1);
    }
  }

  let img = thumb;
  const size = img.getSize();
  const activeRegion = getEffectiveRegion();

  if (activeRegion) {
    const rx = Math.max(0, Math.round((activeRegion.x / dipW) * size.width));
    const ry = Math.max(0, Math.round((activeRegion.y / dipH) * size.height));
    const rw = Math.min(size.width - rx, Math.round((activeRegion.width / dipW) * size.width));
    const rh = Math.min(size.height - ry, Math.round((activeRegion.height / dipH) * size.height));
    if (rw > 30 && rh > 30) {
      img = img.crop({ x: rx, y: ry, width: rw, height: rh });
    }
  }

  const finalSize = img.getSize();
  const bitmap = img.toBitmap(); // BGRA buffer
  return {
    data: new Uint8Array(bitmap.buffer, bitmap.byteOffset, bitmap.byteLength),
    width: finalSize.width,
    height: finalSize.height,
  };
}

async function triggerScreenScan(source = "hotkey") {
  if (isScanning) return;
  isScanning = true;
  const tStart = Date.now();
  logInfo("Scan started via", source);

  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send("scan-status", { state: "scanning", source });
  }

  try {
    const frame = await captureScreenBitmap();
    sendOverlay({ type: "scanning" });

    // Non-blocking wait: if KaTeX templates are still rendering (formula DBs only), wait at most 3.5s
    if (db.hasFormulas && !visualTemplates && templatesPromise) {
      await Promise.race([templatesPromise, sleep(3500)]);
    }

    const { ink, darkBg } = bgraToInk(frame.data, frame.width, frame.height);
    const fullRgba = new Uint8Array(frame.width * frame.height * 4);
    for (let i = 0; i < frame.width * frame.height; i++) {
      const g = 255 - ink[i];
      const k = i * 4;
      fullRgba[k] = fullRgba[k + 1] = fullRgba[k + 2] = g;
      fullRgba[k + 3] = 255;
    }

    const locRes = await callOcrWorker({
      type: "locate",
      data: fullRgba,
      width: frame.width,
      height: frame.height,
    });

    const loc = locateQuestionBox(locRes.boxes || [], frame.width, frame.height, db);
    const allowMultiLine = !db.hasFormulas;
    const qIso = isolateQuestionStrip(
      ink,
      frame.width,
      frame.height,
      loc.best?.rect,
      loc.headerRect,
      allowMultiLine,
      db.hasCode,
      loc.footerY,
    );

    let matches = [];
    let rusDebug = "";
    let engDebug = "";

    if (!db.hasFormulas) {
      // ====================================================================
      // FAST & 100%-PRECISION TEXT / C++ CODE PIPELINE
      // - For C++ / programming DBs (hasCode): dual RUS+ENG upscaled OCR on
      //   both multi-line Question AND Options block!
      // - For pure Russian DBs: ultra-fast Russian-only upscaled OCR.
      // ====================================================================
      const needEng = !!db.hasCode;
      let qRus = "";
      let qEng = "";
      let optRus = "";
      let optEng = "";

      if (qIso) {
        const upscaleQ = frame.width <= 1440 ? 2.6 : 2.2;
        const qOcrImg = makeOcrRgbaFromStrip(qIso.strip, upscaleQ);
        if (qOcrImg) {
          let qOcr = await callOcrWorker({
            type: "ocr_rgba",
            rusOnly: !needEng,
            psm: "6",
            data: qOcrImg.data,
            width: qOcrImg.width,
            height: qOcrImg.height,
          });
          if (!qOcr.rus && !qOcr.eng) {
            qOcr = await callOcrWorker({
              type: "ocr_rgba",
              rusOnly: !needEng,
              psm: "11",
              data: qOcrImg.data,
              width: qOcrImg.width,
              height: qOcrImg.height,
            });
          }
          qRus = qOcr.rus || "";
          qEng = qOcr.eng || "";
        }

        // Also OCR the options block below the question (100% disambiguator for identical-stem questions!)
        const optTop = qIso.absRect.bottom + 6;
        const optBot = Math.min(loc.footerY - 6, optTop + Math.round(frame.height * 0.68));
        const padLeft = Math.min(40, Math.max(12, Math.round((qIso.lineHeight || 16) * 1.8)));
        const optLeft = Math.max(0, qIso.absRect.left - padLeft);
        const optW = Math.min(frame.width - optLeft, Math.round(frame.width * 0.84));
        if (optBot > optTop + 18 && optW > 40) {
          const optBlock = extractOptionsBlockInk(ink, frame.width, frame.height, optLeft, optTop, optW, optBot - optTop);
          if (optBlock) {
            const optImg = makeOcrRgbaFromStrip(optBlock, frame.width <= 1440 ? 2.2 : 1.8);
            if (optImg) {
              let oOcr = await callOcrWorker({
                type: "ocr_rgba",
                rusOnly: !needEng,
                psm: "6",
                data: optImg.data,
                width: optImg.width,
                height: optImg.height,
              });
              if (!oOcr.rus && !oOcr.eng) {
                oOcr = await callOcrWorker({
                  type: "ocr_rgba",
                  rusOnly: !needEng,
                  psm: "11",
                  data: optImg.data,
                  width: optImg.width,
                  height: optImg.height,
                });
              }
              optRus = oOcr.rus || "";
              optEng = oOcr.eng || "";
            }
          }
        }

        matches = db.matchQuestionAndOptions({ qRus, qEng, optRus, optEng }, 4);
      }

      // Fallback if layout wasn't recognized or score is low: full-screen OCR
      const locateText = (locRes.boxes || []).map((b) => b.text).join("\n");
      if (!matches.length || (matches[0]?.score || 0) < 0.42) {
        if (!needEng) {
          const fbMatches = db.matchScreenText({ rus: locateText, eng: "" }, 4);
          if (fbMatches.length && (!matches.length || fbMatches[0].score > (matches[0]?.score || 0) + 0.08)) {
            matches = fbMatches;
          }
        }
        if (!matches.length || (matches[0]?.score || 0) < 0.35) {
          const ocr = await callOcrWorker({
            type: "ocr",
            rusOnly: !needEng,
            psm: "3",
            data: frame.data,
            width: frame.width,
            height: frame.height,
          });
          const fb2 = db.matchScreenText({ rus: ocr.rus || "", eng: ocr.eng || "" }, 4);
          if (fb2.length && (!matches.length || fb2[0].score > (matches[0]?.score || 0))) {
            matches = fb2;
          }
          if (!qRus) qRus = ocr.rus || "";
          if (!qEng) qEng = ocr.eng || "";
        }
      }

      rusDebug = [qRus || locateText, qEng ? `[ENG Q]\n${qEng}` : ""].filter(Boolean).join("\n");
      engDebug = [optRus ? `[Варианты RUS]\n${optRus}` : "", optEng ? `[Варианты ENG]\n${optEng}` : ""].filter(Boolean).join("\n");
    } else if (qIso) {
      // ====================================================================
      // HYBRID FORMULA PIPELINE (Математический анализ / LaTeX tests)
      // ====================================================================
      const qOcrImg = makeOcrRgbaFromStrip(qIso.strip, 3.0);
      if (qOcrImg) {
        const qOcr = await callOcrWorker({
          type: "ocr_rgba",
          data: qOcrImg.data,
          width: qOcrImg.width,
          height: qOcrImg.height,
        });
        rusDebug = qOcr.rus || "";
        engDebug = qOcr.eng || "";
      }

      const lineH = qIso.lineHeight || 16;
      const optTop = qIso.absRect.bottom + 8;
      const optBot = Math.min(loc.footerY - 6, optTop + Math.round(frame.height * 0.56));
      // Adaptive left padding scaled by font height (plus trimSolidLeftBar protects against 80px sidebar!)
      const padLeft = Math.min(48, Math.max(18, Math.round(lineH * 2.0)));
      const optLeft = Math.max(0, qIso.absRect.left - padLeft);
      let optStrips = [];
      if (optBot > optTop + 20) {
        optStrips = extractOptionStrips(
          ink,
          frame.width,
          frame.height,
          optLeft,
          optTop,
          Math.min(frame.width - optLeft, Math.round(frame.width * 0.72)),
          optBot - optTop,
          lineH,
        );
      }

      matches = rankCandidatesHybrid({
        db,
        qStrip: qIso.strip,
        optStrips,
        qRus: rusDebug,
        qEng: engDebug,
        templates: visualTemplates,
        topK: 4,
      });
    } else {
      const ocr = await callOcrWorker({
        type: "ocr",
        psm: "3",
        data: frame.data,
        width: frame.width,
        height: frame.height,
      });
      rusDebug = ocr.rus || "";
      engDebug = ocr.eng || "";
      matches = db.matchScreenText({ rus: rusDebug, eng: engDebug }, 4);
    }

    lastMatches = matches;
    const elapsed = Date.now() - tStart;
    logInfo("Scan done in", elapsed, "ms", {
      res: `${frame.width}x${frame.height}`,
      topId: matches[0]?.id ?? null,
      score: matches[0]?.score ?? 0,
    });

    if (matches.length > 0) {
      sendOverlay({
        type: "answer",
        matches,
        durationMs: config.overlayDurationMs ?? 8000,
      });
    } else {
      sendOverlay({
        type: "empty",
        durationMs: 3500,
      });
    }

    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send("scan-result", {
        ok: true,
        matches,
        ocr: {
          rus: rusDebug,
          eng: engDebug,
          ms: elapsed,
          inverted: darkBg,
          width: frame.width,
          height: frame.height,
        },
        dbTotal: db.questions.length,
      });
    }
  } catch (err) {
    const msg = err.message || String(err);
    logInfo("Scan error:", msg);
    sendOverlay({ type: "error", message: msg, durationMs: 4000 });
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send("scan-result", {
        ok: false,
        error: msg,
      });
    }
  } finally {
    isScanning = false;
  }
}

// ==========================================================================
// 7. System Tray & Optional Settings/Database Window
// ==========================================================================
function loadTrayIcon() {
  const candidates = [
    path.join(__dirname, "..", "assets", "tray.png"),
    path.join(__dirname, "..", "assets", "icon.png"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const img = nativeImage.createFromPath(p);
      if (!img.isEmpty()) {
        return img.resize({ width: 16, height: 16 });
      }
    }
  }
  return nativeImage.createEmpty();
}

function updateTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  const hkLabel = formatHotkeyLabel(activeHotkey || config.hotkey);
  tray.setToolTip(`Opensky Portable — нажмите ${hkLabel} для ответа (${db.questions.length} вопр.)`);

  const menu = Menu.buildFromTemplate([
    {
      label: `Проверить экран (${hkLabel})`,
      click: () => triggerScreenScan("tray"),
    },
    {
      label: "Показать последний ответ",
      enabled: lastMatches.length > 0,
      click: () => {
        if (lastMatches.length > 0) {
          sendOverlay({
            type: "answer",
            matches: lastMatches,
            durationMs: config.overlayDurationMs ?? 8000,
          });
        }
      },
    },
    { type: "separator" },
    {
      label: getEffectiveRegion() ? "Изменить область экрана..." : "Выбрать область экрана...",
      click: () => openRegionSelector(),
    },
    {
      label: "Сбросить область (весь экран)",
      enabled: !!config.region,
      click: () => {
        config.region = null;
        config.regionScreenSize = null;
        saveConfig(config);
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send("region-changed", { region: null });
        }
        updateTrayMenu();
        sendOverlay({ type: "info", message: "Область сброшена (весь экран)", durationMs: 2500 });
      },
    },
    { type: "separator" },
    {
      label: "Настройки и база вопросов...",
      click: () => openMainWindow(),
    },
    {
      label: "Открыть папку data/ (вопросы)",
      click: () => shell.openPath(DATA_DIR),
    },
    {
      label: `Перезагрузить базу (${db.questions.length} вопр.)`,
      click: () => {
        const summary = db.loadFolder(DATA_DIR);
        updateTrayMenu();
        rebuildVisualTemplates();
        sendOverlay({
          type: "info",
          dot: "ready",
          message: `База обновлена (${summary.total} вопр.)`,
          durationMs: 2500,
        });
      },
    },
    { type: "separator" },
    {
      label: "Выход",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(menu);
}

function createTray() {
  tray = new Tray(loadTrayIcon());
  tray.on("click", () => {
    if (mainWin && !mainWin.isDestroyed() && mainWin.isVisible()) {
      mainWin.hide();
    } else {
      openMainWindow();
    }
  });
  updateTrayMenu();
}

function openMainWindow(opts = {}) {
  if (mainWin && !mainWin.isDestroyed()) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
    if (opts.focusSearch) {
      mainWin.webContents.send("focus-search");
    }
    return mainWin;
  }

  const workArea = screen.getPrimaryDisplay().workArea;
  const width = 460;
  const height = 470;
  const x = config.windowBounds?.x ?? Math.max(16, workArea.x + workArea.width - width - 20);
  const y = config.windowBounds?.y ?? Math.max(16, workArea.y + 20);

  mainWin = new BrowserWindow({
    x,
    y,
    width,
    height,
    minWidth: 360,
    minHeight: 72,
    frame: false,
    transparent: false,
    resizable: true,
    alwaysOnTop: config.alwaysOnTop !== false,
    skipTaskbar: false,
    backgroundColor: "#11161f",
    title: "Opensky Portable — Настройки",
    webPreferences: {
      preload: path.join(__dirname, "portable-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWin.loadFile(path.join(__dirname, "portable-ui.html"));

  mainWin.webContents.once("did-finish-load", () => {
    mainWin?.webContents.send("ocr-state", ocrReadyState);
    if (opts.focusSearch) {
      mainWin?.webContents.send("focus-search");
    }
  });

  mainWin.on("moved", () => {
    if (!mainWin || mainWin.isDestroyed()) return;
    const b = mainWin.getBounds();
    config.windowBounds = { x: b.x, y: b.y };
    saveConfig(config);
  });

  mainWin.on("close", (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWin.hide();
    }
  });

  mainWin.on("closed", () => {
    mainWin = null;
  });

  return mainWin;
}

function openRegionSelector() {
  if (regionWin && !regionWin.isDestroyed()) {
    regionWin.focus();
    return;
  }
  const primary = screen.getPrimaryDisplay();
  const { x, y, width, height } = primary.bounds;

  regionWin = new BrowserWindow({
    x,
    y,
    width,
    height,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(__dirname, "portable-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  regionWin.setAlwaysOnTop(true, "screen-saver");
  regionWin.loadFile(path.join(__dirname, "portable-region.html"));
  regionWin.on("closed", () => {
    regionWin = null;
  });
}

// ==========================================================================
// 8. IPC Handlers
// ==========================================================================
ipcMain.handle("get-init", () => {
  return {
    hotkey: activeHotkey || config.hotkey,
    region: getEffectiveRegion(),
    alwaysOnTop: config.alwaysOnTop !== false,
    overlayPosition: config.overlayPosition || "bottom-left-bar",
    overlayDurationMs: config.overlayDurationMs ?? 8000,
    showWindowOnStart: !!config.showWindowOnStart,
    dataDir: DATA_DIR,
    portableRoot: PORTABLE_ROOT,
    db: db.summary(),
  };
});

ipcMain.handle("scan-now", () => {
  triggerScreenScan("button");
  return { started: true };
});

ipcMain.handle("search-db", (_e, query) => {
  return db.search(query, 20);
});

ipcMain.handle("reload-db", () => {
  const summary = db.loadFolder(DATA_DIR);
  updateTrayMenu();
  rebuildVisualTemplates();
  return summary;
});

ipcMain.handle("import-qa-file", async () => {
  const res = await dialog.showOpenDialog(mainWin, {
    title: "Выберите файл с вопросами и ответами",
    properties: ["openFile", "multiSelections"],
    filters: [
      { name: "Базы вопросов (*.json, *.js, *.txt)", extensions: ["json", "js", "txt"] },
      { name: "Все файлы", extensions: ["*"] },
    ],
  });
  if (res.canceled || !res.filePaths.length) return { canceled: true, db: db.summary() };

  for (const src of res.filePaths) {
    const dest = path.join(DATA_DIR, path.basename(src));
    fs.copyFileSync(src, dest);
  }
  const summary = db.loadFolder(DATA_DIR);
  updateTrayMenu();
  rebuildVisualTemplates();
  return { canceled: false, db: summary };
});

ipcMain.handle("open-data-folder", () => {
  shell.openPath(DATA_DIR);
  return true;
});

ipcMain.handle("set-hotkey", (_e, newHotkey) => {
  return registerAppHotkey(newHotkey);
});

ipcMain.handle("set-overlay-config", (_e, patch) => {
  if (patch && typeof patch === "object") {
    if (typeof patch.overlayPosition === "string") {
      config.overlayPosition = patch.overlayPosition;
    }
    if (typeof patch.overlayDurationMs === "number") {
      config.overlayDurationMs = patch.overlayDurationMs;
    }
    if (typeof patch.showWindowOnStart === "boolean") {
      config.showWindowOnStart = patch.showWindowOnStart;
    }
    saveConfig(config);
  }
  return {
    overlayPosition: config.overlayPosition,
    overlayDurationMs: config.overlayDurationMs,
    showWindowOnStart: config.showWindowOnStart,
  };
});

ipcMain.handle("select-region", () => {
  openRegionSelector();
  return true;
});

ipcMain.handle("clear-region", () => {
  config.region = null;
  config.regionScreenSize = null;
  saveConfig(config);
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send("region-changed", { region: null });
  }
  updateTrayMenu();
  return { region: null };
});

ipcMain.on("region-selected", (_e, rect) => {
  if (regionWin && !regionWin.isDestroyed()) regionWin.close();
  if (rect && rect.width > 30 && rect.height > 30) {
    const { width: dipW, height: dipH } = screen.getPrimaryDisplay().size;
    config.region = {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
    config.regionScreenSize = { width: dipW, height: dipH };
    saveConfig(config);
    if (mainWin && !mainWin.isDestroyed()) {
      mainWin.webContents.send("region-changed", { region: config.region });
    }
    updateTrayMenu();
    sendOverlay({
      type: "info",
      dot: "ready",
      message: `Область выбрана (${config.region.width}×${config.region.height})`,
      durationMs: 2500,
    });
  }
});

ipcMain.on("region-cancelled", () => {
  if (regionWin && !regionWin.isDestroyed()) regionWin.close();
});

ipcMain.on("overlay-resize", (_e, size) => {
  if (!overlayWin || overlayWin.isDestroyed()) return;
  positionOverlayWindow(size?.width, size?.height);
  overlayWin.setOpacity(1);
  if (!overlayWin.isVisible()) {
    overlayWin.showInactive();
  }
  overlayWin.setAlwaysOnTop(true, "screen-saver");
});

ipcMain.on("overlay-hide", () => {
  hideOverlayNow();
});

ipcMain.on("open-settings", (_e, opts) => {
  openMainWindow(opts || {});
});

ipcMain.handle("set-window-height", (_e, targetHeight) => {
  if (!mainWin || mainWin.isDestroyed()) return;
  const b = mainWin.getBounds();
  const h = Math.max(76, Math.min(720, Math.round(targetHeight)));
  mainWin.setSize(b.width, h, false);
});

ipcMain.handle("toggle-pin", () => {
  config.alwaysOnTop = !config.alwaysOnTop;
  saveConfig(config);
  mainWin?.setAlwaysOnTop(config.alwaysOnTop);
  return { alwaysOnTop: config.alwaysOnTop };
});

ipcMain.handle("window-minimize", () => mainWin?.hide());
ipcMain.handle("window-close", () => mainWin?.hide());
ipcMain.handle("app-quit", () => {
  isQuitting = true;
  app.quit();
});

// ==========================================================================
// 9. App Lifecycle
// ==========================================================================
app.on("second-instance", () => {
  const hkLabel = formatHotkeyLabel(activeHotkey || config.hotkey);
  sendOverlay({
    type: "info",
    dot: "ready",
    message: "Уже работает · нажмите",
    hotkeyLabel: hkLabel,
    showActions: true,
    durationMs: 5500,
  });
});

app.whenReady().then(async () => {
  if (!gotLock) return;
  const summary = db.loadFolder(DATA_DIR);
  logInfo("DB loaded:", summary);
  createTray();

  // Register hotkey IMMEDIATELY — never block it on BrowserWindow loading!
  registerAppHotkey(config.hotkey);

  // Initialize overlay asynchronously with crash & timeout protection
  ensureOverlayWindow().catch((err) => logInfo("Overlay init err:", err.message));

  if (config.showWindowOnStart) {
    openMainWindow();
  }

  ocrReadyState = { ready: false, message: "Загрузка оффлайн OCR..." };
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send("ocr-state", ocrReadyState);
  }

  // Only prerender KaTeX templates when DB actually contains LaTeX formulas!
  rebuildVisualTemplates();

  // Warm up Russian OCR (and English when DB has formulas or C++/English code!)
  const warmupRusOnly = !db.hasFormulas && !db.hasCode;
  callOcrWorker({ type: "warmup", rusOnly: warmupRusOnly })
    .then(() => {
      ocrReadyState = { ready: true, message: "Готово (оффлайн)" };
      logInfo("OCR warmup complete (rusOnly=", warmupRusOnly, ")");
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send("ocr-state", ocrReadyState);
      }
    })
    .catch((err) => {
      ocrReadyState = { ready: false, error: err.message };
      logInfo("OCR warmup error:", err.message);
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send("ocr-state", ocrReadyState);
      }
      sendOverlay({
        type: "error",
        message: "Ошибка OCR: " + err.message,
        durationMs: 5000,
      });
    });
});

app.on("before-quit", () => {
  isQuitting = true;
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  try {
    tray?.destroy();
  } catch {}
  try {
    ocrWorker?.terminate();
  } catch {}
});

app.on("window-all-closed", () => {
  if (isQuitting) app.quit();
});
