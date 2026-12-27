// Vercel runtime entry point. No app repository, signing material or stored
// OIDC token is needed in this project. Authorize only the scheduled collector.
import { timingSafeEqual } from "node:crypto";
const repoName = /^[a-zA-Z0-9_][\w.-]{0,127}\/[a-zA-Z0-9_][\w.-]{0,127}$/;

export async function sourceCounts(source, token, request = fetch) {
  if (!token || !repoName.test(source))
    throw Error("skills.sh authentication required");
  const items = [];
  for (let n = 0; n < 4; n++) {
    const url = new URL("https://skills.sh/api/v1/skills");
    url.search = new URLSearchParams({
      view: "all-time",
      source,
      page: String(n),
      per_page: "200",
    });
    const res = await request(url, {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw Error("skills.sh HTTP " + res.status);
    const data = await res.json();
    if (
      !Array.isArray(data.data) ||
      data.data.length > 200 ||
      data.pagination?.page !== n ||
      typeof data.pagination.hasMore !== "boolean"
    )
      throw Error("incomplete skills.sh page");
    for (const row of data.data) {
      if (!row || typeof row !== "object") throw Error("bad skill record");
      const { id, sourceType, source, slug, isDuplicate, installs } = row;
      items.push({ id, sourceType, source, slug, isDuplicate, installs });
    }
    if (!data.pagination.hasMore) return items;
  }
  throw Error("incomplete skills.sh listing");
}
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "POST") return res.status(405).end();
  const secret = process.env.SWITCHBOARD_METRICS_TOKEN;
  if (!secret || secret.length < 32) return res.status(503).end();
  const expected = Buffer.from("Bearer " + secret);
  const current = Buffer.from(req.headers.authorization || "");
  if (expected.length !== current.length || !timingSafeEqual(expected, current))
    return res.status(401).end();
  const source = req.body?.source;
  if (typeof source !== "string" || !repoName.test(source))
    return res.status(400).end();
  try {
    const token = process.env.VERCEL_OIDC_TOKEN;
    if (!token) return res.status(503).end();
    const rows = await sourceCounts(source, token);
    return res.status(200).json({ source, rows });
  } catch (e) {
    return res.status(String(e).endsWith("429") ? 429 : 502).end();
  }
}
