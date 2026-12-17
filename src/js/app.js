// Сборка приложения: вкладки, поиск эпиков, синхронизация, отрисовка диаграмм, настройки.
import { t, setLang, applyI18n, getLang } from "./i18n.js";
import * as aiAnalysis from "./aiAnalysis.js";
import * as aiView from "./aiView.js";
import * as workcal from "./workcal.js";
import * as settings from "./settings.js";
import * as db from "./db.js";
import * as jira from "./jira.js";
import * as sync from "./sync.js";
import * as agg from "./agg.js";
import * as gantt from "./gantt.js";
import * as team from "./team.js";
import { classify, isDoneStatus } from "./status.js";
import * as configio from "./configio.js";
import * as flowlib from "./flow.js";
import * as analytics from "./analytics.js";
import { runForecast } from "./forecastClient.js";
import * as summaryView from "./summaryView.js";
import * as autoSync from "./autoSync.js";
import * as stories from "./stories.js";
import * as storiesView from "./storiesView.js";
import * as omg from "./omg.js";
import * as xls from "./projectExport.js";
import * as llm from "../llm/client.js";
import * as customersView from "./customersView.js";
import * as gitlab from "./gitlab.js";
import { toHtml as markdownToHtml } from "./markdown.js";

const $ = (sel) => document.querySelector(sel);
const state = {
  results: [],
  selected: new Set(),
  boards: [],
  filter: { label: "", assignee: "" },
  personFilter: null, // «По эпикам»: { key, name } человека, чьи эпики раскрыты
  epicFilter: null, // «По людям»: { key, name } эпика, чьи люди раскрыты
  issuesByEpic: new Map(), // ключ эпика → ключи его задач (для расчёта долей команд)
  activeTab: "search",
  summarySession: null, // база сравнения «Сводки» на время, пока вкладка открыта
  summaryMode: "seen", // "seen" — с последнего просмотра, "week" — за 7 дней
  shareCache: new Map() // ключ эпика → посчитанные доли участия команд
};

// ---------- статус-строка ----------

let statusTimer = null;
function status(msg, kind = "info") {
  const box = $("#status");
  box.textContent = msg;
  box.className = `status ${kind}`;
  clearTimeout(statusTimer);
  if (kind !== "error") statusTimer = setTimeout(() => box.classList.add("hidden"), 4000);
}
function hideStatus() {
  $("#status").classList.add("hidden");
}
function fail(e) {
  console.error(e);
  status(e && e.message ? e.message : String(e), "error");
}

// ---------- вкладки ----------

function showTab(name, opts = {}) {
  applyTopHeight(); // содержимое верхней панели меняется — её высота тоже
  const from = state.activeTab;
  state.activeTab = name;
  // Активная вкладка — атрибутом на body: на Control Chart верхняя панель прячет счётчики и
  // кнопку синхронизации Ганта (у него своя выгрузка).
  document.body.dataset.tab = name;
  if (name === "summary" && from !== "summary") state.summarySession = null; // новая сессия просмотра
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  document.querySelectorAll(".page").forEach((p) => p.classList.add("hidden"));
  $(`#page-${name}`).classList.remove("hidden");
  if (name === "people") drawGantt("assignee", $("#page-people"));
  if (name === "epicPeople") drawGantt("epicPeople", $("#page-epicPeople"));
  if (name === "epicStories") drawStories();
  if (name === "team") team.render($("#page-team"), { notify: (m) => status(m) }).catch(fail);
  if (name === "summary") drawSummary().catch(fail);
  if (name === "cc") showControlChart(opts).catch(fail);
  if (name === "customers") customersView.render($("#page-customers"), { notify: (m) => status(m, "error") }).catch(fail);
}

// Control Chart (src/cc) — отдельный модуль со своими сторами в общей базе. Грузится при первом
// открытии вкладки: ошибка в нём не должна мешать запуску Ганта.
let ccModule = null;
async function showControlChart(opts = {}) {
  ccModule = ccModule || (await import("../cc/view.js"));
  await ccModule.show($("#page-cc"), { openSettings: () => showTab("settings"), tour: !!opts.tour });
}

// «Сводка»: база фиксируется при открытии вкладки; пока вкладка на экране, отметка просмотра
// сдвигается после каждой синхронизации, а база остаётся прежней.
async function drawSummary() {
  if (!state.summarySession) state.summarySession = await summaryView.openSession();
  else await summaryView.markSeen();
  await summaryView.render($("#page-summary"), {
    mode: state.summaryMode,
    session: state.summarySession,
    onOpenEpic: (key, anchor) => openEpicCard(key, anchor).catch(fail),
    onMode: (m) => {
      state.summaryMode = m;
      drawSummary().catch(fail);
    },
    onRefresh: () => drawSummary().catch(fail)
  });
  setSummaryBadge(0);
}

// Счётчик новых сигналов на вкладке «Сводка» (Б7).
function setSummaryBadge(n) {
  const tab = document.querySelector('.tab[data-tab="summary"]');
  if (!tab) return;
  tab.querySelector(".tab-badge")?.remove();
  if (n > 0) {
    const b = document.createElement("span");
    b.className = "tab-badge";
    b.textContent = String(n);
    b.title = t("sum.badgeHint", { n });
    tab.append(b);
  }
}

async function refreshSummaryBadge() {
  if (state.activeTab === "summary") return; // сводка на экране — всё уже показано
  setSummaryBadge(await summaryView.badgeCount());
}

// Карточка эпика (как по «+» в списке) — из «Сводки».
async function openEpicCard(key, anchor) {
  const epic = (await db.all(db.STORES.epics)).find((e) => e.key === key);
  if (!epic) return;
  const c = analytics
    .epicCounters([epic], await db.all(db.STORES.issues), { excludeTypes: flowlib.excludedTypes(settings.get()) })
    .get(key);
  showEpicInfo(anchor, epic, c.spent, c.pct);
}

// Ручной порядок строк внутри эпика: исполнители на «По эпикам», истории на «Эпик — история».
const PERSON_ORDER_KEY = "personOrder";
const STORY_ORDER_KEY = "storyOrder";

// ---------- AI-анализ срока эпика (US-5) ----------

async function aiOpts() {
  const results = await aiAnalysis.getAll();
  gantt.setAiStubs(aiAnalysis.llmStubs(results));
  return { results, lastSync: settings.get().lastSync, onAnalyze: runAi };
}

async function runAi(key, btn) {
  btn.classList.add("busy");
  status(t("ai.running", { key }));
  try {
    // С ключом LLM — полный анализ с поправками; без ключа — расчёт без LLM («блокировки не оценивались»).
    const rec = await aiAnalysis.analyze(key, { withLlm: llm.hasKey() });
    status(t("ai.doneMsg", { key, p95: aiView.fmtDay(rec.res.done.p95) }));
    redrawActive();
  } catch (e) {
    btn.classList.remove("busy");
    btn.title = e && e.message ? e.message : String(e);
    fail(e);
  }
}

// Перерисовать активную вкладку с диаграммой (после синка, смены языка, фильтров).
function redrawActive() {
  const active = document.querySelector(".tab.active")?.dataset.tab;
  if (active === "search") renderStored().then(renderResults).catch(fail);
  if (active === "people") drawGantt("assignee", $("#page-people"));
  if (active === "epicPeople") drawGantt("epicPeople", $("#page-epicPeople"));
  if (active === "epicStories") drawStories();
  if (active === "team") team.render($("#page-team"), { notify: (m) => status(m) }).catch(fail);
  if (active === "summary") drawSummary().catch(fail);
}

// ---------- поиск эпиков ----------

// Дата Jira («2026-09-03» или ISO с временем) → «03.09.26»; пусто → прочерк.
function fmtDay(v) {
  if (!v) return t("dash");
  const d = new Date(v.length === 10 ? `${v}T00:00:00` : v);
  if (Number.isNaN(+d)) return t("dash");
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${String(d.getFullYear()).slice(-2)}`;
}

const DATE_COLS = [
  ["search.created", "search.createdFull", (e) => e.created],
  ["search.plannedStart", "search.plannedStartFull", (e) => e.plannedStart],
  ["search.plannedEnd", "search.plannedEndFull", (e) => e.plannedEnd],
  ["search.due", "search.dueFull", (e) => e.dueDate]
];

const DAY_MS = 86400000;
const DUE_SOON_DAYS = 14;

// Полночь локального дня для даты Jira («2026-09-03» или ISO с временем).
function dayStart(v) {
  const d = new Date(v.length === 10 ? `${v}T00:00:00` : v);
  if (Number.isNaN(+d)) return null;
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// Сколько дней до срока: 0 — сегодня, отрицательное — просрочен; null — срока нет.
export function daysUntil(dateStr, now = Date.now()) {
  if (!dateStr) return null;
  const due = dayStart(dateStr);
  if (due == null) return null;
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  return Math.round((due - today.getTime()) / DAY_MS);
}

// Срок «горит»: наступает в ближайшие 14 дней или уже прошёл, а эпик ещё не готов.
export function isDueSoon(epic, now = Date.now()) {
  if (isDoneStatus(epic.statusName, epic.statusCategory)) return false;
  const n = daysUntil(epic.dueDate, now);
  return n != null && n <= DUE_SOON_DAYS;
}

function dueHint(n) {
  if (n === 0) return t("search.dueToday");
  return n > 0 ? t("search.dueSoon", { n }) : t("search.overdue", { n: -n });
}

// В строке — только плановое завершение и срок; создан и плановое начало — в карточке по «+».
const ROW_DATE_COLS = DATE_COLS.filter(([key]) => key === "search.plannedEnd" || key === "search.due");

function epicDates(epic) {
  const box = document.createElement("span");
  box.className = "idates";
  for (const [key, full, get] of ROW_DATE_COLS) {
    const value = get(epic);
    const item = document.createElement("span");
    item.className = "idate" + (value ? "" : " idate-empty"); // не «empty»: это глобальная плашка «Нет данных»
    item.title = `${t(full)}: ${fmtDay(value)}`;
    item.textContent = fmtDay(value);
    if (key === "search.due" && isDueSoon(epic)) {
      item.classList.add("idate-due");
      item.title += ` · ${dueHint(daysUntil(epic.dueDate))}`;
    }
    box.append(item);
  }
  return box;
}

// Исполнитель или постановщик эпика — отдельная ячейка строки. Исполнитель кликабелен: фильтр по имени.
function epicPerson(label, value, clickable) {
  const cell = document.createElement("span");
  cell.className = "iperson" + (value ? "" : " iperson-empty");
  cell.title = `${t(label)}: ${value || t("dash")}`;
  cell.textContent = value || t("dash");
  if (clickable && value) {
    cell.classList.add("iperson-link");
    if (state.filter.assignee === value) cell.classList.add("on");
    cell.title = t("search.filterByAssignee", { v: value });
    cell.onclick = (e) => {
      e.preventDefault(); // строка — <label>, иначе клик переключит галку
      setFilter({ assignee: state.filter.assignee === value ? "" : value });
    };
  }
  return cell;
}

const LABELS_INLINE = 3;

function labelChip(label) {
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = "lchip" + (state.filter.label === label ? " on" : "");
  chip.textContent = label;
  chip.title = t("search.filterByLabel", { v: label });
  chip.onclick = (e) => {
    e.preventDefault();
    closeLabelPopover();
    setFilter({ label: state.filter.label === label ? "" : label });
  };
  return chip;
}

// Метки эпика в одну строку: первые три чипом, остальные — за чипом «ещё N» (всплывашка с ними).
function epicLabels(epic) {
  const box = document.createElement("span");
  box.className = "ilabels";
  const labels = [...(epic.labels || [])];
  // Активная метка всегда видна, даже если по алфавиту она дальше третьей.
  if (state.filter.label && labels.includes(state.filter.label)) {
    labels.splice(labels.indexOf(state.filter.label), 1);
    labels.unshift(state.filter.label);
  }
  if (!labels.length) {
    const dash = document.createElement("span");
    dash.className = "iperson-empty";
    dash.textContent = t("dash");
    box.append(dash);
    return box;
  }
  labels.slice(0, LABELS_INLINE).forEach((l) => box.append(labelChip(l)));
  const rest = labels.slice(LABELS_INLINE);
  if (rest.length) {
    const more = document.createElement("button");
    more.type = "button";
    more.className = "lchip lmore";
    more.textContent = `+${rest.length}`;
    more.title = rest.join(", ");
    more.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openLabelPopover(more, rest);
    };
    box.append(more);
  }
  return box;
}

let labelPopover = null;
function closeLabelPopover() {
  if (labelPopover) {
    labelPopover.remove();
    labelPopover = null;
  }
}
document.addEventListener("click", (e) => {
  if (labelPopover && !labelPopover.contains(e.target)) closeLabelPopover();
});
document.addEventListener("keydown", (e) => e.key === "Escape" && closeLabelPopover());

function openLabelPopover(anchor, labels) {
  closeLabelPopover();
  labelPopover = document.createElement("div");
  labelPopover.className = "lpop";
  labels.forEach((l) => labelPopover.append(labelChip(l)));
  document.body.append(labelPopover);
  const r = anchor.getBoundingClientRect();
  labelPopover.style.top = `${Math.min(window.innerHeight - labelPopover.offsetHeight - 8, r.bottom + 4)}px`;
  labelPopover.style.left = `${Math.max(8, Math.min(window.innerWidth - labelPopover.offsetWidth - 8, r.left))}px`;
}

// Флаги «скрыт» у всех сохранённых эпиков — по текущим галочкам.
async function persistHidden() {
  const stored = await sync.selectedEpics();
  const map = {};
  for (const e of stored) map[e.key] = !state.selected.has(e.key);
  await sync.setHidden(map);
}

// ---------- фильтры списка эпиков ----------

function setFilter(patch) {
  state.filter = { ...state.filter, ...patch };
  renderResults();
  renderStored();
}

function hasFilter() {
  return !!(state.filter.label || state.filter.assignee);
}

function applyFilter(list) {
  const { label, assignee } = state.filter;
  return list.filter((e) => (!label || (e.labels || []).includes(label)) && (!assignee || e.assigneeName === assignee));
}

// Активные фильтры и кнопка «Снять фильтры» — в шапке списка, в ячейке «Название».
function filterControls() {
  const box = document.createElement("span");
  box.className = "ifilters";
  box.append(Object.assign(document.createElement("span"), { className: "ifilters-title", textContent: t("search.filters") }));
  const active = [
    ["search.filterLabel", state.filter.label, () => setFilter({ label: "" })],
    ["search.filterAssignee", state.filter.assignee, () => setFilter({ assignee: "" })]
  ].filter(([, v]) => v);
  for (const [kind, value, remove] of active) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "lchip on";
    chip.textContent = `${t(kind)}: ${value} ×`;
    chip.onclick = (e) => {
      e.preventDefault();
      remove();
    };
    box.append(chip);
  }
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "link clear-filters";
  clear.textContent = t("search.clearFilters");
  clear.disabled = !hasFilter();
  clear.onclick = (e) => {
    e.preventDefault();
    setFilter({ label: "", assignee: "" });
  };
  box.append(clear);
  return box;
}

// Шапка списка эпиков: та же сетка, что у строк; липнет под верхней панелью при прокрутке.
function listHead() {
  const head = document.createElement("div");
  head.className = "item list-head";
  const cell = (cls, text) => {
    const c = document.createElement("span");
    c.className = cls;
    c.textContent = text;
    return c;
  };
  const dates = document.createElement("span");
  dates.className = "idates";
  for (const [label, full] of ROW_DATE_COLS) {
    const c = cell("idate", t(label));
    c.title = t(full);
    dates.append(c);
  }
  head.append(
    cell("inum", "#"), cell("", ""), cell("iplus", ""), cell("ikey", t("search.col.key")), cell("isum", t("search.col.name")), dates,
    cell("ilabels", t("search.col.labels")),
    cell("iperson", t("search.assignee")),
    cell("iest", t("search.col.express")), cell("iest", t("search.col.estimate")), cell("ispent", t("search.col.spent")),
    cell("ipct", t("search.col.pct")), cell("istatus", t("search.col.status"))
  );
  // Активные фильтры и «Снять фильтры» — второй строкой шапки во всю ширину, чтобы не зависеть от ширины колонок.
  if (hasFilter()) head.append(filterControls());
  return head;
}

// Списанное время в днях (через настройку «часов в дне»); 0 → прочерк.
function fmtSpentDays(seconds) {
  if (!seconds) return t("dash");
  const hpd = Number(settings.get().hoursPerDay) || 8;
  return `${Math.round((seconds / 3600 / hpd) * 10) / 10}${t("unit.d")}`;
}

// Ячейка «Списано»: сам эпик + его задачи (spent = { epic, issues } в секундах); у ненайденных — прочерк.
function epicSpent(spent) {
  const cell = document.createElement("span");
  cell.className = "ispent" + (spent && spent.epic + spent.issues ? "" : " iperson-empty");
  cell.textContent = spent ? fmtSpentDays(spent.epic + spent.issues) : t("dash");
  if (spent) cell.title = t("search.spentFull", { epic: fmtSpentDays(spent.epic), issues: fmtSpentDays(spent.issues), n: spent.withLogs, total: spent.total });
  return cell;
}

// Доля выполнения эпика по оценкам: сделано (Готово / On Prod / Cancel) относительно всех задач.
// Без оценок — по количеству. pct = { done, total, doneCount, count }.
function pctShare(pct) {
  return pct.total > 0 ? pct.done / pct.total : pct.doneCount / pct.count;
}
function pctTitle(pct) {
  return pct.total > 0
    ? t("search.pctFull", { done: fmtSpentDays(pct.done), total: fmtSpentDays(pct.total), n: pct.doneCount, m: pct.count })
    : `${t("search.pctNone")} · ${pct.doneCount}/${pct.count}`;
}
function epicPct(pct) {
  const cell = document.createElement("span");
  cell.className = "ipct" + (pct && pct.count ? "" : " iperson-empty");
  if (!pct || !pct.count) {
    cell.textContent = t("dash");
    return cell;
  }
  const value = Math.round(pctShare(pct) * 100);
  const bar = document.createElement("span");
  bar.className = "ipct-bar";
  bar.style.setProperty("--pct", `${value}%`);
  const num = document.createElement("span");
  num.className = "ipct-num";
  num.textContent = `${value}%`;
  cell.append(bar, num);
  cell.title = pctTitle(pct);
  return cell;
}

// Карточка «вся информация по эпику» — по «+» в строке.
let epicInfoBox = null;
function closeEpicInfo() {
  if (epicInfoBox) {
    epicInfoBox.remove();
    epicInfoBox = null;
  }
}
document.addEventListener("click", (e) => {
  if (epicInfoBox && !epicInfoBox.contains(e.target) && !e.target.closest(".iplus-btn")) closeEpicInfo();
});
document.addEventListener("keydown", (e) => e.key === "Escape" && closeEpicInfo());

function showEpicInfo(anchor, epic, spent, pct) {
  closeEpicInfo();
  const box = document.createElement("div");
  box.className = "tooltip epic-info";
  const head = document.createElement("div");
  head.className = "tip-head";
  const strong = document.createElement("strong");
  const base = (settings.get().baseUrl || "").replace(/\/+$/, "");
  if (base) {
    const a = document.createElement("a");
    a.href = `${base}/browse/${encodeURIComponent(epic.key)}`;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.className = "tip-link";
    a.textContent = t("search.infoTitle", { key: epic.key });
    strong.append(a);
  } else strong.textContent = t("search.infoTitle", { key: epic.key });
  const sub = document.createElement("div");
  sub.className = "tip-sub-title";
  sub.textContent = epic.summary || "";
  strong.append(sub);
  const close = document.createElement("button");
  close.className = "tip-close";
  close.textContent = "×";
  close.onclick = closeEpicInfo;
  head.append(strong, close);
  box.append(head);

  const rows = document.createElement("div");
  rows.className = "tip-rows";
  const line = (k, node) => {
    const r = document.createElement("div");
    r.className = "tip-row";
    const kk = document.createElement("span");
    kk.className = "tip-k";
    kk.textContent = k;
    const v = typeof node === "string" ? Object.assign(document.createElement("span"), { className: "tip-v", textContent: node }) : node;
    r.append(kk, v);
    rows.append(r);
  };
  const statusNode = document.createElement("span");
  statusNode.className = "tip-v";
  if (epic.statusName) {
    const lz = document.createElement("span");
    lz.className = `lozenge lz-s-${classify(epic.statusName, epic.statusCategory).id}`;
    lz.textContent = epic.statusName;
    statusNode.append(lz);
  } else statusNode.textContent = t("dash");
  line(t("search.col.status"), statusNode);
  for (const [, full, get] of DATE_COLS) {
    let text = fmtDay(get(epic));
    if (full === "search.dueFull" && isDueSoon(epic)) text += ` · ${dueHint(daysUntil(epic.dueDate))}`;
    line(t(full), text);
  }
  line(t("search.assignee"), epic.assigneeName || t("dash"));
  line(t("search.reporter"), epic.reporterName || t("dash"));
  line(t("search.col.labels"), (epic.labels || []).join(", ") || t("dash"));
  line(t("search.col.express"), agg.estimateOf(epic) ? agg.fmtEstimate(agg.estimateOf(epic)) : t("dash"));
  if (spent) {
    line(t("search.col.spent"), `${fmtSpentDays(spent.epic + spent.issues)} · ${t("search.spentFull", { epic: fmtSpentDays(spent.epic), issues: fmtSpentDays(spent.issues), n: spent.withLogs, total: spent.total })}`);
  }
  if (pct && pct.count) line(t("search.col.pct"), `${Math.round(pctShare(pct) * 100)}% · ${pctTitle(pct)}`);
  box.append(rows);

  // Задачи эпика по проектам Jira — таблицей, самые крупные сверху.
  if (pct && pct.projects && pct.projects.size) {
    const sub = document.createElement("div");
    sub.className = "tip-sub";
    sub.textContent = `${t("search.byProject")} · ${t("search.total", { n: pct.count })}`;
    box.append(sub);
    const tbl = document.createElement("table");
    tbl.className = "tip-table";
    for (const pr of [...pct.projects.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))) {
      const tr = document.createElement("tr");
      const name = document.createElement("td");
      name.className = "tp-name";
      name.textContent = pr.name === pr.key ? pr.name : `${pr.name} (${pr.key})`;
      const n = document.createElement("td");
      n.className = "tp-num";
      n.textContent = String(pr.count);
      tr.append(name, n);
      tbl.append(tr);
    }
    box.append(tbl);
  }

  const flowBox = document.createElement("div");
  flowBox.className = "share-block";
  box.append(flowBox);

  // AI-анализ срока (US-5, US-8): результат, объяснение, поправки LLM, «Пересчитать», «Новый анализ».
  const aiBox = document.createElement("div");
  box.append(aiBox);
  const aiRun = async (btn, job) => {
    if (btn) btn.disabled = true;
    try {
      renderAi(await job());
      redrawActive();
    } catch (e) {
      if (btn) btn.disabled = false;
      fail(e);
    }
  };
  const renderAi = (rec) => {
    aiBox.textContent = "";
    aiBox.append(
      aiView.cardBlock(rec, {
        lastSync: settings.get().lastSync,
        hasKey: llm.hasKey(),
        onRecalc: (btn) => aiRun(btn, () => aiAnalysis.analyze(epic.key)),
        onNew: (btn) => {
          status(t("ai.running", { key: epic.key }));
          return aiRun(btn, () => aiAnalysis.analyze(epic.key, { withLlm: true }));
        },
        onToggle: (id, off) => aiRun(null, () => aiAnalysis.setDisabled(epic.key, id, off))
      })
    );
  };
  db.getOne(db.STORES.aiForecasts, epic.key).then(renderAi).catch(() => {});
  const shares = document.createElement("div");
  shares.className = "share-block";
  box.append(shares);

  document.body.append(box);
  epicInfoBox = box;
  gantt.placePopover(box, anchor);
  // Блоки наполняются асинхронно: когда карточка вырастет, положение уточняем.
  const reposition = () => gantt.placePopover(box, anchor);
  renderEpicFlow(flowBox, epic, reposition).catch(() => {});
  renderTeamShares(shares, epic, reposition);
}

// Экспресс-оценка: оценка, внесённая в сам эпик (в сумму по задачам не входит).
function epicExpress(epic) {
  const cell = document.createElement("span");
  const value = agg.estimateOf(epic);
  cell.className = "iest" + (value ? "" : " iperson-empty");
  cell.textContent = value ? agg.fmtEstimate(value) : t("dash");
  cell.title = t("search.expressFull", { sum: value ? agg.fmtEstimate(value) : t("dash") });
  return cell;
}

// Сумма оценок всех задач эпика (отменённые дают 0 — см. estimateOf). Оценка самого эпика не входит.
function epicEstimate(pct) {
  const cell = document.createElement("span");
  cell.className = "iest" + (pct && pct.count ? "" : " iperson-empty");
  if (!pct || !pct.count) {
    cell.textContent = t("dash");
    return cell;
  }
  cell.textContent = agg.fmtEstimate(pct.total);
  cell.title = t("search.estimateFull", { sum: agg.fmtEstimate(pct.total), n: pct.count });
  return cell;
}

const DAY_MS_SHARE = 86400000;

// Доля участия команд в эпике.
// Ёмкость команды = участники × длительность спринта (раб. дней) × часов в дне × число спринтов
// с даты создания эпика. Списания берутся из ворклогов эпика и его задач с той же даты и
// раскладываются по командам Tempo (автор ищется по ключу, логину и имени).
async function computeTeamShares(epic) {
  const cached = state.shareCache.get(epic.key);
  if (cached) return cached;
  const [tempo, sprints] = await Promise.all([db.all(db.STORES.tempo), db.all(db.STORES.sprints)]);
  const index = agg.buildTempoIndex(tempo);
  const keys = [epic.key, ...(state.issuesByEpic.get(epic.key) || [])];
  const since = epic.created ? new Date(epic.created) : null;

  const spentByTeam = new Map();
  let earliest = null;
  for (let i = 0; i < keys.length; i += 5) {
    const pages = await Promise.all(keys.slice(i, i + 5).map((k) => jira.worklogs(k).catch(() => [])));
    for (const rows of pages) {
      for (const w of rows) {
        const started = w.started ? new Date(w.started) : null;
        if (since && started && started < since) continue;
        if (started && (!earliest || started < earliest)) earliest = started;
        const author = w.author || w.updateAuthor || {};
        const team = index.of({ key: author.key || "", login: author.name || "", name: author.displayName || "" });
        const id = team ? team.id : "";
        if (!spentByTeam.has(id)) spentByTeam.set(id, { team, sum: 0 });
        spentByTeam.get(id).sum += Number(w.timeSpentSeconds) || 0;
      }
    }
  }

  const from = since || earliest || new Date();
  const stepDays = agg.sprintStepDays(sprints); // календарная длина спринта из данных
  const sprintsInPeriod = Math.max(1, Math.round(((Date.now() - from.getTime()) / (stepDays * DAY_MS_SHARE)) * 10) / 10);
  const hpd = Number(settings.get().hoursPerDay) || 8;
  const sprintDays = Number(settings.get().sprintDays) || 10;
  const rows = [...spentByTeam.values()]
    .map(({ team, sum }) => {
      const capacity = team ? team.members * sprintDays * hpd * 3600 * sprintsInPeriod : 0;
      return {
        name: team ? team.name : t("share.noTeam"),
        color: team ? team.color : -1,
        members: team ? team.members : 0,
        spent: sum,
        capacity,
        pct: capacity > 0 ? Math.round((sum / capacity) * 100) : null
      };
    })
    .sort((a, b) => b.spent - a.spent);
  const result = { rows, sprintsInPeriod, sprintDays, hpd, from };
  state.shareCache.set(epic.key, result);
  return result;
}

// Поток команд и доля эпика: считается из локальной истории завершений, без запросов.
// Переключатель команд (можно выбрать несколько) пересчитывает таблицу, гистограмму и прогноз.
async function renderEpicFlow(box, epic, onDone = () => {}) {
  box.textContent = "";
  const div = (className, textContent = "") => Object.assign(document.createElement("div"), { className, textContent });
  box.append(div("tip-sub", t("flow.title")));
  const [rows, tempo, issues, profiles] = await Promise.all([
    db.all(db.STORES.flow),
    db.all(db.STORES.tempo),
    db.all(db.STORES.issues),
    db.all(db.STORES.people)
  ]);
  if (!rows.length) {
    box.append(div("muted", t("flow.none")));
    onDone();
    return;
  }
  // Прогноз считает задачи без исключённых типов (User Story и т.п.) — и в истории, и в остатке.
  const flow = analytics.epicFlowState({
    epic,
    rows,
    tempo,
    profiles,
    issues,
    excludeTypes: flowlib.excludedTypes(settings.get()),
    weeks: Number(settings.get().flowWeeks) || 52
  });
  const { model, teams, shares } = flow;

  const windowNote = div(
    model.weeksCount < 5 ? "cmt-error small" : "muted small",
    t("flow.window", { from: fmtDay(new Date(model.from).toISOString()), to: fmtDay(new Date(model.to).toISOString()), n: model.weeksCount }) +
      (model.weeksCount < 12 ? ` · ${t("flow.short", { n: model.weeksCount })}` : "")
  );
  const fcBox = div("share-block forecast-block");

  if (!teams.length) {
    box.append(div("muted", t("share.none")), windowNote, fcBox);
    drawForecast(fcBox, epic, flow, [], onDone).catch(() => {});
    onDone();
    return;
  }

  // Выбранные команды; пустой набор — все.
  const selected = new Set();
  const picked = () => (selected.size ? teams.filter((x) => selected.has(x.team.id)) : teams);

  const chips = div("chips flow-teams");
  const options = [{ id: "", name: t("flow.all") }, ...teams.map((x) => ({ id: x.team.id, name: x.team.name || t("share.noTeam") }))];
  for (const o of options) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    chip.dataset.id = o.id;
    chip.textContent = o.name;
    chip.onclick = (e) => {
      e.stopPropagation();
      // «Все команды» сбрасывает выбор; клик по команде добавляет её или снимает повторным кликом.
      if (!o.id) selected.clear();
      else if (selected.has(o.id)) selected.delete(o.id);
      else selected.add(o.id);
      redraw();
    };
    chips.append(chip);
  }

  const tbl = document.createElement("table");
  tbl.className = "tip-table share-table";
  const rowOf = new Map();
  for (const x of teams) {
    const s = shares.get(x.team.id);
    const act = s.active || s;
    const pct = Math.round(act.share * 100);
    const tr = document.createElement("tr");
    const name = document.createElement("td");
    name.className = "tp-name";
    const dot = document.createElement("i");
    dot.className = `dot ${x.team.color >= 0 ? `tc-${x.team.color}` : "tc-none"}`;
    name.append(dot, document.createTextNode(x.team.name || t("share.noTeam")));
    const flowCell = document.createElement("td");
    flowCell.className = "tp-num";
    flowCell.textContent = `${x.median} / нед.`;
    const pctCell = document.createElement("td");
    pctCell.className = "tp-num share-pct";
    const bar = document.createElement("span");
    bar.className = "ipct-bar";
    bar.style.setProperty("--pct", `${Math.min(100, pct)}%`);
    const num = document.createElement("span");
    num.className = "ipct-num";
    num.textContent = `${pct}%`;
    pctCell.append(bar, num);
    tr.title = t("flow.rowHint", {
      team: x.team.name || t("share.noTeam"),
      median: x.median,
      max: x.max,
      done: act.done,
      total: act.total,
      weeks: act.weeks,
      pct,
      rw: s.recent ? s.recent.weeks : 0,
      rpct: s.recent ? Math.round(s.recent.share * 100) : 0,
      apct: Math.round(s.share * 100),
      adone: s.done,
      atotal: s.total
    });
    tr.append(name, flowCell, pctCell);
    tbl.append(tr);
    rowOf.set(x.team.id, tr);
  }

  const chart = renderFlowChart(model);
  const spanNote = div("muted small");
  box.append(chips, div("muted small", t("flow.pickHint")), tbl, chart.el, spanNote, windowNote, fcBox);

  const redraw = () => {
    const list = picked();
    const ids = new Set(list.map((x) => x.team.id));
    // «Все команды» горит, когда выбор пуст или в нём все команды.
    const all = !selected.size || selected.size === teams.length;
    for (const c of chips.children) c.classList.toggle("on", c.dataset.id ? selected.has(c.dataset.id) : all);
    for (const [id, tr] of rowOf) tr.classList.toggle("off", !ids.has(id));
    const spans = list.map((x) => shares.get(x.team.id).active).filter(Boolean);
    const span = spans.length ? { from: Math.min(...spans.map((a) => a.from)), to: Math.max(...spans.map((a) => a.to)) } : null;
    chart.draw(list, span);
    spanNote.hidden = !span;
    if (span) {
      const sum = spans.reduce((acc, a) => ({ done: acc.done + a.done, total: acc.total + a.total }), { done: 0, total: 0 });
      spanNote.textContent = t("flow.spanNote", {
        from: fmtDay(new Date(model.starts[span.from]).toISOString()),
        to: fmtDay(new Date(model.starts[span.to] + 6 * 86400000).toISOString()),
        n: span.to - span.from + 1,
        pct: sum.total ? Math.round((sum.done / sum.total) * 100) : 0
      });
    }
    drawForecast(fcBox, epic, flow, list, onDone).catch(() => {});
    onDone();
  };
  redraw();
}

// Гистограмма завершённых задач по неделям: столбец — неделя, жёлтая часть — задачи эпика.
// Рисуется суммой по выбранным командам; недели вне периода их работы над эпиком приглушены.
function renderFlowChart(model) {
  const el = document.createElement("div");
  el.className = "flow-chart";
  el.append(Object.assign(document.createElement("div"), { className: "tip-sub", textContent: t("flow.chart") }));
  const bars = document.createElement("div");
  bars.className = "bars";
  const axis = document.createElement("div");
  axis.className = "bars-axis";
  el.append(bars, axis);

  const draw = (list, span) => {
    const total = model.starts.map((_, i) => list.reduce((n, x) => n + x.perWeek[i], 0));
    const epicOnly = model.starts.map((_, i) => list.reduce((n, x) => n + x.epicPerWeek[i], 0));
    const max = Math.max(1, ...total);
    bars.textContent = "";
    axis.textContent = "";
    model.starts.forEach((ms, i) => {
      const col = document.createElement("div");
      col.className = "bar-col" + (span && (i < span.from || i > span.to) ? " off" : "");
      const stack = document.createElement("div");
      stack.className = "bar-stack";
      stack.style.height = `${Math.round((total[i] / max) * 100)}%`;
      const epicPart = document.createElement("div");
      epicPart.className = "bar-epic";
      epicPart.style.height = total[i] ? `${Math.round((epicOnly[i] / total[i]) * 100)}%` : "0";
      stack.append(epicPart);
      col.append(stack);
      col.title = t("flow.barHint", {
        from: fmtDay(new Date(ms).toISOString()),
        to: fmtDay(new Date(ms + 6 * 86400000).toISOString()),
        total: total[i],
        epic: epicOnly[i]
      });
      bars.append(col);
      const tick = document.createElement("div");
      tick.className = "bar-tick";
      // подписываем каждую четвёртую неделю, чтобы подписи не слипались
      tick.textContent = i % 4 === 0 ? fmtDay(new Date(ms).toISOString()).slice(0, 5) : "";
      axis.append(tick);
    });
  };
  return { el, draw };
}

// Запас в неделях со знаком: «+1,5» / «−0,8» (в русском — запятая).
function fmtWeeks(v) {
  const abs = Math.abs(v).toFixed(1);
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}${getLang() === "ru" ? abs.replace(".", ",") : abs}`;
}

// Прогноз срока эпика по выбранным командам: остаток делят только они (пропорционально вкладу в
// эпик), история каждой — недели периода их работы над эпиком; срок прогона — максимум по командам.
// Прогоны считаются в фоновом потоке (А3), поэтому рисуем асинхронно.
let forecastSeq = 0;
async function drawForecast(box, epic, flow, list, onDone = () => {}) {
  const token = String(++forecastSeq);
  box.dataset.token = token;
  const head = () => {
    box.textContent = "";
    box.append(Object.assign(document.createElement("div"), { className: "tip-sub", textContent: t("fc.title") }));
  };
  const note = (text, error = false) =>
    box.append(Object.assign(document.createElement("div"), { className: error ? "cmt-error small" : "muted small", textContent: text }));
  head();
  note(t("fc.loading"));

  const res = await analytics.epicForecast({ epic, flow, teams: list, run: runForecast });
  if (box.dataset.token !== token) return; // пока считали, выбор команд поменялся
  head();
  const model = flow.model;
  if (res.reason === "short") {
    note(t("fc.short", { n: res.weeks, min: flowlib.FORECAST_MIN_WEEKS }), true);
    onDone();
    return;
  }
  if (!res.fc) {
    note(t("fc.none"));
    onDone();
    return;
  }
  const { fc, history } = res;
  note(t("fc.remaining", { n: flow.remaining }));
  const tbl = document.createElement("table");
  tbl.className = "tip-table";
  for (const [p, key] of [[50, "p50"], [85, "p85"], [95, "p95"]]) {
    const tr = document.createElement("tr");
    const cell = document.createElement("td");
    cell.className = "tp-name" + (p === 85 ? " fc-main" : "");
    cell.textContent = t("fc.line", { pct: p, weeks: fc.weeks[key], date: fmtDay(fc.dates[key].toISOString()) });
    tr.append(cell);
    tbl.append(tr);
  }
  box.append(tbl);
  if (res.chance != null) note(t("fc.outlook", { chance: Math.round(res.chance * 100), buffer: fmtWeeks(res.buffer) }));
  if (fc.last.length) {
    const top = fc.last[0];
    note(t("fc.last", { team: top.team.name || t("share.noTeam"), pct: top.pct }));
  }
  note(
    t("fc.basis", {
      teams: list.map((x) => x.team.name || t("share.noTeam")).join(", "),
      from: fmtDay(new Date(model.starts[history.from]).toISOString()),
      to: fmtDay(new Date(model.starts[history.to] + 6 * 86400000).toISOString()),
      n: history.weeks,
      ok: flowlib.FORECAST_OK_WEEKS
    })
  );
  if (history.weeks < flowlib.FORECAST_OK_WEEKS) note(t("fc.warn", { n: history.weeks, ok: flowlib.FORECAST_OK_WEEKS }), true);
  note(t("fc.caveat"));
  onDone();
}

function renderTeamShares(box, epic, onDone = () => {}) {
  box.textContent = "";
  box.append(Object.assign(document.createElement("div"), { className: "tip-sub", textContent: t("share.title") }));
  const body = document.createElement("div");
  body.className = "muted";
  body.textContent = t("share.loading");
  box.append(body);
  computeTeamShares(epic)
    .then((res) => {
      body.remove();
      if (!res.rows.length) {
        box.append(Object.assign(document.createElement("div"), { className: "muted", textContent: t("share.none") }));
        onDone();
        return;
      }
      const tbl = document.createElement("table");
      tbl.className = "tip-table share-table";
      for (const r of res.rows) {
        const tr = document.createElement("tr");
        const name = document.createElement("td");
        name.className = "tp-name";
        const dot = document.createElement("i");
        dot.className = `dot ${r.color >= 0 ? `tc-${r.color}` : "tc-none"}`;
        name.append(dot, document.createTextNode(r.name));
        const spent = document.createElement("td");
        spent.className = "tp-num";
        spent.textContent = fmtSpentDays(r.spent);
        const pctCell = document.createElement("td");
        pctCell.className = "tp-num share-pct";
        if (r.pct == null) pctCell.textContent = t("dash");
        else {
          const bar = document.createElement("span");
          bar.className = "ipct-bar";
          bar.style.setProperty("--pct", `${Math.min(100, r.pct)}%`);
          const num = document.createElement("span");
          num.className = "ipct-num";
          num.textContent = `${r.pct}%`;
          pctCell.append(bar, num);
        }
        tr.title = t("share.rowHint", {
          team: r.name,
          spent: fmtSpentDays(r.spent),
          cap: r.capacity ? fmtSpentDays(r.capacity) : t("dash"),
          members: r.members,
          pct: r.pct == null ? t("dash") : r.pct
        });
        tr.append(name, spent, pctCell);
        tbl.append(tr);
      }
      box.append(tbl);
      box.append(
        Object.assign(document.createElement("div"), {
          className: "muted small",
          textContent: t("share.formula", {
            days: res.sprintDays,
            hours: res.hpd,
            sprints: res.sprintsInPeriod,
            from: fmtDay(res.from.toISOString())
          })
        })
      );
      onDone();
    })
    .catch((e) => {
      body.className = "cmt-error";
      body.textContent = t("share.error", { msg: e && e.message ? e.message : e });
      onDone();
    });
}

function epicRow(epic, checked, index, spent = null, pct = null) {
  const row = document.createElement("label");
  row.className = "item" + (isDueSoon(epic) ? " due-soon" : "");
  row.dataset.key = epic.key;
  if (isDueSoon(epic)) row.title = dueHint(daysUntil(epic.dueDate));
  const num = document.createElement("span");
  num.className = "inum";
  num.textContent = `${index + 1}.`;
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.checked = checked;
  cb.onchange = () => {
    cb.checked ? state.selected.add(epic.key) : state.selected.delete(epic.key);
    // Один и тот же эпик может стоять и в сохранённых, и в найденных — держим галки синхронными.
    document
      .querySelectorAll(`.item[data-key="${CSS.escape(epic.key)}"] input`)
      .forEach((other) => (other.checked = cb.checked));
    renderSelCount();
    // Снятая галочка сразу скрывает эпик на «Ганте по эпикам» (флаг в базе, переживает перезагрузку).
    sync.setHidden({ [epic.key]: !cb.checked }).catch(fail);
  };
  const key = document.createElement("span");
  key.className = "ikey";
  key.textContent = epic.key;
  const sum = document.createElement("span");
  sum.className = "isum";
  sum.textContent = epic.summary;
  // Статус эпика — тот же лейбл и палитра, что на «Ганте по эпикам».
  const status = document.createElement("span");
  status.className = "istatus";
  if (epic.statusName) {
    const lz = document.createElement("span");
    lz.className = `lozenge lz-s-${classify(epic.statusName, epic.statusCategory).id}`;
    lz.textContent = epic.statusName;
    lz.title = epic.statusName;
    status.append(lz);
  }
  const plus = document.createElement("button");
  plus.type = "button";
  plus.className = "iplus-btn";
  plus.textContent = "+";
  plus.title = t("search.info");
  plus.onclick = (e) => {
    e.preventDefault();
    e.stopPropagation();
    showEpicInfo(plus, epic, spent, pct);
  };
  const plusCell = document.createElement("span");
  plusCell.className = "iplus";
  plusCell.append(plus);
  row.append(
    num, cb, plusCell, key, sum, epicDates(epic),
    epicLabels(epic),
    epicPerson("search.assignee", epic.assigneeName, true),
    epicExpress(epic),
    epicEstimate(pct),
    epicSpent(spent),
    epicPct(pct),
    status
  );
  return row;
}

// Порядок как на «Ганте по эпикам»: по статусу (в работе → тест → сделать → new → готово), внутри — по названию.
function sortEpics(list) {
  return [...list].sort(
    (a, b) =>
      classify(a.statusName, a.statusCategory).rank - classify(b.statusName, b.statusCategory).rank ||
      (a.summary || "").localeCompare(b.summary || "", undefined, { sensitivity: "base" }) ||
      a.key.localeCompare(b.key)
  );
}

// Сводка над списком: всего эпиков и сколько в каждом статусе (в том же порядке, что и список).
function renderStatusSummary(box, list) {
  box.textContent = "";
  if (!list.length) return;
  const counts = new Map();
  for (const e of list) {
    const name = e.statusName || t("dash");
    if (!counts.has(name)) counts.set(name, { name, id: classify(e.statusName, e.statusCategory).id, rank: classify(e.statusName, e.statusCategory).rank, count: 0 });
    counts.get(name).count += 1;
  }
  const total = document.createElement("span");
  total.className = "ssum-total";
  total.textContent = t("search.total", { n: list.length });
  box.append(total);
  for (const c of [...counts.values()].sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name))) {
    const item = document.createElement("span");
    item.className = "ssum-item";
    const lz = document.createElement("span");
    lz.className = `lozenge lz-s-${c.id}`;
    lz.textContent = c.name;
    const n = document.createElement("span");
    n.className = "ssum-count";
    n.textContent = String(c.count);
    item.append(lz, n);
    box.append(item);
  }
}

function renderSelCount() {
  $("#selCount").textContent = t("search.selected", { n: state.selected.size });
}

function renderResults() {
  const box = $("#results");
  box.textContent = "";
  const shown = applyFilter(state.results);
  renderStatusSummary($("#resultsSummary"), shown);
  if (state.results.length || hasFilter()) box.append(listHead());
  if (!shown.length) {
    const p = document.createElement("div");
    p.className = "empty";
    p.textContent = t("search.empty");
    box.append(p);
    return;
  }
  sortEpics(shown).forEach((e, i) => box.append(epicRow(e, state.selected.has(e.key), i)));
}

async function renderStored() {
  const stored = await sync.selectedEpics();
  const box = $("#storedList");
  box.textContent = "";
  const shown = applyFilter(stored);
  renderStatusSummary($("#storedSummary"), shown);
  if (stored.length || hasFilter()) box.append(listHead());
  // Списано, готовность и задачи по проектам — из модуля расчётов (те же числа, что в карточке).
  const counters = analytics.epicCounters(stored, await db.all(db.STORES.issues), {
    excludeTypes: flowlib.excludedTypes(settings.get())
  });
  state.issuesByEpic = new Map([...counters].map(([k, c]) => [k, c.issueKeys]));
  const spentByEpic = new Map([...counters].map(([k, c]) => [k, c.spent]));
  const pctByEpic = new Map([...counters].map(([k, c]) => [k, c.pct]));
  sortEpics(shown).forEach((e, i) => box.append(epicRow(e, state.selected.has(e.key), i, spentByEpic.get(e.key), pctByEpic.get(e.key))));
  if (!stored.length) {
    const p = document.createElement("div");
    p.className = "empty";
    p.textContent = t("search.empty");
    box.append(p);
  }
  return stored;
}

async function doFind() {
  try {
    status(t("st.epicsLoading"));
    const query = $("#q").value;
    state.results = await sync.searchEpics(query);
    renderResults();
    // Вставленный список ключей: сразу говорим, каких эпиков не нашлось (чужой проект, не эпик, опечатка).
    const missing = sync.epicKeysFrom(query).filter((k) => !state.results.some((e) => e.key === k));
    if (missing.length) status(t("search.missing", { list: missing.join(", ") }), "error");
    else hideStatus();
  } catch (e) {
    fail(e);
  }
}

async function doSaveSelection() {
  try {
    const known = new Map();
    for (const e of state.results) known.set(e.key, e);
    for (const e of await sync.selectedEpics()) if (!known.has(e.key)) known.set(e.key, e);
    const epics = [...state.selected].map((k) => known.get(k)).filter(Boolean);
    await sync.saveSelection(epics);
    await renderStored();
    await doSync({ full: true });
  } catch (e) {
    fail(e);
  }
}

// ---------- синхронизация ----------

let syncing = false;
// Другие вкладки плагина узнают о синхронизации и перечитывают данные (А4).
const syncChannel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(autoSync.CHANNEL) : null;
if (syncChannel) {
  syncChannel.onmessage = (e) => {
    if (e.data && e.data.type === "synced") afterForeignSync().catch(() => {});
  };
}

async function afterForeignSync() {
  await refreshHeader();
  state.shareCache.clear();
  gantt.resetCollapse();
  storiesView.resetCollapse();
  redrawActive();
  refreshSummaryBadge().catch(() => {});
}

// Итог: { ok: true } | { ok: false, kind: "network" | "auth" | "http" | "busy", message }.
async function doSync({ full = false } = {}) {
  if (syncing) return { ok: false, kind: "busy" };
  syncing = true;
  setSyncBusy(true);
  try {
    // Одна синхронизация на все вкладки: если другая вкладка уже обновляет — ждём её и перечитываем.
    const locked = await autoSync.withSyncLock(() => runSync(full), { onBusy: () => status(t("st.syncOtherTab")) });
    if (locked.busy) {
      await locked.done;
      await afterForeignSync();
      hideStatus();
      return { ok: false, kind: "busy" };
    }
    return locked.result;
  } finally {
    syncing = false;
    setSyncBusy(false);
  }
}

// Кнопка синхронизации на время выгрузки: неактивна, значок ↻ крутится.
function setSyncBusy(on) {
  for (const id of ["#btnRefresh", "#btnSyncMenu", "#btnRefreshItem", "#btnReload"]) if ($(id)) $(id).disabled = on;
  $("#btnRefresh")?.classList.toggle("syncing", on);
  if (on) closeSyncMenu();
}

function closeSyncMenu() {
  const menu = $("#syncMenu");
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  $("#btnSyncMenu").setAttribute("aria-expanded", "false");
}

function openSyncMenu() {
  $("#syncMenu").hidden = false;
  $("#btnSyncMenu").setAttribute("aria-expanded", "true");
  $("#btnRefreshItem").focus();
}

async function runSync(full) {
  try {
    const result = await sync.sync({ full, onProgress: (m) => status(m) });
    workcal.maybeRefresh().then(renderCalendarStatus).catch(() => {}); // раз в неделю, если разрешение есть
    await refreshHeader();
    state.shareCache.clear(); // ворклоги могли измениться
    renderFlowDiag().catch(() => {});
    // Статусы, даты, метки эпиков обновились в базе — перерисовать список «Сохранённые эпики».
    await renderStored();
    // Сводка по спринтам — чтобы было видно, почему у спринта нет дат, а не гадать.
    const st = result.sprintStats;
    const lines = [];
    if (st) {
      lines.push(
        t("st.sprintsSummary", {
          n: st.withDates + st.noDates,
          dated: st.withDates,
          undated: st.noDates,
          named: st.fromName ? t("st.sprintsFromName", { n: st.fromName }) : "",
          failed: st.agileFailed ? t("st.sprintsFailed", { n: st.agileFailed }) : "",
          gone: st.gone ? t("st.sprintsGone", { n: st.gone }) : ""
        })
      );
      if (st.boardsFailed.length) lines.push(t("st.boardsFailed", { list: st.boardsFailed.join("; ") }));
    }
    if (result.flowStats && !result.flowStats.skipped && !result.flowStats.error) {
      lines.push(t("st.flowSummary", result.flowStats));
    }
    if (result.tempoStats && !result.tempoStats.skipped) {
      lines.push(t("st.tempoSummary", { teams: result.tempoStats.teams, members: result.tempoStats.members }).replace(/^ · /, ""));
    }
    if (result.othersError) lines.push(result.othersError);
    if (result.commentsError) lines.push(result.commentsError);
    if (result.linkedError) lines.push(result.linkedError);
    // Ограничения API: выгрузка прошла, но часть источников закрыта — об этом надо сказать прямо.
    const api = result.apiStats;
    const apiLimited = api && (!api.agile.ok || (!api.tempo.ok && !api.tempo.skipped));
    if (api && !api.agile.ok) lines.push(t("st.apiAgileLimited", { msg: api.agile.msg }));
    if (api && !api.tempo.ok && !api.tempo.skipped) lines.push(t("st.apiTempoLimited", { msg: api.tempo.msg }));
    // Одной строкой, чтобы сводка не перекрывалась ошибкой; ошибка красит всю строку.
    const isError = (st && st.boardsFailed.length) || result.othersError || result.commentsError || result.linkedError || apiLimited;
    if (lines.length) status(lines.join(" — "), isError ? "error" : "info");
    gantt.resetCollapse();
    storiesView.resetCollapse();
    redrawActive();
    refreshSummaryBadge().catch(() => {});
    if (syncChannel) syncChannel.postMessage({ type: "synced" });
    return { ok: true };
  } catch (e) {
    fail(e);
    return { ok: false, kind: (e && e.kind) || "http", message: e && e.message ? e.message : String(e) };
  }
}

// Автообновление (Б8): синхронизация по просьбе фонового скрипта или при открытии страницы,
// итог — фоновому скрипту для уведомления.
async function runAutoSync() {
  const res = await doSync({ full: false });
  if (res.kind === "busy") return;
  let text = "";
  if (res.ok) {
    const n = await summaryView.badgeCount().catch(() => 0);
    text = n ? t("auto.done", { n }) : t("auto.doneCalm");
  } else if (res.kind === "auth") text = t("auto.auth");
  else if (res.kind !== "network") text = t("auto.error", { msg: res.message || "" });
  try {
    await chrome.runtime.sendMessage({ type: "ohmygant-auto-done", ok: res.ok, kind: res.kind, text });
  } catch {
    // фонового скрипта нет (dev-страница) — уведомление не нужно
  }
}

// Страница открыта вручную, расписание включено, сегодня обновления не было и Jira доступна —
// обновляемся сразу.
async function autoSyncOnOpen() {
  const s = settings.get();
  if (autoSync.planAuto({ auto: s.autoSync, lastSync: s.lastSync }) !== "run") return;
  if (await autoSync.probeJira(s.baseUrl)) await runAutoSync();
}

async function refreshHeader() {
  const [epics, issues, sprints] = await Promise.all([
    db.all(db.STORES.epics),
    db.all(db.STORES.issues),
    db.all(db.STORES.sprints)
  ]);
  $("#stats").textContent = t("toolbar.stats", { e: epics.length, i: issues.length, s: sprints.length });
  const ls = settings.get().lastSync;
  $("#lastSync").textContent = t("toolbar.lastSync", {
    t: ls ? new Date(ls).toLocaleString() : t("toolbar.never")
  });
}

// ---------- диаграммы ----------

const NO_ASSIGNEE = "__none__";

// Выпадающий список исполнителей эпиков: «все», затем люди по алфавиту, затем «без исполнителя».
function renderEpicAssigneeFilter(epics, sel = $("#epicAssignee2")) {
  const current = settings.get().epicAssigneeFilter || "";
  sel.textContent = "";
  const add = (value, label) => {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    sel.append(o);
  };
  add("", t("gantt.filterAll"));
  const people = new Map();
  let unassigned = 0;
  for (const e of epics) {
    if (e.assigneeKey) {
      if (!people.has(e.assigneeKey)) people.set(e.assigneeKey, { name: e.assigneeName || e.assigneeKey, count: 0 });
      people.get(e.assigneeKey).count += 1;
    } else unassigned += 1;
  }
  for (const [key, p] of [...people.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name))) add(key, `${p.name} (${p.count})`);
  if (unassigned) add(NO_ASSIGNEE, `${t("gantt.filterNone")} (${unassigned})`);
  // Выбранного человека могло не остаться в выгрузке — тогда фильтр сбрасывается на «все».
  sel.value = [...sel.options].some((o) => o.value === current) ? current : "";
  if (sel.value !== current) settings.save({ epicAssigneeFilter: "" });
}

// Пояснение над Гантом: сколько эпиков скрыто галочками и какие фильтры пришли со страницы поиска.
function renderGanttFilterNote(hiddenCount, box = $("#ganttFilterNote2")) {
  box.textContent = "";
  const parts = [];
  if (hiddenCount) parts.push(t("gantt.hiddenUnchecked", { n: hiddenCount }));
  if (state.filter.label) parts.push(`${t("search.filterLabel")}: ${state.filter.label}`);
  if (state.filter.assignee) parts.push(`${t("search.filterAssignee")}: ${state.filter.assignee}`);
  if (!parts.length) return;
  box.append(`${t("gantt.fromSearch")} ${parts.join(" · ")}`);
  if (hasFilter()) {
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "link";
    clear.textContent = t("gantt.clearSearchFilters");
    clear.onclick = () => {
      setFilter({ label: "", assignee: "" });
      redrawActive();
    };
    box.append(clear);
  }
}

// Фильтр по человеку на «Ганте по эпикам и людям»: раскрыты только эпики с его участием.
function renderPersonFilterNote() {
  const box = $("#personFilterNote");
  box.textContent = "";
  if (!state.personFilter) return;
  box.append(t("gantt.personFilter", { name: state.personFilter.name }));
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "link";
  clear.textContent = t("gantt.clearPersonFilter");
  clear.onclick = () => {
    state.personFilter = null;
    gantt.setCollapsed("epicPeople", []);
    drawGantt("epicPeople", $("#page-epicPeople"));
  };
  box.append(clear);
}

// Фильтр по эпику на «По людям»: раскрыты только люди с задачами этого эпика.
function renderPeopleFilterNote() {
  const box = $("#peopleFilterNote");
  box.textContent = "";
  if (!state.epicFilter) return;
  box.append(t("gantt.epicFilter", { name: state.epicFilter.name }));
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "link";
  clear.textContent = t("gantt.clearPersonFilter");
  clear.onclick = () => {
    state.epicFilter = null;
    gantt.setCollapsed("assignee", []);
    drawGantt("assignee", $("#page-people"));
  };
  box.append(clear);
}

// Ручной порядок эпиков (Р8): отметка над диаграммой и кнопка возврата к автоматическому.
function renderEpicOrderNote(manual) {
  const box = $("#epicOrderNote");
  box.textContent = "";
  if (!manual) return;
  box.append(t("order.manual"));
  const reset = document.createElement("button");
  reset.type = "button";
  reset.className = "link";
  reset.textContent = t("order.reset");
  reset.onclick = async () => {
    await db.metaSet(sync.EPIC_ORDER_KEY, null);
    drawGantt("epicPeople", $("#page-epicPeople"));
  };
  box.append(reset);
}

function applyEpicFilter(model) {
  if (!state.epicFilter) return;
  const key = state.epicFilter.key;
  gantt.setCollapsed(
    "assignee",
    model.groups.filter((g) => !g.projects.some((p) => p.key === key)).map((g) => g.key)
  );
}

function applyPersonFilter(model) {
  if (!state.personFilter) return;
  const key = state.personFilter.key;
  gantt.setCollapsed(
    "epicPeople",
    model.groups.filter((g) => !g.projects.some((p) => p.key === key)).map((g) => g.key)
  );
}

function epicMatchesFilter(epic, filter) {
  if (!filter) return true;
  if (filter === NO_ASSIGNEE) return !epic.assigneeKey;
  return epic.assigneeKey === filter;
}

// Активность в GitLab по людям плагина или null — GitLab не подключён или ещё не загружен.
async function gitActivity({ issues, others, profiles }) {
  const row = await gitlab.stored();
  return row && { row, ...gitlab.activity(row, team.mergeProfiles(team.collectPeople(issues, others), profiles), settings.get().gitlabAliases) };
}

async function drawGantt(mode, container) {
  try {
    const [issues, others, sprints, epics, boards, profiles, tempo, priorities] = await Promise.all([
      db.all(db.STORES.issues),
      db.all(db.STORES.others),
      db.all(db.STORES.sprints),
      db.all(db.STORES.epics),
      db.all(db.STORES.boards),
      db.all(db.STORES.people),
      db.all(db.STORES.tempo),
      db.metaGet("priorities", [])
    ]);
    let target = container;
    const s = settings.get();
    const excludeTypes = flowlib.excludedTypes(s);
    let epicsShown = epics;
    let issuesShown = issues;
    if (mode === "epicPeople") {
      // Фильтр по исполнителю эпика: диаграмма строится только по подходящим эпикам и их задачам.
      renderEpicAssigneeFilter(epics);
      const filter = settings.get().epicAssigneeFilter || "";
      // Снятые галочки и фильтры со страницы «Поиск» действуют и здесь.
      const visible = epics.filter((e) => !e.hidden);
      epicsShown = applyFilter(visible.filter((e) => epicMatchesFilter(e, filter)));
      renderGanttFilterNote(epics.length - visible.length);
      const keep = new Set(epicsShown.map((e) => e.key));
      issuesShown = issues.filter((i) => keep.has(i.epicKey));
      target = $("#epicPeopleChart");
    } else {
      target = $("#peopleChart");
    }
    // Шкалу строим по всей выгрузке (включая задачи вне целевых эпиков), чтобы на всех вкладках
    // и при любых фильтрах были одни и те же колонки спринтов.
    const model = agg.buildModel({
      issues: issuesShown,
      others,
      sprints,
      epics: epicsShown,
      boards,
      tempo,
      profiles,
      priorities: priorities || [],
      mode,
      timelineIssues: [...issues, ...others],
      // На «По эпикам» истории не считаются (Р9), как в списке, карточке и «Сводке».
      excludeTypes,
      excludeTypeNames: flowlib.excludedTypeNames(settings.get())
    });
    const opts = { mode, profiles, personLoad: analytics.personLoad(model, issues, others, excludeTypes) };
    if (mode === "epicPeople") {
      // «ИИ аналитика» (по умолчанию снята): без неё нет ✦, прогнозных сроков и штриховки БТ.
      opts.aiToggle = {
        show: !!s.aiShow,
        onToggle: async (on) => {
          await settings.save({ aiShow: on });
          drawGantt("epicPeople", $("#page-epicPeople"));
        }
      };
      opts.ai = s.aiShow ? await aiOpts() : null;
      // Ручной порядок исполнителей внутри эпика.
      opts.childOrder = (await db.metaGet(PERSON_ORDER_KEY, null)) || {};
      opts.onChildReorder = async (epicKey, keys) => {
        await db.metaSet(PERSON_ORDER_KEY, { ...((await db.metaGet(PERSON_ORDER_KEY, null)) || {}), [epicKey]: keys });
        drawGantt("epicPeople", $("#page-epicPeople"));
      };
    }
    if (mode === "epicPeople") {
      // Заметки эпиков — как на «Эпик — история»: строка под эпиком, ✎ и 💬 → «Сохранить как заметку».
      opts.notes = {
        show: s.storyShowNotes !== false,
        staleDays: s.noteStaleDays,
        notify: (m, kind) => status(m, kind),
        onToggle: async (on) => {
          await settings.save({ storyShowNotes: on });
          drawGantt("epicPeople", $("#page-epicPeople"));
        },
        onNoteAdded: async (kind, key, note) => {
          await addLocalNote(kind, key, note);
          status(t("note.saved", { key }));
          drawGantt("epicPeople", $("#page-epicPeople"));
        }
      };
      // Ручной порядок хранится по всем выбранным эпикам, включая скрытые: скрытый эпик держит место.
      const stored = await db.metaGet(sync.EPIC_ORDER_KEY, null);
      const manual = Array.isArray(stored) && stored.length > 0;
      const order = agg.effectiveEpicOrder(stored, model.groups.map((g) => g.key), epics.map((e) => e.key));
      if (manual) model.groups = agg.applyEpicOrder(model.groups, order);
      renderEpicOrderNote(manual);
      opts.onReorder = async (key, afterKey) => {
        await db.metaSet(sync.EPIC_ORDER_KEY, agg.moveEpic(order, key, afterKey));
        drawGantt("epicPeople", $("#page-epicPeople"));
      };
      applyPersonFilter(model);
      renderPersonFilterNote();
      opts.highlightChild = state.personFilter ? state.personFilter.key : "";
      opts.onChildClick = (key, name) => {
        state.personFilter = { key, name };
        drawGantt("epicPeople", $("#page-epicPeople"));
      };
    } else {
      applyEpicFilter(model);
      renderPeopleFilterNote();
      const git = await gitActivity({ issues, others, profiles });
      opts.git = git && git.byPerson;
      // Раз в сутки — в фоне, не задерживая отрисовку.
      gitlab
        .maybeRefresh()
        .then((fresh) => fresh && document.querySelector(".tab.active")?.dataset.tab === "people" && drawGantt("assignee", $("#page-people")))
        .catch(fail);
      // у story points остатка нет — тогда пояснение не нужно
      $("#peopleEstNote").textContent = agg.isPoints() ? "" : t("people.estHint");
      opts.highlightChild = state.epicFilter ? state.epicFilter.key : "";
      opts.onChildClick = (key, name) => {
        state.epicFilter = { key, name };
        drawGantt("assignee", $("#page-people"));
      };
    }
    gantt.render(target, model, opts);
  } catch (e) {
    fail(e);
  }
}

// ---------- ракурс «Эпик — история» (Р3, Р5) ----------

// Проект эпика после публикации метки в Jira — сразу и локально, не дожидаясь «Обновить».
async function setEpicProject(keys, name) {
  const want = new Set(keys);
  const rows = (await db.all(db.STORES.epics)).filter((e) => want.has(e.key));
  const project = name ? { name, created: new Date().toISOString(), author: "" } : null;
  await db.putAll(
    db.STORES.epics,
    rows.map((e) => ({ ...e, omg: { notes: [], ...(e.omg || {}), project } }))
  );
}

// Заметка после публикации в Jira — в запись эпика или истории, не дожидаясь «Обновить».
async function addLocalNote(kind, key, note) {
  const store = kind === "epic" ? db.STORES.epics : db.STORES.issues;
  const rec = await db.getOne(store, key);
  if (!rec) return;
  const cur = rec.omg || { project: null, notes: [] };
  await db.putAll(store, [{ ...rec, omg: { ...cur, notes: [...(cur.notes || []), note] } }]);
}

// Выгрузка проекта в Excel с ракурса «Эпик — история»: эпики проекта (те, что показаны в строке),
// их сотрудники и списанные часы по месяцам. Списания Jira не хранит у нас — читаем их по задачам
// проекта в момент выгрузки.
async function exportProject(p) {
  return exportEpics(p.epics.map((en) => en.epic), p.name || t("story.noProject"));
}

// Та же выгрузка для списка эпиков: с ракурса — эпики проекта, с «Поиска» — всё, что видно
// в «Сохранённых эпиках» (с учётом фильтров по метке и исполнителю). name — для имени файла.
async function exportEpics(epics, name) {
  try {
    if (!epics.length) {
      status(t("story.exportEmpty"), "error");
      return;
    }
    const [issues, profiles] = await Promise.all([db.all(db.STORES.issues), db.all(db.STORES.people)]);
    const keys = new Set(epics.map((e) => e.key));
    const issuesByEpic = new Map(epics.map((e) => [e.key, []]));
    // Ворклоги читаем и у самого эпика: время, списанное на эпик, тоже чьё-то.
    const epicOfKey = new Map(epics.map((e) => [e.key, e.key]));
    for (const i of issues) {
      if (!keys.has(i.epicKey)) continue;
      issuesByEpic.get(i.epicKey).push(i);
      epicOfKey.set(i.key, i.epicKey);
    }
    status(t("story.exporting", { name, i: 0, n: epicOfKey.size }));
    const logs = await xls.fetchWorklogs(epicOfKey, {
      onProgress: (i, n) => status(t("story.exporting", { name, i, n }))
    });
    const table = xls.buildExport({ epics, issuesByEpic, logs, profiles });
    const file = xls.fileName(name);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([xls.toCsv(table)], { type: "text/csv;charset=utf-8" }));
    a.download = file;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    status(t("story.exportDone", { file, e: epics.length, rows: table.rows.length }));
  } catch (e) {
    fail(e);
  }
}

async function drawStories() {
  try {
    const [issues, others, linked, sprints, epics, boards, priorities] = await Promise.all([
      db.all(db.STORES.issues),
      db.all(db.STORES.others),
      db.all(db.STORES.linked),
      db.all(db.STORES.sprints),
      db.all(db.STORES.epics),
      db.all(db.STORES.boards),
      db.metaGet("priorities", [])
    ]);
    // Какие эпики — как на «По эпикам»: галочки, фильтры «Поиска» и фильтр по исполнителю эпика.
    renderEpicAssigneeFilter(epics, $("#epicAssignee3"));
    const filter = settings.get().epicAssigneeFilter || "";
    const visible = epics.filter((e) => !e.hidden);
    const shown = applyFilter(visible.filter((e) => epicMatchesFilter(e, filter)));
    renderGanttFilterNote(epics.length - visible.length, $("#ganttFilterNote3"));
    const s = settings.get();
    // Задачи — всех выбранных эпиков: задача скрытого эпика, связанная с историей показанного,
    // остаётся «своей» для плагина, а не пропавшей.
    const model = stories.buildStoryModel({
      epics: shown,
      issues,
      linked,
      sprints,
      boards,
      priorities: priorities || [],
      storyTypes: flowlib.storyTypes(s),
      excludeTypes: flowlib.excludedTypes(s),
      excludeTypeNames: flowlib.excludedTypeNames(s),
      linkType: s.storyLinkType,
      timelineIssues: [...issues, ...others]
    });
    const keyOf = (e) => {
      const p = stories.projectOf(e);
      return p ? omg.projectKey(p.name) : stories.NO_PROJECT;
    };
    storiesView.render($("#epicStoriesChart"), model, {
      ai: s.aiShow ? await aiOpts() : null,
      aiToggle: {
        show: !!s.aiShow,
        onToggle: async (on) => {
          await settings.save({ aiShow: on });
          drawStories();
        }
      },
      // Ручной порядок историй внутри эпика.
      storyOrder: (await db.metaGet(STORY_ORDER_KEY, null)) || {},
      onStoryReorder: async (epicKey, keys) => {
        await db.metaSet(STORY_ORDER_KEY, { ...((await db.metaGet(STORY_ORDER_KEY, null)) || {}), [epicKey]: keys });
        drawStories();
      },
      notify: (m, kind) => status(m, kind),
      onProjectSet: async (key, name) => {
        await setEpicProject([key], name);
        status(t("story.projectSaved", { key, name: name || t("story.noProject") }));
        drawStories();
      },
      epicsOfProject: (key) => epics.filter((e) => keyOf(e) === key),
      onExportProject: exportProject,
      onRenamed: async (keys, name) => {
        await setEpicProject(keys, name);
        drawStories();
      },
      storyTypesText: s.storyTypes,
      storyLinkText: s.storyLinkType,
      // Кнопка из подсказки «у историй нет задач»: добавить связь в «Связь задачи с историей».
      onAddLinkType: async (name) => {
        const list = String(settings.get().storyLinkType || "").split(/[,;\n]/).map((x) => x.trim()).filter(Boolean);
        if (!list.some((x) => x.toLowerCase() === name.toLowerCase())) list.push(name);
        await settings.save({ storyLinkType: list.join(", ") });
        if ($("#storyLinkType")) $("#storyLinkType").value = settings.get().storyLinkType;
        status(t("story.linkSet", { name }));
        drawStories();
      },
      // Кнопка из подсказки «историй не найдено»: добавить тип в «Типы историй».
      onAddStoryType: async (name) => {
        const list = String(settings.get().storyTypes || "").split(/[,;\n]/).map((x) => x.trim()).filter(Boolean);
        if (!list.some((x) => x.toLowerCase() === name.toLowerCase())) list.push(name);
        await settings.save({ storyTypes: list.join(", ") });
        if ($("#storyTypes")) $("#storyTypes").value = settings.get().storyTypes;
        status(t("story.typeAdded", { name }));
        drawStories();
      },
      // Заметки (Р4): строки заметок, порог «устарела», новая заметка — сразу и локально.
      showNotes: s.storyShowNotes !== false,
      staleDays: s.noteStaleDays,
      onToggleNotes: async (on) => {
        await settings.save({ storyShowNotes: on });
        drawStories();
      },
      onNoteAdded: async (kind, key, note) => {
        await addLocalNote(kind, key, note);
        status(t("note.saved", { key }));
        drawStories();
      }
    });
  } catch (e) {
    fail(e);
  }
}

// ---------- настройки ----------

function fillSettingsForm() {
  const s = settings.get();
  $("#baseUrl").value = s.baseUrl;
  $("#pat").value = s.pat;
  $("#estimateField").value = s.estimateField;
  $("#hoursPerDay").value = s.hoursPerDay;
  $("#sprintDays").value = s.sprintDays;
  $("#useTempoTeams").checked = !!s.useTempoTeams;
  $("#flowWeeks").value = s.flowWeeks;
  $("#requestTimeoutSec").value = s.requestTimeoutSec;
  $("#autoEnabled").checked = !!s.autoSync.enabled;
  document.querySelectorAll("[data-day]").forEach((cb) => (cb.checked = s.autoSync.days.includes(Number(cb.dataset.day))));
  $("#autoFrom").value = s.autoSync.from;
  $("#autoTo").value = s.autoSync.to;
  document.querySelectorAll("[data-sum]").forEach((inp) => (inp.value = s.summary[inp.dataset.sum]));
  renderFlowDiag().catch(() => {});
  $("#doneStatuses").value = s.doneStatuses;
  $("#forecastExcludeTypes").value = s.forecastExcludeTypes ?? "";
  $("#storyTypes").value = s.storyTypes ?? "";
  $("#storyLinkType").value = s.storyLinkType ?? "";
  $("#noteStaleDays").value = s.noteStaleDays ?? "";
  $("#infoSystems").value = (s.infoSystems || []).join("\n");
  $("#calendarOff").value = (s.calendarOff || []).join("\n");
  $("#stubSigns").value = s.stubSigns ?? "";
  $("#supportSigns").value = s.supportSigns ?? "";
  $("#btStatuses").value = s.btStatuses ?? "";
  $("#btHistoryMonths").value = s.btHistoryMonths;
  llmDraft = { provider: llm.config(s).id, keys: { ...(s.llmKeys || {}) }, models: { ...(s.llmModels || {}) } };
  $("#llmProvider").value = llmDraft.provider;
  showLlmFields();
  $("#calendarWork").value = (s.calendarWork || []).join("\n");
  renderCalendarStatus();
  $("#gitlabUrl").value = s.gitlabUrl;
  $("#gitlabToken").value = s.gitlabToken;
  $("#gitlabAliases").value = s.gitlabAliases;
  renderGitlabStatus().catch(() => {});
  $("#teamsList").value = (s.teams || []).join("\n");
  $("#lang").value = s.lang;
  renderBoards();
  renderDetected();
  renderDateFieldSelects();
  renderUserFieldSelects();
}

// Селекты плановых полей: все поля типа «дата» из Jira + текущее значение, если его нет в списке.
// Диагностика истории потока: сколько завершений выгружено и сколько готовых задач без даты.
async function renderFlowDiag() {
  const box = $("#flowDiag");
  const [flow, issues] = await Promise.all([db.all(db.STORES.flow), db.all(db.STORES.issues)]);
  if (!flow.length) {
    box.textContent = t("set.flowDiagEmpty");
    return;
  }
  const weeks = new Set();
  const people = new Set();
  for (const f of flow) {
    if (f.resolved) weeks.add(isoWeek(new Date(f.resolved)));
    if (f.assigneeLogin || f.assigneeName) people.add(f.assigneeLogin || f.assigneeName);
  }
  const done = issues.filter((i) => agg.isDone(i));
  const gap = done.filter((i) => !i.resolved).length;
  const parts = [t("set.flowDiagText", { n: flow.length, weeks: weeks.size, people: people.size })];
  parts.push(
    done.length && gap
      ? t("set.flowDiagGap", { n: gap, total: done.length, pct: Math.round((gap / done.length) * 100) })
      : t("set.flowDiagOk")
  );
  box.textContent = parts.join(" ");
  box.className = gap ? "cmt-error" : "muted";
}

// Номер недели по ISO — ключ недельной корзины потока.
function isoWeek(d) {
  const x = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = x.getUTCDay() || 7;
  x.setUTCDate(x.getUTCDate() + 4 - day);
  const start = new Date(Date.UTC(x.getUTCFullYear(), 0, 1));
  return `${x.getUTCFullYear()}-${String(Math.ceil(((x - start) / 86400000 + 1) / 7)).padStart(2, "0")}`;
}

function renderDateFieldSelects() {
  const s = settings.get();
  for (const [sel, key] of [[$("#plannedStartField"), "plannedStart"], [$("#plannedEndField"), "plannedEnd"]]) {
    sel.textContent = "";
    const none = document.createElement("option");
    none.value = "";
    none.textContent = t("set.fieldAuto");
    sel.append(none);
    const list = [...(s.dateFields || [])];
    const cur = s.fields[key];
    if (cur && !list.some((f) => f.id === cur)) list.push({ id: cur, name: cur });
    for (const f of list) {
      const o = document.createElement("option");
      o.value = f.id;
      o.textContent = `${f.name} (${f.id})`;
      sel.append(o);
    }
    sel.value = cur || "";
  }
}

// Селекты полей «исполнитель/постановщик эпика»: стандартные assignee/reporter/creator + поля-пользователи из Jira.
function renderUserFieldSelects() {
  const s = settings.get();
  const standard = [
    ["assignee", t("set.stdAssignee")],
    ["reporter", t("set.stdReporter")],
    ["creator", t("set.stdCreator")]
  ];
  for (const [sel, key, dflt] of [[$("#epicAssigneeField"), "epicAssignee", "assignee"], [$("#epicReporterField"), "epicReporter", "reporter"]]) {
    sel.textContent = "";
    const cur = s.fields[key] || dflt;
    const list = [...standard];
    for (const f of s.userFields || []) if (!list.some(([id]) => id === f.id)) list.push([f.id, `${f.name} (${f.id})`]);
    if (!list.some(([id]) => id === cur)) list.push([cur, cur]);
    for (const [id, label] of list) {
      const o = document.createElement("option");
      o.value = id;
      o.textContent = label;
      sel.append(o);
    }
    sel.value = cur;
  }
}

function renderDetected() {
  const f = settings.get().fields;
  $("#detected").textContent = t("set.detected", {
    e: f.epicLink || t("dash"),
    en: f.epicName || t("dash"),
    s: f.sprint || t("dash"),
    p: f.storyPoints || t("dash"),
    ps: f.plannedStart || t("dash"),
    pe: f.plannedEnd || t("dash")
  });
}

function renderBoards() {
  const sel = $("#board");
  const s = settings.get();
  sel.textContent = "";
  const none = document.createElement("option");
  none.value = "";
  none.textContent = t("set.boardNone");
  sel.append(none);
  const list = state.boards.length
    ? state.boards
    : s.boardId
      ? [{ id: s.boardId, name: s.boardName || `#${s.boardId}` }]
      : [];
  for (const b of list) {
    const o = document.createElement("option");
    o.value = String(b.id);
    o.textContent = `${b.name} (#${b.id})`;
    sel.append(o);
  }
  sel.value = s.boardId ? String(s.boardId) : "";
}

async function saveSettingsForm() {
  const baseUrl = $("#baseUrl").value.trim();
  const boardId = $("#board").value;
  const boardName = $("#board").selectedOptions[0]?.textContent || "";
  await settings.save({
    baseUrl,
    pat: $("#pat").value.trim(),
    estimateField: $("#estimateField").value,
    hoursPerDay: Number($("#hoursPerDay").value) || 8,
    sprintDays: Number($("#sprintDays").value) || 10,
    useTempoTeams: $("#useTempoTeams").checked,
    flowWeeks: Number($("#flowWeeks").value) || 52,
    requestTimeoutSec: Number($("#requestTimeoutSec").value) || 30,
    autoSync: {
      enabled: $("#autoEnabled").checked,
      days: [...document.querySelectorAll("[data-day]")].filter((cb) => cb.checked).map((cb) => Number(cb.dataset.day)),
      from: $("#autoFrom").value || "09:00",
      to: $("#autoTo").value || "18:00"
    },
    // Пороги «Сводки»: пустое или нечисловое поле — значение по умолчанию.
    summary: Object.fromEntries(
      [...document.querySelectorAll("[data-sum]")].map((inp) => {
        const v = Number(inp.value);
        return [inp.dataset.sum, inp.value !== "" && Number.isFinite(v) && v >= 0 ? v : settings.DEFAULTS.summary[inp.dataset.sum]];
      })
    ),
    doneStatuses: $("#doneStatuses").value.trim(),
    forecastExcludeTypes: $("#forecastExcludeTypes").value.trim(),
    storyTypes: $("#storyTypes").value.trim() || settings.DEFAULTS.storyTypes,
    storyLinkType: $("#storyLinkType").value.trim() || settings.DEFAULTS.storyLinkType,
    noteStaleDays: Number($("#noteStaleDays").value) > 0 ? Number($("#noteStaleDays").value) : settings.DEFAULTS.noteStaleDays,
    infoSystems: team.parseSystems($("#infoSystems").value),
    calendarOff: workcal.parseDates($("#calendarOff").value),
    stubSigns: $("#stubSigns").value.trim(),
    supportSigns: $("#supportSigns").value.trim(),
    btStatuses: $("#btStatuses").value.trim() || settings.DEFAULTS.btStatuses,
    btHistoryMonths: Number($("#btHistoryMonths").value) > 0 ? Number($("#btHistoryMonths").value) : settings.DEFAULTS.btHistoryMonths,
    calendarWork: workcal.parseDates($("#calendarWork").value),
    ...llmFormValues(),
    gitlabUrl: $("#gitlabUrl").value.trim(),
    gitlabToken: $("#gitlabToken").value.trim(),
    gitlabAliases: $("#gitlabAliases").value.trim(),
    teams: team.parseSystems($("#teamsList").value),
    fields: {
      plannedStart: $("#plannedStartField").value,
      plannedEnd: $("#plannedEndField").value,
      epicAssignee: $("#epicAssigneeField").value || "assignee",
      epicReporter: $("#epicReporterField").value || "reporter"
    },
    boardId,
    boardName: boardId ? boardName : ""
  });
  status(t("set.saved"));
  await refreshHeader();
  // Список исключаемых типов влияет на счётчики «Сохранённых эпиков» — пересчитываем сразу.
  await renderStored();
}

// LLM (US-7): ключ и модель у каждого провайдера свои — поля показывают выбранного, остальные
// хранятся в черновике до сохранения.
let llmDraft = { provider: "chatgpt", keys: {}, models: {} };
function stashLlmFields() {
  llmDraft.keys[llmDraft.provider] = $("#llmKey").value.trim();
  llmDraft.models[llmDraft.provider] = $("#llmModel").value.trim();
}
function showLlmFields() {
  const id = llmDraft.provider;
  $("#llmKey").value = llmDraft.keys[id] || "";
  $("#llmModel").value = llmDraft.models[id] || "";
  $("#llmModel").placeholder = llm.PROVIDERS[id].model;
  $("#llmStatus").textContent = "";
}
function llmFormValues() {
  stashLlmFields();
  return { llmProvider: llmDraft.provider, llmKeys: { ...llmDraft.keys }, llmModels: { ...llmDraft.models } };
}

// Разрешение на домен провайдера — когда ключ задан (по щелчку «Сохранить» или «Проверить»).
async function ensureLlmPermission() {
  const c = llm.config();
  if (!c.key || (await chrome.permissions.contains({ origins: [c.origin] }))) return;
  if (!(await chrome.permissions.request({ origins: [c.origin] }))) throw new Error(t("set.llmNoPermission"));
}

async function checkLlm() {
  const box = $("#llmStatus");
  box.className = "muted";
  try {
    await saveSettingsForm();
    if (!llm.hasKey()) throw new Error(t("set.llmNoKey"));
    await ensureLlmPermission();
    box.textContent = t("set.llmChecking");
    await llm.check();
    box.textContent = t("set.llmOk");
    box.className = "llm-ok";
  } catch (e) {
    box.textContent = e && e.message ? e.message : String(e);
    box.className = "llm-err";
  }
}

// GitLab: когда загружено, что не прочиталось и чьи коммиты ни с кем не сопоставлены.
const GIT_UNMATCHED_SHOWN = 20;
async function renderGitlabStatus() {
  const [issues, others, profiles] = await Promise.all([db.all(db.STORES.issues), db.all(db.STORES.others), db.all(db.STORES.people)]);
  const git = await gitActivity({ issues, others, profiles });
  const box = $("#gitlabStatus");
  box.className = "muted";
  if (!git) {
    box.textContent = t("git.none");
    return;
  }
  const { row, unmatched } = git;
  const list = unmatched.slice(0, GIT_UNMATCHED_SHOWN).map((a) => `${a.name} <${a.email}> — ${a.commits}`);
  box.textContent = [
    t("git.loaded", { at: new Date(row.at).toLocaleString(), n: row.projects }),
    ...(row.failed.length ? [t("git.failed", { n: row.failed.length, list: row.failed.join(", ") })] : []),
    ...(unmatched.length ? [t("git.unmatched", { n: unmatched.length }), ...list, ...(unmatched.length > list.length ? ["…"] : [])] : [])
  ].join("\n");
}

async function loadGitlab() {
  const box = $("#gitlabStatus");
  $("#btnGitlab").disabled = true;
  try {
    // Разрешение — до сохранения: запрос показывается только сразу после щелчка.
    const origin = settings.originOf($("#gitlabUrl").value.trim());
    if (!origin || !$("#gitlabToken").value.trim()) throw new Error(t("git.notSet"));
    if (!(await chrome.permissions.request({ origins: [`${origin}/*`] }))) throw new Error(t("git.noPermission"));
    await saveSettingsForm();
    box.className = "muted";
    box.textContent = t("git.loading", { n: 0, total: "…" });
    await gitlab.load({ onProgress: (n, total) => (box.textContent = t("git.loading", { n, total })) });
    await renderGitlabStatus();
    redrawActive(); // за время загрузки могли уйти на «По людям»
  } catch (e) {
    box.textContent = e && e.message ? e.message : String(e);
    box.className = "llm-err";
  } finally {
    $("#btnGitlab").disabled = false;
  }
}

// Производственный календарь: откуда загружен, какие годы есть, нет ли текущего или следующего года.
function renderCalendarStatus() {
  const c = workcal.current();
  if (!c) {
    $("#calendarStatus").textContent = t("set.calendarNone");
    return;
  }
  const y = new Date().getFullYear();
  const missing = [y, y + 1].filter((year) => !workcal.hasYear(year));
  $("#calendarStatus").textContent = [
    t("set.calendarLoaded", { date: new Date(c.loadedAt).toLocaleDateString(), from: c.from, to: c.to }),
    ...missing.map((year) => t("set.calendarMissing", { year }))
  ].join(" · ");
}

async function refreshCalendar() {
  if (!(await chrome.permissions.request({ origins: [workcal.CALENDAR_ORIGIN] }))) throw new jira.JiraError(t("err.noPermission"), 0);
  await workcal.refresh();
  renderCalendarStatus();
  status(t("set.calendarDone"));
}

async function ensurePermission() {
  const url = $("#baseUrl").value.trim() || settings.get().baseUrl;
  if (!url) throw new jira.JiraError(t("err.noBaseUrl"), 0);
  if (await jira.hasPermission(url)) return true;
  const granted = await jira.requestPermission(url);
  if (!granted) throw new jira.JiraError(t("err.noPermission"), 0);
  return true;
}

// ---------- запуск ----------

// Верхняя панель тоже липкая; шапке списка нужно знать её высоту, чтобы встать ровно под ней.
// Высота меняется, когда подставляются тексты (локализация) и когда панель переносится на две строки,
// поэтому пересчитываем после applyI18n, по ResizeObserver и на всякий случай при прокрутке.
let applyTopHeight = () => {};
function trackTopHeight() {
  const top = document.querySelector(".top");
  let last = "";
  applyTopHeight = () => {
    const h = `${Math.ceil(top.getBoundingClientRect().height)}px`;
    if (h !== last) {
      last = h;
      document.documentElement.style.setProperty("--top-h", h);
    }
  };
  applyTopHeight();
  if (window.ResizeObserver) new ResizeObserver(applyTopHeight).observe(top);
  window.addEventListener("resize", applyTopHeight);
  window.addEventListener("scroll", applyTopHeight, { passive: true });
}

const AUTHOR = { name: "Alexander Izyumskiy", email: "izumsky@gmail.com" };

// Версия: читаем manifest.json с диска — chrome.runtime.getManifest() отдаёт манифест, загруженный
// при старте расширения, и после обновления кода показывает старую версию до перезагрузки расширения.
async function currentVersion() {
  try {
    const res = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" });
    if (res.ok) {
      const m = await res.json();
      if (m && m.version) return m.version;
    }
  } catch {
    // dev-страница или недоступный файл — ниже запасной вариант
  }
  try {
    return chrome.runtime.getManifest().version || "dev";
  } catch {
    return "dev";
  }
}

// Всплывашка «о плагине» при наведении на логотип: версия из манифеста и автор.
async function renderAbout() {
  const box = $("#about");
  box.textContent = "";
  const version = await currentVersion();
  const line = (label, node) => {
    const row = document.createElement("div");
    row.className = "about-row";
    const k = document.createElement("span");
    k.className = "about-k";
    k.textContent = `${label}: `;
    row.append(k, node);
    return row;
  };
  // Номер версии — ссылка: по щелчку окно с release notes (RELEASE_NOTES.md из папки плагина).
  const v = document.createElement("button");
  v.type = "button";
  v.className = "link pop-btn about-version";
  v.textContent = version;
  v.title = t("about.releaseNotes");
  v.onclick = (e) => {
    e.stopPropagation();
    showReleaseNotes(v).catch(fail);
  };
  const a = document.createElement("a");
  a.href = `mailto:${AUTHOR.email}`;
  a.textContent = `${AUTHOR.name} · ${AUTHOR.email}`;
  box.append(line(t("about.version"), v), line(t("about.author"), a));
}

// Release notes — из файла плагина. Путь — от этого модуля (src/js), а не от страницы: так он
// одинаков и в расширении, и в dev/apptest.html.
export const RELEASE_NOTES_URL = new URL("../../RELEASE_NOTES.md", import.meta.url).href;

async function showReleaseNotes(anchor) {
  const box = document.createElement("div");
  box.className = "tooltip tip-notes";
  const head = document.createElement("div");
  head.className = "tip-head";
  const title = document.createElement("strong");
  title.textContent = t("about.releaseNotes");
  const close = document.createElement("button");
  close.className = "tip-close";
  close.textContent = "×";
  close.title = t("tip.close");
  close.onclick = gantt.closeTooltip;
  head.append(title, close);
  const body = document.createElement("div");
  body.className = "notes-body";
  body.textContent = t("cmt.loading");
  box.append(head, body);
  gantt.openPopover(box, anchor);
  try {
    const res = await fetch(RELEASE_NOTES_URL, { cache: "no-store" });
    if (!res.ok) throw new Error(String(res.status));
    body.innerHTML = markdownToHtml(await res.text()); // текст экранирован в markdownToHtml
  } catch (e) {
    body.textContent = t("about.notesError", { msg: e && e.message ? e.message : String(e) });
  }
  gantt.placePopover(box, anchor);
}

// Окно «О плагине»: по наведению на логотип — подсказкой; по щелчку — закрепляется и не пропадает,
// когда мышь уходит. Закрывается повторным щелчком, щелчком мимо (кроме открытых из него окон) и Esc.
function setAboutPinned(on) {
  $(".brand").classList.toggle("pinned", on);
  $(".brand-title").setAttribute("aria-expanded", on ? "true" : "false");
}

function wireAbout() {
  const titleEl = $(".brand-title");
  const toggle = () => setAboutPinned(!$(".brand").classList.contains("pinned"));
  titleEl.onclick = (e) => {
    e.stopPropagation();
    toggle();
  };
  titleEl.onkeydown = (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggle();
    }
  };
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".brand") && !e.target.closest(".tip-notes")) setAboutPinned(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && $(".brand").classList.contains("pinned") && !document.querySelector(".tip-notes")) setAboutPinned(false);
  });
}

// Текущая дата в шапке (дд.мм.гггг); обновляется раз в минуту — вкладка может жить сутками.
function showToday() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  $("#today").textContent = `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}`;
}

async function boot() {
  trackTopHeight();
  showToday();
  setInterval(showToday, 60000);
  const s = await settings.load();
  setLang(s.lang);
  applyI18n();
  applyTopHeight();
  renderAbout().catch(() => {});
  wireAbout();
  await db.open();

  document.querySelectorAll(".tab").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));

  $("#lang").onchange = async () => {
    await settings.save({ lang: $("#lang").value });
    setLang($("#lang").value);
    applyI18n();
    if (ccModule) ccModule.setLanguage($("#lang").value).catch(fail);
    applyTopHeight();
    renderAbout().catch(() => {});
    fillSettingsForm();
    renderSelCount();
    renderResults();
    await renderStored();
    await refreshHeader();
    redrawActive();
  };

  // Выгрузка в Excel всех эпиков, попавших в текущий фильтр «Поиска» (та же таблица, что у проекта).
  $("#btnExportEpics").append(storiesView.exportIcon());
  $("#btnExportEpics").onclick = async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    try {
      const shown = sortEpics(applyFilter(await sync.selectedEpics())); // тот же порядок, что в списке
      await exportEpics(shown, state.filter.label || t("search.exportAll"));
    } finally {
      b.disabled = false;
    }
  };

  // Текущий фильтр эпиков как JQL — в буфер, для подстановки в поиск Jira.
  $("#btnCopyJql").onclick = async () => {
    try {
      const shown = sortEpics(applyFilter(await sync.selectedEpics()));
      const jql = sync.epicsJql(shown.map((e) => e.key));
      if (!jql) {
        status(t("search.jqlEmpty"), "error");
        return;
      }
      await navigator.clipboard.writeText(jql);
      status(t("search.jqlCopied", { n: shown.length }));
    } catch (e) {
      status(t("search.jqlFailed", { msg: e && e.message ? e.message : String(e) }), "error");
    }
  };

  $("#btnFind").onclick = async () => {
    try {
      await ensurePermission();
      await doFind();
    } catch (e) {
      fail(e);
    }
  };
  // Именно блоком: обработчик-свойство, вернувший false (а `cond && f()` возвращает false на
  // любой другой клавише), отменяет действие по умолчанию — в поле не набирался ни один символ.
  $("#q").onkeydown = (e) => {
    if (e.key === "Enter") $("#btnFind").click();
  };
  $("#btnSelectAll").onclick = async () => {
    state.results.forEach((e) => state.selected.add(e.key));
    await persistHidden();
    renderResults();
    renderStored();
    renderSelCount();
  };
  $("#btnClear").onclick = async () => {
    state.selected.clear();
    await persistHidden();
    renderResults();
    renderStored();
    renderSelCount();
  };
  $("#btnSave").onclick = doSaveSelection;
  $("#epicAssignee2").onchange = async () => {
    await settings.save({ epicAssigneeFilter: $("#epicAssignee2").value });
    drawGantt("epicPeople", $("#page-epicPeople"));
  };
  $("#epicAssignee3").onchange = async () => {
    await settings.save({ epicAssigneeFilter: $("#epicAssignee3").value });
    drawStories();
  };
  // ↻ — «Обновить»; Shift+щелчок — «Скачать заново». ▾ — меню с обоими действиями.
  $("#btnRefresh").onclick = (e) => doSync({ full: !!e.shiftKey });
  $("#btnSyncMenu").onclick = (e) => {
    e.stopPropagation();
    $("#syncMenu").hidden ? openSyncMenu() : closeSyncMenu();
  };
  $("#btnRefreshItem").onclick = () => {
    closeSyncMenu();
    doSync({ full: false });
  };
  $("#btnReload").onclick = () => {
    closeSyncMenu();
    doSync({ full: true });
  };
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".sync-btn")) closeSyncMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#syncMenu").hidden) {
      closeSyncMenu();
      $("#btnSyncMenu").focus();
    }
  });

  $("#btnGrant").onclick = async () => {
    try {
      await ensurePermission();
      status(t("st.done"));
    } catch (e) {
      fail(e);
    }
  };
  $("#btnTest").onclick = async () => {
    try {
      await saveSettingsForm();
      await ensurePermission();
      status(t("st.connecting"));
      const me = await jira.myself();
      status(t("st.ok", { name: me.displayName || me.name }));
    } catch (e) {
      fail(e);
    }
  };
  $("#btnDetect").onclick = async () => {
    try {
      await saveSettingsForm();
      await ensurePermission();
      await sync.detectFields();
      renderDetected();
      renderDateFieldSelects();
      renderUserFieldSelects();
      status(t("st.done"));
    } catch (e) {
      fail(e);
    }
  };
  $("#btnBoards").onclick = async () => {
    try {
      await saveSettingsForm();
      await ensurePermission();
      state.boards = await jira.boards();
      renderBoards();
      status(t("st.done"));
    } catch (e) {
      fail(e);
    }
  };
  $("#btnSaveSettings").onclick = () => saveSettingsForm().then(ensureLlmPermission).catch(fail);
  $("#llmProvider").onchange = () => {
    stashLlmFields();
    llmDraft.provider = $("#llmProvider").value;
    showLlmFields();
  };
  $("#btnLlmCheck").onclick = () => checkLlm();
  $("#btnGitlab").onclick = () => loadGitlab();

  // Предварительная конфигурация: файл → поля и системы → эпики (с выгрузкой) → сотрудники.
  const configLog = (line) => {
    const box = $("#configLog");
    box.classList.remove("hidden");
    box.textContent += (box.textContent ? "\n" : "") + line;
    box.scrollTop = box.scrollHeight;
  };
  $("#btnConfigApply").onclick = async () => {
    const file = $("#configFile").files[0];
    if (!file) return;
    $("#configLog").textContent = "";
    try {
      const cfg = configio.parseConfig(await file.text());
      // 0. Адрес Jira из конфига: сразу в настройки (не только в форму), затем разрешение на домен
      //    и проверка подключения по активной сессии — до всего остального.
      if (cfg.baseUrl) {
        $("#baseUrl").value = cfg.baseUrl;
        await settings.save({ baseUrl: cfg.baseUrl });
        configLog(t("cfg.baseUrlSet", { url: cfg.baseUrl }));
      }
      await saveSettingsForm();
      if (!settings.get().baseUrl) throw new jira.JiraError(t("err.noBaseUrl"), 0);
      await ensurePermission();
      configLog(t("st.connecting"));
      const me = await jira.myself();
      configLog(t("st.ok", { name: me.displayName || me.name }));
      // Импорт начинает с чистого листа: вся локальная база, включая профили, и фильтры.
      await db.clearEverything();
      state.selected.clear();
      state.results = [];
      state.filter = { label: "", assignee: "" };
      state.personFilter = null;
      await settings.save({ lastSync: 0, epicAssigneeFilter: "" });
      configLog(t("cfg.wiped"));
      configLog(t("cfg.start"));
      const { addedEpics } = await configio.applyConfig(cfg, { onLog: configLog });
      fillSettingsForm();
      addedEpics.forEach((k) => state.selected.add(k));
      await renderStored();
      renderResults();
      renderSelCount();
      if (addedEpics.length) {
        configLog(t("cfg.syncing"));
        await doSync({ full: true });
      }
      await refreshHeader();
      configLog(t("cfg.done"));
      status(t("cfg.done"));
    } catch (e) {
      configLog(t("cfg.error", { msg: e && e.message ? e.message : e }));
      fail(e);
    }
  };
  $("#btnConfigExport").onclick = async () => {
    try {
      await saveSettingsForm();
      const cfg = await configio.exportConfig();
      const blob = new Blob([JSON.stringify(cfg, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "jira-ohmygant-config.json";
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (e) {
      fail(e);
    }
  };
  $("#btnWipe").onclick = async () => {
    await db.clearAll();
    await settings.save({ lastSync: 0 });
    state.selected.clear();
    await renderStored();
    await refreshHeader();
    status(t("set.wipeDone"));
  };
  $("#btnCalendar").onclick = () => refreshCalendar().catch(fail);

  await workcal.load();
  fillSettingsForm();
  const stored = await renderStored();
  stored.forEach((e) => !e.hidden && state.selected.add(e.key));
  await renderStored();
  renderSelCount();
  renderResults();
  await refreshHeader();
  if (!s.baseUrl) showTab("settings");

  // Автообновление (Б8): фоновый скрипт открывает страницу с #auto или просит обновиться сообщением.
  try {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === "ohmygant-auto-sync") runAutoSync().catch(() => {});
      if (msg && msg.type === "ohmygant-show-summary") showTab("summary");
    });
  } catch {
    // dev-страница без chrome.runtime
  }
  if (location.hash === "#summary") showTab("summary");
  // Справка Control Chart возвращает на его вкладку: ?tab=cc (с &tour=1 — сразу с подсказками).
  const params = new URLSearchParams(location.search);
  if (params.get("tab") === "cc") showTab("cc", { tour: params.has("tour") });
  if (location.hash === "#auto") runAutoSync().catch(() => {});
  else if (s.baseUrl) autoSyncOnOpen().catch(() => {});
  refreshSummaryBadge().catch(() => {});
}

boot().catch(fail);
