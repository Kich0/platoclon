// Offline Q&A database loader & high-precision text + math fuzzy matcher for Opensky Portable.
// Supports .json, .js (Platonus math_questions.js / cult_psych_questions.js format), and .txt Q&A files.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Normalize Cyrillic/Latin lookalikes and LaTeX into OCR-friendly comparable tokens.
function stripLatexToReadable(raw) {
  if (!raw) return "";
  let s = String(raw);
  s = s
    .replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, " ($1) / ($2) ")
    .replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, " ($1) / ($2) ")
    .replace(/\\sqrt\s*\{([^{}]*)\}/g, " sqrt($1) ")
    .replace(/\\sqrt/g, " sqrt ")
    .replace(/\\partial\s*\^?\s*2?\s*f?/g, " ")
    .replace(/\\partial\s*([xyz])/g, " $1 ")
    .replace(/\\partial/g, " ")
    .replace(/\\lim_?\{?([^{}]*)\}?/g, " lim $1 ")
    .replace(/\\int_?\{?([^{}]*)\}?\^?\{?([^{}]*)\}?/g, " int $1 $2 ")
    .replace(/\\to|\\rightarrow/g, " -> ")
    .replace(/\\infty/g, " inf ")
    .replace(/\\pi/g, " pi ")
    .replace(/\\Delta/g, " delta ")
    .replace(/\\pm/g, " +- ")
    .replace(/\\ge|\\geq/g, " >= ")
    .replace(/\\le|\\leq/g, " <= ")
    .replace(/\\approx/g, " ~ ")
    .replace(/\\cdot|\\times/g, " * ")
    .replace(/\\left|\\right|\\,|\\;|\\:|\\!/g, " ")
    .replace(/\\(arcsin|arccos|arctan|sinh|cosh|tanh|coth|sin|cos|tan|cot|sec|csc|ln|log|exp|max|min)/g, " $1 ")
    .replace(/\\[a-zA-Z]+/g, " ")
    .replace(/[$\\{}]/g, " ");
  return s.replace(/\s+/g, " ").trim();
}

function normCyr(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^а-яa-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Extract Russian words + numbers + Roman numerals (vital for "11 тысяч" vs "220", "XVIII" vs "XIX", dates).
function extractCyrWords(str) {
  const clean = String(str || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    // Common OCR Latin->Cyrillic lookalikes inside Russian words (only when adjacent to Cyrillic)
    .replace(/([а-я])a([а-я])/g, "$1а$2")
    .replace(/([а-я])e([а-я])/g, "$1е$2")
    .replace(/([а-я])o([а-я])/g, "$1о$2")
    .replace(/([а-я])c([а-я])/g, "$1с$2")
    .replace(/([а-я])p([а-я])/g, "$1р$2")
    .replace(/([а-я])x([а-я])/g, "$1х$2");

  const stop = new Set([
    "для", "при", "или", "если", "где", "как", "его", "она", "они", "это", "что", "все",
    "так", "под", "над", "при", "без", "про", "был", "была", "были", "было", "том", "тем",
  ]);
  const cyr = (clean.match(/[а-я]{2,}/g) || []).filter((w) => !stop.has(w));
  const nums = (clean.match(/\b\d+\b/g) || []).map((n) => "n:" + n);
  // Roman numerals & Latin names/terms (e.g. XVIII, XIX, Homo, Ludens)
  const latin = (clean.match(/\b[a-z]{2,}\b/g) || []).filter(
    (w) => w !== "id" && w !== "px" && w !== "js" && w !== "css",
  );
  return [...cyr, ...nums, ...latin];
}

// Fast bounded Levenshtein distance (returns maxDist + 1 if exceeded)
function editDistBounded(a, b, maxDist = 2) {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  const prev = new Int32Array(lb + 1);
  const curr = new Int32Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const v = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    for (let j = 0; j <= lb; j++) prev[j] = curr[j];
  }
  return prev[lb];
}

// Score how well token `w` is present in `ocrSet` / `ocrArr` (handles 1–2 char OCR typos on HD screens!)
function tokenMatchWeight(w, ocrSet, ocrArr) {
  if (ocrSet.has(w)) return 1.0;
  // Numbers must match exactly so "11" never fuzzy-matches "21" and "1845" never matches "1841"!
  if (w.startsWith("n:")) return 0;
  if (w.length < 4) return 0;

  const maxD = w.length >= 7 ? 2 : 1;
  let best = 0;
  for (const ow of ocrArr) {
    if (ow.startsWith("n:")) continue;
    if (Math.abs(ow.length - w.length) > maxD) continue;
    const d = editDistBounded(w, ow, maxD);
    if (d === 1) {
      const sc = w.length >= 6 ? 0.90 : 0.82;
      if (sc > best) best = sc;
      break;
    } else if (d === 2 && w.length >= 7) {
      if (0.76 > best) best = 0.76;
    }
  }
  if (best > 0) return best;

  // Prefix stem match (Russian grammatical endings / OCR tail clip)
  if (w.length >= 5) {
    const pref = w.slice(0, Math.min(5, w.length - 1));
    for (const ow of ocrArr) {
      if (!ow.startsWith("n:") && ow.startsWith(pref) && Math.abs(ow.length - w.length) <= 3) {
        return 0.80;
      }
    }
  }
  return 0;
}

function extractMathTokens(raw, isOcr = false) {
  const withoutCyrWords = stripLatexToReadable(raw).replace(/[а-яёА-ЯЁ]{2,}/g, " ");
  let s = withoutCyrWords
    .toLowerCase()
    .replace(/(?<![a-zа-я])х(?![a-zа-я])/g, "x")
    .replace(/(?<![a-zа-я])у(?![a-zа-я])/g, "y")
    .replace(/²/g, "^2")
    .replace(/³/g, "^3")
    .replace(/⁴/g, "^4")
    .replace(/⁵/g, "^5")
    .replace(/∞/g, " inf ")
    .replace(/π/g, " pi ")
    .replace(/√/g, " sqrt ")
    .replace(/∫/g, " int ")
    .replace(/∂/g, " d ")
    .replace(/−|–|—/g, "-");

  const variants = [s];
  if (isOcr) {
    const zAsX = s
      .replace(/z\?/g, "x2")
      .replace(/x\?/g, "x2")
      .replace(/([0-9(\s+\-*/])z(?![a-z])/g, "$1x")
      .replace(/(?<![a-z])z(?=[0-9)\s+\-*/,^])/g, "x")
      .replace(/(arcsin|arccos|arctan|sinh|cosh|tanh|sin|cos|tan|cot|sec|csc|ln)([xyz])(?![a-z])/g, "$1 $2")
      .replace(/([xyz])(arcsin|arccos|arctan|sinh|cosh|tanh|sin|cos|tan|cot|sec|csc|ln)/g, "$1 $2");
    if (zAsX !== s) variants.push(zAsX);
  }

  const tokens = new Set();
  const funcs = [
    "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "coth",
    "sin", "cos", "tan", "cot", "sec", "csc", "ln", "log",
    "lim", "sqrt", "int", "pi", "inf", "delta",
  ];
  const patterns = [
    /sin\(?2x\)?/g, /cos\(?2x\)?/g, /sin\^?2/g, /cos\^?2/g, /tan\^?2/g, /csc\^?2/g, /sec\^?2/g,
    /sin\(?xy\)?/g, /cos\(?xy\)?/g, /arctan\(?xy\)?/g, /arctan\(?x2\)?/g,
    /x\^?2/g, /x\^?3/g, /x\^?4/g, /x\^?5/g, /y\^?2/g, /y\^?3/g, /z\^?2/g,
    /e\^?-?x\^?2?/g, /e\^?2x/g, /e\^?xy/g, /e\^?y/g, /e\^?x/g,
    /2x/g, /3x/g, /4x/g, /5x/g, /6x/g, /9x/g, /2y/g, /3y/g, /6y/g,
    /xyz/g, /xy/g, /dx/g, /dy/g, /dz/g,
    /1\+x/g, /1-x/g, /x\+y/g, /x-y/g, /x\+1/g, /x-1/g,
    /x2\+y2/g, /x2\+1/g, /1\+x2/g, /1-x2/g, /a2-x2/g,
    /x\^a/g, /x\^x/g, /x\^sin/g, /x\^ln/g,
  ];

  for (const v of variants) {
    for (const fn of funcs) {
      if (new RegExp(`\\b${fn}\\b`).test(v) || v.includes(fn)) tokens.add(fn);
    }
    const compact = v.replace(/\s+/g, "");
    const compactNoCaret = compact.replace(/[\^()]/g, "");
    for (const re of patterns) {
      for (const m of compact.match(re) || []) tokens.add(m.replace(/[\^()]/g, ""));
      for (const m of compactNoCaret.match(re) || []) tokens.add(m.replace(/[\^()]/g, ""));
    }
    const latinWords = v.match(/\b[a-z][a-z0-9]{0,7}\b/g) || [];
    for (const w of latinWords) {
      if (w.length >= 1) tokens.add(w);
    }
    const nums = v.match(/\b\d+(?:\.\d+)?\b/g) || [];
    for (const n of nums) tokens.add("num:" + n);
  }
  return Array.from(tokens);
}

function charTrigrams(words) {
  const grams = new Set();
  for (const w of words) {
    const clean = w.startsWith("n:") ? w.slice(2) : w;
    if (clean.length < 3) {
      grams.add(clean);
      continue;
    }
    for (let i = 0; i <= clean.length - 3; i++) {
      grams.add(clean.slice(i, i + 3));
    }
  }
  return grams;
}

function normalizeQuestionItem(raw, fallbackId, sourceName) {
  if (!raw || typeof raw !== "object") return null;
  const text = String(raw.text || raw.question || raw.q || "").trim();
  if (!text) return null;

  let options = [];
  if (Array.isArray(raw.options)) {
    options = raw.options.map((o) => String(o).trim()).filter(Boolean);
  } else if (Array.isArray(raw.answers)) {
    options = raw.answers.map((o) => String(o).trim()).filter(Boolean);
  } else if (Array.isArray(raw.o)) {
    options = raw.o.map((o) => String(o).trim()).filter(Boolean);
  }

  let correctIndex = -1;
  let correctText = "";
  if (typeof raw.correct === "number" && options[raw.correct] !== undefined) {
    correctIndex = raw.correct;
    correctText = options[raw.correct];
  } else if (typeof raw.a === "number" && options[raw.a] !== undefined) {
    correctIndex = raw.a;
    correctText = options[raw.a];
  } else if (typeof raw.correctIndex === "number" && options[raw.correctIndex] !== undefined) {
    correctIndex = raw.correctIndex;
    correctText = options[raw.correctIndex];
  } else if (typeof raw.answer === "string") {
    correctText = raw.answer.trim();
    correctIndex = options.findIndex((o) => o === correctText);
  } else if (typeof raw.correct === "string") {
    correctText = raw.correct.trim();
    correctIndex = options.findIndex((o) => o === correctText);
  }

  if (!correctText && options.length > 0 && correctIndex >= 0) {
    correctText = options[correctIndex];
  }

  return {
    id: raw.id ?? fallbackId,
    subject: raw.subject || sourceName,
    text,
    options,
    correctIndex,
    correctText: correctText || (options[0] || ""),
  };
}

function parseTxtQuestions(content, sourceName) {
  const items = [];
  const blocks = content
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n+/)
    .map((b) => b.trim())
    .filter(Boolean);

  let idx = 1;
  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;

    if (lines.length === 1 && lines[0].includes("\t")) {
      const [q, a] = lines[0].split("\t");
      if (q && a) {
        items.push(normalizeQuestionItem({ id: idx++, text: q.trim(), answer: a.trim(), options: [a.trim()] }, idx, sourceName));
      }
      continue;
    }

    let qText = lines[0].replace(/^(?:Q:|Вопрос:|В:|\d+[.)])\s*/i, "").trim();
    const options = [];
    let answer = "";
    let correctIndex = -1;

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (/^(?:A:|Ответ:|О:|Правильный ответ:|Правильный:)/i.test(line)) {
        answer = line.replace(/^(?:A:|Ответ:|О:|Правильный ответ:|Правильный:)\s*/i, "").trim();
      } else if (/^\*\s*/.test(line)) {
        const clean = line.replace(/^\*\s*(?:[A-Ea-eА-Еа-е1-5][.)]\s*)?/, "").trim();
        correctIndex = options.length;
        options.push(clean);
      } else if (/^[A-Ea-eА-Еа-е1-5][.)]\s+/.test(line)) {
        options.push(line.replace(/^[A-Ea-eА-Еа-е1-5][.)]\s+/, "").trim());
      } else if (!options.length && !answer) {
        qText += " " + line;
      }
    }

    if (correctIndex >= 0 && !answer) answer = options[correctIndex];
    if (qText && (answer || options.length)) {
      items.push(
        normalizeQuestionItem(
          { id: idx++, text: qText, options, correct: correctIndex >= 0 ? correctIndex : answer },
          idx,
          sourceName,
        ),
      );
    }
  }
  return items.filter(Boolean);
}

function loadFileQuestions(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const baseName = path.basename(filePath, ext);
  const rawContent = fs.readFileSync(filePath, "utf8");

  if (ext === ".json") {
    const parsed = JSON.parse(rawContent);
    const subject = (!Array.isArray(parsed) && parsed.subject) || baseName;
    const arr = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.questions)
        ? parsed.questions
        : Object.entries(parsed).map(([q, a], i) => ({ id: i + 1, text: q, answer: String(a) }));
    return arr
      .map((item, i) => normalizeQuestionItem({ ...item, subject: item.subject || subject }, i + 1, subject))
      .filter(Boolean);
  }

  if (ext === ".js") {
    const ctx = { window: {}, module: { exports: {} }, exports: {} };
    vm.runInNewContext(rawContent, ctx, { timeout: 2000 });
    let list = null;
    for (const val of Object.values(ctx.window)) {
      if (Array.isArray(val) && val.length) {
        list = val;
        break;
      }
    }
    if (!list && Array.isArray(ctx.module.exports)) list = ctx.module.exports;
    if (!list && Array.isArray(ctx.module.exports?.questions)) list = ctx.module.exports.questions;
    if (!list) return [];
    return list.map((item, i) => normalizeQuestionItem(item, i + 1, baseName)).filter(Boolean);
  }

  if (ext === ".txt") {
    return parseTxtQuestions(rawContent, baseName);
  }

  return [];
}

class QADatabase {
  constructor() {
    this.questions = [];
    this.files = [];
    this.cyrIdf = new Map();
    this.mathIdf = new Map();
    this.optIdf = new Map();
    this.hasFormulas = false;
  }

  loadFolder(dataDir) {
    this.questions = [];
    this.files = [];
    this.hasFormulas = false;
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
      return this.summary();
    }

    const entries = fs
      .readdirSync(dataDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(json|js|txt)$/i.test(e.name) && !/^readme/i.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = path.join(dataDir, entry.name);
      try {
        const loaded = loadFileQuestions(fullPath);
        this.files.push({ name: entry.name, count: loaded.length, path: fullPath });
        for (const q of loaded) {
          this.questions.push(this._indexQuestion(q));
          if (
            !this.hasFormulas &&
            (/\$[^$]+\$/.test(q.text) || q.options.some((o) => /\$[^$]+\$/.test(o)))
          ) {
            this.hasFormulas = true;
          }
        }
      } catch (err) {
        this.files.push({ name: entry.name, count: 0, error: err.message, path: fullPath });
      }
    }

    this._computeIdf();
    return this.summary();
  }

  _indexQuestion(q) {
    const readableText = stripLatexToReadable(q.text);
    const hasLatex = /\$[^$]+\$/.test(q.text) || q.options.some((o) => /\$[^$]+\$/.test(o));
    const cyrWords = extractCyrWords(readableText);
    const cyrSet = new Set(cyrWords);
    const cyrGrams = charTrigrams(cyrWords);
    const mathTokens = hasLatex ? extractMathTokens(q.text) : [];
    const mathSet = new Set(mathTokens);

    let partialVar = null;
    if (hasLatex) {
      if (/\\partial\s*x(?!\s*\\partial)/.test(q.text) || /\\frac\{\\partial\^?2?\s*f\}\{\\partial\s*x/.test(q.text)) {
        partialVar = "x";
      } else if (/\\partial\s*y(?!\s*\\partial)/.test(q.text) || /\\frac\{\\partial\^?2?\s*f\}\{\\partial\s*y/.test(q.text)) {
        partialVar = "y";
      } else if (/\\partial\s*z/.test(q.text)) {
        partialVar = "z";
      }
    }

    const optTokens = new Set();
    const optCyrWords = new Set();
    const optReadable = q.options.map((opt) => {
      const r = stripLatexToReadable(opt);
      if (hasLatex) {
        for (const tok of extractMathTokens(opt)) optTokens.add(tok);
      }
      for (const w of extractCyrWords(r)) optCyrWords.add(w);
      return r;
    });
    const optCyrArr = Array.from(optCyrWords);
    const optGrams = charTrigrams(optCyrArr);

    const searchBlob = (
      `${q.id} ${q.subject} ${q.text} ${readableText} ` +
      `${q.options.join(" ")} ${optReadable.join(" ")}`
    )
      .toLowerCase()
      .replace(/ё/g, "е");

    return {
      ...q,
      hasLatex,
      readableText,
      normText: normCyr(readableText),
      cyrWords,
      cyrSet,
      cyrGrams,
      mathSet,
      partialVar,
      optTokens,
      optCyrWords,
      optCyrArr,
      optGrams,
      optReadable,
      searchBlob,
    };
  }

  _computeIdf() {
    const N = Math.max(1, this.questions.length);
    const cyrDf = new Map();
    const mathDf = new Map();
    const optDf = new Map();

    for (const q of this.questions) {
      for (const w of q.cyrSet) cyrDf.set(w, (cyrDf.get(w) || 0) + 1);
      for (const t of q.mathSet) mathDf.set(t, (mathDf.get(t) || 0) + 1);
      for (const t of q.optTokens) optDf.set(t, (optDf.get(t) || 0) + 1);
      for (const w of q.optCyrWords) optDf.set("c:" + w, (optDf.get("c:" + w) || 0) + 1);
    }

    this.cyrIdf = new Map();
    for (const [k, df] of cyrDf) this.cyrIdf.set(k, Math.log((N + 1) / (df + 1)) + 0.5);

    this.mathIdf = new Map();
    for (const [k, df] of mathDf) this.mathIdf.set(k, Math.log((N + 1) / (df + 1)) + 0.6);

    this.optIdf = new Map();
    for (const [k, df] of optDf) this.optIdf.set(k, Math.log((N + 1) / (df + 1)) + 0.5);
  }

  summary() {
    return {
      total: this.questions.length,
      hasFormulas: this.hasFormulas,
      files: this.files.map((f) => ({ name: f.name, count: f.count, error: f.error || null })),
    };
  }

  // High-precision matcher when question text and options text are OCR'd separately (e.g. Культурология & Психология).
  matchQuestionAndOptions({ qRus = "", optRus = "", qEng = "" }, topK = 4) {
    if (!this.questions.length) return [];
    const qText = `${qRus} ${qEng}`.trim();
    const allText = `${qText}\n${optRus}`.trim();
    if (!allText) return [];

    const qWords = extractCyrWords(qText);
    const qSet = new Set(qWords);
    const qGrams = charTrigrams(qWords);
    const qNorm = normCyr(qText);

    const optWords = extractCyrWords(optRus || allText);
    const optSet = new Set(optWords);
    const optGrams = charTrigrams(optWords);

    const allWords = extractCyrWords(allText);
    const allSet = new Set(allWords);

    // High-IDF tokens observed in the question stem (crucial to separate e.g. "Ильенкову" vs "Лотману", "11" vs "220")
    const strongQ = [];
    for (const w of qSet) {
      const idf = this.cyrIdf.get(w) || 0;
      if (idf >= 2.0) strongQ.push({ w, idf });
    }
    const strongQSum = strongQ.reduce((s, x) => s + x.idf, 0);

    const hasQ = qWords.length > 0;
    const hasOpt = (optRus || "").trim().length > 2;

    const scored = [];
    for (const q of this.questions) {
      // 1. Question stem IDF recall (with fuzzy typo tolerance for HD/720p OCR)
      let qNum = 0;
      let qDen = 0;
      const srcSet = hasQ ? qSet : allSet;
      const srcArr = hasQ ? qWords : allWords;
      for (const w of q.cyrSet) {
        const idf = this.cyrIdf.get(w) || 1;
        qDen += idf;
        const m = tokenMatchWeight(w, srcSet, srcArr);
        if (m > 0) qNum += idf * m;
      }
      const qRecall = qDen > 0 ? qNum / qDen : 0;

      // 2. Question stem precision (how many observed high-IDF words from screen does this candidate contain?)
      let pNum = 0;
      let pDen = 0;
      for (const ow of srcSet) {
        const idf = this.cyrIdf.get(ow);
        if (!idf) continue;
        pDen += idf;
        if (q.cyrSet.has(ow)) {
          pNum += idf;
        } else {
          // Allow 1-char OCR typo on candidate word too
          const m = tokenMatchWeight(ow, q.cyrSet, q.cyrWords);
          if (m > 0) pNum += idf * m;
        }
      }
      const qPrec = pDen > 0 ? pNum / pDen : qRecall;
      const qF1 = qRecall + qPrec > 0 ? (2 * qRecall * qPrec) / (qRecall + qPrec) : 0;

      let strongHit = 0;
      for (const { w, idf } of strongQ) {
        if (q.cyrSet.has(w)) strongHit += idf;
        else {
          const m = tokenMatchWeight(w, q.cyrSet, q.cyrWords);
          if (m > 0) strongHit += idf * m;
        }
      }
      const strongPrec = strongQSum > 0 ? strongHit / strongQSum : qPrec;

      // 3. Character 3-gram recall on question (robust against merged/split words on HD screens)
      let gHit = 0;
      const srcGrams = hasQ ? qGrams : optGrams;
      for (const g of q.cyrGrams) {
        if (srcGrams.has(g)) gHit++;
      }
      const qGramScore = q.cyrGrams.size > 0 ? gHit / q.cyrGrams.size : 0;

      // 4. Options IDF recall + 3-gram overlap (powerful tie-breaker when 5 options are visible!)
      let optScore = 0;
      if (hasOpt && q.optCyrWords.size > 0) {
        let oNum = 0;
        let oDen = 0;
        for (const w of q.optCyrWords) {
          const idf = this.optIdf.get("c:" + w) || 1;
          oDen += idf;
          const m = tokenMatchWeight(w, optSet, optWords);
          if (m > 0) oNum += idf * m;
        }
        const oWord = oDen > 0 ? oNum / oDen : 0;
        let ogHit = 0;
        for (const g of q.optGrams) {
          if (optGrams.has(g)) ogHit++;
        }
        const oGram = q.optGrams.size > 0 ? ogHit / q.optGrams.size : 0;
        optScore = oWord * 0.75 + oGram * 0.25;
      }

      // 5. Exact substring / phrase match bonus
      let phraseBonus = 0;
      if (qNorm.length >= 12 && q.normText.length >= 12) {
        if (qNorm.includes(q.normText) || q.normText.includes(qNorm)) {
          phraseBonus = 0.12;
        } else if (q.cyrWords.length >= 3) {
          const keyPhrase = q.cyrWords.slice(0, 3).filter((w) => !w.startsWith("n:")).join(" ");
          if (keyPhrase.length >= 10 && qNorm.includes(keyPhrase)) phraseBonus = 0.05;
        }
      }

      const stemScore = qF1 * 0.56 + strongPrec * 0.24 + qGramScore * 0.20;
      const rawScore = hasOpt
        ? stemScore * 0.72 + optScore * 0.28 + phraseBonus
        : stemScore + phraseBonus;

      scored.push({
        id: q.id,
        subject: q.subject,
        text: q.text,
        options: q.options,
        correctIndex: q.correctIndex,
        correctText: q.correctText,
        rawScore,
        score: Math.min(0.99, Math.max(0, rawScore)),
        breakdown: {
          cyr: Number(stemScore.toFixed(2)),
          opt: Number(optScore.toFixed(2)),
          prec: Number(strongPrec.toFixed(2)),
        },
      });
    }

    scored.sort((a, b) => b.rawScore - a.rawScore);
    const best = scored[0];
    if (!best || best.rawScore < 0.14) return [];
    return scored.slice(0, topK).map(({ rawScore, ...rest }) => rest);
  }

  // Match full-screen OCR text (fallback when layout segmentation didn't isolate a question block).
  matchScreenText(ocrInput, topK = 4) {
    if (!this.questions.length) return [];
    const rusText = typeof ocrInput === "string" ? ocrInput : ocrInput.rus || "";
    const engText = typeof ocrInput === "string" ? ocrInput : ocrInput.eng || "";
    const combined = `${rusText}\n${engText}`.trim();
    if (!combined) return [];

    // For non-LaTeX databases (e.g. Культурология & Психология), use fuzzy text + options matching
    if (!this.hasFormulas) {
      const ocrWords = extractCyrWords(combined);
      const ocrSet = new Set(ocrWords);
      const ocrGrams = charTrigrams(ocrWords);
      const normCombined = normCyr(combined);

      const scored = [];
      for (const q of this.questions) {
        let qNum = 0;
        let qDen = 0;
        for (const w of q.cyrSet) {
          const idf = this.cyrIdf.get(w) || 1;
          qDen += idf;
          const m = tokenMatchWeight(w, ocrSet, ocrWords);
          if (m > 0) qNum += idf * m;
        }
        const qWordScore = qDen > 0 ? qNum / qDen : 0;

        let gHit = 0;
        for (const g of q.cyrGrams) {
          if (ocrGrams.has(g)) gHit++;
        }
        const qGramScore = q.cyrGrams.size > 0 ? gHit / q.cyrGrams.size : 0;

        let oNum = 0;
        let oDen = 0;
        for (const w of q.optCyrWords) {
          const idf = this.optIdf.get("c:" + w) || 1;
          oDen += idf;
          const m = tokenMatchWeight(w, ocrSet, ocrWords);
          if (m > 0) oNum += idf * m;
        }
        const optScore = oDen > 0 ? oNum / oDen : 0;

        let phraseBonus = 0;
        if (q.normText.length >= 12 && normCombined.includes(q.normText)) phraseBonus = 0.14;

        const rawScore = qWordScore * 0.52 + qGramScore * 0.18 + optScore * 0.30 + phraseBonus;
        scored.push({
          id: q.id,
          subject: q.subject,
          text: q.text,
          options: q.options,
          correctIndex: q.correctIndex,
          correctText: q.correctText,
          rawScore,
          score: Math.min(0.99, Math.max(0, rawScore)),
          breakdown: {
            cyr: Number(qWordScore.toFixed(2)),
            opt: Number(optScore.toFixed(2)),
          },
        });
      }
      scored.sort((a, b) => b.rawScore - a.rawScore);
      if (!scored[0] || scored[0].rawScore < 0.18) return [];
      return scored.slice(0, topK).map(({ rawScore, ...rest }) => rest);
    }

    const ocrCyrWords = extractCyrWords(rusText + " " + engText);
    const ocrCyrSet = new Set(ocrCyrWords);
    const ocrCyrGrams = charTrigrams(ocrCyrWords);
    const ocrMathSet = new Set(extractMathTokens(engText + " " + rusText, true));
    const ocrCompact = combined
      .replace(/[а-яёА-ЯЁ]{2,}/g, " ")
      .toLowerCase()
      .replace(/\s+/g, "");

    const strongOcrCyr = [];
    for (const w of ocrCyrSet) {
      const idf = this.cyrIdf.get(w) || 0;
      if (idf >= 2.2) strongOcrCyr.push({ w, idf });
    }
    const strongOcrCyrSum = strongOcrCyr.reduce((s, x) => s + x.idf, 0);

    let ocrPartialVar = null;
    const hasDx = /(?:∂|d|д)\s*f?\s*\/?\s*(?:∂|d|д)\s*(?:x|х)(?![a-zа-я])|\bdx\b/i.test(engText);
    const hasDy = /(?:∂|d|д)\s*f?\s*\/?\s*(?:∂|d|д)\s*(?:y|у)(?![a-zа-я])|\bdy\b/i.test(engText);
    const hasDz = /(?:∂|d|д)\s*f?\s*\/?\s*(?:∂|d|д)\s*z(?![a-zа-я])|\bdz\b/i.test(engText);
    if (hasDx && !hasDy && !hasDz) ocrPartialVar = "x";
    else if (hasDy && !hasDx && !hasDz) ocrPartialVar = "y";
    else if (hasDz && !hasDx && !hasDy) ocrPartialVar = "z";

    const scored = [];
    for (const q of this.questions) {
      let cyrNum = 0;
      let cyrDen = 0;
      for (const w of q.cyrSet) {
        const idf = this.cyrIdf.get(w) || 1;
        cyrDen += idf;
        const m = tokenMatchWeight(w, ocrCyrSet, ocrCyrWords);
        if (m > 0) cyrNum += idf * m;
      }
      const cyrWordScore = cyrDen > 0 ? cyrNum / cyrDen : 0;

      let strongHitSum = 0;
      for (const { w, idf } of strongOcrCyr) {
        if (q.cyrSet.has(w)) strongHitSum += idf;
      }
      const strongPrec = strongOcrCyrSum > 0 ? strongHitSum / strongOcrCyrSum : cyrWordScore;

      let gramHits = 0;
      for (const g of q.cyrGrams) {
        if (ocrCyrGrams.has(g)) gramHits++;
      }
      const cyrGramScore = q.cyrGrams.size > 0 ? gramHits / q.cyrGrams.size : 0;
      const cyrScore = cyrWordScore * 0.50 + strongPrec * 0.30 + cyrGramScore * 0.20;

      let mathNum = 0;
      let mathDen = 0;
      let missingKeyFuncs = 0;
      const keyFuncSet = new Set([
        "sin", "cos", "tan", "cot", "sec", "csc", "sinh", "cosh", "tanh",
        "arcsin", "arccos", "arctan", "ln", "log", "e", "ex", "e2x", "exy", "ey",
      ]);
      for (const t of q.mathSet) {
        const idf = this.mathIdf.get(t) || 1;
        mathDen += idf;
        if (ocrMathSet.has(t)) {
          mathNum += idf;
        } else if (t.length >= 2 && ocrCompact.includes(t)) {
          mathNum += idf * 0.85;
        } else if (keyFuncSet.has(t)) {
          missingKeyFuncs++;
        }
      }
      const mathScore = Math.max(0, (mathDen > 0 ? mathNum / mathDen : 0) - missingKeyFuncs * 0.08);

      let optNum = 0;
      let optDen = 0;
      for (const t of q.optTokens) {
        const idf = this.optIdf.get(t) || 1;
        optDen += idf;
        if (ocrMathSet.has(t) || (t.length >= 2 && ocrCompact.includes(t))) {
          optNum += idf;
        }
      }
      for (const w of q.optCyrWords) {
        const idf = this.optIdf.get("c:" + w) || 1;
        optDen += idf;
        const m = tokenMatchWeight(w, ocrCyrSet, ocrCyrWords);
        if (m > 0) optNum += idf * m;
      }
      const optScore = optDen > 0 ? optNum / optDen : 0;

      let rawScore;
      if (q.mathSet.size === 0) {
        rawScore = cyrScore * 0.65 + optScore * 0.35;
      } else if (q.cyrSet.size === 0) {
        rawScore = mathScore * 0.6 + optScore * 0.4;
      } else if (strongOcrCyr.length >= 2) {
        rawScore = cyrScore * 0.50 + mathScore * 0.28 + optScore * 0.22 + strongPrec * 0.14;
      } else {
        rawScore = cyrScore * 0.34 + mathScore * 0.38 + optScore * 0.28;
      }

      if (q.partialVar && ocrPartialVar) {
        if (q.partialVar === ocrPartialVar) rawScore += 0.14;
        else rawScore -= 0.10;
      }

      if (q.cyrWords.length >= 3) {
        const keyPhrase = q.cyrWords.slice(0, 3).filter((w) => !w.startsWith("n:")).join(" ");
        if (keyPhrase.length >= 8 && normCyr(rusText).includes(keyPhrase)) rawScore += 0.05;
      }

      scored.push({
        id: q.id,
        subject: q.subject,
        text: q.text,
        options: q.options,
        correctIndex: q.correctIndex,
        correctText: q.correctText,
        rawScore,
        score: Math.min(0.99, Math.max(0, rawScore)),
        breakdown: {
          cyr: Number(cyrScore.toFixed(2)),
          math: Number(mathScore.toFixed(2)),
          opt: Number(optScore.toFixed(2)),
        },
      });
    }

    scored.sort((a, b) => b.rawScore - a.rawScore);
    if (!scored[0] || scored[0].rawScore < 0.15) return [];
    return scored.slice(0, topK).map(({ rawScore, ...rest }) => rest);
  }

  // Instant manual search by question ID, Russian keyword, or formula fragment.
  search(query, limit = 15) {
    const q = String(query || "")
      .trim()
      .toLowerCase()
      .replace(/ё/g, "е");
    if (!q) return this.questions.slice(0, limit).map(stripInternal);

    if (/^\d+$/.test(q)) {
      const num = Number(q);
      const exact = this.questions.filter((item) => Number(item.id) === num);
      const rest = this.questions.filter(
        (item) => Number(item.id) !== num && item.searchBlob.includes(q),
      );
      return [...exact, ...rest].slice(0, limit).map(stripInternal);
    }

    const parts = q.split(/\s+/).filter(Boolean);
    const hits = [];
    for (const item of this.questions) {
      let ok = true;
      for (const p of parts) {
        if (!item.searchBlob.includes(p)) {
          ok = false;
          break;
        }
      }
      if (ok) hits.push(item);
      if (hits.length >= limit) break;
    }
    return hits.map(stripInternal);
  }
}

function stripInternal(q) {
  return {
    id: q.id,
    subject: q.subject,
    text: q.text,
    options: q.options,
    correctIndex: q.correctIndex,
    correctText: q.correctText,
  };
}

module.exports = {
  QADatabase,
  stripLatexToReadable,
  normCyr,
  extractCyrWords,
  extractMathTokens,
  tokenMatchWeight,
  loadFileQuestions,
};
