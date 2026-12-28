// A public snapshot has no SQLite file, private key, account configuration or
// writable endpoint. The signed checkpoint lets a fresh runner resume the same feed.
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
} from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  lstatSync,
  existsSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { checkPage, serveCatalog } from "./store.mjs";
import { quality, readRuns } from "./quality.mjs";
import { validQueue } from "./discovery.mjs";

const exec = promisify(execFile);
const hash = (body) => createHash("sha256").update(body).digest("hex");
const objectName = /^[0-9a-f]{64}$/;
const bytes = (v) => Buffer.from(JSON.stringify(v));
const check = (ok) => {
  if (!ok) throw Error("Published state or identity mismatch");
};
function file(path, cap = 1048576) {
  const info = lstatSync(path);
  check(info.isFile() && info.size <= cap);
  return readFileSync(path);
}
function openEnvelope(raw, publicKey) {
  const { payload, signature } = JSON.parse(raw);
  const data = Buffer.from(payload, "base64url");
  check(verify(null, data, publicKey, Buffer.from(signature, "base64url")));
  return JSON.parse(data);
}
export function archiveKey(root) {
  const path = join(root, "publisher.pem");
  check((lstatSync(path).mode & 0o077) === 0);
  const key = createPrivateKey(file(path, 1024));
  check(key.asymmetricKeyType === "ed25519");
  return key;
}
export function readArchive(base, id) {
  check(/^[A-Za-z0-9_-]{43}$/.test(id));
  const key = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: id },
    format: "jwk",
  });
  const path = join(base, "v1");
  const manifest = file(join(path, "catalog")).toString();
  const meta = openEnvelope(manifest, key);
  const journal = openEnvelope(file(join(path, "checkpoint")), key);
  check(
    meta.schema === 1 &&
      journal.manifest === hash(manifest) &&
      Number.isSafeInteger(meta.revision) &&
      meta.revision > 0 &&
      Array.isArray(meta.pages) &&
      meta.pages.length > 0 &&
      meta.pages.length <= 80,
  );
  check(
    Array.isArray(journal.runs) &&
      journal.runs.length <= 256 &&
      Number.isSafeInteger(journal.next) &&
      Number.isSafeInteger(journal.turn),
  );
  check(
    journal.candidateQueue === undefined || validQueue(journal.candidateQueue),
  );
  check(
    journal.indexNotBefore === undefined ||
      (Number.isSafeInteger(journal.indexNotBefore) &&
        journal.indexNotBefore > 0),
  );
  let total = 0;
  const objects = new Map();
  const pages = meta.pages.map(({ repo, hash: digest }) => {
    check(objectName.test(digest));
    const raw = file(join(path, "objects", digest));
    total += raw.length;
    check(hash(raw) === digest && total <= 12 * 1048576);
    objects.set(digest, raw);
    const page = JSON.parse(raw);
    check(page.repo === repo);
    checkPage(page);
    return page;
  });
  const { revision, mcpTime, metricsAt, published } = meta;
  check(
    Array.isArray(meta.mcps) &&
      meta.mcps.length <= 40 &&
      (meta.moreMcps === undefined ||
        (Array.isArray(meta.moreMcps) &&
          meta.moreMcps.length <= 80 &&
          meta.mcps.length === 40)),
  );
  const mcps = [...meta.mcps, ...(meta.moreMcps ?? [])];
  const { runs, next, turn, retry, candidateQueue, indexNotBefore } = journal;
  return {
    id,
    manifest,
    objects,
    state: {
      revision,
      pages,
      mcps,
      mcpTime,
      metricsAt,
      next,
      turn,
      retry,
      candidateQueue,
      indexNotBefore,
    },
    runs,
    published,
  };
}
export async function verifyForApp(store) {
  const server = serveCatalog(store);
  const dir = mkdtempSync(join(tmpdir(), "sb-public-read-"));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const code = "SB1." + server.address().port + "." + store.id;
    const helper = fileURLToPath(
      new URL("../../target/release/catalog-check", import.meta.url),
    );
    for (const mode of ["online", "offline"]) {
      const { stdout } = await exec(
        helper,
        [code, join(dir, "check.sqlite"), mode],
        { timeout: 60000, env: { PATH: "/usr/bin:/bin" } },
      );
      const data = JSON.parse(stdout);
      check(
        data.revision === store.read().revision &&
          data.repos > 0 &&
          data.mcps > 0,
      );
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function snapshot(store, root, output, previous) {
  // Output must be new. A git commit or atomic deployment makes the entire tree visible.
  if (existsSync(output)) throw Error("Use a new snapshot directory.");
  const state = store.read();
  const { manifest } = store.manifest();
  const key = archiveKey(root);
  const pub = createPublicKey(key);
  check(pub.export({ format: "jwk" }).x === store.id);
  const meta = openEnvelope(manifest, pub);
  check(state.revision === meta.revision);
  const prior = previous ? readArchive(previous, store.id) : null;
  if (prior)
    check(
      state.revision > prior.state.revision ||
        (state.revision === prior.state.revision &&
          manifest === prior.manifest),
    );
  await verifyForApp(store);
  check(manifest === store.manifest().manifest);
  // A first export carries the discovery data, never the operator's local
  // trial history. Only cycles restored from a public checkout count here.
  const runs = prior ? readRuns(root) : [];
  const { turn, next, retry, candidateQueue, indexNotBefore } = state;
  const journal = bytes({
    manifest: hash(manifest),
    turn,
    next,
    retry,
    runs,
    candidateQueue,
    indexNotBefore,
  });
  const checkpoint = JSON.stringify({
    payload: journal.toString("base64url"),
    signature: sign(null, journal, key).toString("base64url"),
  });
  mkdirSync(output);
  const path = join(output, "v1");
  mkdirSync(join(path, "objects"), { recursive: true });
  const put = (dest, body) =>
    writeFileSync(join(path, dest), body, { flag: "wx", mode: 0o644 });
  const objects = new Map();
  for (const p of [...(prior?.state.pages ?? []), ...state.pages]) {
    const data = bytes(p);
    objects.set(hash(data), data);
  }
  for (const [digest, raw] of objects) put("objects/" + digest, raw);
  put("checkpoint", checkpoint);
  put("catalog", manifest);
  put("quality.json", JSON.stringify(quality(runs), null, 2) + "\n");
  check(readArchive(output, store.id).manifest === manifest);
  return { revision: state.revision, files: objects.size, key: store.id };
}
