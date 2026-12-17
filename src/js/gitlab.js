// Активность в GitLab для «По людям»: дни с коммитами в основных ветках за 12 недель, влитые MR и место
// среди людей той же роли. В базе — сырьё (автор → дни), с людьми сопоставляется при чтении: правка
// логина, роли или «Соответствий авторов» действует без новой выгрузки.
// Считаются дни, а не коммиты: число коммитов зависит от привычек и squash.
import * as db from "./db.js";
import * as settings from "./settings.js";
import { mondayOf } from "./flow.js";
import { ymd } from "./workcal.js";
import { normName } from "./team.js";
import { t } from "./i18n.js";

const META_KEY = "gitlabActivity";
const FORMAT = 2; // 2 — у автора есть репозитории; прежняя выгрузка загрузится заново
const DAY = 86400000;
const PER_PAGE = 100;
const PARALLEL = 5;
const RETRY_MS = 3600000; // после неудачи — не чаще раза в час: без VPN GitLab недоступен
export const WEEKS = 12;

const baseUrl = (s = settings.get()) => String(s.gitlabUrl || "").trim().replace(/\/+$/, "");
export const configured = (s = settings.get()) => !!(settings.originOf(baseUrl(s)) && s.gitlabToken);
export const originPattern = (s = settings.get()) => `${settings.originOf(baseUrl(s))}/*`;

async function request(path, params) {
  const s = settings.get();
  const fail = (msg, code = 0) => Object.assign(new Error(`GitLab: ${msg}`), { code });
  let res;
  let body;
  try {
    res = await fetch(`${baseUrl(s)}/api/v4${path}?${new URLSearchParams(params)}`, {
      headers: { Authorization: `Bearer ${s.gitlabToken}` },
      credentials: "omit",
      signal: AbortSignal.timeout((Number(s.requestTimeoutSec) || 30) * 1000)
    });
    body = await res.text();
  } catch {
    throw fail(t("git.network"));
  }
  if (res.status === 401) throw fail(t("git.auth"), 401);
  if (!res.ok) throw fail(`HTTP ${res.status}`, res.status);
  try {
    return JSON.parse(body);
  } catch {
    throw fail(t("git.notJson")); // вместо API ответила форма входа
  }
}

async function pages(path, params) {
  const out = [];
  for (let page = 1; ; page++) {
    const list = await request(path, { ...params, per_page: PER_PAGE, page });
    out.push(...list);
    if (list.length < PER_PAGE) return out;
  }
}

// Выгрузка целиком, а не с прошлого раза: ветку со старыми коммитами могут влить сегодня. Репозиторий,
// закрытый для токена, попадает в failed; сеть, вход или лимит запросов обрывают всё — прежние данные целы.
export async function load({ now = Date.now(), onProgress = () => {} } = {}) {
  const from = new Date(mondayOf(now));
  from.setDate(from.getDate() - (WEEKS - 1) * 7);
  const iso = from.toISOString();
  const since = ymd(from.getTime());
  const projects = (await pages("/projects", { last_activity_after: iso, simple: true, order_by: "id", sort: "asc" })).filter((p) => p.default_branch);
  const lists = [];
  const failed = [];
  let next = 0;
  let read = 0;
  const worker = async () => {
    while (next < projects.length) {
      const i = next++;
      const p = projects[i];
      try {
        lists[i] = await pages(`/projects/${p.id}/repository/commits`, { since: iso });
      } catch (e) {
        if (e.code !== 403 && e.code !== 404) {
          next = projects.length;
          throw e;
        }
        failed.push(p.path_with_namespace);
      }
      onProgress(++read, projects.length);
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  // Форк содержит те же коммиты: они засчитываются более раннему репозиторию — он идёт первым.
  const seen = new Set();
  const authors = new Map();
  projects.forEach((p, i) => {
    for (const c of lists[i] || []) {
      const day = String(c.authored_date || "").slice(0, 10); // день автора: rebase его не меняет
      if (seen.has(c.id) || (c.parent_ids || []).length > 1 || day < since) continue;
      seen.add(c.id);
      const email = String(c.author_email || "").trim().toLowerCase();
      const key = `${email}|${normName(c.author_name)}`;
      if (!authors.has(key)) authors.set(key, { email, name: c.author_name || "", days: {}, repos: {} });
      const a = authors.get(key);
      a.days[day] = (a.days[day] || 0) + 1;
      a.repos[p.path_with_namespace] = (a.repos[p.path_with_namespace] || 0) + 1;
    }
  });
  const mrs = new Map();
  for (const m of await pages("/merge_requests", { scope: "all", state: "merged", updated_after: iso })) {
    if (!m.author || !m.merged_at || Date.parse(m.merged_at) < from.getTime()) continue;
    const login = m.author.username.toLowerCase();
    if (!mrs.has(login)) mrs.set(login, { login, name: m.author.name || "", n: 0 });
    mrs.get(login).n += 1;
  }
  const row = { format: FORMAT, at: now, url: baseUrl(), since, projects: projects.length, failed, authors: [...authors.values()], mrs: [...mrs.values()] };
  await db.metaSet(META_KEY, row);
  return row;
}

// Выгрузка этого GitLab или null (не подключён, ещё не загружали, адрес или формат сменились).
export async function stored() {
  const row = configured() ? await db.metaGet(META_KEY) : null;
  return row && row.format === FORMAT && row.url === baseUrl() ? row : null;
}

// Раз в сутки, если разрешение на домен уже выдано. true — данные обновились.
let triedAt = 0;
export async function maybeRefresh(now = Date.now()) {
  if (!configured() || now - triedAt < RETRY_MS) return false;
  const row = await stored();
  if (row && now - row.at < DAY) return false;
  if (!(await chrome.permissions.contains({ origins: [originPattern()] }))) return false;
  triedAt = now;
  await load({ now });
  return true;
}

// «почта = логин» построчно → Map.
export function parseAliases(text) {
  const out = new Map();
  for (const line of String(text || "").split("\n")) {
    const [email, login] = line.split("=").map((x) => x.trim().toLowerCase());
    if (email && login) out.set(email, login);
  }
  return out;
}

// Выгрузка + люди (team.mergeProfiles) → активность по нормализованному имени и авторы без пары.
// Автор — это человек, если совпал логин (соответствие, почта до @, имя учётной записи GitLab) или имя:
// все слова подписи коммита есть в имени ровно одного человека.
export function activity(row, people, aliasText = "") {
  const aliases = parseAliases(aliasText);
  const byLogin = new Map(people.filter((p) => p.login).map((p) => [p.login.toLowerCase(), p]));
  const accounts = new Map(row.mrs.map((m) => [normName(m.name), m.login]));
  const words = people.map((p) => ({ p, set: new Set(p.name.split(" ")) }));
  const byWords = (name) => {
    const w = normName(name).split(" ");
    const hit = w.length > 1 ? words.filter((x) => w.every((y) => x.set.has(y))) : [];
    return hit.length === 1 ? hit[0].p : null;
  };
  const personOf = (a) =>
    aliases.has(a.email)
      ? byLogin.get(aliases.get(a.email))
      : byLogin.get(a.email.split("@")[0].replace(/^\d+-/, "")) || byLogin.get(accounts.get(normName(a.name))) || byWords(a.name);

  const days = new Map();
  const unmatched = [];
  for (const a of row.authors) {
    const p = personOf(a);
    const commits = Object.values(a.days).reduce((n, x) => n + x, 0);
    if (!p) {
      unmatched.push({ email: a.email, name: a.name, commits });
      continue;
    }
    if (!days.has(p.name)) days.set(p.name, { days: new Set(), commits: 0, repos: new Map() });
    const d = days.get(p.name);
    d.commits += commits;
    for (const day of Object.keys(a.days)) d.days.add(day);
    for (const [path, n] of Object.entries(a.repos)) d.repos.set(path, (d.repos.get(path) || 0) + n);
  }
  const mrOf = new Map(row.mrs.map((m) => [m.login, m.n]));
  const byPerson = new Map();
  for (const p of people) {
    const d = days.get(p.name) || { days: new Set(), commits: 0, repos: new Map() };
    const weeks = new Array(WEEKS).fill(0);
    let total = 0;
    for (const day of d.days) {
      const i = Math.floor((Date.parse(day) - Date.parse(row.since)) / (7 * DAY));
      if (i < 0 || i >= WEEKS) continue; // часы автора спешат
      weeks[i] += 1;
      total += 1;
    }
    const repos = [...d.repos].map(([path, n]) => ({ path, n, url: `${row.url}/${path}` })).sort((a, b) => b.n - a.n || a.path.localeCompare(b.path));
    byPerson.set(p.name, { repos, weeks, days: total, commits: d.commits, mr: mrOf.get((p.login || "").toLowerCase()) || 0, role: p.role || "", place: 0, of: 0 });
  }
  // Место — среди людей той же роли, у кого есть коммиты; уволенные не в счёт. Поровну — место одно.
  for (const p of people) {
    const a = byPerson.get(p.name);
    if (!a.role || !a.days || p.status === "fired") continue;
    const peers = people.filter((x) => x.role === p.role && x.status !== "fired").map((x) => byPerson.get(x.name).days).filter(Boolean);
    a.of = peers.length;
    a.place = 1 + peers.filter((n) => n > a.days).length;
  }
  return { byPerson, unmatched: unmatched.sort((a, b) => b.commits - a.commits) };
}
