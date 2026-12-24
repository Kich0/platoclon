// Offline Q&A database loader & high-precision text + code + math fuzzy matcher for Opensky Portable.
// Supports .json, .js (Platonus cpp_questions.js / math_questions.js / cult_psych_questions.js format), and .txt Q&A files.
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

function compactNorm(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[«»“”„]/g, '"')
    .replace(/[‘’`]/g, "'")
    .replace(/[−–—]/g, "-")
    .replace(/\s+/g, "");
}

// Extract Russian words + numbers + Latin terms (vital for general Russian tests).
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
  const latin = (clean.match(/\b[a-z]{2,}\b/g) || []).filter(
    (w) => w !== "id" && w !== "px" && w !== "js" && w !== "css",
  );
  return [...cyr, ...nums, ...latin];
}

// Rich C++ / mixed Cyrillic+Code tokenizer preserving identifiers, signed/float numbers, operators & compact expressions.
function extractCodeTokens(rusStr, engStr = "", isOcr = false) {
  const rusClean = String(rusStr || "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/([а-я])a([а-я])/g, "$1а$2")
    .replace(/([а-я])e([а-я])/g, "$1е$2")
    .replace(/([а-я])o([а-я])/g, "$1о$2")
    .replace(/([а-я])c([а-я])/g, "$1с$2")
    .replace(/([а-я])p([а-я])/g, "$1р$2")
    .replace(/([а-я])x([а-я])/g, "$1х$2");

  const codeSrc = String(engStr || rusStr || "")
    .replace(/[«»“”„]/g, '"')
    .replace(/[‘’`]/g, "'")
    .replace(/[−–—]/g, "-");

  const both = `${rusStr || ""}\n${engStr || ""}`
    .replace(/[«»“”„]/g, '"')
    .replace(/[‘’`]/g, "'")
    .replace(/[−–—]/g, "-");

  const tokens = new Set();

  // 1. Cyrillic words (keep length >= 2, let IDF downweight common words naturally!)
  for (const w of rusClean.match(/[а-я]{2,}/g) || []) {
    tokens.add(w);
  }

  // 2. Latin identifiers from English/code stream (length >= 2, plus meaningful single-letter code ids)
  const codeLower = codeSrc.toLowerCase();
  for (const w of codeLower.match(/[a-z_][a-z0-9_]*/g) || []) {
    if (w.length >= 2) {
      tokens.add("c:" + w);
    } else if (w.length === 1) {
      // Single-letter identifier when used as var/class/func name (avoid noise unless clearly code)
      tokens.add("v:" + w);
    }
  }
  // Also capture case-sensitive uppercase identifiers (A, B, C, D, E, F, G, H, K, M, N, P, Q, R, S, T, U, X, Y, Z)
  for (const m of codeSrc.match(/(?<![A-Za-z_])[A-Z](?![A-Za-z_])/g) || []) {
    tokens.add("U:" + m);
  }

  // 3. Numbers: signed integers & floats (exact!)
  const numMatches = codeSrc.match(/(?<![A-Za-z0-9_.])-?\d+(?:\.\d+)?/g) || [];
  for (const n of numMatches) {
    tokens.add("n:" + n);
    if (n.startsWith("-")) tokens.add("n:" + n.slice(1));
  }
  // Also pull numbers from rusStr in case engStr missed one or was empty
  if (rusStr && engStr) {
    for (const n of String(rusStr).match(/(?<![A-Za-zА-Яа-я0-9_.])-?\d+(?:\.\d+)?/g) || []) {
      tokens.add("n:" + n);
      if (n.startsWith("-")) tokens.add("n:" + n.slice(1));
    }
  }

  // 4. Operators & critical C++ syntax markers (whitespace-tolerant for OCR spacing like "= =" or "- >")
  const normOps = both
    .replace(/=\s*=/g, "==")
    .replace(/!\s*=/g, "!=")
    .replace(/<\s*=/g, "<=")
    .replace(/>\s*=/g, ">=")
    .replace(/<\s*</g, "<<")
    .replace(/>\s*>/g, ">>")
    .replace(/:\s*:/g, "::")
    .replace(/-\s*>/g, "->")
    .replace(/\+\s*\+/g, "++")
    .replace(/&\s*&\s*=/g, "&&=")
    .replace(/&\s*&/g, "&&")
    .replace(/\|\s*\|/g, "||")
    .replace(/\+\s*=/g, "+=")
    .replace(/-\s*=/g, "-=")
    .replace(/\*\s*=/g, "*=")
    .replace(/\/\s*=/g, "/=")
    .replace(/%\s*=/g, "%=");

  const multiOps = ["&&=", "==", "!=", "<=", ">=", "<<", ">>", "::", "->", "++", "--", "&&", "||", "+=", "-=", "*=", "/=", "%=", "..."];
  for (const op of multiOps) {
    if (normOps.includes(op)) tokens.add("op:" + op);
  }
  // Critical single-char C++ operators (crucial for 14 / 5 vs 14 % 5, 5 | 3, ~, #, &, ^, <> vs "")
  if (/(?:^|[\s(0-9A-Za-z_])\/(?=[\s(0-9A-Za-z_])/.test(codeSrc)) tokens.add("op:/");
  if (codeSrc.includes("%") || rusClean.includes("%")) tokens.add("op:%");
  if (codeSrc.includes("^") || rusClean.includes("^")) tokens.add("op:^");
  if (codeSrc.includes("~") || rusClean.includes("~")) tokens.add("op:~");
  if (codeSrc.includes("#") || rusClean.includes("#")) tokens.add("op:#");
  if (codeSrc.includes("?")) tokens.add("op:?");
  if (/(?<![&])&(?![&=])/.test(normOps)) tokens.add("op:&");
  if (/(?<![|])\|(?![|])/.test(normOps)) tokens.add("op:|");

  // #include <filename> vs #include "filename" (Q167 vs Q168!)
  if (/#\s*include\s*</i.test(both) || /<\s*filename\s*>/i.test(both)) {
    tokens.add("inc:angle");
  }
  if (/#\s*include\s*"/i.test(both) || /"\s*filename\s*"/i.test(both) || /''\s*filename/i.test(both)) {
    tokens.add("inc:quote");
  }

  // 5. Compact binary arithmetic/comparison expressions (separates 14/5 vs 14%5, A+B*C vs 3*A+5, etc.)
  const compactCode = codeSrc.replace(/[а-яёА-ЯЁ]+/g, " ").replace(/\s+/g, "");
  for (const m of compactCode.match(/\d+[/%|^&*+-]\d+/g) || []) {
    tokens.add("ex:" + m);
  }
  // Array/struct literal signatures like {4,3,2,1} or {1,9,5,3}
  for (const m of compactCode.match(/\{-?\d+(?:,-?\d+){1,6}\}/g) || []) {
    tokens.add("arr:" + m);
  }
  // Function-call / prototype signatures like D(K,3.14), D(K,double(K)), D(N=K,3.14), operator()(X&), operator double(void)
  const lowerCompact = compactCode.toLowerCase();
  for (const m of lowerCompact.match(/[a-z_][a-z0-9_]*\([^()]{0,24}\)/g) || []) {
    if (m.length >= 4) tokens.add("fn:" + m);
  }
  // Overloaded operator signatures (separates Q80/Q81/Q82/Q83-Q91 even when bottom lines are off-screen at 720p!)
  const opSigRe = /operator\s*([+\-*/%!=<>|&^~\[\]()]{1,3}|double|int|char|float|x)\s*\(([^)]{0,28})\)/gi;
  let opm;
  while ((opm = opSigRe.exec(normOps)) !== null) {
    const sym = opm[1].toLowerCase().replace(/\s+/g, "");
    const args = opm[2].toLowerCase().replace(/\s+/g, "");
    tokens.add(`opfn:${sym}(${args})`);
    tokens.add(`opfn:${sym}`);
  }

  // OCR-specific fallback tolerances (e.g. Tesseract reading `|` as `l` or `I` between digits: "5 | 3" -> "5 l 3")
  if (isOcr) {
    if (/\b5\s*[|Il1]\s*3\b/.test(both)) {
      tokens.add("op:|");
      tokens.add("ex:5|3");
    }
    // OCR sometimes drops `#` in `#include`
    if (/\binclude\s*</i.test(both)) tokens.add("inc:angle");
    if (/\binclude\s*"/i.test(both)) tokens.add("inc:quote");
  }

  return Array.from(tokens);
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
  // Exact-only token types: numbers, operators, 1-letter ids, expressions, include markers
  if (
    w.startsWith("n:") ||
    w.startsWith("op:") ||
    w.startsWith("v:") ||
    w.startsWith("U:") ||
    w.startsWith("ex:") ||
    w.startsWith("inc:")
  ) {
    return 0;
  }
  if (w.startsWith("arr:") || w.startsWith("fn:") || w.startsWith("opfn:")) {
    // Allow 1-char OCR typo on longer array/call/operator signatures (>= 8 chars)
    if (w.length < 8) return 0;
    const prefix = w.slice(0, w.indexOf(":") + 1);
    for (const ow of ocrArr) {
      if (!ow.startsWith(prefix)) continue;
      if (Math.abs(ow.length - w.length) <= 1 && editDistBounded(w, ow, 1) <= 1) return 0.85;
    }
    return 0;
  }

  const isCodeId = w.startsWith("c:");
  const core = isCodeId ? w.slice(2) : w;
  if (core.length < 4) return 0;

  const maxD = core.length >= 7 ? 2 : 1;
  let best = 0;
  for (const ow of ocrArr) {
    if (isCodeId) {
      if (!ow.startsWith("c:")) continue;
      const oCore = ow.slice(2);
      if (Math.abs(oCore.length - core.length) > maxD) continue;
      const d = editDistBounded(core, oCore, maxD);
      if (d === 1) {
        best = Math.max(best, core.length >= 6 ? 0.90 : 0.82);
        break;
      } else if (d === 2 && core.length >= 7) {
        best = Math.max(best, 0.74);
      }
    } else {
      if (ow.includes(":")) continue;
      if (Math.abs(ow.length - core.length) > maxD) continue;
      const d = editDistBounded(core, ow, maxD);
      if (d === 1) {
        best = Math.max(best, core.length >= 6 ? 0.90 : 0.82);
        break;
      } else if (d === 2 && core.length >= 7) {
        best = Math.max(best, 0.76);
      }
    }
  }
  if (best > 0) return best;

  // Prefix stem match (Russian grammatical endings / OCR tail clip)
  if (!isCodeId && core.length >= 5) {
    const pref = core.slice(0, Math.min(5, core.length - 1));
    for (const ow of ocrArr) {
      if (!ow.includes(":") && ow.startsWith(pref) && Math.abs(ow.length - core.length) <= 3) {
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
    const clean = w.includes(":") ? w.slice(w.indexOf(":") + 1) : w;
    if (clean.length < 3) {
      if (clean.length >= 1) grams.add(clean);
      continue;
    }
    for (let i = 0; i <= clean.length - 3; i++) {
      grams.add(clean.slice(i, i + 3));
    }
  }
  return grams;
}

function compactNgrams(str, n = 4) {
  const s = compactNorm(str);
  const set = new Set();
  if (s.length <= n) {
    if (s.length) set.add(s);
    return set;
  }
  for (let i = 0; i <= s.length - n; i++) {
    set.add(s.slice(i, i + n));
  }
  return set;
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
    this.codeQIdf = new Map();
    this.codeOptIdf = new Map();
    this.hasFormulas = false;
    this.hasCode = false;
  }

  loadFolder(dataDir) {
    this.questions = [];
    this.files = [];
    this.hasFormulas = false;
    this.hasCode = false;
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
      return this.summary();
    }

    const entries = fs
      .readdirSync(dataDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(json|js|txt)$/i.test(e.name) && !/^readme/i.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));

    let codeLikeCount = 0;
    const codeRe = /#include|\b(?:int|void|class|struct|return|cout|public|private|virtual|operator|switch|double|float|char|friend|override)\b|[a-zA-Z_]\w*\s*\([^)]*\)\s*[;{]/;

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
          if (codeRe.test(q.text) || q.options.some((o) => codeRe.test(o))) {
            codeLikeCount++;
          }
        }
      } catch (err) {
        this.files.push({ name: entry.name, count: 0, error: err.message, path: fullPath });
      }
    }

    this.hasCode = !this.hasFormulas && this.questions.length > 0 && codeLikeCount >= Math.max(3, this.questions.length * 0.12);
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

    // Rich code + Cyrillic index for C++ / programming exams
    const codeQTokens = extractCodeTokens(q.text, q.text, false);
    const codeQSet = new Set(codeQTokens);
    const qCompact = compactNorm(q.text);
    const qCompactGrams = compactNgrams(q.text, 4);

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
    const codeOptSet = new Set();
    const perOption = [];

    const optReadable = q.options.map((opt) => {
      const r = stripLatexToReadable(opt);
      if (hasLatex) {
        for (const tok of extractMathTokens(opt)) optTokens.add(tok);
      }
      for (const w of extractCyrWords(r)) optCyrWords.add(w);
      const oCodeToks = extractCodeTokens(opt, opt, false);
      for (const t of oCodeToks) codeOptSet.add(t);
      perOption.push({
        raw: opt,
        tokens: oCodeToks,
        tokenSet: new Set(oCodeToks),
        compact: compactNorm(opt),
        grams: compactNgrams(opt, 4),
      });
      return r;
    });
    const optCyrArr = Array.from(optCyrWords);
    const optGrams = charTrigrams(optCyrArr);
    const codeOptArr = Array.from(codeOptSet);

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
      codeQTokens,
      codeQSet,
      qCompact,
      qCompactGrams,
      codeOptSet,
      codeOptArr,
      perOption,
      stemDupCount: 1,
      searchBlob,
    };
  }

  _computeIdf() {
    const N = Math.max(1, this.questions.length);
    const cyrDf = new Map();
    const mathDf = new Map();
    const optDf = new Map();
    const codeQDf = new Map();
    const codeOptDf = new Map();
    const stemFreq = new Map();

    for (const q of this.questions) {
      stemFreq.set(q.qCompact, (stemFreq.get(q.qCompact) || 0) + 1);
      for (const w of q.cyrSet) cyrDf.set(w, (cyrDf.get(w) || 0) + 1);
      for (const t of q.mathSet) mathDf.set(t, (mathDf.get(t) || 0) + 1);
      for (const t of q.optTokens) optDf.set(t, (optDf.get(t) || 0) + 1);
      for (const w of q.optCyrWords) optDf.set("c:" + w, (optDf.get("c:" + w) || 0) + 1);
      for (const t of q.codeQSet) codeQDf.set(t, (codeQDf.get(t) || 0) + 1);
      for (const t of q.codeOptSet) codeOptDf.set(t, (codeOptDf.get(t) || 0) + 1);
    }

    for (const q of this.questions) {
      q.stemDupCount = stemFreq.get(q.qCompact) || 1;
    }

    this.cyrIdf = new Map();
    for (const [k, df] of cyrDf) this.cyrIdf.set(k, Math.log((N + 1) / (df + 1)) + 0.5);

    this.mathIdf = new Map();
    for (const [k, df] of mathDf) this.mathIdf.set(k, Math.log((N + 1) / (df + 1)) + 0.6);

    this.optIdf = new Map();
    for (const [k, df] of optDf) this.optIdf.set(k, Math.log((N + 1) / (df + 1)) + 0.5);

    this.codeQIdf = new Map();
    for (const [k, df] of codeQDf) {
      let boost = 1.0;
      if (k.startsWith("inc:") || k.startsWith("ex:") || k.startsWith("arr:") || k.startsWith("opfn:")) boost = 1.7;
      else if (k.startsWith("op:")) boost = 1.3;
      else if (k.startsWith("n:")) boost = 1.25;
      this.codeQIdf.set(k, (Math.log((N + 1) / (df + 1)) + 0.5) * boost);
    }

    this.codeOptIdf = new Map();
    for (const [k, df] of codeOptDf) {
      let boost = 1.0;
      if (k.startsWith("fn:") || k.startsWith("arr:")) boost = 1.4;
      else if (k.startsWith("n:") || k.startsWith("op:")) boost = 1.2;
      this.codeOptIdf.set(k, (Math.log((N + 1) / (df + 1)) + 0.5) * boost);
    }
  }

  summary() {
    return {
      total: this.questions.length,
      hasFormulas: this.hasFormulas,
      hasCode: this.hasCode,
      files: this.files.map((f) => ({ name: f.name, count: f.count, error: f.error || null })),
    };
  }

  // Ultra-high-precision C++ / Code + Russian matcher.
  // Combines stem IDF F1, compact code n-grams, critical operator/number precision,
  // AND per-option min/mean fit to guarantee 100% separation even on identical-stem questions!
  matchCodeQuestionAndOptions(
    { qRus = "", qEng = "", optRus = "", optEng = "", fullRus = "", fullEng = "" },
    topK = 4,
  ) {
    if (!this.questions.length) return [];
    const hasQ = (qRus + qEng).trim().length > 1;
    const hasOpt = (optRus + optEng).trim().length > 1;
    const combRus = `${qRus}\n${optRus}\n${fullRus}`.trim();
    const combEng = `${qEng}\n${optEng}\n${fullEng}`.trim();
    if (!combRus && !combEng) return [];

    const qToks = extractCodeTokens(hasQ ? qRus : combRus, hasQ ? qEng : combEng, true);
    const qSet = new Set(qToks);
    const qCompEng = compactNorm(hasQ ? qEng : combEng);
    const qCompRus = compactNorm(hasQ ? qRus : combRus);
    const qCompAll = qCompRus + "\n" + qCompEng;
    const qGrams = new Set([...compactNgrams(qCompRus, 4), ...compactNgrams(qCompEng, 4)]);

    const optToks = extractCodeTokens(hasOpt ? optRus : combRus, hasOpt ? optEng : combEng, true);
    const optSet = new Set(optToks);
    const optCompEng = compactNorm(hasOpt ? optEng : combEng);
    const optCompRus = compactNorm(hasOpt ? optRus : combRus);
    const optCompAll = optCompRus + "\n" + optCompEng;
    const optGrams = new Set([...compactNgrams(optCompRus, 4), ...compactNgrams(optCompEng, 4)]);

    const combToks = extractCodeTokens(combRus, combEng, true);
    const combSet = new Set(combToks);
    const combCompAll = qCompAll + "\n" + optCompAll;
    const combGrams = new Set([...qGrams, ...optGrams]);

    // Strong high-IDF tokens observed in question stem & options
    const strongQ = [];
    for (const w of qSet) {
      const idf = this.codeQIdf.get(w) || 0;
      if (idf >= 2.2) strongQ.push({ w, idf });
    }
    const strongQSum = strongQ.reduce((s, x) => s + x.idf, 0);

    const strongOpt = [];
    for (const w of optSet) {
      const idf = this.codeOptIdf.get(w) || 0;
      if (idf >= 2.2) strongOpt.push({ w, idf });
    }
    const strongOptSum = strongOpt.reduce((s, x) => s + x.idf, 0);

    const scored = [];
    for (const q of this.questions) {
      // 1. Stem IDF Recall (against qOcr, with small credit if a wrapped code line spilled into combOcr)
      let qNum = 0;
      let qDen = 0;
      for (const w of q.codeQSet) {
        const idf = this.codeQIdf.get(w) || 1;
        qDen += idf;
        const mQ = tokenMatchWeight(w, qSet, qToks);
        if (mQ > 0) {
          qNum += idf * mQ;
        } else if (hasQ && hasOpt) {
          const mC = tokenMatchWeight(w, combSet, combToks);
          if (mC > 0) qNum += idf * mC * 0.45;
        }
      }
      const qRecall = qDen > 0 ? qNum / qDen : 0;

      // 2. Stem IDF Precision
      let pNum = 0;
      let pDen = 0;
      for (const ow of qSet) {
        const idf = this.codeQIdf.get(ow);
        if (!idf) continue;
        pDen += idf;
        if (q.codeQSet.has(ow)) pNum += idf;
        else {
          const m = tokenMatchWeight(ow, q.codeQSet, q.codeQTokens);
          if (m > 0) pNum += idf * m;
        }
      }
      const qPrec = pDen > 0 ? pNum / pDen : qRecall;
      const qF1 = qRecall + qPrec > 0 ? (2 * qRecall * qPrec) / (qRecall + qPrec) : 0;

      // Strong stem token precision
      let sQHit = 0;
      for (const { w, idf } of strongQ) {
        if (q.codeQSet.has(w)) sQHit += idf;
        else {
          const m = tokenMatchWeight(w, q.codeQSet, q.codeQTokens);
          if (m > 0) sQHit += idf * m;
        }
      }
      const strongQPrec = strongQSum > 0 ? sQHit / strongQSum : qPrec;

      // 3. Stem compact 4-gram overlap (catches exact C++ syntax & expressions like 14/5 vs 14%5, A+B*C, etc.)
      let qgHit = 0;
      for (const g of q.qCompactGrams) {
        if (qGrams.has(g)) qgHit += 1;
        else if (combGrams.has(g)) qgHit += 0.4;
      }
      const qGramScore = q.qCompactGrams.size > 0 ? qgHit / q.qCompactGrams.size : 0;

      // Exact compact stem match bonus (huge for short/exact stems like "14/5" vs "14%5", "#include<filename>" vs "#include\"filename\"")
      let stemExactBonus = 0;
      if (q.qCompact.length >= 6) {
        if (qCompRus.includes(q.qCompact) || qCompEng.includes(q.qCompact)) {
          stemExactBonus = 0.14;
        }
      }
      // Critical disambiguator check for #include <filename> vs "filename" and 14/5 vs 14%5
      let criticalPenalty = 0;
      if (q.codeQSet.has("inc:angle") && qSet.has("inc:quote") && !qSet.has("inc:angle")) criticalPenalty += 0.25;
      if (q.codeQSet.has("inc:quote") && qSet.has("inc:angle") && !qSet.has("inc:quote")) criticalPenalty += 0.25;
      if (q.codeQSet.has("ex:14/5") && qSet.has("ex:14%5") && !qSet.has("ex:14/5")) criticalPenalty += 0.25;
      if (q.codeQSet.has("ex:14%5") && qSet.has("ex:14/5") && !qSet.has("ex:14%5")) criticalPenalty += 0.25;

      const stemScore = qF1 * 0.50 + strongQPrec * 0.22 + qGramScore * 0.28 + stemExactBonus - criticalPenalty;

      // 4. Options bag-of-tokens IDF F1 + per-option fit (mean + min!)
      let optScore = 0;
      let optMinFit = 0;
      if (q.perOption.length > 0) {
        const useOptSet = hasOpt ? optSet : combSet;
        const useOptToks = hasOpt ? optToks : combToks;
        const useOptComp = hasOpt ? optCompAll : combCompAll;
        const useOptGrams = hasOpt ? optGrams : combGrams;

        // Global options IDF recall
        let oNum = 0;
        let oDen = 0;
        for (const w of q.codeOptSet) {
          const idf = this.codeOptIdf.get(w) || 1;
          oDen += idf;
          const m = tokenMatchWeight(w, useOptSet, useOptToks);
          if (m > 0) oNum += idf * m;
        }
        const optRecall = oDen > 0 ? oNum / oDen : 0;

        // Global options IDF precision (crushes wrong sibling when screen has unique token like "maria" / "square" / "double"!)
        let opNum = 0;
        let opDen = 0;
        for (const ow of useOptSet) {
          const idf = this.codeOptIdf.get(ow);
          if (!idf) continue;
          opDen += idf;
          if (q.codeOptSet.has(ow)) opNum += idf;
          else {
            const m = tokenMatchWeight(ow, q.codeOptSet, q.codeOptArr);
            if (m > 0) opNum += idf * m;
          }
        }
        const optPrec = opDen > 0 ? opNum / opDen : optRecall;
        const optF1 = optRecall + optPrec > 0 ? (2 * optRecall * optPrec) / (optRecall + optPrec) : 0;

        // Strong observed option tokens precision
        let sOHit = 0;
        for (const { w, idf } of strongOpt) {
          if (q.codeOptSet.has(w)) sOHit += idf;
          else {
            const m = tokenMatchWeight(w, q.codeOptSet, q.codeOptArr);
            if (m > 0) sOHit += idf * m;
          }
        }
        const strongOptPrec = strongOptSum > 0 ? sOHit / strongOptSum : optPrec;

        // Per-option fit: check EVERY SINGLE option of candidate `q` individually!
        // When 4/5 options are shared between siblings (Q49-51, Q58-60, Q78-79, Q204-206),
        // the 1 unique option drives `optMinFit` to ~0.9 for the true match vs ~0.1 for wrong siblings!
        let fitSum = 0;
        let minFit = 1.0;
        for (const opt of q.perOption) {
          let fit = 0;
          if (opt.compact.length >= 4 && useOptComp.includes(opt.compact)) {
            fit = 1.0;
          } else {
            let tNum = 0;
            let tDen = 0;
            for (const w of opt.tokenSet) {
              const idf = this.codeOptIdf.get(w) || 1;
              tDen += idf;
              const m = tokenMatchWeight(w, useOptSet, useOptToks);
              if (m > 0) tNum += idf * m;
            }
            const tSc = tDen > 0 ? tNum / tDen : 0;

            let gHit = 0;
            for (const g of opt.grams) {
              if (useOptGrams.has(g)) gHit++;
            }
            const gSc = opt.grams.size > 0 ? gHit / opt.grams.size : tSc;
            fit = tDen > 0 ? tSc * 0.62 + gSc * 0.38 : gSc;
          }
          fitSum += fit;
          if (fit < minFit) minFit = fit;
        }
        const optMeanFit = fitSum / q.perOption.length;
        optMinFit = minFit;
        optScore = optF1 * 0.34 + strongOptPrec * 0.24 + optMeanFit * 0.22 + optMinFit * 0.20;
      }

      // Dynamic blend: shared-stem questions (e.g. "Укажите правильное утверждение:") rely even more on options!
      const sharedStem = q.stemDupCount > 1;
      let rawScore;
      if (hasOpt) {
        rawScore = sharedStem
          ? stemScore * 0.34 + optScore * 0.66
          : stemScore * 0.56 + optScore * 0.44;
      } else {
        rawScore = stemScore * 0.90 + optScore * 0.10;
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
          stem: Number(stemScore.toFixed(2)),
          opt: Number(optScore.toFixed(2)),
          minOpt: Number(optMinFit.toFixed(2)),
        },
      });
    }

    scored.sort((a, b) => b.rawScore - a.rawScore);
    const best = scored[0];
    if (!best || best.rawScore < 0.14) return [];
    return scored.slice(0, topK).map(({ rawScore, ...rest }) => rest);
  }

  // High-precision matcher when question text and options text are OCR'd separately (e.g. Культурология & Психология).
  matchQuestionAndOptions({ qRus = "", optRus = "", qEng = "", optEng = "" }, topK = 4) {
    if (!this.questions.length) return [];
    if (this.hasCode) {
      return this.matchCodeQuestionAndOptions({ qRus, qEng, optRus, optEng }, topK);
    }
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

      let pNum = 0;
      let pDen = 0;
      for (const ow of srcSet) {
        const idf = this.cyrIdf.get(ow);
        if (!idf) continue;
        pDen += idf;
        if (q.cyrSet.has(ow)) {
          pNum += idf;
        } else {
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

      let gHit = 0;
      const srcGrams = hasQ ? qGrams : optGrams;
      for (const g of q.cyrGrams) {
        if (srcGrams.has(g)) gHit++;
      }
      const qGramScore = q.cyrGrams.size > 0 ? gHit / q.cyrGrams.size : 0;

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

    if (this.hasCode) {
      return this.matchCodeQuestionAndOptions({ fullRus: rusText, fullEng: engText }, topK);
    }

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

  // Instant manual search by question ID, Russian keyword, C++ code, or formula fragment.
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
  compactNorm,
  extractCyrWords,
  extractCodeTokens,
  extractMathTokens,
  tokenMatchWeight,
  loadFileQuestions,
};
