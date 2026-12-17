// Интерфейс AI-анализа (US-5): пиктограмма ✦ у эпика, объяснение срока, блок в карточке эпика.
import { t } from "./i18n.js";

export const fmtDay = (ms) => new Date(ms).toLocaleDateString(undefined, { day: "2-digit", month: "2-digit", year: "2-digit" });

// Результат старше последней синхронизации — устарел.
export const isStale = (rec, lastSync) => !!rec && Number(lastSync) > rec.at;

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

// ai — { results: Map(ключ → результат), lastSync, onAnalyze(ключ, кнопка) }.
export function aiButton(key, ai) {
  const rec = ai.results.get(key);
  const stale = isStale(rec, ai.lastSync);
  const btn = el("button", "ai-btn" + (rec ? " has" : "") + (stale ? " stale" : ""), "✦");
  btn.type = "button";
  btn.title = rec
    ? t("ai.btnDone", { at: fmtDay(rec.at), p95: fmtDay(rec.res.done.p95) }) + (stale ? ` · ${t("ai.stale")}` : "")
    : t("ai.btn");
  btn.setAttribute("aria-label", t("ai.btn"));
  btn.onclick = (e) => {
    e.stopPropagation();
    if (btn.classList.contains("busy")) return;
    ai.onAnalyze(key, btn);
  };
  return btn;
}

const sign = (n) => (n > 0 ? `+${n}` : String(n));

// Факторы списком — строки для объяснения.
export function factorLines(f) {
  const d = f.dates;
  const lines = [
    t("ai.fDone", { p50: fmtDay(d.done.p50), p85: fmtDay(d.done.p85), p95: fmtDay(d.done.p95) }),
    t("ai.fDev", { p50: fmtDay(d.dev.p50), p85: fmtDay(d.dev.p85), p95: fmtDay(d.dev.p95) })
  ];
  if (d.chance != null) lines.push(t("ai.fChance", { pct: Math.round(d.chance * 100) }));
  lines.push(t("ai.fRemaining", { n: Math.round(f.remaining.total), stubs: f.remaining.stubs }));
  if (f.remaining.support) lines.push(t("ai.fSupport", { n: f.remaining.support }));
  for (const x of f.shares) {
    let line = t("ai.fShare", { team: x.team, share: x.share, pace: x.pace, left: x.left ?? t("dash"), people: x.people.join(", ") || t("dash") });
    if (x.range) line += ` · ${t("ai.fShareRange", { lo: x.range.lo, hi: x.range.hi })}`;
    if (x.plan != null) line += ` · ${t("ai.fSharePlan", { plan: x.plan })}`;
    lines.push(line);
  }
  if (f.plan) {
    const p = f.plan;
    lines.push(t("ai.fPlan", { n: p.planned, sprint: p.sprint, end: fmtDay(p.end), unplanned: p.unplanned }));
    if (p.slipN) lines.push(t("ai.fSlip", { pct: p.slipPct, n: p.slipN, share: p.share }));
  }
  if (f.last.length && (!f.plan || f.plan.unplanned)) lines.push(t("ai.fLast", { team: f.last[0].team, pct: f.last[0].pct }));
  lines.push(f.blockersAssessed ? t("ai.fInfluence", { release: sign(f.release), blockers: sign(f.blockers) }) : t("ai.fInfluenceNoBlockers", { release: sign(f.release) }));
  for (const b of f.blockerList || []) {
    lines.push(t("ai.fBlocker", { people: b.people.join(", "), epic: b.epic || t("ai.otherWork"), sections: b.sections.join("; "), hours: b.hours, weeks: b.weeks, p: b.p, reason: b.reason || t("dash") }));
  }
  if (f.llmStubs) lines.push(t("ai.fLlmStubs", { n: f.llmStubs }));
  const a = f.acceptance;
  if (a.loadError) lines.push(t("ai.fAccError", { msg: a.loadError }));
  if (a.none) lines.push(t("ai.fAccNone"));
  else if (a.stubs && a.stubs.days === 0) lines.push(t("ai.fAccStubsInside", { to: fmtDay(a.stubs.to) }));
  else if (a.stubs) {
    lines.push(a.stubs.devEnd ? t("ai.fAccStubsTail", { dev: fmtDay(a.stubs.devEnd), to: fmtDay(a.stubs.to), days: a.stubs.days }) : t("ai.fAccStubs", { from: fmtDay(a.stubs.from), to: fmtDay(a.stubs.to), days: a.stubs.days }));
  }
  else if (a.noHistory) lines.push(t("ai.fAccGeneral", { customer: a.customer || t("dash") }));
  else {
    lines.push(t("ai.fAcc", { customer: a.customer, n: a.n, median: a.median, p95: a.p95, ret: a.returnRate }));
    if (a.outliers) lines.push(t("ai.fAccOutliers", { n: a.outliers, cap: a.cap }));
  }
  if (a.btSince) lines.push(t("ai.fInBt", { since: fmtDay(a.btSince) }));
  if (a.factor) lines.push(t("ai.fBtFactor", { f: a.factor, reason: a.factorReason || t("dash") }));
  for (const x of a.absence || []) lines.push(t("ai.fAbsence", { from: x.from, to: x.to, reason: x.reason || t("dash") }));
  const dh = f.dueHistory;
  if (dh && dh.n) lines.push(t("ai.fDueHist", { shifts: dh.shifts, first: dh.firstDue ? fmtDay(Date.parse(dh.firstDue)) : t("dash"), due: dh.due ? fmtDay(Date.parse(dh.due)) : t("dash"), n: dh.n, k: dh.k, scope: t(`ai.dueScope.${dh.scope}`), p50: dh.p50, p85: dh.p85, again: dh.again, d50: dh.d50 ? fmtDay(dh.d50) : t("dash"), d85: dh.d85 ? fmtDay(dh.d85) : t("dash") }));
  else if (dh) lines.push(t("ai.fDueShifts", { shifts: dh.shifts }));
  lines.push(t("ai.fCalendar", { n: f.holidays }));
  lines.push(t("ai.fSpread", { days: f.spread }));
  for (const n of f.notes || []) lines.push(t("ai.fNote", { text: n }));
  if (f.llmError) lines.push(f.llmError);
  return lines;
}

// Объяснение: текст, факторы, дата анализа (и пометка «устарело»).
export function explanation(rec, lastSync) {
  const box = el("div", "ai-expl");
  box.append(el("p", "ai-text", rec.text));
  const ul = el("ul", "ai-factors");
  for (const line of factorLines(rec.factors)) ul.append(el("li", null, line));
  box.append(ul);
  const src = rec.textByLlm ? ` · ${t("ai.textLlm")}` : rec.textError ? ` · ${t("ai.textTemplate", { msg: rec.textError })}` : "";
  box.append(el("div", "ai-at muted small", t("ai.at", { at: fmtDay(rec.at) }) + src + (isStale(rec, lastSync) ? ` · ${t("ai.stale")}` : "")));
  return box;
}

// Объяснение простым текстом — для копирования.
export function explanationText(rec, lastSync) {
  const src = rec.textByLlm ? ` · ${t("ai.textLlm")}` : "";
  return [rec.text, "", ...factorLines(rec.factors).map((l) => `• ${l}`), "", t("ai.at", { at: fmtDay(rec.at) }) + src + (isStale(rec, lastSync) ? ` · ${t("ai.stale")}` : "")].join("\n");
}

// Кнопка «Копировать»: объяснение в буфер обмена, подпись меняется на «Скопировано».
export function copyButton(rec, lastSync) {
  const btn = el("button", "ai-copy", t("ai.copy"));
  btn.type = "button";
  btn.onclick = async (e) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(explanationText(rec, lastSync));
      btn.textContent = t("ai.copied");
    } catch {
      btn.textContent = t("ai.copyFailed");
    }
    setTimeout(() => (btn.textContent = t("ai.copy")), 1500);
  };
  return btn;
}

// Поправки LLM списком: у каждой — «Не учитывать» (отметка хранится и действует в следующих анализах).
function adjustmentList(rec, onToggle) {
  const a = rec.adjustments;
  const items = [
    ...a.blockers.map((b) => ({ id: b.id, text: t("ai.adjBlocker", { people: b.people.join(", "), epic: b.epic || t("ai.otherWork"), sections: (b.sectionNames || b.sections).join("; "), p: Math.round(b.p * 100), reason: b.reason || t("dash") }) })),
    ...a.stubs.map((x) => ({ id: x.id, text: t("ai.adjStub", { key: x.key, reason: x.reason || t("dash") }) })),
    ...(a.support || []).map((x) => ({ id: x.id, text: t("ai.adjSupport", { key: x.key, reason: x.reason || t("dash") }) })),
    ...(a.btFactor !== 1 ? [{ id: "factor", text: t("ai.adjFactor", { f: a.btFactor, reason: a.btFactorReason || t("dash") }) }] : []),
    ...a.absence.map((x) => ({ id: x.id, text: t("ai.adjAbsence", { from: x.from, to: x.to, p: Math.round(x.p * 100), reason: x.reason || t("dash") }) }))
  ];
  const box = el("div", "ai-adj");
  box.append(el("div", "tip-sub", t("ai.adjTitle")));
  if (!items.length) box.append(el("div", "muted small", t("ai.adjNone")));
  const off = new Set(rec.disabled || []);
  for (const it of items) {
    const row = el("label", "ai-adj-row" + (off.has(it.id) ? " off" : ""));
    const cb = el("input");
    cb.type = "checkbox";
    cb.checked = off.has(it.id);
    cb.onchange = () => {
      cb.disabled = true;
      onToggle(it.id, cb.checked);
    };
    row.append(el("span", "ai-adj-text", it.text), cb, el("span", "muted small", t("ai.adjOff")));
    box.append(row);
  }
  return box;
}

// Блок «AI-анализ» в карточке эпика: «Пересчитать» — только расчёт, без запроса к LLM; «Новый
// анализ» — с запросом к LLM (без ключа — подсказка, запроса нет).
export function cardBlock(rec, { lastSync, onRecalc, onNew, onToggle, hasKey = false }) {
  const box = el("div", "ai-card");
  box.append(el("div", "tip-sub", t("ai.title")));
  if (rec) box.append(explanation(rec, lastSync));
  else box.append(el("div", "muted small", t("ai.none")));
  if (rec && rec.adjustments && Array.isArray(rec.adjustments.blockers)) box.append(adjustmentList(rec, onToggle));
  const row = el("div", "row");
  const btn = el("button", null, rec ? t("ai.recalc") : t("ai.run"));
  btn.type = "button";
  btn.title = t("ai.recalcHint");
  btn.onclick = () => onRecalc(btn);
  const fresh = el("button", null, t("ai.newAnalysis"));
  fresh.type = "button";
  fresh.title = hasKey ? t("ai.newAnalysisHint") : t("ai.noKey");
  const hint = el("span", "muted small");
  fresh.onclick = () => {
    if (hasKey) onNew(fresh);
    else hint.textContent = t("ai.noKey");
  };
  row.append(btn, fresh);
  if (rec) row.append(copyButton(rec, lastSync));
  row.append(hint);
  box.append(row);
  return box;
}
