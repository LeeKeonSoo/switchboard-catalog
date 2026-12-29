import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { readRuns, saveRuns, recordRun, observe } from "./quality.mjs";
import { checkPage } from "./store.mjs";
import {
  chooseQueued,
  gatherCandidates,
  publicLists,
  repository,
  supplementalIndex,
} from "./discovery.mjs";
import { skillDirectory } from "./skill-directory.mjs";
const exec = promisify(execFile);
const helper = fileURLToPath(
  new URL("../../target/release/catalog-source", import.meta.url),
);
const interval = 21600,
  day = (t) => Math.floor(t / 86400),
  lower = (s) => s.toLowerCase();
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const repo = /^[A-Za-z0-9_][\w.-]{0,127}\/[A-Za-z0-9_][\w.-]{0,127}$/;
const safeText = (s, n) =>
  typeof s === "string" &&
  s.length <= n &&
  !/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(s);

function mergeHints(primary = [], secondary = []) {
  const rows = new Map();
  for (let i = 0; i < 50 && rows.size < 50; i++) {
    for (const row of [primary[i], secondary[i]]) {
      if (repository(row?.id) && !rows.has(lower(row.id)))
        rows.set(lower(row.id), row);
      if (rows.size === 50) break;
    }
  }
  return [...rows.values()];
}
export async function lookup(kind, term, slug = "") {
  // No service tokens, user home, shell or repository commands in the helper.
  const { stdout } = await exec(helper, [kind, term, slug], {
    timeout: 180000,
    maxBuffer: 7 * 1024 * 1024,
    env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
  });
  return JSON.parse(stdout);
}

export function selectSources(state, listing, at) {
  const known = new Set(state.pages.map((p) => lower(p.repo)));
  const selected = [];
  function pick(lane) {
    const fresh = lane === "fresh";
    for (const r of (fresh ? listing.fresh : listing.rows).slice(0, 50)) {
      if (
        !r ||
        !repo.test(r.id) ||
        !count(r.stars) ||
        known.has(lower(r.id)) ||
        state.retry[lower(r.id)] > at
      )
        continue;
      const created = Date.parse(r.date) / 1000;
      if (
        fresh
          ? !Number.isFinite(created) ||
            day(created) < day(at) - 6 ||
            created > at + 300
          : r.stars < 10
      )
        continue;
      known.add(lower(r.id));
      selected.push({ id: r.id, lane });
      return;
    }
  }
  pick("popular");
  pick("fresh");
  if (selected.length < 2) pick("popular");
  if (selected.length < 2) pick("fresh");
  return selected;
}

function observations(old, page) {
  const records = new Map();
  for (const pub of [old, page].filter(Boolean)) {
    const current = { repo: pub.repo, stars: pub.stars, time: pub.time };
    for (const o of [
      ...(pub.observations ?? []),
      current,
      ...pub.rows.flatMap((r) => (r.project ? [r.project] : [])),
    ]) {
      if (day(o.time) < day(page.time) - 7) continue;
      const k = lower(o.repo) + "@" + day(o.time);
      if ((records.get(k)?.time ?? 0) < o.time) records.set(k, o);
    }
  }
  return [...records.values()].sort((a, b) => b.time - a.time).slice(0, 48);
}

export function mergeSource(old, raw, id, at, lane) {
  if (
    !raw ||
    lower(raw.repo) !== lower(id) ||
    !count(raw.ownerId) ||
    !raw.ownerId ||
    !count(raw.repoId) ||
    !raw.repoId
  )
    throw Error("invalid identity");
  if (
    old &&
    (raw.ownerId !== old.ownerId || (old.repoId && raw.repoId !== old.repoId))
  ) {
    return { ...old, blocked: true, checked: at };
  }
  if (
    raw.unchanged &&
    (!old ||
      raw.commit !== old.commit ||
      old.blocked ||
      old.rows.some((r) => r.linkedRepo))
  )
    throw Error("unconfirmed pin");
  const page = raw.unchanged
    ? { ...old, time: raw.time, stars: raw.stars, repoId: raw.repoId }
    : { ...raw };
  checkPage(page);
  if (page.time > at + 1800 || page.time < (old?.time ?? 0))
    throw Error("invalid observation time");
  page.avatar ??= old?.avatar;
  if (!raw.unchanged) page.inspectionVersion = 3;
  page.checked = at;
  page.lane = old?.lane ?? lane;
  if (old?.discoveredBy) page.discoveredBy = old.discoveredBy;
  page.observations = observations(old, page);
  const current = new Set(page.rows.map((r) => lower(r.folder)));
  const prior = [
    ...(old?.rows ?? []),
    ...(old?.history ?? []),
    ...(old?.unlisted ?? []).map((folder) => ({ folder, name: "" })),
  ];
  const history = new Map();
  for (const p of prior) {
    const k = lower(p.folder);
    if (current.has(k) || history.has(k)) continue;
    const { folder, name, package: pkg, foundAt, newPath } = p;
    history.set(k, { folder, name, package: pkg, foundAt, newPath });
    if (history.size === 512) break;
  }
  page.history = [...history.values()];
  page.rows = page.rows.map((r) => {
    const prev =
      prior.find((x) => lower(x.folder) === lower(r.folder)) ??
      prior.find(
        (x) =>
          x.package === r.package ||
          (x.name === r.name && !current.has(lower(x.folder))),
      );
    const origin =
      prev && prev.name === r.name && prev.folder === r.folder
        ? prev.installs
        : undefined;
    return {
      ...r,
      foundAt: prev ? prev.foundAt : at,
      newPath: prev ? prev.newPath : !!old && old.commit !== page.commit,
      installs: origin,
    };
  });
  return page;
}

// Only obtain the official all-time counts, never infer them from a Star,
// hourly chart, number of files, or a same-named skill in another project.
export { sourceCounts as fetchInstalls } from "../metrics/api/installs.mjs";

export function remoteMetrics(host, token, request = fetch) {
  if (!host && !token) return undefined;
  if (
    !/^[a-z0-9-]+\.vercel\.app$/.test(host ?? "") ||
    !token ||
    token.length < 32
  )
    throw Error("Invalid metrics relay configuration");
  return async (source) => {
    if (!repo.test(source)) throw Error("Invalid repository");
    const res = await request("https://" + host + "/api/installs", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(45000),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify({ source }),
    });
    if (!res.ok) throw Error("Metrics relay HTTP " + res.status);
    const data = await res.json();
    if (
      data.source !== source ||
      !Array.isArray(data.rows) ||
      data.rows.length > 800
    )
      throw Error("Invalid metrics response");
    return data.rows;
  };
}

export function attachInstalls(page, items, at) {
  const rows = page.rows.map((row) => {
    const id = lower(page.repo) + "/" + row.name;
    const hits = items.filter(
      (o) => typeof o?.id === "string" && lower(o.id) === id,
    );
    let installs;
    const v = hits[0];
    if (
      hits.length === 1 &&
      page.rows.filter((x) => x.name === row.name).length === 1 &&
      v.sourceType === "github" &&
      typeof v.source === "string" &&
      lower(v.source) === lower(page.repo) &&
      v.slug === row.name &&
      (v.isDuplicate === undefined || v.isDuplicate === false) &&
      count(v.installs)
    ) {
      const points = (row.installs?.points ?? []).filter(
        (p) => day(p.time) >= day(at) - 7 && day(p.time) < day(at),
      );
      const last = row.installs?.points.at(-1);
      // Do not clear a hold just because two successive readings repeat a spike.
      const held =
        !!row.installs?.held ||
        (!!last &&
          v.installs > last.value * 10 &&
          v.installs - last.value >= 1000);
      installs = {
        id,
        points: [...points, { time: at, value: v.installs }],
        held,
      };
    }
    return { ...row, installs };
  });
  return { ...page, rows };
}

// Keep shelf space for longtime popular sources and recently discovered skills.
// A held identity remains held even after many unrelated repositories arrive.
export function retainPublishers(byId, retry, at, limit = 69) {
  if (byId.size <= limit) return;
  const fixed = new Set(
    [...byId].filter(([, p]) => !p.lane || p.blocked).map(([id]) => id),
  );
  const rotating = [...byId].filter(([id]) => !fixed.has(id));
  const available = Math.max(0, limit - fixed.size);
  const detectedAt = (p) =>
    Math.max(0, ...p.rows.map((row) => row.foundAt ?? 0));
  const popular = rotating
    .slice()
    .sort(([, a], [, b]) => b.stars - a.stars || detectedAt(b) - detectedAt(a));
  const recent = rotating
    .slice()
    .sort(([, a], [, b]) => detectedAt(b) - detectedAt(a) || b.stars - a.stars);
  for (const [id] of popular.slice(0, Math.ceil(available / 2))) fixed.add(id);
  for (const [id] of recent) {
    if (fixed.size >= limit) break;
    fixed.add(id);
  }
  for (const [id] of rotating) {
    if (fixed.has(id)) continue;
    byId.delete(id);
    retry[id] = at + 604800;
  }
}

export function registry(rows) {
  if (!Array.isArray(rows)) throw Error("incomplete registry");
  const unique = new Map();
  for (const r of rows.slice(0, 40)) {
    if (
      !repo.test(r?.id) ||
      !safeText(r.desc, 640) ||
      !safeText(r.version, 128) ||
      !r.version ||
      !safeText(r.updated, 80) ||
      !Array.isArray(r.routes) ||
      !r.routes.every((s) => safeText(s, 1024)) ||
      (r.repo != null && !repo.test(r.repo))
    )
      continue;
    unique.set(lower(r.id), {
      id: r.id,
      desc: r.desc,
      version: r.version,
      updated: r.updated,
      routes: r.routes.slice(0, 16),
      repo: r.repo ?? undefined,
    });
  }
  if (!unique.size) throw Error("empty registry");
  return [...unique.values()];
}

const collectionTerms = JSON.parse(
  readFileSync(new URL("../../src/collections.json", import.meta.url)),
)
  .map((entry) => entry.connector)
  .filter((s) => typeof s === "string" && /^[a-z0-9.-]{2,60}$/i.test(s));

export async function registryBatch(read, pages, turn, limit = 40) {
  // Only use public discovery inputs. Do not query the server with personal searches.
  const active = pages.filter((p) => !p.blocked && p.rows.length);
  const newest = active.findLast((p) => p.lane);
  const popular = active.sort((a, b) => b.stars - a.stars)[
    turn % active.length
  ];
  const terms = new Set([
    ...[...new Set(collectionTerms)].slice(0, 4),
    ...[newest, popular]
      .filter(Boolean)
      .map((p) => lower(p.repo.split("/")[0]))
      .filter((s) => /^[a-z0-9-]{2,39}$/.test(s)),
  ]);
  const repos = new Set(active.map((p) => lower(p.repo)));
  const groups = [];
  const get = async (term) => {
    const data = await read("mcp", term);
    if (data.partial || !Array.isArray(data.rows))
      throw Error("partial response");
    if (!data.rows.length) return [];
    const priority = (r) =>
      (term &&
      (lower(r.repo ?? "").startsWith(term + "/") ||
        lower(r.id).split("/")[0].split(".").includes(term))
        ? 8
        : 0) +
      (repos.has(lower(r.repo ?? "")) ? 4 : 0) +
      (term && lower(r.id).split("/")[1] === term ? 2 : 0) +
      (r.repo ? 1 : 0);
    return registry(data.rows).sort((a, b) => priority(b) - priority(a));
  };
  for (const term of terms) groups.push(await get(term));
  const batch = new Map();
  // Keep the signed envelope bounded even when every route is long.
  let remaining = 650 * 1024;
  const add = (r) => {
    const key = lower(r.id);
    if (batch.has(key)) return;
    const size = Buffer.byteLength(JSON.stringify(r)) + 1;
    if (size <= remaining) {
      batch.set(key, r);
      remaining -= size;
    }
  };
  for (let i = 0; i < 40; i++) {
    for (const group of groups) {
      const r = group[i];
      if (r) add(r);
      if (batch.size === limit) return [...batch.values()];
    }
  }
  if (batch.size < limit) {
    for (const r of await get("")) {
      add(r);
      if (batch.size === limit) break;
    }
  }
  if (!batch.size) throw Error("empty registry");
  return [...batch.values()];
}

export async function collect(
  store,
  {
    at = Math.floor(Date.now() / 1000),
    read = lookup,
    metrics,
    recover = [],
    force = false,
    index = read === lookup ? supplementalIndex : undefined,
    lists = read === lookup ? publicLists : undefined,
    directory = read === lookup ? skillDirectory : undefined,
  } = {},
) {
  const state = store.read();
  const report = {
    attempts: [],
    popular: 0,
    fresh: 0,
    checked: 0,
    sparse: 0,
    starSamples: 0,
    indexed: 0,
    unchanged: 0,
    held: 0,
    excluded: 0,
    failed: 0,
    mcp: 0,
    metrics: 0,
    partial: false,
    discovery: {
      found: {},
      signals: {},
      admitted: {},
      queued: 0,
      attempted: {},
      indexed: {},
      unavailable: [],
    },
  };
  if (!force && state.next > at)
    return { ...report, status: "cooldown", revision: state.revision };
  const byId = new Map(state.pages.map((p) => [lower(p.repo), p]));
  state.retry = Object.fromEntries(
    Object.entries(state.retry).filter(([, t]) => t > at),
  );
  let choices = [],
    reserves = [],
    sourceRows = {};
  const requests = [
    () => read("catalog", String(state.turn)),
    () =>
      index && !(state.indexNotBefore > at) ? index(state.turn, at) : undefined,
    () => lists?.(state.turn),
    () => directory?.(state.turn),
  ];
  const attempts = await Promise.allSettled(
    requests.map(async (load) => load()),
  );
  const [github, market, community, directoryResult] = attempts;
  const newer = new Set();
  const include = (key, current, incoming) => {
    const observed = mergeHints([], incoming);
    report.discovery.signals[key] = observed.length;
    for (const row of observed) newer.add(lower(row.id));
    return mergeHints(current, observed);
  };
  if (
    github.status === "fulfilled" &&
    Array.isArray(github.value?.rows) &&
    Array.isArray(github.value?.fresh)
  ) {
    const listing = github.value;
    choices = selectSources(state, listing, at);
    // Two backup attempts can go to the same lane if its top two
    // projects both exceed the source limit. Never add extra API searches.
    for (let i = 0; i < 2; i++) {
      const seen = [...choices, ...reserves].map(({ id }) => ({ repo: id }));
      const extra = selectSources(
        { ...state, pages: [...state.pages, ...seen] },
        listing,
        at,
      );
      reserves.push(...extra);
    }
    report.partial = !!listing.partial;
    report.popular = listing.rows.length;
    report.fresh = listing.fresh.length;
    sourceRows = { ...listing.channels };
    if (Array.isArray(listing.repositoryMetadata)) {
      const channel = state.turn < 6 ? "emerging" : "field";
      sourceRows[channel] = include(
        "repositoryMetadata",
        sourceRows[channel],
        listing.repositoryMetadata,
      );
    }
  } else {
    report.failed++;
    report.partial = true;
    report.discovery.unavailable.push("github");
  }
  for (const [channel, result] of [
    ["index", market],
    ["community", community],
  ]) {
    const value = result.status === "fulfilled" ? result.value : undefined;
    if (value?.rows) sourceRows[channel] = value.rows;
    if (channel === "index" && value?.reopen > at)
      state.indexNotBefore = value.reopen;
    if (result.status === "rejected" || value?.partial) {
      report.partial = true;
      report.discovery.unavailable.push(channel);
    }
  }
  const additional =
    directoryResult.status === "fulfilled" && directoryResult.value;
  if (Array.isArray(additional?.rows)) {
    sourceRows.index = include(
      "skillDirectory",
      sourceRows.index,
      additional.rows,
    );
  }
  if (directoryResult.status === "rejected" || additional?.partial) {
    report.partial = true;
    report.discovery.unavailable.push("skillDirectory");
  }
  if (state.indexNotBefore <= at) delete state.indexNotBefore;
  const known = new Set(byId.keys());
  const pending = gatherCandidates(
    state.candidateQueue ?? [],
    known,
    sourceRows,
    at,
    state.retry,
  );
  report.discovery.found = pending.found;
  report.discovery.admitted = pending.admitted;
  const older = state.pages
    .filter(
      (p) =>
        (p.checked ?? p.time) <= at - interval && !state.retry[lower(p.repo)],
    )
    .sort((a, b) => (a.checked ?? a.time) - (b.checked ?? b.time))
    .slice(0, 6)
    .map((old) => ({ id: old.repo, old }));
  let success = 0;
  const repairs = [...new Set(recover.map(lower))]
    .filter(
      (id) => repo.test(id) && !byId.has(id) && Object.hasOwn(state.retry, id),
    )
    .slice(0, 3)
    .map((id) => ({ id, lane: "popular", recovery: true }));
  const reserved = [...repairs, ...choices].map(({ id }) => id);
  // Use up to one additional check for a recent admission from the new sources;
  // keep the other two rotating FIFO checks and the existing total of eight.
  const priority = chooseQueued(
    pending.queue.filter(
      ({ id, first }) => first === at && newer.has(lower(id)),
    ),
    state.turn,
    state.retry,
    at,
    reserved,
    1,
  );
  const discovery = [
    ...priority,
    ...chooseQueued(pending.queue, state.turn, state.retry, at, [
      ...reserved,
      ...priority.map(({ id }) => id),
    ]),
  ];
  const hints = new Map(pending.queue.map((item) => [lower(item.id), item]));
  // Keep the eight-repository budget. Protect existing publishers' refreshes
  // by dropping a supplemental attempt before cutting below two revisits.
  const extra = discovery.slice(
    0,
    Math.max(
      0,
      8 - repairs.length - choices.length - Math.min(older.length, 2),
    ),
  );
  const queue = [...repairs, ...choices, ...extra, ...older];
  const processed = new Set();
  let rateLimited = false;
  let remainingBackups = 2;
  function replace(lane) {
    if (remainingBackups === 0) return;
    const i = reserves.findIndex(
      (r) => r.lane === lane && !queue.some((q) => lower(q.id) === lower(r.id)),
    );
    const olderAt = queue.findIndex((r) => r.old);
    if (i < 0) return;
    remainingBackups--;
    queue.splice(
      olderAt >= 0 ? olderAt : queue.length,
      0,
      ...reserves.splice(i, 1),
    );
  }
  for (const { id, old, lane, recovery, channel } of queue) {
    if (report.checked >= 8) break;
    report.checked++;
    const key = lower(id);
    const route = channel ?? (lane ? "topic" : undefined);
    if (route)
      report.discovery.attempted[route] =
        (report.discovery.attempted[route] ?? 0) + 1;
    const attempt = lane ? { lane, outcome: "failed" } : undefined;
    if (attempt) report.attempts.push(attempt);
    try {
      const pin =
        old &&
        old.inspectionVersion === 3 &&
        !old.blocked &&
        !old.rows.some((r) => r.linkedRepo)
          ? old.commit
          : "";
      const data = await read("sync_publisher", id, pin);
      const page = mergeSource(old, data, id, at, lane);
      if (recovery && page.stars < 10) throw Error("No longer popular");
      if (data.sparse) report.sparse++;
      if (page.blocked) report.held++;
      processed.add(key);
      if (!old && !page.rows.length) {
        state.retry[key] = at + 604800;
        report.excluded++;
        if (attempt) {
          attempt.outcome = "excluded";
          replace(lane);
        }
        continue;
      }
      if (data.unchanged) report.unchanged++;
      if (!old) {
        report.indexed++;
        const sources = [
          ...new Set([route, ...(hints.get(key)?.via ?? [])].filter(Boolean)),
        ];
        if (sources.length) page.discoveredBy = sources;
        if (route)
          report.discovery.indexed[route] =
            (report.discovery.indexed[route] ?? 0) + 1;
      }
      if (attempt) {
        attempt.outcome = "indexed";
        const created = Date.parse(page.created) / 1000;
        if (Number.isFinite(created) && created > 0 && created <= at)
          attempt.age = Math.floor(at - created);
      }
      delete state.retry[key];
      byId.set(key, page);
      success++;
    } catch (e) {
      const throttled = /\((403|429)\)/.test(String(e));
      state.retry[key] = at + (old || throttled ? interval : 2 * 86400);
      report.failed++;
      if (attempt) {
        attempt.reason = throttled
          ? "rate-limit"
          : /제한 초과|너무 많|512개/.test(String(e))
            ? "limit"
            : /전송|\(200\)|\(000\)/.test(String(e))
              ? "transfer"
              : "unavailable";
      }
      if (throttled) {
        rateLimited = true;
        break;
      }
      // Keep an existing hint so the retry can run after its source rotates.
      if (attempt) replace(lane);
    }
  }
  state.candidateQueue = pending.queue.filter(
    ({ id }) => !processed.has(lower(id)) && !byId.has(lower(id)),
  );
  report.discovery.queued = state.candidateQueue.length;
  retainPublishers(byId, state.retry, at);
  try {
    state.mcps = await registryBatch(read, [...byId.values()], state.turn, 120);
    state.mcpTime = at;
    report.mcp = state.mcps.length;
    success++;
  } catch {
    report.failed++;
  }
  // Reserve metadata-only requests for daily Star comparisons. These do
  // not renew the timestamp of the last successful package inspection.
  if (!rateLimited) {
    const targets = new Map();
    for (const [key, p] of byId) {
      if (p.blocked || state.retry[key] || !p.rows.length) continue;
      const points = [
        ...(p.observations ?? []),
        { repo: p.repo, time: p.time, stars: p.stars },
        ...p.rows.flatMap((r) => (r.project ? [r.project] : [])),
      ];
      const wanted = new Set([
        key,
        ...p.rows.flatMap((r) => (r.project ? [lower(r.project.repo)] : [])),
      ]);
      for (const project of wanted) {
        if (project === key && !p.repoId) continue;
        const last = Math.max(
          0,
          ...points.filter((o) => lower(o.repo) === project).map((o) => o.time),
        );
        if (day(last) >= day(at)) continue;
        const target = targets.get(project) ?? { project, last, pages: [] };
        target.pages.push(key);
        targets.set(project, target);
      }
    }
    for (const { project, pages } of [...targets.values()]
      .sort((a, b) => a.last - b.last)
      .slice(0, 14)) {
      try {
        const sample = await read("star_sample", project);
        if (
          typeof sample?.repo !== "string" ||
          lower(sample.repo) !== project ||
          !count(sample.stars) ||
          !count(sample.time) ||
          sample.time < at - 300 ||
          sample.time > at + 1800 ||
          !count(sample.ownerId) ||
          !sample.ownerId ||
          !count(sample.repoId) ||
          !sample.repoId
        )
          throw Error("invalid star sample");
        for (const key of pages) {
          const page = byId.get(key);
          if (
            page.ownerId !== sample.ownerId ||
            (key === project && page.repoId !== sample.repoId)
          ) {
            if (key === project) {
              byId.set(key, { ...page, blocked: true });
              report.held++;
              success++;
            }
            report.failed++;
            continue;
          }
          const { repo, stars, time } = sample;
          const point = { repo, stars, time };
          const observations = page.observations ?? [];
          const kept = observations.filter(
            (o) =>
              day(o.time) >= day(time) - 7 &&
              !(lower(o.repo) === project && day(o.time) === day(time)),
          );
          const updated = {
            ...page,
            observations: [point, ...kept].slice(0, 48),
          };
          checkPage(updated);
          byId.set(key, updated);
          report.starSamples++;
          success++;
        }
      } catch (e) {
        report.failed++;
        if (/\((403|429)\)/.test(String(e))) break;
      }
    }
  }
  if (metrics) {
    for (const [k, p] of byId) {
      if (p.blocked || !p.rows.length) continue;
      try {
        const list = await metrics(p.repo);
        if (!Array.isArray(list)) throw Error("invalid metric result");
        const page = attachInstalls(p, list, at);
        checkPage(page);
        byId.set(k, page);
        state.metricsAt = at;
        report.metrics++;
        success++;
      } catch (e) {
        report.failed++;
        if (/HTTP (401|403|429)/.test(String(e))) break;
      }
    }
  }
  if (!success)
    return { ...report, status: "retained", revision: state.revision };
  state.pages = [...byId.values()];
  state.turn = (state.turn + 1) % 12;
  state.next = at + interval;
  const next = store.publish(state, at);
  return {
    ...report,
    status: report.failed || report.partial ? "partial" : "published",
    revision: next.revision,
  };
}

// Record only counters and source classes. This journal also tracks a complete
// outage when no new catalog can safely be published.
export async function measuredCollect(store, root, options = {}) {
  const at = options.at ?? Math.floor(Date.now() / 1000);
  const runs = readRuns(root);
  const log = (result) =>
    saveRuns(root, observe(runs, recordRun(result, store.read(), at)));
  let result;
  try {
    result = await collect(store, { ...options, at });
  } catch (err) {
    log({ status: "retained", failed: 1 });
    throw err;
  }
  if (result.status !== "cooldown") log(result);
  return result;
}
