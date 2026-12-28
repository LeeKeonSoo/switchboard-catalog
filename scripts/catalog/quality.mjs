import { readFileSync, existsSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";

export const DAY = 86400;
const windowDays = 14;
export const utcDay = (at) => Math.floor(at / DAY);

export function recordRun(result, state, at) {
  const paths = state.pages.filter((p) => !p.blocked).flatMap((p) => p.rows);
  const counts = new Map();
  for (const r of paths)
    counts.set(r.package, 1 + (counts.get(r.package) ?? 0));
  return {
    at,
    revision: state.revision,
    status: result.status,
    checked: result.checked || 0,
    sparse: result.sparse || 0,
    starSamples: result.starSamples || 0,
    failed: result.failed || 0,
    indexed: result.indexed || 0,
    listed: paths.length,
    held: state.pages.filter((p) => p.blocked).length,
    duplicates: [...counts.values()].reduce((n, v) => n + v - 1, 0),
    review: paths.filter((r) => r.installs?.held).length,
    installs: paths.filter(
      (r) => !r.installs?.held && r.installs?.points?.at(-1)?.time === at,
    ).length,
    mcp: result.mcp || 0,
    popular: result.popular || 0,
    fresh: result.fresh || 0,
    attempts: result.attempts ?? [],
    discovery: result.discovery,
    oldestCheck: Math.min(...state.pages.map((p) => p.checked ?? p.time)),
  };
}

export function observe(runs, row) {
  // Retain the leading sample to distinguish 14 dates from 14 elapsed days.
  const start = row.at - windowDays * DAY;
  const before = runs.filter((r) => r.at <= start).at(-1);
  return [
    ...(before ? [before] : []),
    ...runs.filter((r) => r.at > start && r.at < row.at).slice(-254),
    row,
  ];
}

export function quality(runs, at = Math.floor(Date.now() / 1000)) {
  const start = at - windowDays * DAY;
  const recent = runs.filter((r) => r.at > start && r.at <= at);
  const delivered = recent.filter(
    (r) => r.status === "published" || r.status === "partial",
  );
  const attemptedDays = new Set(recent.map((r) => utcDay(r.at))).size;
  const observedDays = new Set(delivered.map((r) => utcDay(r.at))).size;
  const intervals = new Set(
    delivered.map((r) => Math.floor((at - r.at) / 21600)),
  );
  const lanes = {};
  for (const lane of ["popular", "fresh"]) {
    const items = recent
      .flatMap((r) => r.attempts)
      .filter((r) => r.lane === lane);
    const indexed = items.filter((r) => r.outcome === "indexed").length;
    const ages = items
      .filter((r) => r.outcome === "indexed" && Number.isSafeInteger(r.age))
      .map((r) => r.age)
      .sort((a, b) => a - b);
    const failed = items.filter((r) => r.outcome === "failed");
    const failures = { limit: 0, transfer: 0, rateLimit: 0, other: 0 };
    for (const { reason } of failed) {
      if (reason === "limit") failures.limit++;
      else if (reason === "transfer") failures.transfer++;
      else if (reason === "rate-limit") failures.rateLimit++;
      else failures.other++;
    }
    lanes[lane] = {
      tried: items.length,
      indexed,
      unavailable: failed.length,
      failures,
      excluded: items.filter((r) => r.outcome === "excluded").length,
      passPercent: items.length
        ? Math.round((indexed * 1000) / items.length) / 10
        : null,
      medianRepoAgeSeconds: ages.length
        ? ages[Math.floor(ages.length / 2)]
        : null,
    };
  }
  const last = recent.at(-1);
  const daysElapsed = runs.length
    ? Math.max(0, Math.floor((at - runs[0].at) / DAY))
    : 0;
  const gaps = delivered.map((r) => r.at);
  const largestGap = Math.max(
    0,
    ...gaps.map((t, i) => (gaps[i + 1] ?? at) - t),
    gaps.length ? gaps[0] - Math.max(start, runs[0].at) : 0,
  );
  return {
    windowDays,
    startedAt: runs[0]?.at ?? null,
    elapsedDays: Math.min(daysElapsed, windowDays),
    attemptedDays,
    observedDays,
    observedSlots: intervals.size,
    expectedSlots: 56,
    hasFullWindow:
      daysElapsed >= 14 &&
      observedDays >= 14 &&
      intervals.size === 56 &&
      largestGap <= DAY,
    largestGapSeconds: gaps.length ? largestGap : null,
    attempts: recent.length,
    published: delivered.length,
    partial: recent.filter((r) => r.status === "partial").length,
    retained: recent.filter((r) => r.status === "retained").length,
    failedLookups: recent.reduce((n, r) => n + r.failed, 0),
    lanes,
    lastDelivery: delivered.at(-1)?.at ?? null,
    stale: !gaps.length || at - gaps.at(-1) > DAY,
    latest: last ?? null,
  };
}

export function readRuns(root) {
  const path = join(root, "runs.json");
  if (!existsSync(path)) return [];
  const data = JSON.parse(readFileSync(path, "utf8"));
  if (
    !Array.isArray(data) ||
    data.length > 256 ||
    data.some(
      (r, i) =>
        !Number.isSafeInteger(r.at) ||
        r.at < 1 ||
        (i > 0 && r.at <= data[i - 1].at),
    )
  )
    throw Error("Invalid observation history");
  return data;
}
export function saveRuns(root, rows) {
  const path = join(root, "runs.json");
  const tmp = path + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(rows) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(tmp, path);
}
