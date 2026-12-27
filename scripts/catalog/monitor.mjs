import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { readArchive } from "./archive.mjs";

function origin(repo) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/switchboard-catalog$/.test(repo))
    throw Error("Expected owner/switchboard-catalog");
  return "https://raw.githubusercontent.com/" + repo + "/main/v1";
}

// Compare in chunks, stopping even if the upstream never supplies Content-Length.
async function compare(request, url, expected, deadline) {
  const res = await request(url, {
    // GitHub serves different cached revisions for gzip and identity.
    // Desktop curl requests uncompressed objects. Check that exact variant.
    headers: { "Accept-Encoding": "identity" },
    redirect: "error",
    signal: AbortSignal.any([deadline, AbortSignal.timeout(10000)]),
  });
  if (res.status !== 200 || !res.body) {
    await res.body?.cancel();
    throw Error("Unavailable release file (HTTP " + res.status + ")");
  }
  let seen = 0;
  for await (const chunk of res.body) {
    if (!expected.subarray(seen, seen + chunk.length).equals(chunk))
      throw Error("Unexpected release bytes");
    seen += chunk.length;
  }
  if (seen !== expected.length) throw Error("Truncated release file");
}

// Use exactly the paths a new desktop installation uses. An uncached query
// parameter on the manifest can hide an old CDN response at the real URL.
export async function verifyDelivery(repo, archive, request = fetch) {
  const base = origin(repo);
  const deadline = AbortSignal.timeout(45000);
  const start = performance.now();
  await compare(
    request,
    base + "/catalog",
    Buffer.from(archive.manifest),
    deadline,
  );
  const files = [...archive.objects];
  for (let i = 0; i < files.length; i += 4) {
    const batch = await Promise.allSettled(
      files
        .slice(i, i + 4)
        .map(([hash, body]) =>
          compare(request, base + "/objects/" + hash, body, deadline),
        ),
    );
    const failure = batch.find((item) => item.status === "rejected");
    if (failure) throw failure.reason;
  }
  return {
    revision: archive.state.revision,
    verifiedFiles: files.length,
    elapsedMs: Math.round(performance.now() - start),
  };
}

async function main() {
  const repo = process.argv[2];
  origin(repo);
  const id = readFileSync("publisher.pub", "utf8").trim();
  const archive = readArchive(".", id);
  const { state, runs, published } = archive;
  const initial = process.argv[3] === "--initial" && !runs.length;
  const row = runs.at(-1);
  const now = Math.floor(Date.now() / 1000);
  console.log(
    JSON.stringify({
      revision: state.revision,
      published,
      status: initial ? "initial" : row?.status,
      failed: row?.failed,
    }),
  );
  if (
    (!initial && !row) ||
    row?.status === "retained" ||
    now - published > 86400 ||
    now - state.mcpTime > 86400
  )
    throw Error("Catalog is unavailable or stale. Check upstream requests.");
  if (row?.status === "partial")
    console.log("::warning::Some sources failed. Prior records retained.");
  if (row && !row.installs)
    console.log("::warning::No new per-skill installation measurements.");
  // The first check might precede propagation of the new manifest or one of
  // its immutable files. Every retry starts with the user-visible manifest.
  let result;
  for (const delay of [0, 10, 20, 30, 60, 90, 120]) {
    if (delay) await sleep(delay * 1000);
    try {
      result = await verifyDelivery(repo, archive);
      break;
    } catch {
      console.error("Incomplete HTTPS delivery; waiting for propagation.");
    }
  }
  if (!result) throw Error("The full catalog was not delivered through HTTPS.");
  console.log(JSON.stringify(result));
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      "### Signed catalog " +
        result.revision +
        "\n\n" +
        "- HTTPS verified " +
        result.verifiedFiles +
        " repository files in " +
        result.elapsedMs +
        " ms\n" +
        "- MCP entries " +
        state.mcps.length +
        "\n" +
        "- New authenticated installation measurements " +
        (row?.installs ?? 0) +
        "\n" +
        "- Upstream failures " +
        (row?.failed ?? 0) +
        "\n",
    );
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
