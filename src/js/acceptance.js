// Бизнес-заказчики и срок приёмки (US-3): по истории статусов эпиков за год. Заказчик — постановщик
// эпика. Приёмка для прогноза — от первого входа в бизнес-тест (БТ) до первого «Готово» после него,
// в рабочих днях по календарю. Выгрузка раз в сутки, результат — в meta.customers.
import * as db from "./db.js";
import * as jira from "./jira.js";
import * as settings from "./settings.js";
import * as workcal from "./workcal.js";
import { isDoneStatus, classify } from "./status.js";
import { normName } from "./team.js";
import { parseTypeList } from "./flow.js";

// Хранится сырая история статусов и сроков исполнения (разбирается при чтении по текущим настройкам);
// прежние ключи «acceptance», «customers» и «customersRaw» — без истории сроков, формат другой.
const META_KEY = "customersRaw2";
const DAY = 86400000;

// Название статуса для сравнения: без регистра, «ё», лишних и неразрывных пробелов, дефисов и
// подчёркиваний — «Бизнес-тест», «БИЗНЕС  ТЕСТ» и «бизнес тест» — одно и то же.
export const normStatus = (x) => String(x || "").toLowerCase().replace(/ё/g, "е").replace(/[\s\u00a0_\-–—]+/g, " ").trim();

// Статусы бизнес-теста из настроек — через запятую, можно на разных языках («бизнес тест, business test»).
export function btStatuses(s) {
  return parseTypeList(s && s.btStatuses).map(normStatus);
}

// Эпик из ответа Jira с expand=changelog — для экрана «Бизнес-заказчики» и срока приёмки:
//   started — первый переход из «Новой»/«К выполнению» дальше по процессу (начали делать);
//   done — когда перевели в «Готово» (последний вход, если эпик сейчас готов);
//   btDays — сколько рабочих дней эпик пробыл в бизнес-тесте: сумма всех заходов, текущий — по сегодня;
//   btNow — с какого момента эпик сейчас в БТ;
//   start / end / days — приёмка для прогноза: от первого входа в БТ до первого «Готово» после него,
//   включая возвраты на доработку; returned — был возврат.
// shortcut: история изменений из поиска не дочитывается постранично — у эпика переходов статуса
// немного; если Jira начнёт обрезать (больше 100 записей), дочитывать через /issue/{key}?expand=changelog.
//   dues — цепочка сроков исполнения: первый назначенный → … → текущий (ГГГГ-ММ-ДД), dueShifts — переносов.
export function parseEpic(issue, bt, reporterField = "reporter", now = Date.now()) {
  const f = issue.fields || {};
  const isBt = (name) => bt.includes(normStatus(name));
  const isDone = (name) => isDoneStatus(name, "");
  const moves = [];
  const dueMoves = [];
  for (const h of (issue.changelog && issue.changelog.histories) || []) {
    for (const it of h.items || []) {
      if (it.field === "status") moves.push({ at: Date.parse(h.created), to: it.toString });
      if (it.field === "duedate") dueMoves.push({ at: Date.parse(h.created), from: ymdOf(it.from || it.fromString), to: ymdOf(it.to || it.toString) });
    }
  }
  moves.sort((a, b) => a.at - b.at);
  dueMoves.sort((a, b) => a.at - b.at);
  const dues = [];
  for (const m of dueMoves) {
    if (!dues.length && m.from) dues.push(m.from);
    if (m.to && m.to !== dues[dues.length - 1]) dues.push(m.to);
  }
  const due = ymdOf(f.duedate);
  if (due && due !== dues[dues.length - 1]) dues.push(due); // история обрезана или срок без истории
  let started = null;
  let doneAt = null;
  let start = null;
  let end = null;
  let returned = false;
  let btDays = null;
  let open = null;
  for (const m of moves) {
    const cls = classify(m.to, "").id;
    if (started == null && cls !== "new" && cls !== "todo") started = m.at;
    if (open != null && !isBt(m.to)) {
      btDays += workcal.workdaysBetween(open, m.at);
      open = null;
    }
    if (isBt(m.to) && open == null) {
      open = m.at;
      btDays = btDays || 0;
      if (start == null) start = m.at;
    }
    if (start != null && end == null) {
      if (isDone(m.to)) end = m.at;
      else if (!isBt(m.to)) returned = true;
    }
    if (isDone(m.to)) doneAt = m.at;
  }
  const status = (f.status && f.status.name) || "";
  const btNow = open != null && isBt(status) ? open : null;
  if (btNow != null) btDays += workcal.workdaysBetween(btNow, now);
  const rep = f[reporterField] || {};
  return {
    key: issue.key,
    summary: f.summary || "",
    status,
    statusCategory: (f.status && f.status.statusCategory && f.status.statusCategory.key) || "",
    customer: normName(rep.displayName || rep.name || ""),
    customerName: rep.displayName || rep.name || "",
    created: Date.parse(f.created) || null,
    started,
    done: isDoneStatus(status, (f.status && f.status.statusCategory && f.status.statusCategory.key) || "") ? doneAt : null,
    btDays,
    btNow,
    start,
    end,
    returned,
    days: end != null ? workcal.workdaysBetween(start, end) : null,
    dues,
    dueShifts: Math.max(0, dues.length - 1)
  };
}

// Дата из поля или истории Jira («2026-11-20», «2026-11-20 00:00:00.0») → «ГГГГ-ММ-ДД» или "".
const ymdOf = (v) => (String(v || "").match(/\d{4}-\d{2}-\d{2}/) || [""])[0];
// На сколько календарных дней «Готово» позже срока: в день срока — 0, назавтра — 1, раньше — минус.
const daysAfter = (doneMs, ymd) => {
  const d = new Date(doneMs);
  d.setHours(0, 0, 0, 0);
  return Math.round((d - Date.parse(`${ymd}T00:00:00`)) / DAY);
};

// История сроков (reference class forecasting): у готовых эпиков, срок которых переносили не меньше k
// раз, — на сколько календарных дней «Готово» опоздало против k-го срока (минус — раньше) и была ли
// после него ещё перенос. Свой заказчик — если таких эпиков не меньше min, иначе все; мало и так —
// k уменьшается до 0 (все готовые эпики со сроком). Возвращает null, если и тогда меньше min.
export function dueStats(items, customer, k = 0, min = 5) {
  const pick = (list, kk) => list.filter((x) => x.done != null && x.dues && x.dues.length > kk);
  for (let kk = k; kk >= 0; kk--) {
    for (const scope of ["own", "all"]) {
      const list = pick(scope === "own" ? items.filter((x) => x.customer === customer) : items, kk);
      if (list.length < min) continue;
      const residuals = list.map((x) => daysAfter(x.done, x.dues[kk])).sort((a, b) => a - b);
      return {
        k: kk,
        scope,
        n: list.length,
        residuals,
        p50: median(residuals),
        p85: residuals[Math.min(residuals.length - 1, Math.floor(0.85 * residuals.length))],
        again: Math.round((list.filter((x) => x.dues.length > kk + 1).length / list.length) * 100)
      };
    }
  }
  return null;
}

// Приёмка одного эпика: null, если эпик не был в БТ или ушёл из БТ и не дошёл до «Готово».
export function parseAcceptance(issue, bt, reporterField = "reporter", now = Date.now()) {
  const r = parseEpic(issue, bt, reporterField, now);
  if (r.start == null) return null;
  if (r.end == null && r.btNow == null) return null;
  return r;
}

// Выгрузка раз в сутки (force — сейчас): все эпики, обновлённые за год (или за «Историю приёмок»,
// если она длиннее), с историей статусов. Экран «Бизнес-заказчики» показывает их все, прогноз берёт
// приёмки (days) и эпики, которые сейчас в БТ (btNow).
// Хранится только нужное: поля эпика и переходы статусов. Разбор — при каждом чтении, по текущим
// «Статусам бизнес-теста»: правка настройки действует сразу, без новой выгрузки.
const slim = (i, reporterField) => {
  const f = i.fields || {};
  const rep = f[reporterField] || {};
  return {
    key: i.key,
    fields: {
      summary: f.summary || "",
      created: f.created || "",
      duedate: f.duedate || "",
      status: { name: (f.status && f.status.name) || "", statusCategory: { key: (f.status && f.status.statusCategory && f.status.statusCategory.key) || "" } },
      [reporterField]: { displayName: rep.displayName || "", name: rep.name || "" }
    },
    changelog: {
      histories: ((i.changelog && i.changelog.histories) || [])
        .map((h) => ({
          created: h.created,
          items: (h.items || [])
            .filter((it) => it.field === "status" || it.field === "duedate")
            .map((it) => (it.field === "status" ? { field: "status", toString: it.toString } : { field: "duedate", from: it.from || "", to: it.to || "", fromString: it.fromString || "", toString: it.toString || "" }))
        }))
        .filter((h) => h.items.length)
    }
  };
};

export async function load({ force = false, now = Date.now(), onPage = null } = {}) {
  const s = settings.get();
  const bt = btStatuses(s);
  const reporterField = (s.fields && s.fields.epicReporter) || "reporter";
  let row = await db.metaGet(META_KEY);
  if (force || !row || now - row.at >= DAY || row.reporterField !== reporterField) {
    const days = Math.max(365, Math.round((Number(s.btHistoryMonths) || 18) * 30.4));
    const jql = `issuetype = Epic AND updated >= -${days}d ORDER BY updated DESC`;
    const issues = await jira.search(jql, ["summary", "status", "created", "duedate", reporterField], onPage, ["changelog"], 50);
    row = { at: now, reporterField, raw: issues.map((i) => slim(i, reporterField)) };
    await db.metaSet(META_KEY, row);
  }
  return row.raw.map((i) => parseEpic(i, bt, row.reporterField, now));
}

// Статусы, которые встречались в истории выгруженных эпиков, — подсказка, если бизнес-тест не найден.
export async function seenStatuses() {
  const row = await db.metaGet(META_KEY);
  const out = new Set();
  for (const i of (row && row.raw) || []) for (const h of i.changelog.histories) for (const it of h.items) if (it.field === "status" && it.toString) out.add(it.toString);
  return [...out].sort((a, b) => a.localeCompare(b, "ru"));
}

// Когда выгружали в последний раз (для экрана).
export async function loadedAt() {
  const row = await db.metaGet(META_KEY);
  return row ? row.at : null;
}

const percentile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : null);

// Верхняя граница выбросов по Тьюки: Q3 + 1,5 × (Q3 − Q1). Меньше 4 значений — без границы.
export function tukeyCap(list) {
  if (list.length < 4) return Infinity;
  const s = [...list].sort((a, b) => a - b);
  const q1 = percentile(s, 25);
  const q3 = percentile(s, 75);
  return Math.ceil(q3 + 1.5 * (q3 - q1));
}

// Статистика заказчика: его завершённые приёмки и общие (все заказчики). Выбросы (дольше границы
// Тьюки) считаются как граница: эпик, полгода простоявший в БТ, скорее отложен, чем принимался, —
// без этого единичные такие эпики решают P95 срока.
export function customerStats(items, customer) {
  const done = items.filter((x) => x.days != null);
  const own = done.filter((x) => x.customer === customer);
  const ownDays = own.map((x) => x.days);
  const allDays = done.map((x) => x.days);
  const cap = tukeyCap(ownDays);
  const allCap = tukeyCap(allDays);
  const capped = ownDays.map((d) => Math.min(d, cap));
  const sorted = [...capped].sort((a, b) => a - b);
  return {
    n: own.length,
    median: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    returnRate: own.length ? own.filter((x) => x.returned).length / own.length : null,
    outliers: ownDays.filter((d) => d > cap).length,
    cap: Number.isFinite(cap) ? cap : null,
    own: capped,
    all: allDays.map((d) => Math.min(d, allCap))
  };
}

// Медиана отсортированного списка: при чётном числе — среднее двух средних.
const median = (sorted) => {
  if (!sorted.length) return null;
  const m = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[m] : Math.round(((sorted[m - 1] + sorted[m]) / 2) * 10) / 10;
};
const avg = (list) => (list.length ? Math.round((list.reduce((n, x) => n + x, 0) / list.length) * 10) / 10 : null);

// Экран «Бизнес-заказчики»: эпики за последний год (созданные, готовые за год или ещё не готовые),
// сгруппированные по заказчику, со сводкой ожидания в БТ. Заказчики — по алфавиту.
export function customersReport(items, now = Date.now()) {
  const yearAgo = now - 365 * DAY;
  const inYear = items.filter((x) => (x.created != null && x.created >= yearAgo) || (x.done != null && x.done >= yearAgo) || (x.done == null && !isDoneStatus(x.status, x.statusCategory)));
  const groups = new Map();
  for (const x of inYear) {
    const k = x.customer || "";
    if (!groups.has(k)) groups.set(k, { customer: k, name: x.customerName, epics: [] });
    groups.get(k).epics.push(x);
  }
  const out = [];
  for (const g of groups.values()) {
    const finished = g.epics.filter((x) => x.btDays != null && x.btNow == null).map((x) => x.btDays).sort((a, b) => a - b);
    const toDone = g.epics.filter((x) => x.days != null).map((x) => x.days).sort((a, b) => a - b);
    const now_ = g.epics.filter((x) => x.btNow != null);
    g.epics.sort((a, b) => (b.started || b.created || 0) - (a.started || a.created || 0));
    out.push({
      ...g,
      summary: {
        epics: g.epics.length,
        done: g.epics.filter((x) => x.done != null).length,
        bt: finished.length,
        btMedian: median(finished),
        btAvg: avg(finished),
        btMax: finished.length ? finished[finished.length - 1] : null,
        toDoneMedian: median(toDone),
        returned: g.epics.filter((x) => x.returned).length,
        inBt: now_.length,
        inBtMax: now_.length ? Math.max(...now_.map((x) => x.btDays)) : null,
        // Переносы срока: в среднем на эпик со сроком; опоздание готовых против первого срока (дни).
        dueShiftsAvg: avg(g.epics.filter((x) => x.dues && x.dues.length).map((x) => x.dueShifts)),
        overrunMedian: median(g.epics.filter((x) => x.done != null && x.dues && x.dues.length).map((x) => daysAfter(x.done, x.dues[0])).sort((a, b) => a - b))
      }
    });
  }
  return out.sort((a, b) => (a.name || "яяя").localeCompare(b.name || "яяя", "ru"));
}

// Выборка срока приёмки живёт рядом с прогнозом портфеля (считается в фоновом потоке).
export { acceptanceSampler } from "./portfolio.js";
