const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("openskyPortable", {
  getInit: () => ipcRenderer.invoke("get-init"),
  scanNow: () => ipcRenderer.invoke("scan-now"),
  searchDb: (q) => ipcRenderer.invoke("search-db", q),
  reloadDb: () => ipcRenderer.invoke("reload-db"),
  importQaFile: () => ipcRenderer.invoke("import-qa-file"),
  openDataFolder: () => ipcRenderer.invoke("open-data-folder"),
  setHotkey: (acc) => ipcRenderer.invoke("set-hotkey", acc),
  setOverlayConfig: (patch) => ipcRenderer.invoke("set-overlay-config", patch),
  selectRegion: () => ipcRenderer.invoke("select-region"),
  clearRegion: () => ipcRenderer.invoke("clear-region"),
  setWindowHeight: (h) => ipcRenderer.invoke("set-window-height", h),
  togglePin: () => ipcRenderer.invoke("toggle-pin"),
  minimize: () => ipcRenderer.invoke("window-minimize"),
  close: () => ipcRenderer.invoke("window-close"),
  quitApp: () => ipcRenderer.invoke("app-quit"),

  // Overlay window controls
  resizeOverlay: (size) => ipcRenderer.send("overlay-resize", size),
  hideOverlay: () => ipcRenderer.send("overlay-hide"),
  openSettings: (opts) => ipcRenderer.send("open-settings", opts || {}),

  // Region selector controls
  sendRegionSelected: (rect) => ipcRenderer.send("region-selected", rect),
  sendRegionCancelled: () => ipcRenderer.send("region-cancelled"),

  // Events from main process
  onOcrState: (cb) => ipcRenderer.on("ocr-state", (_e, data) => cb(data)),
  onScanStatus: (cb) => ipcRenderer.on("scan-status", (_e, data) => cb(data)),
  onScanResult: (cb) => ipcRenderer.on("scan-result", (_e, data) => cb(data)),
  onHotkeyChanged: (cb) => ipcRenderer.on("hotkey-changed", (_e, data) => cb(data)),
  onRegionChanged: (cb) => ipcRenderer.on("region-changed", (_e, data) => cb(data)),
  onOverlayPayload: (cb) => ipcRenderer.on("overlay-payload", (_e, data) => cb(data)),
  onFocusSearch: (cb) => ipcRenderer.on("focus-search", () => cb()),
});
