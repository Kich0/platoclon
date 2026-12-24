const api = window.openskyPortable;

const statusDot = document.getElementById("statusDot");
const statusText = document.getElementById("statusText");
const scanBtn = document.getElementById("scanBtn");
const hotkeyBadge = document.getElementById("hotkeyBadge");
const emptyHotkey = document.getElementById("emptyHotkey");
const drawerBtn = document.getElementById("drawerBtn");
const drawer = document.getElementById("drawer");
const dbCountBadge = document.getElementById("dbCountBadge");
const resultArea = document.getElementById("resultArea");
const searchInput = document.getElementById("searchInput");
const searchResults = document.getElementById("searchResults");
const hotkeySelect = document.getElementById("hotkeySelect");
const overlayPosSelect = document.getElementById("overlayPosSelect");
const overlayDurSelect = document.getElementById("overlayDurSelect");
const regionBtn = document.getElementById("regionBtn");
const clearRegionBtn = document.getElementById("clearRegionBtn");
const regionInfo = document.getElementById("regionInfo");
const filesList = document.getElementById("filesList");
const importBtn = document.getElementById("importBtn");
const openFolderBtn = document.getElementById("openFolderBtn");
const reloadBtn = document.getElementById("reloadBtn");
const quitBtn = document.getElementById("quitBtn");
const pinBtn = document.getElementById("pinBtn");
const minBtn = document.getElementById("minBtn");
const closeBtn = document.getElementById("closeBtn");

let lastMatches = [];
let selectedIdx = 0;
let lastOcr = null;
let ocrReady = false;

const LETTERS = ["A", "B", "C", "D", "E", "F", "G"];

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Render inline $...$ LaTeX formulas offline via bundled KaTeX (and safely preserve C++ code newlines & < >)
function renderMath(str) {
  const s = String(str || "");
  const hasMath = /\$[^$]+\$/.test(s);
  if (!hasMath || !window.katex || typeof window.katex.renderToString !== "function") {
    return escapeHtml(s).replace(/\n/g, "<br>");
  }
  return s
    .split(/(\$[^$]+\$)/g)
    .map((part) => {
      if (part.startsWith("$") && part.endsWith("$") && part.length > 2) {
        const tex = part.slice(1, -1);
        try {
          return window.katex.renderToString(tex, { throwOnError: false, displayMode: false });
        } catch {
          return escapeHtml(tex);
        }
      }
      return escapeHtml(part).replace(/\n/g, "<br>");
    })
    .join("");
}

function formatHotkeyLabel(acc) {
  if (!acc) return "—";
  if (acc === "`") return "Ё";
  if (acc === "Alt+`") return "Alt+Ё";
  if (acc === "Control+Space") return "Ctrl+Space";
  return acc;
}

function setStatus(state, text) {
  statusDot.className = "dot " + state;
  statusText.textContent = text;
}

function updateHotkeyUi(acc) {
  const label = formatHotkeyLabel(acc);
  hotkeyBadge.textContent = label;
  if (emptyHotkey) emptyHotkey.textContent = label;
  if (acc && Array.from(hotkeySelect.options).some((o) => o.value === acc)) {
    hotkeySelect.value = acc;
  }
}

function updateRegionUi(region) {
  if (region && region.width > 0) {
    regionInfo.textContent = `Режим: выбранная область (${region.width}×${region.height} px) — быстрый и точный OCR`;
    clearRegionBtn.classList.remove("hidden");
  } else {
    regionInfo.textContent = "Режим: весь экран (совет: выберите область теста для ускорения на слабом ПК)";
    clearRegionBtn.classList.add("hidden");
  }
}

function updateDbUi(dbSummary) {
  dbCountBadge.textContent = String(dbSummary?.total ?? 0);
  filesList.innerHTML = "";
  const files = dbSummary?.files || [];
  if (!files.length) {
    filesList.innerHTML = `<span class="muted-note">В папке data/ пока нет файлов с вопросами</span>`;
    return;
  }
  for (const f of files) {
    const chip = document.createElement("span");
    chip.className = "file-chip";
    chip.textContent = f.error ? `${f.name} (ошибка)` : `${f.name}: ${f.count}`;
    filesList.appendChild(chip);
  }
}

function renderActiveMatch() {
  if (!lastMatches.length) {
    resultArea.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">Совпадений не найдено</div>
        <div class="empty-desc">
          Попробуйте выделить область с вопросом (кнопка <b>«База» → «Выбрать область»</b>) или воспользуйтесь быстрым поиском.
        </div>
      </div>
    `;
    return;
  }

  const m = lastMatches[selectedIdx] || lastMatches[0];
  const pct = typeof m.score === "number" ? Math.round(m.score * 100) : null;
  const scoreClass = pct === null ? "score-high" : pct >= 70 ? "score-high" : pct >= 45 ? "score-mid" : "score-low";
  const letter = m.correctIndex >= 0 && LETTERS[m.correctIndex] ? `${LETTERS[m.correctIndex]} (${m.correctIndex + 1})` : "";

  const tabsHtml =
    lastMatches.length > 1
      ? `<div class="cand-tabs">
          ${lastMatches
            .map((cand, idx) => {
              const cp = typeof cand.score === "number" ? ` · ${Math.round(cand.score * 100)}%` : "";
              return `<button class="cand-tab ${idx === selectedIdx ? "active" : ""}" data-cand="${idx}">#${cand.id}${cp}</button>`;
            })
            .join("")}
        </div>`
      : "";

  const optionsHtml =
    m.options && m.options.length
      ? `<div class="options-list">
          ${m.options
            .map((opt, idx) => {
              const isRight = idx === m.correctIndex;
              return `
                <div class="opt-row ${isRight ? "correct" : ""}">
                  <span class="opt-letter">${isRight ? "✓" : LETTERS[idx] || idx + 1}</span>
                  <span>${renderMath(opt)}</span>
                </div>
              `;
            })
            .join("")}
        </div>`
      : "";

  const ocrDebugHtml = lastOcr
    ? `<details class="ocr-debug">
        <summary>Распознанный текст (${lastOcr.ms} мс, ${lastOcr.width}×${lastOcr.height})</summary>
        <pre>${escapeHtml((lastOcr.rus || "") + "\n---\n" + (lastOcr.eng || ""))}</pre>
      </details>`
    : "";

  resultArea.innerHTML = `
    ${tabsHtml}
    <div class="answer-banner">
      <div class="answer-label">Правильный ответ ${letter ? "· вариант " + letter : ""}</div>
      <div class="answer-value">${renderMath(m.correctText)}</div>
    </div>
    <div class="question-card">
      <div class="q-meta">
        <span>Вопрос #${escapeHtml(m.id)} · ${escapeHtml(m.subject || "База")}</span>
        ${pct !== null ? `<span class="score-badge ${scoreClass}">${pct}%</span>` : ""}
      </div>
      <div class="q-text">${renderMath(m.text)}</div>
    </div>
    ${optionsHtml}
    ${ocrDebugHtml}
  `;

  for (const btn of resultArea.querySelectorAll("[data-cand]")) {
    btn.addEventListener("click", () => {
      selectedIdx = Number(btn.getAttribute("data-cand"));
      renderActiveMatch();
    });
  }
}

// ==========================================================================
// Event Wiring
// ==========================================================================
scanBtn.addEventListener("click", () => {
  api.scanNow();
});

drawerBtn.addEventListener("click", () => {
  const isOpen = !drawer.classList.contains("hidden");
  drawer.classList.toggle("hidden", isOpen);
  drawerBtn.classList.toggle("open", !isOpen);
  if (!isOpen) searchInput.focus();
});

let searchTimer = null;
searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  const q = searchInput.value.trim();
  if (!q) {
    searchResults.classList.add("hidden");
    searchResults.innerHTML = "";
    return;
  }
  searchTimer = setTimeout(async () => {
    const hits = await api.searchDb(q);
    if (!hits.length) {
      searchResults.innerHTML = `<div class="muted-note" style="padding:6px">Ничего не найдено</div>`;
      searchResults.classList.remove("hidden");
      return;
    }
    searchResults.innerHTML = hits
      .map(
        (h, i) => `
          <button class="search-hit" data-hit="${i}">
            <span class="hit-id">#${escapeHtml(h.id)}</span>
            <span>${renderMath(h.text)}</span>
          </button>
        `,
      )
      .join("");
    searchResults.classList.remove("hidden");
    for (const btn of searchResults.querySelectorAll("[data-hit]")) {
      btn.addEventListener("click", () => {
        const picked = hits[Number(btn.getAttribute("data-hit"))];
        lastMatches = [picked];
        selectedIdx = 0;
        lastOcr = null;
        renderActiveMatch();
        drawer.classList.add("hidden");
        drawerBtn.classList.remove("open");
      });
    }
  }, 120);
});

hotkeySelect.addEventListener("change", async () => {
  const res = await api.setHotkey(hotkeySelect.value);
  if (res?.ok) {
    updateHotkeyUi(res.hotkey);
    setStatus(ocrReady ? "ready" : "loading", `Клавиша: ${formatHotkeyLabel(res.hotkey)}`);
  } else {
    setStatus("error", "Клавиша занята другой программой");
  }
});

overlayPosSelect.addEventListener("change", async () => {
  await api.setOverlayConfig({ overlayPosition: overlayPosSelect.value });
  setStatus(ocrReady ? "ready" : "loading", "Позиция ответа сохранена");
});

overlayDurSelect.addEventListener("change", async () => {
  await api.setOverlayConfig({ overlayDurationMs: Number(overlayDurSelect.value) });
  setStatus(ocrReady ? "ready" : "loading", "Таймер скрытия сохранён");
});

quitBtn.addEventListener("click", () => api.quitApp());

regionBtn.addEventListener("click", () => api.selectRegion());
clearRegionBtn.addEventListener("click", async () => {
  const res = await api.clearRegion();
  updateRegionUi(res.region);
});

importBtn.addEventListener("click", async () => {
  const res = await api.importQaFile();
  if (res?.db) {
    updateDbUi(res.db);
    if (!res.canceled) setStatus("ready", `Загружено вопросов: ${res.db.total}`);
  }
});

openFolderBtn.addEventListener("click", () => api.openDataFolder());
reloadBtn.addEventListener("click", async () => {
  const summary = await api.reloadDb();
  updateDbUi(summary);
  setStatus("ready", `База обновлена (${summary.total})`);
});

pinBtn.addEventListener("click", async () => {
  const res = await api.togglePin();
  pinBtn.classList.toggle("active", !!res.alwaysOnTop);
});

minBtn.addEventListener("click", () => api.minimize());
closeBtn.addEventListener("click", () => api.close());

// IPC events from main process
api.onOcrState((st) => {
  if (st.error) {
    ocrReady = false;
    setStatus("error", "Ошибка OCR: " + st.error);
  } else if (st.ready) {
    ocrReady = true;
    setStatus("ready", "Готово (оффлайн)");
  } else {
    setStatus("loading", st.message || "Загрузка OCR...");
  }
});

api.onScanStatus((st) => {
  if (st.state === "scanning") {
    scanBtn.disabled = true;
    setStatus("scanning", "Читаю экран...");
  }
});

api.onScanResult((res) => {
  scanBtn.disabled = false;
  if (!res.ok) {
    setStatus("error", res.error || "Ошибка сканирования");
    return;
  }
  const sec = ((res.ocr?.ms || 0) / 1000).toFixed(1);
  setStatus("ready", `Проверено за ${sec}с`);
  lastMatches = res.matches || [];
  selectedIdx = 0;
  lastOcr = res.ocr || null;
  renderActiveMatch();
});

api.onHotkeyChanged((d) => updateHotkeyUi(d.hotkey));
api.onRegionChanged((d) => updateRegionUi(d.region));
api.onFocusSearch(() => {
  drawer.classList.remove("hidden");
  drawerBtn.classList.add("open");
  searchInput.focus();
  searchInput.select();
});

// Initialize UI
(async () => {
  const init = await api.getInit();
  updateHotkeyUi(init.hotkey);
  updateRegionUi(init.region);
  updateDbUi(init.db);
  if (init.overlayPosition) overlayPosSelect.value = init.overlayPosition;
  if (init.overlayDurationMs !== undefined) overlayDurSelect.value = String(init.overlayDurationMs);
  pinBtn.classList.toggle("active", !!init.alwaysOnTop);
})();
