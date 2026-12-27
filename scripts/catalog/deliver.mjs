import { statSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createPublicKey } from "node:crypto";
import { readArchive, archiveKey, snapshot } from "./archive.mjs";
import { openCatalog } from "./store.mjs";
import { measuredCollect, remoteMetrics } from "./collect.mjs";
import { saveRuns } from "./quality.mjs";

const [cmd, from, target] = process.argv.slice(2);
const ephemeral = cmd === "cycle" || cmd === "rehearse";
if (!from || !target || (!ephemeral && cmd !== "export"))
  throw Error(
    "deliver.mjs export <private data> <new path> | cycle <public checkout> <new path>",
  );
const dir = ephemeral
  ? mkdtempSync(join(tmpdir(), "sb-publisher-"))
  : resolve(from);
let store;
try {
  let previous;
  if (ephemeral) {
    const secret = process.env.SWITCHBOARD_PUBLISHER_PEM;
    delete process.env.SWITCHBOARD_PUBLISHER_PEM;
    if (!secret) throw Error("Missing dedicated publisher key");
    writeFileSync(join(dir, "publisher.pem"), secret, {
      flag: "wx",
      mode: 0o600,
    });
    const id = createPublicKey(archiveKey(dir)).export({ format: "jwk" }).x;
    previous = readArchive(from, id);
    saveRuns(dir, previous.runs);
  } else {
    // An export is read-only and must never initialize a missing operator directory.
    archiveKey(dir);
    if (!statSync(join(dir, "catalog.sqlite")).isFile())
      throw Error("Missing catalog");
  }
  store = openCatalog(dir, [], previous);
  if (cmd === "cycle") {
    const metrics = remoteMetrics(
      process.env.SWITCHBOARD_METRICS_HOST,
      process.env.SWITCHBOARD_METRICS_TOKEN,
    );
    delete process.env.SWITCHBOARD_METRICS_TOKEN;
    const result = await measuredCollect(store, dir, { metrics, force: true });
    console.log(JSON.stringify(result));
  }
  console.log(
    JSON.stringify(
      await snapshot(store, dir, resolve(target), previous ? from : undefined),
    ),
  );
} finally {
  store?.close();
  if (ephemeral) rmSync(dir, { recursive: true, force: true });
}
