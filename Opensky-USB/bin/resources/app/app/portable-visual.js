// Offline visual layout segmentation + KaTeX formula & option template matcher.
// Resolution-adaptive across HD (1280x720 / 1366x768), Full HD (1920x1080), and 4K HiDPI.
const { extractCyrWords, extractCodeTokens, extractMathTokens, tokenMatchWeight } = require("./portable-qa");

const TMPL_FONT_PX = 20;

function extractFormulaParts(text) {
  const parts = [];
  const re = /\$([^$]+)\$/g;
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    const tex = m[1].trim();
    if (tex) parts.push("$" + tex + "$");
  }
  return parts;
}

// Convert Electron BGRA bitmap -> single-channel ink mask (0 = background, 255 = ink), auto-handling dark/light themes
function bgraToInk(bgra, w, h) {
  const count = w * h;
  const gray = new Uint8Array(count);
  let sum = 0;
  let cnt = 0;
  const step = Math.max(1, Math.floor(count / 4000));
  for (let i = 0; i < count; i++) {
    const k = i * 4;
    const g = (bgra[k + 2] * 30 + bgra[k + 1] * 59 + bgra[k] * 11) / 100;
    gray[i] = g;
    if (i % step === 0) {
      sum += g;
      cnt++;
    }
  }
  const darkBg = sum / Math.max(1, cnt) < 118;
  const ink = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    const v = darkBg ? gray[i] : 255 - gray[i];
    ink[i] = v < 14 ? 0 : Math.min(255, Math.round(((v - 14) * 255) / 185));
  }
  return { ink, darkBg };
}

function cropInkSub(ink, W, H, rx, ry, rw, rh) {
  const x0 = Math.max(0, Math.min(W - 1, Math.round(rx)));
  const y0 = Math.max(0, Math.min(H - 1, Math.round(ry)));
  const x1 = Math.max(x0 + 1, Math.min(W, Math.round(rx + rw)));
  const y1 = Math.max(y0 + 1, Math.min(H, Math.round(ry + rh)));
  const w = x1 - x0;
  const h = y1 - y0;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    out.set(ink.subarray((y0 + y) * W + x0, (y0 + y) * W + x1), y * w);
  }
  return { data: out, w, h, x0, y0 };
}

// Trim solid vertical dark sidebars or card borders on the left edge of a cropped region.
// Fixes the 100% DPI HD/Full HD bug where `optLeft = qLeft - 48` stepped into the 80px Platonus sidebar!
function trimSolidLeftBar(sub, maxScanPx = 72) {
  const scanW = Math.min(maxScanPx, Math.floor(sub.w * 0.25));
  let trimX = 0;
  for (let x = 0; x < scanW; x++) {
    let filled = 0;
    for (let y = 0; y < sub.h; y++) {
      if (sub.data[y * sub.w + x] >= 28) filled++;
    }
    if (filled >= sub.h * 0.55) {
      trimX = x + 2;
    } else if (trimX > 0 && filled < sub.h * 0.12) {
      // We exited the sidebar/border into white padding
      break;
    }
  }
  if (trimX <= 0 || trimX >= sub.w - 20) return sub;
  const cropped = cropInkSub(sub.data, sub.w, sub.h, trimX, 0, sub.w - trimX, sub.h);
  return { ...cropped, x0: sub.x0 + trimX, y0: sub.y0 };
}

function tightCropInk(ink, w, h, thresh = 16) {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (ink[row + x] >= thresh) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return null;
  const cw = maxX - minX + 1;
  const ch = maxY - minY + 1;
  const out = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    out.set(ink.subarray((minY + y) * w + minX, (minY + y) * w + maxX + 1), y * cw);
  }
  return { data: out, w: cw, h: ch, minX, minY, maxX, maxY };
}

function resizeBlur(strip, targetW, targetH, blur = true) {
  if (!strip || strip.w < 2 || strip.h < 2 || targetW < 2 || targetH < 2) return null;
  const resized = new Float32Array(targetW * targetH);
  const sx = strip.w / targetW;
  const sy = strip.h / targetH;
  for (let y = 0; y < targetH; y++) {
    const fy = (y + 0.5) * sy - 0.5;
    const y0 = Math.max(0, Math.min(strip.h - 1, Math.floor(fy)));
    const y1 = Math.max(0, Math.min(strip.h - 1, y0 + 1));
    const wy = fy - y0;
    for (let x = 0; x < targetW; x++) {
      const fx = (x + 0.5) * sx - 0.5;
      const x0 = Math.max(0, Math.min(strip.w - 1, Math.floor(fx)));
      const x1 = Math.max(0, Math.min(strip.w - 1, x0 + 1));
      const wx = fx - x0;
      const v00 = strip.data[y0 * strip.w + x0];
      const v10 = strip.data[y0 * strip.w + x1];
      const v01 = strip.data[y1 * strip.w + x0];
      const v11 = strip.data[y1 * strip.w + x1];
      resized[y * targetW + x] =
        (v00 + (v10 - v00) * wx) * (1 - wy) + (v01 + (v11 - v01) * wx) * wy;
    }
  }
  if (!blur) return { data: resized, w: targetW, h: targetH };
  const tmp = new Float32Array(targetW * targetH);
  const out = new Float32Array(targetW * targetH);
  for (let y = 0; y < targetH; y++) {
    const row = y * targetW;
    for (let x = 0; x < targetW; x++) {
      const l = x > 0 ? resized[row + x - 1] : 0;
      const c = resized[row + x];
      const r = x + 1 < targetW ? resized[row + x + 1] : 0;
      tmp[row + x] = (l + 2 * c + r) * 0.25;
    }
  }
  for (let y = 0; y < targetH; y++) {
    for (let x = 0; x < targetW; x++) {
      const u = y > 0 ? tmp[(y - 1) * targetW + x] : 0;
      const c = tmp[y * targetW + x];
      const d = y + 1 < targetH ? tmp[(y + 1) * targetW + x] : 0;
      out[y * targetW + x] = (u + 2 * c + d) * 0.25;
    }
  }
  return { data: out, w: targetW, h: targetH };
}

function colProfile(img) {
  const prof = new Float32Array(img.w);
  for (let y = 0; y < img.h; y++) {
    const row = y * img.w;
    for (let x = 0; x < img.w; x++) prof[x] += img.data[row + x];
  }
  return prof;
}

function estimateScreenFontPx(qStrip) {
  const sampleW = Math.max(20, Math.min(qStrip.w, Math.round(qStrip.w * 0.35)));
  let minY = qStrip.h;
  let maxY = -1;
  for (let y = 0; y < qStrip.h; y++) {
    let rowInk = 0;
    const row = y * qStrip.w;
    for (let x = 0; x < sampleW; x++) if (qStrip.data[row + x] >= 35) rowInk++;
    if (rowInk >= 3) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const textH = maxY > minY ? maxY - minY + 1 : qStrip.h;
  return Math.max(10, Math.min(64, textH * 1.25));
}

// Slide a pure KaTeX formula template across the isolated question strip (font-independent!)
function matchFormulaInScene(sceneStrip, tmplStrip, sceneScale, tmplFontPx = TMPL_FONT_PX) {
  if (!sceneStrip || !tmplStrip) return 0;
  const hRatio = sceneStrip.h / Math.max(1, tmplStrip.h);
  const fontRatio = sceneScale / tmplFontPx;
  const isTall = tmplStrip.h >= tmplFontPx * 1.15;
  const baseScale = isTall ? Math.min(fontRatio * 1.1, hRatio * 1.02) : Math.min(fontRatio, hRatio * 1.05);

  let bestScore = 0;
  const workMult = Math.min(2.4, Math.max(1.2, 34 / Math.max(12, sceneStrip.h)));
  const sW = Math.max(16, Math.round(sceneStrip.w * workMult));
  const sH = Math.max(16, Math.round(sceneStrip.h * workMult));
  const scene = resizeBlur(sceneStrip, sW, sH, true);
  if (!scene) return 0;
  const sProf = colProfile(scene);

  for (const sMul of [0.84, 0.93, 1.02, 1.12]) {
    const tW = Math.max(6, Math.round(tmplStrip.w * baseScale * sMul * workMult));
    const tH = Math.max(6, Math.min(sH + 4, Math.round(tmplStrip.h * baseScale * sMul * workMult)));
    if (tW > sW + 6) continue;

    const tmpl = resizeBlur(tmplStrip, tW, tH, true);
    if (!tmpl) continue;

    const tLen = tW * tH;
    let tSum = 0;
    for (let i = 0; i < tLen; i++) tSum += tmpl.data[i];
    const tMean = tSum / tLen;
    let tVar = 0;
    for (let i = 0; i < tLen; i++) {
      const d = tmpl.data[i] - tMean;
      tVar += d * d;
    }
    if (tVar < 1e-2) continue;
    const tNormDen = Math.sqrt(tVar);

    const tProf = colProfile(tmpl);
    let tpMean = 0;
    for (let x = 0; x < tW; x++) tpMean += tProf[x];
    tpMean /= tW;
    let tpVar = 0;
    for (let x = 0; x < tW; x++) {
      const d = tProf[x] - tpMean;
      tpVar += d * d;
    }
    const tpDen = Math.sqrt(Math.max(1e-3, tpVar));

    const maxX = Math.max(0, sW - tW);
    const xCands = [];
    for (let x0 = 0; x0 <= maxX; x0 += 2) {
      let spMean = 0;
      for (let x = 0; x < tW; x++) spMean += sProf[x0 + x];
      spMean /= tW;
      let num = 0;
      let spVar = 0;
      for (let x = 0; x < tW; x++) {
        const ds = sProf[x0 + x] - spMean;
        const dt = tProf[x] - tpMean;
        num += ds * dt;
        spVar += ds * ds;
      }
      const c1d = spVar > 1e-2 ? num / (Math.sqrt(spVar) * tpDen) : 0;
      xCands.push({ x0, c1d });
    }
    xCands.sort((a, b) => b.c1d - a.c1d);

    const peakSet = new Set();
    for (const pk of xCands.slice(0, 10)) peakSet.add(pk.x0);
    for (const tailOff of [0, 3, 6, 10, 16, 24]) {
      const rx = Math.max(0, maxX - tailOff);
      peakSet.add(rx);
    }

    const yCenter = Math.round((sH - tH) / 2);
    const yMin = Math.max(-3, yCenter - 6);
    const yMax = Math.min(sH - tH + 3, yCenter + 6);

    const evalAt = (ox, oy) => {
      let sSum = 0;
      for (let y = 0; y < tH; y++) {
        const sy = oy + y;
        if (sy < 0 || sy >= sH) continue;
        const sRow = sy * sW;
        for (let x = 0; x < tW; x++) {
          const sx = ox + x;
          if (sx >= 0 && sx < sW) sSum += scene.data[sRow + sx];
        }
      }
      const sMean = sSum / tLen;
      let num = 0;
      let sVar = 0;
      for (let y = 0; y < tH; y++) {
        const sy = oy + y;
        const tRow = y * tW;
        if (sy < 0 || sy >= sH) {
          for (let x = 0; x < tW; x++) {
            const ds = -sMean;
            const dt = tmpl.data[tRow + x] - tMean;
            num += ds * dt;
            sVar += ds * ds;
          }
          continue;
        }
        const sRow = sy * sW;
        for (let x = 0; x < tW; x++) {
          const sx = ox + x;
          const sv = sx >= 0 && sx < sW ? scene.data[sRow + sx] : 0;
          const ds = sv - sMean;
          const dt = tmpl.data[tRow + x] - tMean;
          num += ds * dt;
          sVar += ds * ds;
        }
      }
      return sVar > 1e-2 ? num / (Math.sqrt(sVar) * tNormDen) : 0;
    };

    for (const pkX of peakSet) {
      for (let dx = -1; dx <= 1; dx++) {
        const ox = Math.max(0, Math.min(maxX, pkX + dx));
        for (let oy = yMin; oy <= yMax; oy += 2) {
          const ncc = evalAt(ox, oy);
          if (ncc > bestScore) {
            bestScore = ncc;
            const n1 = evalAt(ox, oy - 1);
            const n2 = evalAt(ox, oy + 1);
            if (n1 > bestScore) bestScore = n1;
            if (n2 > bestScore) bestScore = n2;
          }
        }
      }
    }
  }
  return Math.max(0, bestScore);
}

// Compare two compact option strips directly (order-independent matching across all 5 options)
function compareOptionStrips(screenRaw, candRaw, H = 26) {
  if (!screenRaw || !candRaw) return 0;
  const sAspect = screenRaw.w / Math.max(1, screenRaw.h);
  const cAspect = candRaw.w / Math.max(1, candRaw.h);
  const ratio = sAspect / Math.max(0.05, cAspect);
  if (ratio < 0.58 || ratio > 1.72) {
    return Math.max(0, 0.2 - Math.abs(Math.log(ratio)) * 0.25);
  }
  const W = Math.max(10, Math.min(280, Math.round(sAspect * H)));
  const sN = resizeBlur(screenRaw, W, H, true);
  const cN = resizeBlur(candRaw, W, H, true);
  if (!sN || !cN) return 0;

  let best = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const xStart = Math.max(0, -dx);
      const xEnd = Math.min(W, W - dx);
      const yStart = Math.max(0, -dy);
      const yEnd = Math.min(H, H - dy);
      let sA = 0;
      let sB = 0;
      let cnt = 0;
      for (let y = yStart; y < yEnd; y++) {
        const ra = y * W;
        const rb = (y + dy) * W + dx;
        for (let x = xStart; x < xEnd; x++) {
          sA += sN.data[ra + x];
          sB += cN.data[rb + x];
          cnt++;
        }
      }
      if (cnt < 8) continue;
      const mA = sA / cnt;
      const mB = sB / cnt;
      let num = 0;
      let dA = 0;
      let dB = 0;
      for (let y = yStart; y < yEnd; y++) {
        const ra = y * W;
        const rb = (y + dy) * W + dx;
        for (let x = xStart; x < xEnd; x++) {
          const da = sN.data[ra + x] - mA;
          const db = cN.data[rb + x] - mB;
          num += da * db;
          dA += da * da;
          dB += db * db;
        }
      }
      const ncc = dA > 1e-3 && dB > 1e-3 ? num / Math.sqrt(dA * dB) : 0;
      if (ncc > best) best = ncc;
    }
  }
  const aspectPen = Math.max(0, Math.abs(Math.log(ratio)) - 0.12) * 0.4;
  return Math.max(0, best - aspectPen);
}

// Locate question anchor box & footer boundary from PSM 11 line boxes
function locateQuestionBox(boxes, W, H, db) {
  const ignoreRe =
    /дисциплина|время\s+тестирования|вид\s+контроля|вы\s+ответили|карта\s+сайта|показать\s+все|завершить|platonus|©|2006-20\d\d|\d{2}:\d{2}:\d{2}|вопрос\s+\d+\s+из|обучение|экзамен|карточки|навигация|п[еәэ]н:|тест[иі]леу|ба[кқ]ылау|барлы[кқ]\s+с[уұү]ра[кқ]|жауап\s+берд/i;
  const headerRe =
    /вопрос\s*[№#]|с[уұүыоа]ра[кқ]\s*[№#]|question\s*#?\d|вопрос\s+\d+\s+из/i;
  let headerRect = null;
  let footerY = H;
  let best = null;
  let bestScore = -1;

  for (const b of boxes) {
    const t = (b.text || "").trim();
    if (!t) continue;
    if (headerRe.test(t)) {
      if (!headerRect || b.rect.top < headerRect.top) headerRect = b.rect;
    }
    if (
      t.length < 60 &&
      b.rect.top > H * 0.45 &&
      (/завершить|ая[кқ]та|навигация\s+по\s+вопросам|platonus\s+v|2006-20\d\d/i.test(t) ||
        (b.rect.top > H * 0.75 && /©|build#|\b26\.12\b/i.test(t)) ||
        /^\s*(?:предыдущ(?:ий|ая)?|следующ(?:ий|ая)?|алдыңғы|келесі|дальше)\s*$/i.test(t))
    ) {
      footerY = Math.min(footerY, b.rect.top);
    }
  }

  const maxHeaderDist = Math.max(110, Math.round(H * 0.16));

  // When a Platonus question header ("Вопрос №" / "Сұрақ №" / "Сурак №" / "Question #") is visible,
  // the VERY FIRST non-ignored text line immediately below it is ALWAYS the start of the question!
  if (headerRect) {
    let topBox = null;
    for (const b of boxes) {
      const t = (b.text || "").trim();
      if (!t || ignoreRe.test(t) || headerRe.test(t)) continue;
      if (b.rect.top < headerRect.bottom - 2) continue;
      if (b.rect.top >= footerY) continue;
      if (b.rect.top > headerRect.bottom + maxHeaderDist) continue;
      if (b.rect.left < headerRect.left - Math.max(120, Math.round(W * 0.12))) continue;
      if (!topBox || b.rect.top < topBox.rect.top - 4) {
        topBox = b;
      }
    }
    if (topBox) {
      return { best: topBox, bestScore: 10, headerRect, footerY };
    }
  }

  for (const b of boxes) {
    const t = (b.text || "").trim();
    if (!t || ignoreRe.test(t) || headerRe.test(t)) continue;
    if (headerRect && b.rect.top < headerRect.bottom) continue;
    if (b.rect.top >= footerY) continue;
    const words = extractCyrWords(t);
    let sc = 0;
    for (const w of words) {
      const idf = db.cyrIdf.get(w);
      if (idf) sc += idf;
    }
    if (db.hasCode) {
      for (const w of extractCodeTokens(t, t, true)) {
        const idf = db.codeQIdf?.get(w);
        if (idf) sc += idf * 0.7;
      }
    }
    if (headerRect && b.rect.top > headerRect.bottom && b.rect.top < headerRect.bottom + maxHeaderDist) {
      sc += 6.0;
    }
    if (sc > bestScore && sc > 0.5) {
      bestScore = sc;
      best = b;
    }
  }
  if (headerRect && best && best.rect.top > headerRect.bottom + maxHeaderDist * 1.4) {
    best = null;
  }
  return { best, bestScore, headerRect, footerY };
}

// Isolate the full question ink strip (including multi-line wrapped questions & C++ code blocks!)
// while cleanly stopping before option 1.
function isolateQuestionStrip(ink, W, H, seedRect, headerRect, allowMultiLine = true, isCodeMode = false, footerY = H) {
  const anchorLeft = seedRect
    ? seedRect.left
    : headerRect
      ? headerRect.left
      : Math.round(W * 0.06);
  const estLineH = seedRect
    ? Math.max(10, Math.min(44, seedRect.bottom - seedRect.top))
    : headerRect
      ? Math.max(10, Math.min(40, headerRect.bottom - headerRect.top))
      : Math.max(12, Math.round(H / 54));

  const leftMargin = Math.min(28, Math.max(12, Math.round(estLineH * 1.2)));
  const xLeft = Math.max(0, anchorLeft - leftMargin);
  const xRight = Math.min(W, xLeft + Math.round(W * 0.84));

  let ySearchTop;
  let ySearchBot;
  let seedMidY;

  const downSpan = isCodeMode
    ? Math.max(260, Math.round(H * 0.65))
    : allowMultiLine
      ? Math.max(160, Math.round(H * 0.28))
      : Math.max(80, Math.round(estLineH * 4));
  const hardBot = Math.min(H, footerY > 0 ? footerY - 4 : H);

  if (seedRect) {
    ySearchTop = Math.max(headerRect ? headerRect.bottom + 4 : 0, seedRect.top - Math.max(36, Math.round(estLineH * 2.5)));
    ySearchBot = Math.min(hardBot, seedRect.bottom + downSpan);
    seedMidY = Math.max(
      0,
      Math.min(
        ySearchBot - ySearchTop - 1,
        Math.round((seedRect.top + seedRect.bottom) / 2 - ySearchTop),
      ),
    );
  } else if (headerRect) {
    ySearchTop = Math.min(H - 1, headerRect.bottom + 4);
    ySearchBot = Math.min(hardBot, ySearchTop + Math.max(180, downSpan));
    seedMidY = -1;
  } else {
    return null;
  }
  if (ySearchBot <= ySearchTop + 8) return null;

  let sub = cropInkSub(ink, W, H, xLeft, ySearchTop, xRight - xLeft, ySearchBot - ySearchTop);
  sub = trimSolidLeftBar(sub, 48);

  const rowCounts = new Int32Array(sub.h);
  for (let y = 0; y < sub.h; y++) {
    let c = 0;
    const row = y * sub.w;
    for (let x = 0; x < sub.w; x++) if (sub.data[row + x] >= 25) c++;
    // Treat solid horizontal divider lines (>85% width) as empty separators
    rowCounts[y] = c > sub.w * 0.85 ? 0 : c;
  }

  // Group rows into individual text lines first so we can measure inter-line gaps accurately!
  const lines = [];
  let inL = false;
  let l0 = 0;
  let empty = 0;
  const intraLineGap = allowMultiLine
    ? Math.max(2, Math.min(5, Math.round(estLineH * 0.22)))
    : Math.max(6, Math.min(9, Math.round(estLineH * 0.38)));
  for (let y = 0; y < sub.h; y++) {
    if (rowCounts[y] >= 2) {
      if (!inL) {
        inL = true;
        l0 = y;
      }
      empty = 0;
    } else if (inL) {
      empty++;
      if (empty > intraLineGap) {
        const l1 = y - empty;
        if (l1 - l0 >= 4) lines.push({ y0: l0, y1: l1 });
        inL = false;
        empty = 0;
      }
    }
  }
  if (inL && sub.h - 1 - l0 >= 4) lines.push({ y0: l0, y1: sub.h - 1 });
  if (!lines.length) return null;

  // Find which line contains seedMidY (or first substantial line below header)
  let seedIdx = 0;
  if (seedMidY >= 0) {
    let bestD = Infinity;
    for (let i = 0; i < lines.length; i++) {
      const mid = (lines[i].y0 + lines[i].y1) / 2;
      const d = Math.abs(mid - seedMidY);
      if (d < bestD) {
        bestD = d;
        seedIdx = i;
      }
    }
  }

  // Helper: check if a line starts with a detached radio button circle on the left (signals start of Options!)
  const looksLikeOptionLine = (line, firstLineMinX) => {
    let minX = sub.w;
    for (let y = line.y0; y <= line.y1; y++) {
      const row = y * sub.w;
      for (let x = 0; x < sub.w; x++) {
        if (sub.data[row + x] >= 25) {
          if (x < minX) minX = x;
          break;
        }
      }
    }
    // Check leading cluster width & gap
    const colC = new Int32Array(Math.min(sub.w, minX + 90));
    for (let y = line.y0; y <= line.y1; y++) {
      const row = y * sub.w;
      for (let x = minX; x < colC.length; x++) if (sub.data[row + x] >= 25) colC[x]++;
    }
    let c0End = minX;
    while (c0End < colC.length && colC[c0End] > 0) c0End++;
    let c1Start = c0End;
    while (c1Start < colC.length && colC[c1Start] === 0) c1Start++;
    const c0W = c0End - minX;
    const gap0 = c1Start - c0End;
    const lh = line.y1 - line.y0 + 1;
    // A radio circle is ~square (width ~0.7..1.7 * lineH) followed by a WIDE gap (>= 10px in code mode so "for (" is never mistaken for a radio circle!)
    const minRadioGap = isCodeMode
      ? Math.max(10, Math.round(lh * 0.72))
      : Math.max(6, Math.round(lh * 0.45));
    if (c1Start < colC.length && c0W >= 9 && c0W <= Math.max(24, lh * 1.8) && gap0 >= minRadioGap) {
      // Also verify it's not a short word — radio circles are tall & ~square
      let hSpan = 0;
      for (let y = line.y0; y <= line.y1; y++) {
        let rowHas = false;
        const row = y * sub.w;
        for (let x = minX; x < c0End; x++) if (sub.data[row + x] >= 25) { rowHas = true; break; }
        if (rowHas) hSpan++;
      }
      if (hSpan >= 10 && Math.abs(c0W - hSpan) <= 5) return true;
    }
    // Strongly indented lines in non-code text signal option bullets; in C++ code, indentation is normal!
    if (!isCodeMode && firstLineMinX !== null && minX > firstLineMinX + Math.max(18, estLineH * 1.4)) return true;
    return false;
  };

  let qLineStart = seedIdx;
  let qLineEnd = seedIdx;

  // Compute left alignment of seed line
  let seedMinX = sub.w;
  for (let y = lines[seedIdx].y0; y <= lines[seedIdx].y1; y++) {
    const row = y * sub.w;
    for (let x = 0; x < sub.w; x++) {
      if (sub.data[row + x] >= 25) {
        if (x < seedMinX) seedMinX = x;
        break;
      }
    }
  }

  // Max gap between wrapped lines of the SAME paragraph (smaller than paragraph->option gap ~30-40px in Platonus)
  const refH = Math.max(10, lines[seedIdx].y1 - lines[seedIdx].y0 + 1);
  const wrapGapMax = isCodeMode
    ? Math.max(18, Math.round(refH * 1.35))
    : allowMultiLine
      ? Math.max(11, Math.round(refH * 0.85))
      : Math.max(6, Math.round(refH * 0.45));

  // Expand UP to capture earlier wrapped lines of the same question paragraph
  while (qLineStart > 0) {
    const gap = lines[qLineStart].y0 - lines[qLineStart - 1].y1;
    if (gap <= wrapGapMax) qLineStart--;
    else break;
  }

  // Expand DOWN to capture wrapped lines / multi-line C++ code of the same question (stop at option gap or radio circle)
  if (allowMultiLine) {
    const maxLines = isCodeMode ? 28 : 5;
    while (qLineEnd + 1 < lines.length && qLineEnd - qLineStart + 1 < maxLines) {
      const next = lines[qLineEnd + 1];
      const gap = next.y0 - lines[qLineEnd].y1;
      if (gap > wrapGapMax) break;
      if ((!isCodeMode || gap >= Math.max(14, Math.round(refH * 0.95))) && looksLikeOptionLine(next, seedMinX)) break;
      qLineEnd++;
    }
  }

  const topY = lines[qLineStart].y0;
  const botY = lines[qLineEnd].y1;

  const colCounts = new Int32Array(sub.w);
  for (let y = topY; y <= botY; y++) {
    const row = y * sub.w;
    for (let x = 0; x < sub.w; x++) if (sub.data[row + x] >= 25) colCounts[x]++;
  }
  let startX = -1;
  let endX = -1;
  let gap = 0;
  const maxGap = Math.max(120, Math.round(W * 0.10));
  for (let x = 0; x < sub.w; x++) {
    if (colCounts[x] >= 1) {
      if (startX < 0) startX = x;
      endX = x;
      gap = 0;
    } else if (startX >= 0) {
      gap++;
      if (gap > maxGap) break;
    }
  }
  if (startX < 0 || endX <= startX) return null;

  const band = cropInkSub(sub.data, sub.w, sub.h, startX, topY, endX - startX + 1, botY - topY + 1);
  const tight = tightCropInk(band.data, band.w, band.h, 18);
  if (!tight) return null;

  return {
    strip: tight,
    lineHeight: refH,
    absRect: {
      left: sub.x0 + startX + tight.minX,
      top: sub.y0 + topY + tight.minY,
      right: sub.x0 + startX + tight.maxX,
      bottom: sub.y0 + topY + tight.maxY,
    },
  };
}

// Extract clean cropped ink block for the entire options region (with sidebars/borders trimmed)
// for fast upscaled Russian OCR on text-based exams (Культурология & Психология).
function extractOptionsBlockInk(ink, W, H, rx, ry, rw, rh) {
  let sub = cropInkSub(ink, W, H, rx, ry, rw, rh);
  sub = trimSolidLeftBar(sub, 72);
  // Zero out solid horizontal divider rules (>85% width)
  for (let y = 0; y < sub.h; y++) {
    let c = 0;
    const row = y * sub.w;
    for (let x = 0; x < sub.w; x++) if (sub.data[row + x] >= 28) c++;
    if (c > sub.w * 0.85) sub.data.fill(0, row, row + sub.w);
  }
  const tight = tightCropInk(sub.data, sub.w, sub.h, 18);
  if (!tight || tight.w < 12 || tight.h < 10) return null;
  return tight;
}

// Segment individual answer options below the question, trimming sidebars, radio circles & pagination bars
function extractOptionStrips(ink, W, H, rx, ry, rw, rh, lineHeightHint = 16) {
  let sub = cropInkSub(ink, W, H, rx, ry, rw, rh);
  // CRITICAL FIX: strip dark left sidebar or vertical card border so options never merge into 1 giant band!
  sub = trimSolidLeftBar(sub, 72);

  const rowCounts = new Int32Array(sub.h);
  for (let y = 0; y < sub.h; y++) {
    let c = 0;
    const row = y * sub.w;
    for (let x = 0; x < sub.w; x++) if (sub.data[row + x] >= 28) c++;
    rowCounts[y] = c > sub.w * 0.85 ? 0 : c;
  }

  const bandGap = Math.max(5, Math.min(12, Math.round(lineHeightHint * 0.36)));
  const maxBandH = Math.max(150, Math.round(lineHeightHint * 7.5));

  const bands = [];
  let inBand = false;
  let bStart = 0;
  let gap = 0;
  for (let y = 0; y < sub.h; y++) {
    if (rowCounts[y] >= 2) {
      if (!inBand) {
        inBand = true;
        bStart = y;
      }
      gap = 0;
    } else if (inBand) {
      gap++;
      if (gap > bandGap) {
        bands.push({ y0: bStart, y1: y - gap });
        inBand = false;
        gap = 0;
      }
    }
  }
  if (inBand) bands.push({ y0: bStart, y1: sub.h - 1 });

  const strips = [];
  const cGapThresh = Math.max(4, Math.min(8, Math.round(lineHeightHint * 0.32)));
  for (const b of bands) {
    const bh = b.y1 - b.y0 + 1;
    if (bh < 6 || bh > maxBandH) continue;
    const colCounts = new Int32Array(sub.w);
    for (let y = b.y0; y <= b.y1; y++) {
      const row = y * sub.w;
      for (let x = 0; x < sub.w; x++) if (sub.data[row + x] >= 28) colCounts[x]++;
    }
    const clusters = [];
    let inC = false;
    let cx0 = 0;
    let cgap = 0;
    for (let x = 0; x < sub.w; x++) {
      if (colCounts[x] >= 1) {
        if (!inC) {
          inC = true;
          cx0 = x;
        }
        cgap = 0;
      } else if (inC) {
        cgap++;
        if (cgap > cGapThresh) {
          clusters.push({ x0: cx0, x1: x - cgap });
          inC = false;
          cgap = 0;
        }
      }
    }
    if (inC) clusters.push({ x0: cx0, x1: sub.w - 1 });
    if (!clusters.length) continue;

    // Only stop at Platonus pagination bar (1 2 3 ... 25): many small uniform numeric clusters
    if (clusters.length >= 12) {
      const widths = clusters.map((c) => c.x1 - c.x0 + 1).sort((a, b) => a - b);
      const medW = widths[Math.floor(widths.length / 2)];
      if (medW <= Math.max(24, lineHeightHint * 1.9)) break;
    }

    // Strip leading radio button circle / checkbox if present
    let startX = clusters[0].x0;
    if (clusters.length >= 2) {
      const c0w = clusters[0].x1 - clusters[0].x0 + 1;
      const gap0 = clusters[1].x0 - clusters[0].x1;
      if (c0w >= 9 && c0w <= 36 && gap0 >= 4 && gap0 <= 55) {
        startX = clusters[1].x0;
      }
    }
    let endX = startX;
    for (const c of clusters) {
      if (c.x0 < startX) continue;
      if (endX > startX && c.x0 - endX > Math.max(180, Math.round(W * 0.14))) break;
      endX = c.x1;
    }
    if (endX <= startX + 2) continue;

    const raw = cropInkSub(sub.data, sub.w, sub.h, startX, b.y0, endX - startX + 1, bh);
    const tight = tightCropInk(raw.data, raw.w, raw.h, 18);
    if (tight && tight.w >= 3 && tight.h >= 6) strips.push(tight);
    if (strips.length >= 6) break;
  }
  return strips;
}

// Convert isolated ink strip -> clean upscaled padded RGBA for crisp Tesseract OCR
function makeOcrRgbaFromStrip(tight, upscale = 3.0) {
  if (!tight) return null;
  const maxW = 2200;
  const maxH = 1400;
  let scale = upscale;
  if (tight.w * scale > maxW) scale = maxW / tight.w;
  if (tight.h * scale > maxH) scale = Math.min(scale, maxH / tight.h);
  scale = Math.max(1.0, scale);

  const nw = Math.max(80, Math.round(tight.w * scale));
  const nh = Math.max(36, Math.round(tight.h * scale));
  const pad = 20;
  const fw = nw + pad * 2;
  const fh = nh + pad * 2;
  const rgba = new Uint8Array(fw * fh * 4);
  rgba.fill(255);
  const sx = tight.w / nw;
  const sy = tight.h / nh;
  for (let y = 0; y < nh; y++) {
    const fy = (y + 0.5) * sy - 0.5;
    const y0 = Math.max(0, Math.min(tight.h - 1, Math.floor(fy)));
    const y1 = Math.max(0, Math.min(tight.h - 1, y0 + 1));
    const wy = fy - y0;
    for (let x = 0; x < nw; x++) {
      const fx = (x + 0.5) * sx - 0.5;
      const x0 = Math.max(0, Math.min(tight.w - 1, Math.floor(fx)));
      const x1 = Math.max(0, Math.min(tight.w - 1, x0 + 1));
      const wx = fx - x0;
      const v00 = tight.data[y0 * tight.w + x0];
      const v10 = tight.data[y0 * tight.w + x1];
      const v01 = tight.data[y1 * tight.w + x0];
      const v11 = tight.data[y1 * tight.w + x1];
      const inkVal = (v00 + (v10 - v00) * wx) * (1 - wy) + (v01 + (v11 - v01) * wx) * wy;
      const g = Math.max(0, Math.min(255, Math.round(255 - inkVal)));
      const k = ((y + pad) * fw + (x + pad)) * 4;
      rgba[k] = rgba[k + 1] = rgba[k + 2] = g;
      rgba[k + 3] = 255;
    }
  }
  return { data: rgba, width: fw, height: fh };
}

// Pre-render all unique KaTeX formulas & options once in the hidden verifier window (only when DB has LaTeX!)
async function prerenderTemplates(verWin, questions) {
  const formulaCache = new Map();
  const optCache = new Map();
  if (!verWin || verWin.isDestroyed() || !questions.length) {
    return { formulaCache, optCache };
  }

  const seenF = new Set();
  const seenO = new Set();
  const items = [];
  for (const q of questions) {
    const qHasLatex = /\$[^$]+\$/.test(q.text) || q.options.some((o) => /\$[^$]+\$/.test(o));
    if (!qHasLatex) continue;
    for (const f of extractFormulaParts(q.text)) {
      if (!seenF.has(f)) {
        seenF.add(f);
        items.push({ kind: "f", text: f });
      }
    }
    for (const o of q.options) {
      if (!seenO.has(o)) {
        seenO.add(o);
        items.push({ kind: "o", text: o });
      }
    }
  }

  if (!items.length) return { formulaCache, optCache };

  const CHUNK = 24;
  for (let i = 0; i < items.length; i += CHUNK) {
    if (verWin.isDestroyed()) break;
    const batch = items.slice(i, i + CHUNK);
    const meta = await verWin.webContents.executeJavaScript(
      `window.renderItems(${JSON.stringify(batch)})`,
    );
    await new Promise((r) => setTimeout(r, 40));
    const vImg = await verWin.webContents.capturePage();
    const vSz = vImg.getSize();
    const scale = vSz.width / Math.max(1, meta.cssW);
    const { ink } = bgraToInk(vImg.toBitmap(), vSz.width, vSz.height);

    for (let j = 0; j < batch.length; j++) {
      const r = meta.rects[j];
      const pad = 3;
      const sub = cropInkSub(
        ink,
        vSz.width,
        vSz.height,
        (r.x - pad) * scale,
        (r.y - pad) * scale,
        (r.w + pad * 2) * scale,
        (r.h + pad * 2) * scale,
      );
      const tight = tightCropInk(sub.data, sub.w, sub.h, 16);
      if (batch[j].kind === "f") formulaCache.set(batch[j].text, tight);
      else optCache.set(batch[j].text, tight);
    }
  }

  return { formulaCache, optCache };
}

// Hybrid Ranking for Math/Formula databases: Russian stem F1 + Math OCR + Option Visual NCC + Sliding KaTeX Formula NCC
function rankCandidatesHybrid({ db, qStrip, optStrips, qRus, qEng, templates, topK = 4 }) {
  if (!db.questions.length) return [];

  const ocrWordsArr = extractCyrWords(qRus);
  const ocrWords = new Set(ocrWordsArr);
  const ocrMathSet = new Set(extractMathTokens(qEng + " " + qRus, true));
  const ocrCompact = `${qEng} ${qRus}`.replace(/[а-яёА-ЯЁ]{2,}/g, " ").toLowerCase().replace(/\s+/g, "");

  const stemScored = db.questions.map((cand) => {
    let num = 0;
    let den = 0;
    for (const w of cand.cyrSet) {
      const idf = db.cyrIdf.get(w) || 1;
      den += idf;
      const m = tokenMatchWeight(w, ocrWords, ocrWordsArr);
      if (m > 0) num += idf * m;
    }
    const recall = den > 0 ? num / den : 0;
    let pNum = 0;
    let pDen = 0;
    for (const ow of ocrWords) {
      const idf = db.cyrIdf.get(ow);
      if (!idf) continue;
      pDen += idf;
      if (cand.cyrSet.has(ow)) pNum += idf;
    }
    const prec = pDen > 0 ? pNum / pDen : recall;
    const cyrScore = recall + prec > 0 ? (2 * recall * prec) / (recall + prec) : 0;

    let mNum = 0;
    let mDen = 0;
    for (const t of cand.mathSet) {
      const idf = db.mathIdf.get(t) || 1;
      mDen += idf;
      if (ocrMathSet.has(t)) mNum += idf;
      else if (t.length >= 2 && ocrCompact.includes(t)) mNum += idf * 0.85;
    }
    const mathOcr = mDen > 0 ? mNum / mDen : 0;

    return { cand, cyrScore, mathOcr, seed: cyrScore * 0.80 + mathOcr * 0.20 };
  });
  stemScored.sort((a, b) => b.seed - a.seed);

  const shortlist = stemScored.slice(0, 55);
  const formulaCache = templates?.formulaCache;
  const optCache = templates?.optCache;

  const optSimCache = new Map();
  const getOptSims = (optText) => {
    if (optSimCache.has(optText)) return optSimCache.get(optText);
    const cStrip = optCache?.get(optText);
    const sims = cStrip ? optStrips.map((s) => compareOptionStrips(s, cStrip, 26)) : [];
    optSimCache.set(optText, sims);
    return sims;
  };

  const withOpts = shortlist.map((item) => {
    let optVis = 0;
    if (optStrips.length > 0 && optCache && optCache.size > 0 && item.cand.options.length > 0) {
      const pairs = [];
      for (let j = 0; j < item.cand.options.length; j++) {
        const sims = getOptSims(item.cand.options[j]);
        for (let i = 0; i < sims.length; i++) pairs.push({ i, j, s: sims[i] });
      }
      pairs.sort((a, b) => b.s - a.s);
      const usedI = new Set();
      const usedJ = new Set();
      let sum = 0;
      for (const p of pairs) {
        if (usedI.has(p.i) || usedJ.has(p.j)) continue;
        usedI.add(p.i);
        usedJ.add(p.j);
        sum += p.s;
      }
      optVis = sum / Math.max(optStrips.length, item.cand.options.length);
    }
    return {
      ...item,
      optVis,
      preScore: item.cyrScore * 0.40 + optVis * 0.48 + item.mathOcr * 0.12,
    };
  });
  withOpts.sort((a, b) => b.preScore - a.preScore);

  const estFontPx = qStrip ? estimateScreenFontPx(qStrip) : 15;
  const formulaSimCache = new Map();
  const finalists = withOpts.slice(0, 16).map((item) => {
    const formulas = extractFormulaParts(item.cand.text);
    let formVis = item.cyrScore;
    if (qStrip && formulaCache && formulaCache.size > 0 && formulas.length > 0) {
      let sum = 0;
      let minF = 1;
      for (const f of formulas) {
        let sc = formulaSimCache.get(f);
        if (sc === undefined) {
          sc = matchFormulaInScene(qStrip, formulaCache.get(f), estFontPx, TMPL_FONT_PX);
          formulaSimCache.set(f, sc);
        }
        sum += sc;
        if (sc < minF) minF = sc;
      }
      const avgF = sum / formulas.length;
      formVis = formulas.length > 1 ? avgF * 0.50 + minF * 0.50 : avgF;
    }

    const rawScore =
      optStrips.length > 0
        ? item.cyrScore * 0.20 + formVis * 0.42 + item.optVis * 0.26 + item.mathOcr * 0.12
        : item.cyrScore * 0.30 + formVis * 0.52 + item.mathOcr * 0.18;

    return {
      id: item.cand.id,
      subject: item.cand.subject,
      text: item.cand.text,
      options: item.cand.options,
      correctIndex: item.cand.correctIndex,
      correctText: item.cand.correctText,
      score: Math.min(0.99, Math.max(0, rawScore)),
      rawScore,
      breakdown: {
        cyr: Number(item.cyrScore.toFixed(2)),
        form: Number(formVis.toFixed(2)),
        opt: Number(item.optVis.toFixed(2)),
        math: Number(item.mathOcr.toFixed(2)),
      },
    };
  });

  finalists.sort((a, b) => b.rawScore - a.rawScore);
  return finalists.slice(0, topK).map(({ rawScore, ...rest }) => rest);
}

module.exports = {
  TMPL_FONT_PX,
  extractFormulaParts,
  bgraToInk,
  cropInkSub,
  trimSolidLeftBar,
  tightCropInk,
  locateQuestionBox,
  isolateQuestionStrip,
  extractOptionsBlockInk,
  extractOptionStrips,
  makeOcrRgbaFromStrip,
  prerenderTemplates,
  rankCandidatesHybrid,
};
