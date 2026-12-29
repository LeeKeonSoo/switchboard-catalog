// Candidate sources are hints. Only the native repository inspection can list a skill.
export const channels = [
  "topic",
  "readme",
  "field",
  "emerging",
  "index",
  "community",
];
const supplemental = channels.slice(1);
const owner = /^[a-z0-9][a-z0-9-]{0,38}$/i;
const slug = /^[a-z0-9_][a-z0-9_.-]{0,127}$/i;
const horizon = 14 * 86400;
const capacity = 120;
const perChannel = 12;

export function repository(id) {
  const parts = typeof id === "string" ? id.split("/") : [];
  return (
    parts.length === 2 &&
    owner.test(parts[0]) &&
    slug.test(parts[1]) &&
    !parts[1].toLowerCase().endsWith(".git")
  );
}

export function validChannels(values) {
  return (
    Array.isArray(values) &&
    values.length > 0 &&
    values.length <= channels.length &&
    new Set(values).size === values.length &&
    values.every((value) => channels.includes(value))
  );
}

export function validQueue(queue) {
  return (
    Array.isArray(queue) &&
    queue.length <= capacity &&
    queue.every(
      (item) =>
        item &&
        repository(item.id) &&
        validChannels(item.via) &&
        item.via.some((channel) => channel !== "topic") &&
        Number.isSafeInteger(item.first) &&
        item.first > 0 &&
        Number.isSafeInteger(item.last) &&
        item.last >= item.first,
    ) &&
    new Set(queue.map((item) => item.id.toLowerCase())).size === queue.length
  );
}

export function gatherCandidates(queue, known, sources, at, retry = {}) {
  const pending = new Map(
    queue
      .filter(
        ({ id, last }) =>
          !known.has(id.toLowerCase()) && last + horizon >= at && last <= at,
      )
      .map((item) => [item.id.toLowerCase(), item]),
  );
  const found = {};
  const firstSource = new Map();
  for (const channel of supplemental) {
    if (!Array.isArray(sources[channel])) continue;
    const seen = new Set();
    const byOwner = new Map();
    let accepted = 0;
    for (const row of sources[channel].slice(0, 50)) {
      if (!repository(row?.id)) continue;
      const key = row.id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (known.has(key) || retry[key] > at) continue;
      const current = pending.get(key);
      // Re-observing a queued source does not spend another admission.
      if (!current) {
        const publisher = key.split("/")[0];
        const count = byOwner.get(publisher) ?? 0;
        if (accepted >= perChannel || count >= 2) continue;
        byOwner.set(publisher, count + 1);
        accepted++;
        firstSource.set(key, channel);
      }
      pending.set(key, {
        id: current?.id ?? row.id,
        via: [...new Set([...(current?.via ?? []), channel])],
        first: current?.first ?? at,
        last: at,
      });
    }
    found[channel] = seen.size;
  }
  // Preserve FIFO within each source. When full, keep a share of each source's
  // oldest unseen candidates so a broad query cannot flush a smaller source.
  const all = [...pending.values()].sort((a, b) => a.first - b.first);
  const buckets = supplemental.map((channel) =>
    all.filter((r) => r.via.includes(channel)),
  );
  const retained = new Map();
  for (let row = 0; row < capacity && retained.size < capacity; row++) {
    for (const bucket of buckets) {
      const item = bucket[row];
      if (item) retained.set(item.id.toLowerCase(), item);
      if (retained.size === capacity) break;
    }
  }
  const admitted = Object.fromEntries(
    Object.keys(found).map((key) => [key, 0]),
  );
  for (const key of retained.keys()) {
    const channel = firstSource.get(key);
    if (channel) admitted[channel]++;
  }
  return { queue: [...retained.values()], found, admitted };
}

export function chooseQueued(queue, turn, retry, at, reserved = [], limit = 2) {
  const used = new Set(reserved.map((id) => id.toLowerCase()));
  const usedOwners = new Set([...used].map((id) => id.split("/")[0]));
  const selected = [];
  for (
    let offset = 0;
    offset < supplemental.length && selected.length < limit;
    offset++
  ) {
    const channel = supplemental[(turn + offset) % supplemental.length];
    const next = queue.find(({ id, via }) => {
      const key = id.toLowerCase();
      return (
        !used.has(key) &&
        !usedOwners.has(key.split("/")[0]) &&
        !(retry[key] > at) &&
        via.includes(channel)
      );
    });
    if (!next) continue;
    used.add(next.id.toLowerCase());
    usedOwners.add(next.id.toLowerCase().split("/")[0]);
    selected.push({
      ...next,
      lane: channel === "emerging" ? "fresh" : "popular",
      channel,
    });
  }
  return selected;
}

export const indexTerms = [
  "frontend design",
  "testing",
  "data analysis",
  "developer tools",
  "UI animation",
  "debugging",
  "developer documentation",
  "accessibility",
  "database",
  "design system",
  "code review",
  "automation",
];

function indexRepo(value) {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "github.com" ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return;
    const [user, name, view] = url.pathname
      .slice(1)
      .replace(/\/$/, "")
      .split("/");
    const id = user + "/" + name;
    if (name && repository(id) && (!view || view === "tree" || view === "blob"))
      return { id };
  } catch {
    // Ignore unusable URLs from an external index.
  }
}

async function indexQuery(term, order, request, at) {
  const url = new URL("https://skillsmp.com/api/v1/skills/search");
  url.search = new URLSearchParams({
    q: term,
    sortBy: order,
    limit: "30",
  }).toString();
  const response = await request(url, {
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(12000),
  });
  if (response.status === 429) {
    await response.body?.cancel();
    const retry = response.headers.get("Retry-After");
    const delay =
      retry && /^\d+$/.test(retry)
        ? Number(retry)
        : Date.parse(retry) / 1000 - at;
    return {
      rows: [],
      partial: true,
      reopen:
        at +
        (Number.isFinite(delay) && delay >= 0
          ? Math.min(7 * 86400, Math.max(21600, delay))
          : 86400),
    };
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error("SkillsMP search unavailable");
  }
  const data = JSON.parse(await boundedText(response.body));
  if (data.success !== true || !Array.isArray(data.data?.skills))
    throw Error("Invalid SkillsMP result");
  return {
    rows: data.data.skills
      .slice(0, 30)
      .flatMap((entry) => indexRepo(entry?.githubUrl) ?? []),
    partial: false,
  };
}

export async function boundedText(body) {
  const parts = [];
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > 512 * 1024) throw Error("Discovery response too large");
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString("utf8");
}

const communitySources = [
  "https://raw.githubusercontent.com/wind8ai/skills-top-stars/main/README.en.md",
  "https://raw.githubusercontent.com/jqueryscript/awesome-agent-skills/main/README.md",
];

export async function publicLists(turn, request = fetch) {
  const response = await request(
    communitySources[turn % communitySources.length],
    {
      headers: { Accept: "text/plain" },
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    },
  );
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error("Public skill list unavailable");
  }
  const markdown = await boundedText(response.body);
  const list = new Map();
  // Link destinations only. Do not consume instructions, ratings or install commands.
  for (const [, url] of markdown.matchAll(
    /\]\(<?(https:\/\/github\.com\/[^\s<>#?)]+)>?(?:\s+["'][^\n]*?["'])?\)/gi,
  )) {
    const row = indexRepo(url);
    if (row) list.set(row.id.toLowerCase(), row);
  }
  const rows = [...list.values()];
  if (!rows.length) throw Error("Public skill list layout changed");
  // Cover later sections of long lists on subsequent visits.
  const offset =
    (Math.floor(turn / communitySources.length) * 40) % rows.length;
  return {
    rows: [...rows.slice(offset), ...rows.slice(0, offset)].slice(0, 50),
    partial: false,
  };
}

export async function supplementalIndex(turn, at, request = fetch) {
  const term = indexTerms[turn % indexTerms.length];
  const first = await indexQuery(term, "stars", request, at);
  if (first.reopen) return first;
  try {
    const next = await indexQuery(term, "recent", request, at);
    // Alternate ranks and collapse repeated platform variants at repository level.
    const rows = new Map();
    for (let i = 0; i < 30; i++) {
      for (const group of [first.rows, next.rows]) {
        const row = group[i];
        if (row) rows.set(row.id.toLowerCase(), row);
      }
    }
    return { ...next, rows: [...rows.values()] };
  } catch {
    return { ...first, partial: true };
  }
}
