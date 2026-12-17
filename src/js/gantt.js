// Отрисовка диаграммы Ганта: слева дерево (эпик → исполнители, исполнитель → эпики), справа полосы
// по временным секциям. Группы: у эпика одна жёлтая полоса-итог; у человека полоса делится на
// жёлтую (целевые эпики) и серую (прочие эпики) части пропорционально объёму. Вложенные строки
// рисуются тонкими голубыми отрезками — по одному на каждый спринт секции.
import { t } from "./i18n.js";
import { fmtEstimate, NO_DATES_ID, BACKLOG_ID, OFF_SPRINT_ID, PLANNED_ID, sprintCapacity } from "./agg.js";
import * as flowlib from "./flow.js";
import * as settings from "./settings.js";
import { cfId, escapeJql, comments as jiraComments, addComment as jiraAddComment, userSearch as jiraUserSearch } from "./jira.js";
import { aiButton, explanation, isStale, copyButton } from "./aiView.js";
import * as omg from "./omg.js";
import * as prio from "./priority.js";
import { noteRow, noteToShow, notesToggle, publishNote, publishError } from "./notes.js";
import * as rowOrder from "./rowOrder.js";

// Комментарии эпика — через это, чтобы самопроверка могла подменить Jira заглушкой.
export const commentsApi = {
  list: (key) => jiraComments(key),
  add: (key, text) => jiraAddComment(key, text),
  users: (query) => jiraUserSearch(query)
};
const RECENT_COMMENTS = 5;

// Позиционирование всплывающих окон: ниже якоря, если помещается; иначе выше; иначе прижимаем
// к нижнему краю экрана. Вызывается повторно, когда содержимое подгрузилось и высота выросла.
export function placePopover(box, anchor) {
  if (!box || !anchor || !box.isConnected) return;
  const margin = 8;
  const r = anchor.getBoundingClientRect();
  const h = box.offsetHeight;
  const w = box.offsetWidth;
  const below = window.innerHeight - r.bottom - margin;
  const above = r.top - margin;
  let top;
  if (h <= below) top = r.bottom + 6;
  else if (h <= above) top = r.top - h - 6;
  else top = Math.max(margin, window.innerHeight - h - margin);
  box.style.top = `${top}px`;
  box.style.left = `${Math.max(margin, Math.min(window.innerWidth - w - margin, r.left))}px`;
}

// Эпики с включённой подсветкой критического пути (ключи).
const criticalOn = new Set();

const DAY_MS_C = 86400000;
function workdaysUntil(dueIso, now = Date.now()) {
  const due = new Date(dueIso.length === 10 ? `${dueIso}T00:00:00` : dueIso);
  if (Number.isNaN(+due)) return null;
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  due.setHours(0, 0, 0, 0);
  let n = 0;
  for (let x = new Date(d.getTime() + DAY_MS_C); x <= due; x = new Date(x.getTime() + DAY_MS_C)) {
    const wd = x.getDay();
    if (wd !== 0 && wd !== 6) n += 1;
  }
  return n;
}

// Критический путь по людям эпика: вариант 1 — чьи открытые задачи заканчиваются позже всех
// (при равенстве — больший остаток; без спринтов — просто больший остаток); вариант 2 — чей остаток
// оценок больше ёмкости в рабочих днях до срока эпика. Возвращает Map key → [причины].
export function criticalPeople(g, model) {
  const reasons = new Map();
  const add = (key, text) => reasons.set(key, [...(reasons.get(key) || []), text]);
  const stats = g.projects
    .map((p) => {
      // Остаток — по всем открытым задачам человека в эпике, включая лежащие в закрытых спринтах.
      const open = (p.issues || []).filter((i) => !i.done);
      const remaining = open.reduce((n, i) => n + (i.estimate || 0), 0);
      let lastEnd = null;
      let lastName = "";
      for (const i of open) {
        const sp = i.sprintId != null ? model.sprintById.get(i.sprintId) : null;
        const end = sp && sp.endDate ? Date.parse(sp.endDate) : null;
        if (end != null && (lastEnd == null || end > lastEnd)) {
          lastEnd = end;
          lastName = sp.name;
        }
      }
      return { p, open, remaining, lastEnd, lastName };
    })
    .filter((x) => x.open.length);
  if (!stats.length) return reasons;

  // Вариант 1.
  const withEnd = stats.filter((x) => x.lastEnd != null);
  const pool = withEnd.length ? withEnd : stats;
  const top = pool.reduce((a, b) => (b.lastEnd !== a.lastEnd && withEnd.length ? (b.lastEnd > a.lastEnd ? b : a) : b.remaining > a.remaining ? b : a));
  if (top.remaining > 0 || top.lastEnd != null) {
    add(
      top.p.key,
      top.lastEnd != null
        ? t("crit.defines", { rem: fmtEstimate(top.remaining), sprint: top.lastName })
        : t("crit.definesNoSprint", { rem: fmtEstimate(top.remaining) })
    );
  }

  // Вариант 2: ёмкость до вехи = рабочие дни × часов в дне. Веха — срок исполнения, а если его нет,
  // плановое завершение (Р7).
  const until = g.milestone ? g.milestone.date : "";
  if (until) {
    const days = workdaysUntil(until);
    if (days != null) {
      const cap = days * (Number(settings.get().hoursPerDay) || 8) * 3600;
      for (const x of stats) {
        if (x.remaining > cap) {
          add(x.p.key, t("crit.overCapacity", { rem: fmtEstimate(x.remaining), cap: fmtEstimate(cap), due: fmtDue(dayStart(until)) }));
        }
      }
    }
  }
  return reasons;
}

function criticalButton(g, model, rerender) {
  const on = criticalOn.has(g.key);
  const btn = el("button", "crit-btn" + (on ? " on" : ""), "⚡");
  btn.type = "button";
  btn.title = on ? t("crit.on") : t("crit.button");
  btn.onclick = (e) => {
    e.stopPropagation();
    on ? criticalOn.delete(g.key) : criticalOn.add(g.key);
    rerender();
  };
  return btn;
}
import { normName } from "./team.js";

const collapsed = { epic: new Set(), epicPeople: new Set(), assignee: new Set() };
// Режимы, для которых состояние сворачивания уже задано: пока режим не тронут, все группы
// сворачиваются при первой отрисовке — диаграмма открывается обзором, а не полотном строк.
const collapseSeeded = new Set();

// В шапке секции показываем не больше стольких спринтов; остальные — по клику на шапку.
const HEADER_SPRINTS = 7;
// Развёрнутость шапки — одна на всю диаграмму: щелчок по любой секции раскрывает и сворачивает
// списки спринтов во всех сразу. По секциям раскрывать смысла нет — колонки тогда разной высоты,
// а сравнивать их приходится взглядом по горизонтали.
let headersExpanded = false;

// Свернуть/развернуть группы снаружи (фильтр по человеку на «Ганте по эпикам и людям»).
export function setCollapsed(mode, keys) {
  collapsed[mode] = new Set(keys);
  collapseSeeded.add(mode);
}

export function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

const teamClass = (team) => (team && team.color >= 0 ? `tc-${team.color}` : "tc-none");

function dot(team) {
  const d = el("i", `dot ${teamClass(team)}`);
  d.title = team ? team.hint || team.name : "";
  return d;
}

// Доля готовых задач в ячейке: по оценке, а если оценок нет — по количеству. Это и есть зелёная заливка.
function doneShare(issues) {
  const total = issues.reduce((n, i) => n + (i.estimate || 0), 0);
  if (total > 0) return issues.reduce((n, i) => n + (i.done ? i.estimate || 0 : 0), 0) / total;
  return issues.length ? issues.filter((i) => i.done).length / issues.length : 0;
}

function applyDone(bar, issues) {
  const done = issues.filter((i) => i.done).length;
  bar.style.setProperty("--fill", `${Math.round(doneShare(issues) * 100)}%`);
  bar.dataset.done = `${done}/${issues.length}`;
  return t("gantt.doneShare", { done, total: issues.length });
}

function numbers(count, sum) {
  return [el("span", "bar-count", String(count)), el("span", "bar-sum", fmtEstimate(sum))];
}

// Жёлтая полоса-итог эпика; по клику — список задач ячейки.
export function groupBar(cell, maxCell, title) {
  const bar = el("div", "bar bar-group clickable");
  const doneText = applyDone(bar, cell.issues);
  bar.append(...numbers(cell.count, cell.sum));
  bar.title = `${doneText} · ${t("gantt.clickIssues")}`;
  bar.onclick = (e) => showIssues(e.currentTarget, title, cell.issues);
  return bar;
}

// Подпись секции для заголовка списка задач: имена её спринтов.
export function sectionTitle(sec) {
  if (sec.id === BACKLOG_ID) return t("gantt.backlog");
  if (sec.id === NO_DATES_ID) return t("gantt.noDates");
  return sec.sprints.map((s) => s.name).join(", ") || t("gantt.current");
}

// Полоса человека: слева жёлтая часть (целевые эпики), справа серая (прочие), ширины — по объёму.
function splitBar(target, other) {
  const tc = target ? target.count : 0;
  const ts = target ? target.sum : 0;
  const oc = other ? other.count : 0;
  const os = other ? other.sum : 0;
  if (!tc && !oc) return null;
  const bar = el("div", "bar bar-split");
  let share = ts + os ? ts / (ts + os) : tc / (tc + oc);
  if (tc && oc) share = Math.min(0.85, Math.max(0.15, share)); // обеим частям нужно место под число задач
  if (tc) {
    const part = el("div", "part part-target");
    part.style.flexBasis = oc ? `${Math.round(share * 100)}%` : "100%";
    part.title = `${t("gantt.targetPart")}: ${tc} · ${fmtEstimate(ts)}`;
    part.append(el("span", "bar-count", String(tc)));
    bar.append(part);
  }
  if (oc) {
    const part = el("div", "part part-other");
    part.style.flexBasis = tc ? `${Math.round((1 - share) * 100)}%` : "100%";
    part.title = `${t("gantt.otherPart")}: ${oc} · ${fmtEstimate(os)}`;
    part.append(el("span", "bar-count", String(oc)));
    bar.append(part);
  }
  // В частях — только число задач; общая оценка обеих частей — круглой меткой справа ЗА полосой:
  // полоса остаётся цельным прямоугольником, метки выровнены по всем строкам, а обводка перегрузки
  // обходит только полосу.
  const total = el("span", "bar-total", fmtEstimate(ts + os));
  total.title = t("gantt.totalSum", { sum: fmtEstimate(ts + os), target: fmtEstimate(ts), other: fmtEstimate(os) });
  const row = el("div", "bar-row");
  row.append(bar, total);
  return row;
}

// Вложенная строка (исполнитель или эпик): тонкий голубой отрезок на каждый спринт секции.
export function nestedCell(cell, section, model, rowLabel) {
  const td = el("td", "c-cell");
  if (!cell || !cell.count) return td;
  const stack = el("div", "stack");
  for (const s of section.sprints) {
    const part = cell.bySprint.get(s.id);
    if (!part) continue;
    const team = model.teamOf(s);
    const bar = el("div", "bar nested clickable");
    const doneText = applyDone(bar, part.issues);
    bar.title = `${s.name} · ${team.name} · ${doneText}`;
    bar.append(el("span", "bar-sprint", s.name), ...numbers(part.count, part.sum));
    bar.onclick = (e) => showIssues(e.currentTarget, `${rowLabel} · ${s.name}`, part.issues);
    stack.append(bar);
  }
  // Задачи без спринта, поставленные на шкалу по плановому началу, — отдельный отрезок.
  const plan = cell.bySprint.get(PLANNED_ID);
  if (plan) {
    const bar = el("div", "bar nested planned clickable");
    const doneText = applyDone(bar, plan.issues);
    bar.title = `${t("gantt.planned")} · ${t("gantt.plannedHint")} · ${doneText}`;
    bar.append(el("span", "bar-sprint", t("gantt.planned")), ...numbers(plan.count, plan.sum));
    bar.onclick = (e) => showIssues(e.currentTarget, `${rowLabel} · ${t("gantt.planned")}`, plan.issues);
    stack.append(bar);
  }
  // Задачи вне спринта, которые в работе (канбан), — отдельный отрезок без цвета команды.
  const off = cell.bySprint.get(OFF_SPRINT_ID);
  if (off) {
    const bar = el("div", "bar nested off-sprint clickable");
    const doneText = applyDone(bar, off.issues);
    bar.title = `${t("gantt.offSprint")} · ${doneText}`;
    bar.append(el("span", "bar-sprint", t("gantt.offSprint")), ...numbers(off.count, off.sum));
    bar.onclick = (e) => showIssues(e.currentTarget, `${rowLabel} · ${t("gantt.offSprint")}`, off.issues);
    stack.append(bar);
  }
  td.append(stack);
  return td;
}

// Задачи без спринта с плановым началом и завершением — полоса «По плану» сквозь секции, по датам:
// в каждой секции кусок от max(начало, начало секции) до min(завершение, конец секции). Подпись и
// числа — на самом широком куске; щелчок по любому куску — список задач.
const CELL_PAD = 4; // горизонтальный отступ ячейки шкалы (.c-cell)
export function addPlanSpans(tr, spans, model, rowLabel) {
  for (const sp of spans || []) {
    const pieces = [];
    model.columns.forEach((sec, i) => {
      if (sec.start == null) return;
      const a = Math.max(sp.start, sec.start);
      const b = Math.min(sp.end, sec.end);
      if (b <= a) return;
      const td = tr.children[1 + i];
      if (!td) return;
      let stack = td.querySelector(".stack");
      if (!stack) {
        stack = el("div", "stack");
        td.append(stack);
      }
      const len = sec.end - sec.start;
      const bar = el("div", "bar nested planned planned-span clickable" + (a === sp.start ? " span-start" : "") + (b === sp.end ? " span-end" : ""));
      // Доли — от всей ширины ячейки, как у линии вехи (left: --x в ячейке), а не от содержимого без
      // отступов: иначе конец полосы и флажок той же даты расходятся на отступ.
      const fa = (a - sec.start) / len;
      const fw = (b - a) / len;
      bar.style.marginLeft = `calc(${fa} * (100% + ${2 * CELL_PAD}px) - ${CELL_PAD}px)`;
      bar.style.width = `calc(${fw} * (100% + ${2 * CELL_PAD}px))`;
      const dates = `${fmtDue(sp.start)} – ${fmtDue(sp.last)}`;
      const doneText = applyDone(bar, sp.issues);
      bar.title = `${t("gantt.planned")} · ${dates} · ${t("gantt.plannedSpanHint")} · ${doneText}`;
      bar.onclick = (e) => showIssues(e.currentTarget, `${rowLabel} · ${t("gantt.planned")} ${dates}`, sp.issues);
      stack.append(bar);
      pieces.push({ bar, w: b - a });
    });
    const widest = pieces.reduce((x, y) => (y.w > x.w ? y : x), pieces[0]);
    if (widest) widest.bar.append(el("span", "bar-sprint", t("gantt.planned")), ...numbers(sp.count, sp.sum));
  }
}

// Ячейка бэклога вложенной строки: один голубой отрезок без имени спринта.
export function backlogNested(cell, model, rowLabel) {
  const td = el("td", "c-cell c-backlog");
  if (!cell || !cell.count) return td;
  const bar = el("div", "bar nested clickable");
  applyDone(bar, cell.issues); // бэклог по определению не готов — заливки не будет
  bar.append(el("span", "bar-sprint", t("gantt.backlog")), ...numbers(cell.count, cell.sum));
  bar.onclick = (e) => showIssues(e.currentTarget, `${rowLabel} · ${t("gantt.backlog")}`, cell.issues);
  td.append(bar);
  return td;
}

// ---------- веха завершения эпика: срок исполнения или плановое завершение (Р7) ----------

const DAY_MS = 86400000;
const DUE_SOON_DAYS = 14;

function dayStart(v) {
  const d = new Date(v.length === 10 ? `${v}T00:00:00` : v);
  if (Number.isNaN(+d)) return null;
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function fmtDue(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}`;
}

// Куда ставить веху: индекс колонки, доля по ширине (0..1), край (если срок вне графика), цвет, подписи.
// Место даты на шкале: секция, доля внутри неё; за шкалой — край (left/right).
export function datePos(dayMs, model) {
  const dated = model.columns.map((sec, index) => ({ sec, index })).filter(({ sec }) => sec.start != null);
  if (!dated.length) return null;
  const hit = dated.find(({ sec }) => dayMs >= sec.start && dayMs < sec.end);
  if (hit) return { colIndex: hit.index, frac: (dayMs - hit.sec.start) / (hit.sec.end - hit.sec.start), edge: null };
  if (dayMs < dated[0].sec.start) return { colIndex: dated[0].index, frac: 0, edge: "left" };
  return { colIndex: dated[dated.length - 1].index, frac: 1, edge: "right" };
}

export function dueInfo(g, model) {
  const ms = g.milestone;
  if (!ms) return null;
  const due = dayStart(ms.date);
  if (due == null) return null;
  const planned = ms.kind === "planned";
  const pos = datePos(due, model);
  if (!pos) return null;
  const { colIndex, frac, edge } = pos;

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Math.round((due - today.getTime()) / DAY_MS);
  const done = g.status && g.status.id === "done";
  const cls = done ? "due-green" : days <= DUE_SOON_DAYS ? "due-red" : "due-gray";
  const date = fmtDue(due);
  // У вехи по плановому завершению — свои подписи: «Плановое завершение …» вместо «Срок …».
  const pre = planned ? "gantt.planned" : "gantt.due";
  let title = done
    ? t(`${pre}Done`, { date })
    : days === 0
      ? t(`${pre}Today`, { date })
      : days > 0
        ? t(`${pre}In`, { date, n: days })
        : t(`${pre}Overdue`, { date, n: -days });
  // Заполнены обе даты и они различаются — в подсказке и плановое завершение.
  if (!planned && ms.plannedEnd && dayStart(ms.plannedEnd) != null && dayStart(ms.plannedEnd) !== due) {
    title += ` · ${t("gantt.alsoPlanned", { date: fmtDue(dayStart(ms.plannedEnd)) })}`;
  }
  if (edge === "left") title += ` · ${t("gantt.dueBeforeChart")}`;
  if (edge === "right") title += ` · ${t("gantt.dueAfterChart")}`;
  const p = (n) => String(n).padStart(2, "0");
  const short = `${p(new Date(due).getDate())}.${p(new Date(due).getMonth() + 1)}`;
  const mark = planned ? "◇" : "◆";
  const label = edge === "left" ? `◀ ${short}` : edge === "right" ? `${short} ▶` : `${mark} ${short}`;
  return { colIndex, frac, edge, cls: cls + (planned ? " due-planned" : ""), title, label, kind: ms.kind };
}

// Линия вехи в ячейке строки; у строки эпика — ещё и флажок с датой.
export function addDueLine(row, info, withFlag) {
  const td = row.children[1 + info.colIndex];
  if (!td) return;
  td.classList.add("has-due");
  const x = `${Math.round(info.frac * 100)}%`;
  const line = el("i", `due-line ${info.cls}` + (info.edge ? ` edge-${info.edge}` : ""));
  line.style.setProperty("--x", x);
  td.append(line);
  if (withFlag) {
    const flag = el("span", `due-flag ${info.cls}` + (info.edge ? ` edge-${info.edge}` : ""), info.label);
    flag.style.setProperty("--x", x);
    flag.title = info.title;
    td.append(flag);
  }
}

// Окно по наведению на node: мышь можно увести в само окно, щелчок по node закрепляет его — прокрутка,
// выделение, кнопки, закрытие — ×, Esc или щелчок мимо. body() — содержимое, tools() — кнопки у ×.
const LEAVE_MS = 200; // между node и окном — зазор, мышь должна успеть его пройти
function pinnable(node, { title, body, tools = () => [], hint }) {
  const pinned = () => !!tip && tip.classList.contains("pinned");
  const leave = () => {
    const box = tip;
    setTimeout(() => {
      if (box && tip === box && !pinned() && !box.matches(":hover") && !node.matches(":hover")) closeTooltip();
    }, LEAVE_MS);
  };
  const show = (pin) => {
    const box = el("div", "tooltip tip-pin" + (pin ? " pinned" : ""));
    const head = el("div", "tip-head");
    head.append(el("strong", null, title));
    if (pin) {
      const close = el("button", "tip-close", "×");
      close.title = t("tip.close");
      close.onclick = closeTooltip;
      const bar = el("span", "tip-tools");
      bar.append(...tools(), close);
      head.append(bar);
    }
    box.append(head, body());
    if (!pin) {
      box.append(el("div", "muted small tip-pin-hint", hint));
      box.onmouseleave = leave;
    }
    openPopover(box, node);
  };
  node.onmouseenter = () => {
    if (!pinned()) show(false);
  };
  node.onmouseleave = leave;
  node.onclick = (e) => {
    e.stopPropagation();
    show(true);
  };
}

// AI-анализ (US-6): отметка P95 готовности и жёлтая штриховка бизнес-теста в строке эпика.
// Штриховка — от P95 конца разработки (эпик в БТ — от даты входа) до P95 готовности. Лежит поверх
// полос — накрывает и задачи-заглушки, — но пропускает щелчки: полосы остаются кликабельными.
// Объяснение — в окне по наведению на флажок 95%, щелчок его закрепляет (pinnable).
export function addAiMarks(row, rec, model, lastSync) {
  const stale = isStale(rec, lastSync) ? " stale" : "";
  const done = rec.res.done.p95;
  const btSince = rec.factors.acceptance && rec.factors.acceptance.btSince;
  const from = btSince != null ? btSince : rec.res.dev.p95;
  const today = dayStart(new Date().toISOString());
  const hover = (node) =>
    pinnable(node, {
      title: `${t("ai.title")} · ${rec.key}`,
      body: () => explanation(rec, lastSync),
      tools: () => [copyButton(rec, lastSync)],
      hint: t("ai.pinHint")
    });
  const piece = (td, sec, a, b, cls) => {
    if (b <= a) return;
    const len = sec.end - sec.start;
    const band = el("i", `ai-bt${cls}${stale}`);
    band.style.left = `${((a - sec.start) / len) * 100}%`;
    band.style.width = `${((b - a) / len) * 100}%`;
    td.append(band);
  };
  model.columns.forEach((sec, i) => {
    const td = row.children[1 + i];
    if (!td || sec.start == null) return;
    const a = Math.max(from, sec.start);
    const b = Math.min(done, sec.end);
    if (btSince != null) {
      piece(td, sec, a, Math.min(b, today), " past");
      piece(td, sec, Math.max(a, today), b, "");
    } else piece(td, sec, a, b, "");
  });
  const pos = datePos(dayStart(new Date(done).toISOString()), model);
  const td = pos && row.children[1 + pos.colIndex];
  if (!td) return;
  td.classList.add("has-due");
  const x = `${Math.round(pos.frac * 100)}%`;
  const edge = pos.edge ? ` edge-${pos.edge}` : "";
  const line = el("i", `ai-line${edge}${stale}`);
  line.style.setProperty("--x", x);
  const p = (n) => String(n).padStart(2, "0");
  const d = new Date(done);
  const short = `${p(d.getDate())}.${p(d.getMonth() + 1)}`;
  const flag = el("span", `ai-flag${edge}${stale}`, pos.edge === "left" ? `◀ 95% · ${short}` : pos.edge === "right" ? `95% · ${short} ▶` : `95% · ${short}`);
  flag.style.setProperty("--x", x);
  hover(flag);
  td.append(line, flag);
}

function emptyCells(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(el("td", "c-cell"));
  return out;
}

// Перерисовка стирает таблицу целиком, страница на миг становится короче и браузер сбрасывает
// прокрутку. Запоминаем её (страницы и самой таблицы) и возвращаем после сборки DOM.
export function keepScroll(container) {
  const scroller = document.scrollingElement || document.documentElement;
  const pageY = scroller.scrollTop;
  const wrap = container.querySelector(".gantt-wrap");
  const left = wrap ? wrap.scrollLeft : 0;
  const top = wrap ? wrap.scrollTop : 0;
  return () => {
    const next = container.querySelector(".gantt-wrap");
    if (next) {
      next.scrollLeft = left;
      next.scrollTop = top;
    }
    scroller.scrollTop = pageY;
  };
}

// Галочка «ИИ аналитика»: пиктограммы ✦, прогнозные сроки и штриховка бизнес-теста (по умолчанию снята).
export function aiToggle({ show, onToggle }) {
  const box = el("label", "legend s-notes-toggle ai-toggle");
  const cb = el("input");
  cb.type = "checkbox";
  cb.checked = !!show;
  cb.onchange = () => onToggle(cb.checked);
  box.append(cb, el("span", null, t("ai.toggle")));
  return box;
}

// Панель над диаграммой: «Развернуть всё» / «Свернуть всё», галочки, легенды доли готовых и вехи.
export function chartBar(model, { withDue = true, onExpand, onCollapse, notes = null, ai = null }) {
  const bar = el("div", "gantt-bar");
  const expand = el("button", "link", t("gantt.expandAll"));
  const collapse = el("button", "link", t("gantt.collapseAll"));
  expand.onclick = onExpand;
  collapse.onclick = onCollapse;
  bar.append(expand, collapse);
  if (notes && notes.onToggle) bar.append(notesToggle(notes));
  if (ai && ai.onToggle) bar.append(aiToggle(ai));
  const doneLegend = el("span", "legend legend-done");
  doneLegend.append(el("i", "swatch swatch-done"), el("span", null, t("gantt.legendDone")));
  bar.append(doneLegend);
  if (withDue) {
    const dueLegend = el("span", "legend legend-done");
    dueLegend.append(el("i", "swatch swatch-due"), el("span", null, t("gantt.legendDue")));
    bar.append(dueLegend);
  }
  return bar;
}

// ---------- ширина колонки названий ----------
// Длинные названия эпиков не помещаются в колонку по умолчанию: её граница двигается мышью (ручка
// на правом краю заголовка), стрелками с клавиатуры, двойной щелчок — ширина по умолчанию.
// Ширина запоминается в настройках отдельно для каждого ракурса.
export const NAME_W_DEFAULT = 456;
// На «Эпик — история» в колонке названий ещё статус, «готово» и срок — она шире.
const NAME_W_DEFAULT_BY_KEY = { epicStories: 720 };
export const nameWidthDefault = (widthKey) => NAME_W_DEFAULT_BY_KEY[widthKey] || NAME_W_DEFAULT;
export const NAME_W_MIN = 260;
export const NAME_W_MAX = 1000;
const clampW = (w) => Math.round(Math.min(NAME_W_MAX, Math.max(NAME_W_MIN, w)));

export function nameWidthOf(widthKey) {
  const w = Number((settings.get().nameWidths || {})[widthKey]);
  return w > 0 ? clampW(w) : nameWidthDefault(widthKey);
}

// Сохранённая ширина — на таблицу ракурса (через --name-w: её читают колонка и подписи).
export function applyNameWidth(table, widthKey) {
  if (widthKey) table.style.setProperty("--name-w", `${nameWidthOf(widthKey)}px`);
}

async function saveNameWidth(widthKey, w) {
  const all = { ...(settings.get().nameWidths || {}) };
  if (w == null) delete all[widthKey];
  else all[widthKey] = clampW(w);
  await settings.save({ nameWidths: all });
}

function nameResizer(widthKey) {
  const h = el("span", "col-resizer");
  h.tabIndex = 0;
  h.setAttribute("role", "separator");
  h.setAttribute("aria-orientation", "vertical");
  h.setAttribute("aria-label", t("gantt.resizeName"));
  h.title = t("gantt.resizeName");
  const set = (w) => {
    const table = h.closest("table");
    if (table) table.style.setProperty("--name-w", `${clampW(w)}px`);
    h.setAttribute("aria-valuenow", String(clampW(w)));
  };
  h.onmousedown = (e) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = nameWidthOf(widthKey);
    const table = h.closest("table");
    const current = table ? parseFloat(getComputedStyle(table).getPropertyValue("--name-w")) || startW : startW;
    let w = current;
    h.classList.add("active");
    document.body.classList.add("col-resizing");
    const move = (ev) => {
      w = current + (ev.clientX - startX);
      set(w);
    };
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      h.classList.remove("active");
      document.body.classList.remove("col-resizing");
      saveNameWidth(widthKey, w);
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  };
  h.ondblclick = (e) => {
    e.stopPropagation();
    set(nameWidthDefault(widthKey));
    saveNameWidth(widthKey, null);
  };
  h.onkeydown = (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const w = nameWidthOf(widthKey) + (e.key === "ArrowRight" ? 20 : -20);
    set(w);
    saveNameWidth(widthKey, w);
  };
  return h;
}

// Шапка таблицы: колонка имён и секции спринтов, справа — «Бэклог».
// Заголовок секции: только имена её спринтов с цветом команды и пометка «текущий».
// Даты не показываем: период секции — расчётная величина с шагом в календарных днях,
// с реальными границами спринтов (без выходных) он расходится и только путает.
// compact — компактная шапка («Эпик — история»): у секции только «Текущий» / «+1» / «+2» и число
// спринтов, сами спринты — в подсказке и по щелчку. nameHead — своё содержимое заголовка колонки
// названий (вместо title/hint).
export function chartHead(model, rerender, { title, hint = "", widthKey = "", compact = false, nameHead = null }) {
  const thead = el("thead");
  const hr = el("tr");
  const th0 = el("th", "c-name");
  if (nameHead) th0.append(nameHead);
  else {
    th0.append(el("span", null, title));
    if (hint) th0.append(el("span", "th-hint", hint));
  }
  if (widthKey) th0.append(nameResizer(widthKey));
  hr.append(th0);
  model.columns.forEach((sec, index) => {
    const th = el("th", "c-sprint" + (sec.id === model.currentId ? " current" : "") + (compact ? " compact" : ""));
    if (compact && !headersExpanded) {
      // Свёрнутая секция в одну строку: подпись, точки команд и число спринтов — шапка ниже.
      const caption = sec.id === NO_DATES_ID ? t("gantt.noDates") : sec.id === model.currentId ? t("gantt.current") : `+${index}`;
      const row = el("div", "sp-head-row");
      const dots = el("div", "sp-dots");
      for (const s of sec.sprints) dots.append(dot(model.teamOf(s)));
      dots.append(el("span", "sp-count", t("gantt.sprintsN", { n: sec.sprints.length })));
      row.append(el("span", "sp-name", caption), dots);
      th.append(row);
      th.classList.add("expandable");
      th.title = `${sec.sprints.map((s) => `${s.name} · ${model.teamOf(s).name}`).join("\n")}\n${t("gantt.headerShow")}`;
      th.onclick = () => {
        headersExpanded = true;
        rerender();
      };
      hr.append(th);
      return;
    }
    if (compact) {
      th.classList.add("expandable");
      th.title = t("gantt.headerHide");
      th.onclick = () => {
        headersExpanded = false;
        rerender();
      };
    }
    if (sec.id === NO_DATES_ID) th.append(el("div", "sp-name", t("gantt.noDates")));
    if (sec.id === model.currentId) th.append(el("div", "sp-name", t("gantt.current")));
    const list = el("div", "sp-list");
    const expanded = headersExpanded;
    const shown = expanded ? sec.sprints : sec.sprints.slice(0, HEADER_SPRINTS);
    for (const s of shown) {
      const item = el("div", "sp-item");
      item.title = `${s.name} · ${model.teamOf(s).name}`;
      item.append(dot(model.teamOf(s)), el("span", "sp-item-name", s.name));
      list.append(item);
    }
    th.append(list);
    if (!compact && sec.sprints.length > HEADER_SPRINTS) {
      // Длинный список спринтов не должен вытеснять таблицу: остаток — за строкой «ещё N».
      const hidden = sec.sprints.length - HEADER_SPRINTS;
      th.append(el("div", "sp-more", expanded ? t("gantt.headerLess") : t("gantt.headerMore", { n: hidden })));
      th.classList.add("expandable");
      th.title = expanded ? t("gantt.headerLess") : t("gantt.headerMore", { n: hidden });
      th.onclick = () => {
        headersExpanded = !expanded;
        rerender();
      };
    }
    hr.append(th);
  });
  // Справа от спринтов — «Бэклог»: задачи без спринта и не в статусе «Готово» (на всех вкладках;
  // у человека — по его задачам целевых эпиков, «прочие» вне спринтов не загружаются).
  const th = el("th", "c-sprint backlog");
  // Одной строкой, как свёрнутые секции: пояснение — в подсказке, иначе шапка выше на строку.
  th.append(el("div", "sp-name", t("gantt.backlog")));
  th.title = t("gantt.backlogHint");
  hr.append(th);
  thead.append(hr);
  return thead;
}

// Порядок приоритетов Jira для списков задач: всплывашка вызывается без модели, поэтому
// порядок запоминает тот ракурс, который рисуется (без него запасные кружки были бы все серые).
let prioOrder = [];
export function setPriorityOrder(order) {
  prioOrder = order || [];
}

// Дни с коммитами по неделям и место среди людей той же роли (gitlab.activity). Без коммитов — прочерк:
// не все работают в Git, последнее место им не ставим.
// Щелчок или наведение — окно с числами и репозиториями.
function gitStat(a, name) {
  const btn = el("button", "git-stat");
  btn.type = "button";
  const spark = el("span", "git-spark");
  if (a.days) {
    for (const n of a.weeks) {
      const bar = el("i", n ? "" : "zero");
      bar.style.height = `${Math.max(8, Math.min(n, 5) * 20)}%`;
      spark.append(bar);
    }
  }
  const place = a.place ? t("git.place", { place: a.place, of: a.of }) : "—";
  btn.append(spark, el("span", "git-place" + (a.place ? "" : " none"), place));
  btn.setAttribute("aria-label", `GitLab · ${name} · ${place}`);
  pinnable(btn, { title: `${name} · GitLab`, body: () => gitDetails(a), hint: t("git.pinHint") });
  return btn;
}

function gitDetails(a) {
  const box = el("div");
  const rows = el("div", "tip-rows");
  const line = (k, v) => {
    const r = el("div", "tip-row");
    r.append(el("span", "tip-k", k), el("span", "tip-v", String(v)));
    rows.append(r);
  };
  if (a.place) line(t("git.placeIn", { role: t(`role.${a.role}`) }), t("git.place", { place: a.place, of: a.of }));
  line(t("git.days", { weeks: a.weeks.length }), a.days);
  if (a.days) line(t("git.weeks"), a.weeks.join(" · "));
  line(t("git.commits"), a.commits);
  line(t("git.mrs"), a.mr);
  box.append(rows);
  if (a.days && !a.role) box.append(el("div", "muted small", t("git.noRole")));
  if (a.repos.length) {
    box.append(el("div", "tip-sub", t("git.repos", { n: a.repos.length })));
    const table = el("table", "tip-table");
    for (const r of a.repos) {
      const tr = el("tr");
      const td = el("td", "git-repo");
      td.append(maybeLink(r.path, r.url, "tip-link"));
      tr.append(td, el("td", "tp-num", String(r.n)));
      table.append(tr);
    }
    box.append(table);
  }
  return box;
}

export function render(container, model, opts) {
  setPriorityOrder(model.priorities);
  const { mode, profiles = [], highlightChild = "", onChildClick = null, personLoad = null } = opts;
  const epicLike = mode !== "assignee";
  // Профили людей (вкладка «Команда») — по нормализованному имени.
  const profileOf = new Map(profiles.map((p) => [p.name, p]));
  const restoreScroll = keepScroll(container);
  container.textContent = "";

  if (!model.groups.length) {
    container.append(el("div", "empty", t("gantt.noData")));
    restoreScroll();
    return;
  }
  if (!model.columns.length) {
    container.append(el("div", "empty", t("gantt.noSprints")));
    restoreScroll();
    return;
  }

  // По умолчанию (до первого действия пользователя и после «Обновить») всё свёрнуто.
  if (!collapseSeeded.has(mode)) {
    collapsed[mode] = new Set(model.groups.map((g) => g.key));
    collapseSeeded.add(mode);
  }

  container.append(
    chartBar(model, {
      withDue: epicLike,
      notes: epicLike ? opts.notes : null,
      ai: epicLike ? opts.aiToggle : null,
      onExpand: () => {
        collapsed[mode].clear();
        render(container, model, opts);
      },
      onCollapse: () => {
        model.groups.forEach((g) => collapsed[mode].add(g.key));
        render(container, model, opts);
      }
    })
  );

  const wrap = el("div", "gantt-wrap");
  const table = el("table", `gantt mode-${mode}`);
  applyNameWidth(table, mode);
  const childTitle = { person: t("gantt.assignee"), epic: t("gantt.epic") }[model.childKind] || t("gantt.project");
  // Заголовок секции свёрнут, как на «Эпик — история»: подпись, точки команд и «N спр.»; список
  // спринтов — в подсказке и по щелчку на заголовок.
  table.append(chartHead(model, () => render(container, model, opts), { title: epicLike ? t("gantt.epic") : t("gantt.assignee"), hint: ` / ${childTitle}`, widthKey: mode, compact: true }));
  const showBacklog = true;
  const extraCols = showBacklog ? 1 : 0;

  const tbody = el("tbody");
  // Ручной порядок эпиков (Р8): ручка ⋮⋮ у строки эпика, перетаскивание и Alt+↑ / Alt+↓.
  const reorder = epicLike && typeof opts.onReorder === "function";
  if (reorder) wireReorder(tbody, model, opts.onReorder);
  // Ручной порядок исполнителей внутри эпика: ручка ⋮⋮ у строки человека.
  const childReorder = model.childKind === "person" && typeof opts.onChildReorder === "function";
  if (childReorder) rowOrder.wire(tbody, opts.onChildReorder);
  const isBusiness = (name) => !!(model.isBusiness && model.isBusiness(name));
  let lastTeamId = null;
  model.groups.forEach((g, index) => {
    // На вкладке по людям перед первым человеком команды — строка-заголовок команды.
    if (mode === "assignee" && g.team && g.team.id !== lastTeamId) {
      lastTeamId = g.team.id;
      const tr = el("tr", "g-row team");
      const td = el("td", "c-name");
      const tname = el("span", "tlabel" + (g.team.derived ? " derived" : ""), g.team.name);
      if (g.team.hint) tname.title = g.team.hint;
      td.append(dot(g.team), tname);
      tr.append(td, ...emptyCells(model.columns.length + extraCols));
      tbody.append(tr);
    }

    const isCollapsed = collapsed[mode].has(g.key);
    const tr = el("tr", "g-row group" + (mode === "assignee" && isBusiness(g.label) ? " biz-cust" : ""));
    if (reorder) tr.dataset.gkey = g.key;
    const name = el("td", "c-name");
    if (reorder && g.key) name.append(dragHandle(g, model, opts.onReorder, tr));
    const twisty = el("button", "twisty", isCollapsed ? "▸" : "▾");
    twisty.onclick = () => {
      isCollapsed ? collapsed[mode].delete(g.key) : collapsed[mode].add(g.key);
      render(container, model, opts);
    };
    if (epicLike) name.append(el("span", "gnum", `${index + 1}.`));
    const profile = mode === "assignee" ? profileOf.get(normName(g.label)) || null : null;
    const label = el("button", "glabel" + (profile && profile.status ? ` p-${profile.status}` : "") + (mode === "assignee" && isBusiness(g.label) ? " p-bizcust" : ""), g.label);
    label.title = g.label + (profile && profile.status ? ` · ${t(`pstatus.${profile.status}`)}` : "");
    label.onclick = (e) => showTooltip(e.currentTarget, g, mode, model, profile);
    name.append(twisty, label);
    if (g.status && g.status.name) name.append(lozenge(g.status));
    if (epicLike && g.key) name.append(commentButton(g.key, g.label, { kind: "epic", opts: opts.notes }));
    if (epicLike && g.key && opts.ai) name.append(aiButton(g.key, opts.ai));
    const critical = model.childKind === "person" && g.key && criticalOn.has(g.key) ? criticalPeople(g, model) : null;
    if (model.childKind === "person" && g.key) {
      const cb = criticalButton(g, model, () => render(container, model, opts));
      if (critical) cb.title = critical.size ? [...critical.values()].flat().join("; ") : t("crit.none");
      name.append(cb);
    }
    if (profile && profile.role) {
      const role = el("span", "lozenge lz-role", t(`role.${profile.role}`));
      role.title = t("team.role");
      name.append(role);
    }
    if (mode === "assignee" && g.key) name.append(compareButton(g.label, profile, profiles, personLoad));
    const git = opts.git && g.key ? opts.git.get(normName(g.label)) : null;
    if (git) {
      name.classList.add("with-git");
      name.append(gitStat(git, g.label));
    }
    tr.append(name);
    for (const sec of model.columns) {
      const capacity = mode === "assignee" ? sprintCapacity(sec) : 0;
      const td = el("td", "c-cell");
      const cell = g.cells.get(sec.id);
      if (mode === "assignee") {
        const other = g.otherCells.get(sec.id);
        const row = splitBar(cell, other);
        if (row) {
          // Перегрузка спринта: суммарные оценки человека за секцию больше ёмкости спринта.
          // Обводка — на самой полосе, не на метке оценки.
          const load = (cell ? cell.sum : 0) + (other ? other.sum : 0);
          if (capacity > 0 && load > capacity) {
            const split = row.querySelector(".bar-split");
            split.classList.add("overload");
            split.title = t("gantt.overload", { sum: fmtEstimate(load), cap: fmtEstimate(capacity) });
          }
          td.append(row);
        }
      } else if (cell && cell.count) {
        td.append(groupBar(cell, model.maxCell, `${g.label} · ${sectionTitle(sec)}`));
      }
      tr.append(td);
    }
    if (showBacklog) {
      const td = el("td", "c-cell c-backlog");
      if (g.backlog.count) td.append(groupBar(g.backlog, model.maxCell, `${g.label} · ${t("gantt.backlog")}`));
      tr.append(td);
    }
    // Веха срока исполнения — по строкам эпика (на «По людям» строки — люди, там её нет).
    const due = epicLike ? dueInfo(g, model) : null;
    if (due) addDueLine(tr, due, true);
    const aiRec = opts.ai && g.key ? opts.ai.results.get(g.key) : null;
    if (aiRec) addAiMarks(tr, aiRec, model, opts.ai.lastSync);
    tbody.append(tr);
    // Заметка эпика — своей строкой под ним, как на «Эпик — история».
    if (epicLike && g.key && opts.notes) {
      const rec = g.epic ? g.epic.omg : null;
      const n = noteToShow(rec, opts.notes);
      if (n) {
        tr.classList.add("has-note"); // заметка «прилипает» к строке эпика
        tbody.append(
          noteRow({
            target: { kind: "epic", key: g.key, label: g.label, rec },
            note: n,
            cells: model.columns.length + extraCols,
            opts: opts.notes,
            indent: "indent",
            due
          })
        );
      }
    }

    if (isCollapsed) return;
    const children = childReorder ? rowOrder.applyOrder(g.projects, opts.childOrder && opts.childOrder[g.key], (p) => p.key) : g.projects;
    for (const p of children) {
      const isPersonChild = model.childKind === "person";
      const biz = isPersonChild && isBusiness(p.label);
      const ptr = el("tr", "g-row proj" + (highlightChild && p.key === highlightChild ? " hl" : "") + (p.target ? " epic-target" : "") + (biz ? " biz-cust" : ""));
      if (reorder) ptr.dataset.gkey = g.key; // вложенные строки едут вместе со своим эпиком
      if (childReorder && p.key) rowOrder.mark(ptr, g.key, p.key);
      const pname = el("td", "c-name");
      let plabel;
      if (onChildClick) {
        // Клик по вложенной строке раскрывает связанные группы, остальные сворачивает.
        // У человека дополнительно статус из профиля «Команды»: уволенный — серым, аутстаф — жёлтым.
        const prof = isPersonChild ? profileOf.get(normName(p.label)) : null;
        plabel = el("button", "plabel plabel-link" + (prof && prof.status ? ` p-${prof.status}` : "") + (biz ? " p-bizcust" : ""), p.label);
        plabel.title = isPersonChild
          ? t("gantt.personClick", { name: p.label }) + (prof && prof.status ? ` · ${t(`pstatus.${prof.status}`)}` : "")
          : t("gantt.epicClick", { name: p.label }) + (p.target ? ` · ${t("gantt.targetEpic")}` : "");
        plabel.onclick = () => onChildClick(p.key, p.label);
      } else {
        plabel = el("span", "plabel" + (biz ? " p-bizcust" : ""), p.label);
        plabel.title = p.label + (p.target ? ` · ${t("gantt.targetEpic")}` : "");
      }
      pname.append(el("span", "indent"));
      if (childReorder && p.key) pname.append(rowOrder.handle(g.key, p.key, p.label));
      pname.append(plabel);
      if (isPersonChild && p.key) pname.append(compareButton(p.label, profileOf.get(normName(p.label)) || null, profiles, personLoad));
      ptr.append(pname);
      for (const sec of model.columns) ptr.append(nestedCell(p.cells.get(sec.id), sec, model, `${g.label} · ${p.label}`));
      addPlanSpans(ptr, p.spans, model, `${g.label} · ${p.label}`);
      if (showBacklog) ptr.append(backlogNested(p.backlog, model, `${g.label} · ${p.label}`));
      if (due) addDueLine(ptr, due, false);
      // Критический путь: полосы критичного человека — с оранжевой обводкой, у имени — ⚡ с причиной.
      if (critical && critical.has(p.key)) {
        ptr.classList.add("crit-row");
        ptr.querySelectorAll(".bar").forEach((b) => b.classList.add("crit"));
        const mark = el("span", "crit-mark", "⚡");
        mark.title = critical.get(p.key).join("; ");
        plabel.after(mark);
      }
      tbody.append(ptr);
    }
  });
  table.append(tbody);
  wrap.append(table);
  container.append(wrap);
  restoreScroll();
  // После переноса с клавиатуры фокус возвращается на ручку того же эпика — можно жать Alt+↑ дальше.
  if (focusHandleKey) {
    const h = [...tbody.querySelectorAll(".drag-handle")].find((x) => x.dataset.key === focusHandleKey);
    focusHandleKey = null;
    if (h) h.focus();
  }
}

// ---------- ручной порядок эпиков (Р8) ----------

let dragKey = null; // эпик, который сейчас тащат
let focusHandleKey = null; // чья ручка получит фокус после перерисовки

// Перенос: key встаёт сразу после afterKey (null — в начало). Порядок не менялся — ничего не делаем,
// иначе простой щелчок по ручке включал бы ручной порядок.
function requestMove(model, onReorder, key, afterKey) {
  const keys = model.groups.map((g) => g.key);
  const i = keys.indexOf(key);
  const prev = i > 0 ? keys[i - 1] : null;
  if (i < 0 || afterKey === key || afterKey === prev) return false;
  onReorder(key, afterKey);
  return true;
}

function dragHandle(g, model, onReorder, row) {
  const h = el("button", "drag-handle", "⋮⋮");
  h.type = "button";
  h.draggable = true;
  h.dataset.key = g.key;
  h.title = t("order.handle");
  h.setAttribute("aria-label", t("order.handleAria", { name: g.label }));
  h.ondragstart = (e) => {
    dragKey = g.key;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", g.key);
    row.classList.add("dragging");
  };
  h.ondragend = () => {
    dragKey = null;
    row.classList.remove("dragging");
    clearDropLine(row.parentElement);
  };
  // Без мыши: Alt+↑ / Alt+↓ — на одну позицию среди видимых эпиков.
  h.onkeydown = (e) => {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    const keys = model.groups.map((x) => x.key);
    const i = keys.indexOf(g.key);
    const target = e.key === "ArrowUp" ? (i >= 1 ? (i >= 2 ? keys[i - 2] : null) : undefined) : i < keys.length - 1 ? keys[i + 1] : undefined;
    if (target === undefined) return; // уже первый / последний
    focusHandleKey = g.key;
    if (!requestMove(model, onReorder, g.key, target)) focusHandleKey = null;
  };
  return h;
}

function clearDropLine(tbody) {
  if (!tbody) return;
  tbody.querySelectorAll(".drop-before, .drop-after").forEach((r) => r.classList.remove("drop-before", "drop-after"));
}

// Бросить можно только между эпиками: блок эпика — его строка и вложенные строки исполнителей.
// Верхняя половина блока — перед эпиком, нижняя — после него.
function wireReorder(tbody, model, onReorder) {
  let drop = null;
  const blockOf = (key) => [...tbody.querySelectorAll("tr[data-gkey]")].filter((r) => r.dataset.gkey === key);
  tbody.addEventListener("dragover", (e) => {
    if (!dragKey) return;
    const row = e.target.closest("tr[data-gkey]");
    if (!row) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const key = row.dataset.gkey;
    const rows = blockOf(key);
    const top = rows[0].getBoundingClientRect().top;
    const bottom = rows[rows.length - 1].getBoundingClientRect().bottom;
    const before = e.clientY < (top + bottom) / 2;
    const keys = model.groups.map((g) => g.key);
    const idx = keys.indexOf(key);
    drop = { afterKey: before ? (idx > 0 ? keys[idx - 1] : null) : key };
    clearDropLine(tbody);
    (before ? rows[0] : rows[rows.length - 1]).classList.add(before ? "drop-before" : "drop-after");
  });
  tbody.addEventListener("dragleave", (e) => {
    if (!tbody.contains(e.relatedTarget)) clearDropLine(tbody);
  });
  tbody.addEventListener("drop", (e) => {
    if (!dragKey || !drop) return;
    e.preventDefault();
    const key = dragKey;
    const { afterKey } = drop;
    dragKey = null;
    drop = null;
    clearDropLine(tbody);
    requestMove(model, onReorder, key, afterKey);
  });
}

// Статус эпика — лейбл в стиле Jira: цвет берётся из таблицы статусов.
export function lozenge(status) {
  const node = el("span", `lozenge lz-s-${status.id || "other"}`, status.name);
  node.title = status.name;
  return node;
}

// ---------- комментарии эпика (в Jira) ----------

// notes — { kind, opts } объекта, если из этого окна можно сохранить комментарий как заметку.
export function commentButton(key, label, notes = null) {
  const btn = el("button", "cmt-btn", "💬");
  btn.type = "button";
  btn.title = t("cmt.button");
  btn.onclick = (e) => {
    e.stopPropagation();
    showComments(e.currentTarget, key, label, notes);
  };
  return btn;
}

function fmtDateTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(+d)) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${String(d.getFullYear()).slice(-2)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function showComments(anchor, key, label, notes = null) {
  closeTooltip();
  tip = el("div", "tooltip tip-comments");
  const head = el("div", "tip-head");
  const strong = el("strong");
  strong.append(maybeLink(t("cmt.title", { key }), browseUrl(key), "tip-link"));
  strong.append(el("div", "tip-sub-title", label));
  head.append(strong);
  const close = el("button", "tip-close", "×");
  close.title = t("tip.close");
  close.onclick = closeTooltip;
  head.append(close);
  tip.append(head);

  // Ввод нового комментария.
  const form = el("div", "cmt-form");
  const ta = el("textarea", "cmt-input");
  ta.placeholder = t("cmt.placeholder");
  ta.rows = 3;
  const save = el("button", "primary cmt-save", t("cmt.save"));
  save.type = "button";
  save.disabled = true;
  const note = el("span", "muted small cmt-note", t("cmt.mentionHint"));
  ta.oninput = () => {
    save.disabled = !ta.value.trim();
    mentionsOnInput();
  };
  form.append(ta, save, note);
  // Комментарий можно сохранить заметкой: тогда он публикуется с кодовым словом (omg comment)
  // и сразу появляется строкой заметки на диаграмме.
  const asNote = el("input");
  asNote.type = "checkbox";
  asNote.className = "cmt-asnote";
  if (notes && notes.opts && notes.opts.onNoteAdded) {
    const label2 = el("label", "cmt-asnote-row");
    label2.title = t("cmt.asNoteHint");
    label2.append(asNote, el("span", null, t("cmt.asNote")));
    form.append(label2);
  }
  tip.append(form);

  // Упоминания через @: список пользователей Jira под полем, вставка разметки [~логин].
  const menu = el("div", "mention-list");
  menu.hidden = true;
  form.append(menu);
  let mentionItems = [];
  let mentionIdx = 0;
  let mentionTimer = null;
  let mentionSeq = 0;
  const mentionQuery = () => {
    const before = ta.value.slice(0, ta.selectionStart);
    const m = before.match(/(^|\s)@([^\s@]*)$/);
    return m ? { query: m[2], start: before.length - m[2].length - 1 } : null;
  };
  const closeMentions = () => {
    menu.hidden = true;
    menu.textContent = "";
    mentionItems = [];
  };
  const renderMentions = () => {
    menu.textContent = "";
    if (!mentionItems.length) {
      menu.append(el("div", "mention-empty muted", t("cmt.mentionNone")));
      return;
    }
    mentionItems.forEach((u, i) => {
      const item = el("div", "mention-item" + (i === mentionIdx ? " active" : ""));
      item.append(el("span", "mention-name", u.displayName), el("span", "mention-login muted", `@${u.name}`));
      item.onmousedown = (e) => {
        e.preventDefault(); // не терять фокус textarea
        pickMention(u);
      };
      menu.append(item);
    });
  };
  const pickMention = (u) => {
    const q = mentionQuery();
    if (!q) return;
    const after = ta.value.slice(ta.selectionStart);
    const inserted = `[~${u.name}] `;
    ta.value = ta.value.slice(0, q.start) + inserted + after;
    const pos = q.start + inserted.length;
    ta.setSelectionRange(pos, pos);
    save.disabled = !ta.value.trim();
    closeMentions();
    ta.focus();
  };
  function mentionsOnInput() {
    const q = mentionQuery();
    clearTimeout(mentionTimer);
    if (!q) return closeMentions();
    menu.hidden = false;
    menu.textContent = "";
    menu.append(el("div", "mention-empty muted", t("cmt.mentionSearching")));
    const seq = ++mentionSeq;
    mentionTimer = setTimeout(async () => {
      try {
        const users = await commentsApi.users(q.query);
        if (seq !== mentionSeq) return; // уже набрали дальше
        mentionItems = users.slice(0, 10);
        mentionIdx = 0;
        renderMentions();
      } catch (e) {
        if (seq !== mentionSeq) return;
        menu.textContent = "";
        menu.append(el("div", "cmt-error", t("cmt.error", { msg: e && e.message ? e.message : e })));
      }
    }, 250);
  }
  ta.onkeydown = (e) => {
    if (menu.hidden) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!mentionItems.length) return;
      mentionIdx = (mentionIdx + (e.key === "ArrowDown" ? 1 : mentionItems.length - 1)) % mentionItems.length;
      renderMentions();
    } else if ((e.key === "Enter" || e.key === "Tab") && mentionItems.length) {
      e.preventDefault();
      pickMention(mentionItems[mentionIdx]);
    } else if (e.key === "Escape") {
      e.stopPropagation();
      closeMentions();
    }
  };

  // Последние комментарии — в прокручиваемой зоне.
  const listTitle = el("div", "tip-sub", t("cmt.recent", { n: RECENT_COMMENTS }));
  const list = el("div", "cmt-list");
  tip.append(listTitle, list);

  const renderList = (all) => {
    list.textContent = "";
    const recent = [...all]
      .sort((a, b) => new Date(b.created) - new Date(a.created))
      .slice(0, RECENT_COMMENTS);
    if (!recent.length) {
      list.append(el("div", "muted", t("cmt.empty")));
      return;
    }
    for (const c of recent) {
      const item = el("div", "cmt-item");
      const meta = el("div", "cmt-meta");
      meta.append(el("span", "cmt-author", c.author?.displayName || c.author?.name || t("dash")), el("span", "muted", fmtDateTime(c.created)));
      item.append(meta, el("div", "cmt-body", String(c.body || "").replace(/\[~([^\]]+)\]/g, "@$1")));
      list.append(item);
    }
  };
  const load = async () => {
    list.textContent = "";
    list.append(el("div", "muted", t("cmt.loading")));
    try {
      renderList(await commentsApi.list(key));
    } catch (e) {
      list.textContent = "";
      list.append(el("div", "cmt-error", t("cmt.error", { msg: e && e.message ? e.message : e })));
    }
    placePopover(tip, anchor); // список подгрузился — окно выросло
  };
  save.onclick = async () => {
    const text = ta.value.trim();
    if (!text) return;
    save.disabled = true;
    note.textContent = t("cmt.saving");
    // Заметкой — через общий модуль: комментарий уходит с кодовым словом, заметка встаёт на диаграмму.
    if (asNote.checked && notes && notes.opts && notes.opts.onNoteAdded) {
      try {
        const added = await publishNote(key, text);
        ta.value = "";
        asNote.checked = false;
        note.textContent = t("cmt.savedNote");
        await load();
        await notes.opts.onNoteAdded(notes.kind || "epic", key, added);
      } catch (e) {
        note.textContent = publishError(key, e);
        save.disabled = false;
      }
      return;
    }
    try {
      await commentsApi.add(key, text);
      ta.value = "";
      note.textContent = t("cmt.saved");
      await load();
    } catch (e) {
      note.textContent = t("cmt.error", { msg: e && e.message ? e.message : e });
      save.disabled = false;
    }
  };
  load();

  document.body.append(tip);
  placePopover(tip, anchor);
  ta.focus();
}

// ---------- сравнение с коллегами: кто может подменить ----------

function compareButton(name, profile, profiles, personLoad) {
  const btn = el("button", "cmp-btn", "⇄");
  btn.type = "button";
  btn.title = t("cmp.button");
  btn.onclick = (e) => {
    e.stopPropagation();
    showCompare(e.currentTarget, name, profile, profiles, personLoad);
  };
  return btn;
}

// Занятость человека по ближайшим спринтам: процент от ёмкости спринта (длительность × часы в дне).
function loadCells(displayName, personLoad) {
  const box = el("span", "load-cells");
  const row = personLoad.byName.get(normName(displayName)) || new Map();
  for (const sec of personLoad.sections) {
    const sum = row.get(sec.id) || 0;
    const cap = sec.cap ?? personLoad.capacity;
    const pct = cap > 0 ? Math.round((sum / cap) * 100) : null;
    const chip = el("span", "load-chip" + (pct != null && pct > 100 ? " over" : ""), pct != null ? `${pct}%` : fmtEstimate(sum));
    chip.title = `${sec.title} · ${
      pct != null
        ? t("cmp.loadHint", { caption: sec.caption, sum: fmtEstimate(sum), cap: fmtEstimate(cap), pct })
        : t("cmp.loadNoCap", { caption: sec.caption, sum: fmtEstimate(sum) })
    }`;
    box.append(chip);
  }
  return box;
}

// Кандидаты: та же роль, хотя бы одна общая система, не уволен, не сам; по числу общих систем.
export function standIns(profile, profiles) {
  if (!profile || !profile.role || !(profile.systems || []).length) return { candidates: [], uncovered: [] };
  const mine = new Set(profile.systems);
  const candidates = profiles
    .filter((p) => p.name !== profile.name && p.role === profile.role && p.status !== "fired")
    .map((p) => ({ profile: p, common: (p.systems || []).filter((x) => mine.has(x)) }))
    .filter((c) => c.common.length)
    .sort((a, b) => b.common.length - a.common.length || a.profile.displayName.localeCompare(b.profile.displayName));
  const covered = new Set(candidates.flatMap((c) => c.common));
  return { candidates, uncovered: profile.systems.filter((x) => !covered.has(x)) };
}

function showCompare(anchor, name, profile, profiles, personLoad = null) {
  closeTooltip();
  tip = el("div", "tooltip tip-compare");
  const head = el("div", "tip-head");
  const strong = el("strong", null, t("cmp.title", { name }));
  head.append(strong);
  const close = el("button", "tip-close", "×");
  close.title = t("tip.close");
  close.onclick = closeTooltip;
  head.append(close);
  tip.append(head);

  if (!profile || !profile.role || !(profile.systems || []).length) {
    tip.append(el("div", "muted", t("cmp.noProfile")));
  } else {
    const me = el("div", "tip-profile");
    me.append(el("span", "lozenge lz-role", t(`role.${profile.role}`)));
    for (const sName of profile.systems) me.append(el("span", "chip on static", sName));
    tip.append(me);

    const { candidates, uncovered } = standIns(profile, profiles);
    const showLoad = personLoad && personLoad.sections.length;
    tip.append(
      el(
        "div",
        "tip-sub",
        showLoad
          ? `${t("cmp.candidates")} · ${t("cmp.load")}: ${personLoad.sections.map((s) => s.caption).join(" · ")}`
          : t("cmp.candidates")
      )
    );
    if (!candidates.length) {
      tip.append(el("div", "muted", t("cmp.none")));
    } else {
      const tbl = el("table", "tip-table cmp-table");
      for (const c of candidates) {
        const tr = el("tr");
        const who = el("td", "tp-name");
        who.append(el("div", "cmp-name" + (c.profile.status ? ` p-${c.profile.status}` : ""), c.profile.displayName));
        if (c.profile.status === "outstaff") who.append(el("div", "small muted", t("pstatus.outstaff")));
        if (showLoad) {
          const loadCell = el("td", "cmp-load");
          loadCell.append(loadCells(c.profile.displayName, personLoad));
          tr.append(who, loadCell);
        }
        const sys = el("td", "cmp-systems");
        const common = new Set(c.common);
        // Сначала общие (подсвечены), потом остальные системы кандидата серым.
        for (const sName of [...c.common, ...(c.profile.systems || []).filter((x) => !common.has(x))]) {
          sys.append(el("span", "chip static" + (common.has(sName) ? " on" : ""), sName));
        }
        if (!showLoad) tr.append(who);
        tr.append(sys, el("td", "tp-num", t("cmp.common", { n: c.common.length })));
        tbl.append(tr);
      }
      tip.append(tbl);
    }

    const unc = el("div", "cmp-uncovered");
    unc.append(el("span", "tip-k", `${t("cmp.uncovered")}: `));
    if (uncovered.length) for (const sName of uncovered) unc.append(el("span", "chip static uncovered", sName));
    else unc.append(el("span", "muted", t("cmp.allCovered")));
    tip.append(unc);
  }
  tip.append(el("div", "small muted cmp-criteria", t("cmp.criteria")));

  document.body.append(tip);
  placePopover(tip, anchor);
}

// ---------- ссылки в Jira ----------

function jiraBase() {
  return (settings.get().baseUrl || "").trim().replace(/\/+$/, "");
}

export function browseUrl(key) {
  const base = jiraBase();
  return base && key ? `${base}/browse/${encodeURIComponent(key)}` : "";
}

function issuesUrl(jql) {
  const base = jiraBase();
  return base && jql ? `${base}/issues/?jql=${encodeURIComponent(jql)}` : "";
}

// JQL всех задач группы: эпика или исполнителя. На «По эпикам» исключённые типы (истории) в
// подсчёты не входят (Р9) — отсекаем их и в JQL, чтобы число в подсказке совпадало с выборкой в Jira.
function scopeJql(g, mode, model = null) {
  const f = settings.get().fields;
  if (mode !== "assignee") {
    if (!g.key) return "";
    const field = f.epicLink ? `cf[${cfId(f.epicLink)}]` : '"Epic Link"';
    const types = model && model.excludeTypeNames ? model.excludeTypeNames : [];
    const notTypes = types.length ? ` AND issuetype not in (${types.map((x) => `"${escapeJql(x)}"`).join(", ")})` : "";
    return `${field} = ${g.key}${notTypes}`;
  }
  if (!g.key) return "assignee is EMPTY";
  return `assignee = "${g.login || g.key}"`;
}

function sprintEmptyJql() {
  const f = settings.get().fields;
  return f.sprint ? `cf[${cfId(f.sprint)}] is EMPTY` : "Sprint is EMPTY";
}

// Текст превращаем в ссылку, только если адрес Jira задан; иначе оставляем как есть.
export function maybeLink(text, url, cls) {
  if (!url) return el("span", cls, text);
  const a = el("a", cls, text);
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

// ---------- подсказка по эпику / исполнителю ----------

let tip = null;

// Своё всплывающее окно (например, «Проект…» на ракурсе «Эпик — история»): одно на экране, как подсказки.
export function openPopover(box, anchor) {
  closeTooltip();
  tip = box;
  document.body.append(tip);
  placePopover(tip, anchor);
  return tip;
}

export function closeTooltip() {
  if (tip) {
    tip.remove();
    tip = null;
  }
}
document.addEventListener("keydown", (e) => e.key === "Escape" && closeTooltip());
document.addEventListener("click", (e) => {
  if (tip && !tip.contains(e.target) && !e.target.closest(".glabel") && !e.target.closest(".bar.clickable") && !e.target.closest(".sbar.clickable") && !e.target.closest(".cmp-btn") && !e.target.closest(".cmt-btn") && !e.target.closest(".pop-btn")) closeTooltip();
});

// Список задач ячейки: ключ со ссылкой в Jira, название, статус, оценка.
// Заглушки и задачи сопровождения, найденные LLM (US-8): ключ задачи → { kind, reason }. Ставит app при отрисовке с AI-анализом.
let aiStubs = new Map();
export function setAiStubs(map) {
  aiStubs = map;
}

export function showIssues(anchor, title, issues) {
  closeTooltip();
  tip = el("div", "tooltip tip-issues");
  const head = el("div", "tip-head");
  const strong = el("strong", null, title);
  strong.append(el("div", "tip-sub-title", t("tip.issuesCount", { n: issues.length })));
  head.append(strong);
  const close = el("button", "tip-close", "×");
  close.title = t("tip.close");
  close.onclick = closeTooltip;
  head.append(close);
  tip.append(head);

  const tbl = el("table", "tip-table issues-table");
  const stubSigns = flowlib.stubSigns(settings.get());
  const supportSigns = flowlib.supportSigns(settings.get());
  const sorted = [...issues].sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }));
  for (const it of sorted) {
    const tr = el("tr", it.done ? "issue-done" : "");
    const keyCell = el("td", "ti-key");
    keyCell.append(prio.icon(it.priority || null, prioOrder, t), maybeLink(it.key, browseUrl(it.key), "tip-link"));
    if (it.offSprint) {
      const mark = el("span", "ti-offsprint", "⊘");
      mark.title = t("gantt.offSprintHint");
      keyCell.append(mark);
    }
    if (it.planned) {
      const mark = el("span", "ti-planned", "◷");
      mark.title = t("gantt.plannedIssue", { date: it.planned });
      keyCell.append(mark);
      // Плановые даты — видимой строкой: «План: с — по» (без завершения — «План: с …»).
      const from = fmtDue(dayStart(it.planned));
      const to = it.plannedEnd && dayStart(it.plannedEnd) != null ? fmtDue(dayStart(it.plannedEnd)) : "";
      keyCell.append(el("div", "ti-plan-dates", to ? t("gantt.plannedDates", { from, to }) : t("gantt.plannedFrom", { from })));
    }
    // Заглушка на время отладки и бизнес-теста (US-6): AI-анализ не считает её разработкой.
    if (flowlib.isStub(it.summary, stubSigns)) {
      const mark = el("div", "ti-stub", t("ai.stub"));
      mark.title = t("ai.stubBySettings");
      keyCell.append(mark);
    } else if (aiStubs.has(it.key)) {
      const x = aiStubs.get(it.key);
      const label = x.kind === "support" ? t("ai.supportLlm") : t("ai.stubLlm");
      const mark = el("div", "ti-stub", label);
      mark.title = x.reason || label;
      keyCell.append(mark);
    } else if (flowlib.isStub(it.summary, supportSigns)) {
      const mark = el("div", "ti-stub", t("ai.support"));
      mark.title = t("ai.supportBySettings");
      keyCell.append(mark);
    }
    // Чужая задача истории (ракурс «Эпик — история»): из другого эпика или без эпика.
    if (it.foreignEpic !== undefined) {
      keyCell.append(el("div", "ti-foreign", it.foreignEpic ? t("story.fromEpic", { key: it.foreignEpic }) : t("story.noEpic")));
    }
    const sumCell = el("td", "ti-summary");
    const summaryLink = maybeLink(it.summary || t("dash"), browseUrl(it.key), "ti-summary-link");
    summaryLink.title = it.summary;
    sumCell.append(summaryLink);
    if (it.statusName) sumCell.append(el("div", "ti-status", it.statusName + (it.assigneeName ? ` · ${it.assigneeName}` : "")));
    tr.append(keyCell, sumCell, el("td", "tp-num", fmtEstimate(it.estimate)));
    tbl.append(tr);
  }
  tip.append(tbl);

  document.body.append(tip);
  placePopover(tip, anchor);
}

export function showTooltip(anchor, g, mode, model, profile = null) {
  const epicLike = mode !== "assignee";
  closeTooltip();
  tip = el("div", "tooltip");
  const scope = scopeJql(g, mode, model);
  const headUrl = epicLike ? browseUrl(g.key) : issuesUrl(scope);

  const head = el("div", "tip-head");
  const title = el("strong");
  title.append(maybeLink(g.label, headUrl, "tip-link"));
  head.append(title);
  if (g.team) {
    const teamLine = el("div", "tip-team");
    teamLine.append(dot(g.team), el("span", null, `${t("gantt.team")}: ${g.team.name}`));
    title.append(teamLine);
  }
  // Свойства из профиля «Команды»: роль, статус и информационные системы.
  if (mode === "assignee") {
    const meta = el("div", "tip-profile");
    if (profile && profile.role) meta.append(el("span", "lozenge lz-role", t(`role.${profile.role}`)));
    if (profile && profile.status) meta.append(el("span", `tip-pstatus p-${profile.status}`, t(`pstatus.${profile.status}`)));
    const sys = el("div", "tip-systems");
    sys.append(el("span", "tip-k", `${t("tip.systems")}: `));
    const list = profile && profile.systems && profile.systems.length ? profile.systems : null;
    if (list) for (const name of list) sys.append(el("span", "chip on static", name));
    else sys.append(el("span", "muted", t("tip.noSystems")));
    meta.append(sys);
    title.append(meta);
  }
  const close = el("button", "tip-close", "×");
  close.title = t("tip.close");
  close.onclick = closeTooltip;
  head.append(close);
  tip.append(head);

  const rows = el("div", "tip-rows");
  // Каждое число — ссылка на соответствующую выборку задач в Jira.
  const line = (k, v, jql) => {
    const r = el("div", "tip-row");
    const value = maybeLink(v, jql ? issuesUrl(jql) : "", "tip-v tip-link");
    if (!jql) value.className = "tip-v";
    r.append(el("span", "tip-k", k), value);
    return r;
  };
  const within = (extra) => (scope && extra ? `${scope} AND ${extra}` : "");
  // Перечисляем реальные статусы задач, а не категорию: «On Prod» у нас готов, а в Jira он жёлтый.
  const inStatuses = (set) =>
    set.size ? `status in (${[...set].map((x) => `"${escapeJql(x)}"`).join(", ")})` : "";
  const doneJql = within(inStatuses(g.doneStatuses));
  const openJql = within(inStatuses(g.openStatuses));

  rows.append(line(t("tip.total"), String(g.count), scope));
  rows.append(line(t("tip.done"), String(g.done), doneJql));
  rows.append(line(t("tip.other"), String(g.other), openJql));
  rows.append(
    line(
      t("tip.noSprint"),
      String(g.noSprint),
      g.openStatuses.size ? within(`${sprintEmptyJql()} AND ${inStatuses(g.openStatuses)}`) : ""
    )
  );
  rows.append(line(t("tip.sum"), fmtEstimate(g.sum)));
  if (mode === "assignee" && g.otherCount) {
    const f = settings.get().fields;
    const cf = f.epicLink ? `cf[${cfId(f.epicLink)}]` : '"Epic Link"';
    const keys = model && model.targetKeys ? model.targetKeys : [];
    const notTarget = keys.length ? ` AND (${cf} not in (${keys.join(",")}) OR ${cf} is EMPTY)` : "";
    const othersJql = scope ? `${scope} AND (sprint in openSprints() OR sprint in futureSprints())${notTarget}` : "";
    rows.append(line(t("tip.others"), `${g.otherCount} · ${fmtEstimate(g.otherSum)}`, othersJql));
  }
  tip.append(rows);

  // Вложенные строки — проекты (по людям) или исполнители (по эпикам); ссылки по соответствующему полю.
  const byPerson = model && model.childKind === "person";
  tip.append(el("div", "tip-sub", byPerson ? t("tip.byAssignee") : t("tip.byProject")));
  const tbl = el("table", "tip-table");
  for (const p of g.projects) {
    const tr = el("tr");
    const nameCell = el("td", "tp-name");
    const childJql = byPerson ? (p.key ? `assignee = "${escapeJql(p.key)}"` : "assignee is EMPTY") : `project = "${p.key}"`;
    nameCell.append(maybeLink(p.label, scope ? issuesUrl(`${scope} AND ${childJql}`) : "", "tip-link"));
    tr.append(nameCell, el("td", "tp-num", String(p.count)), el("td", "tp-num", fmtEstimate(p.sum)));
    tbl.append(tr);
  }
  tip.append(tbl);

  if (mode === "assignee" && g.otherEpics && g.otherEpics.length) {
    tip.append(el("div", "tip-sub", t("tip.otherEpics")));
    const otbl = el("table", "tip-table");
    for (const oe of g.otherEpics) {
      const tr = el("tr");
      const nameCell = el("td", "tp-name");
      const label = oe.key ? `${oe.key} · ${oe.summary}`.trim() : t("dash");
      nameCell.append(maybeLink(label, oe.key ? browseUrl(oe.key) : "", "tip-link"));
      tr.append(nameCell, el("td", "tp-num", String(oe.count)), el("td", "tp-num", fmtEstimate(oe.sum)));
      otbl.append(tr);
    }
    tip.append(otbl);
  }

  document.body.append(tip);
  placePopover(tip, anchor);
}

export function resetCollapse() {
  for (const set of Object.values(collapsed)) set.clear();
  collapseSeeded.clear();
}
