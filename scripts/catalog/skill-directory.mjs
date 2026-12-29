import { boundedText, indexTerms, repository } from "./discovery.mjs";

// The public endpoint used by the Vercel skills CLI provides candidate hints.
// The GitHub inspection determines repository identity and eligibility.
export async function skillDirectory(turn, request = fetch) {
  const url = new URL("https://skills.sh/api/search");
  url.search = new URLSearchParams({
    q: indexTerms[turn % indexTerms.length],
    limit: "50",
  }).toString();
  const response = await request(url, {
    headers: { Accept: "application/json" },
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error("skills.sh CLI search unavailable");
  }
  const data = JSON.parse(await boundedText(response.body));
  if (!Array.isArray(data?.skills))
    throw Error("Invalid skills.sh CLI search result");
  const sources = new Map();
  for (const row of data.skills.slice(0, 50)) {
    const id = row?.source;
    if (repository(id) && !sources.has(id.toLowerCase())) {
      sources.set(id.toLowerCase(), { id });
    }
  }
  return { rows: [...sources.values()], partial: false };
}
