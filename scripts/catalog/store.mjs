import { DatabaseSync } from "node:sqlite";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  createHash,
  sign,
  verify,
} from "node:crypto";
import { resolve, join } from "node:path";
import {
  mkdirSync,
  existsSync,
  readFileSync,
  writeFileSync,
  lstatSync,
} from "node:fs";
import { createServer } from "node:http";
import { validChannels, validQueue } from "./discovery.mjs";

const bytes = (v) => Buffer.from(JSON.stringify(v));
const hash = (data) => createHash("sha256").update(data).digest("hex");
const second = () => Math.floor(Date.now() / 1000);
const oneMiB = 1024 * 1024;
const ok = (test) => {
  if (!test) throw Error("Invalid or inconsistent catalog data");
};
const slug = /^[a-z0-9][a-z0-9-]{0,63}$/;
const repo = /^[a-zA-Z0-9_][\w.-]{0,127}\/[a-zA-Z0-9_][\w.-]{0,127}$/;
const digest = /^[a-f0-9]{64}$/;
export function checkPage(p) {
  ok(p && repo.test(p.repo) && /^[a-f0-9]{40}$/.test(p.commit));
  ok(p.discoveredBy === undefined || validChannels(p.discoveredBy));
  ok(
    [
      p.stars,
      p.time,
      p.skipped,
      p.held,
      p.mirrors,
      p.templates,
      p.ownerId,
    ].every((n) => Number.isSafeInteger(n) && n >= 0) &&
      p.time > 0 &&
      p.ownerId > 0,
  );
  ok(
    Array.isArray(p.rows) && Array.isArray(p.unlisted) && p.rows.length <= 512,
  );
  const seen = new Set();
  for (const r of p.rows) {
    ok(
      slug.test(r.name) &&
        typeof r.folder === "string" &&
        r.folder.length <= 520 &&
        !r.folder.split("/").includes(".."),
    );
    ok(
      typeof r.desc === "string" &&
        r.desc.trim() &&
        digest.test(r.document) &&
        digest.test(r.package),
    );
    ok(!seen.has(r.folder.toLowerCase()));
    for (const [field, limit] of [
      ["compatibility", 500],
      ["license", 160],
    ]) {
      const value = r[field];
      ok(
        value === undefined ||
          (typeof value === "string" &&
            value.trim() &&
            Array.from(value).length <= limit &&
            !/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(
              value,
            )),
      );
    }
    seen.add(r.folder.toLowerCase());
  }
  ok(bytes(p).length <= oneMiB);
}

export function initial(pages) {
  return {
    revision: 0,
    turn: 0,
    next: 0,
    pages,
    mcps: [],
    mcpTime: 0,
    retry: {},
    metricsAt: 0,
  };
}

function openKey(root, dbPath) {
  const path = join(root, "publisher.pem");
  if (!existsSync(path)) {
    if (existsSync(dbPath))
      throw Error(
        "Missing publisher key. Restore the matching key before starting.",
      );
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(path, privateKey.export({ format: "pem", type: "pkcs8" }), {
      mode: 0o600,
      flag: "wx",
    });
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.mode & 0o077)
    throw Error("Use an owner-only publisher.pem file.");
  const k = createPrivateKey(readFileSync(path));
  if (k.asymmetricKeyType !== "ed25519") throw Error("Expected an Ed25519 key");
  return k;
}

// A single transaction publishes the index and all referenced objects. Keep
// one previous generation so readers can finish a refresh across a publish.
export function openCatalog(directory, seeds, restore) {
  const root = resolve(directory);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dbPath = join(root, "catalog.sqlite");
  const key = openKey(root, dbPath),
    publicKey = createPublicKey(key);
  const id = publicKey.export({ format: "jwk" }).x;
  const db = new DatabaseSync(dbPath);
  db.exec(
    "PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS generations (revision INTEGER PRIMARY KEY, state TEXT NOT NULL, manifest TEXT NOT NULL, etag TEXT NOT NULL); CREATE TABLE IF NOT EXISTS objects (hash TEXT PRIMARY KEY, revision INTEGER NOT NULL, value TEXT NOT NULL)",
  );
  const latest = db.prepare(
    "SELECT * FROM generations ORDER BY revision DESC LIMIT 1",
  );
  const loadObject = db.prepare("SELECT value FROM objects WHERE hash=?");
  const putObject = db.prepare(
    "INSERT INTO objects(hash,revision,value) VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET revision=excluded.revision,value=excluded.value",
  );
  function read() {
    const row = latest.get();
    if (!row) return;
    const { payload, signature } = JSON.parse(row.manifest);
    const meta = Buffer.from(payload, "base64url");
    ok(verify(null, meta, publicKey, Buffer.from(signature, "base64url")));
    const m = JSON.parse(meta),
      state = JSON.parse(row.state);
    ok(
      state.revision === m.revision &&
        m.revision === row.revision &&
        m.pages.length === state.pages.length,
    );
    for (const [i, p] of state.pages.entries())
      ok(hash(bytes(p)) === m.pages[i].hash);
    ok(
      hash(bytes(state.mcps)) ===
        hash(bytes([...m.mcps, ...(m.moreMcps ?? [])])) &&
        state.mcpTime === m.mcpTime &&
        state.metricsAt === m.metricsAt,
    );
    return state;
  }
  function publish(changes, at = second()) {
    ok(changes.pages.length > 0 && changes.pages.length <= 80);
    ok(
      changes.candidateQueue === undefined ||
        validQueue(changes.candidateQueue),
    );
    ok(
      changes.indexNotBefore === undefined ||
        (Number.isSafeInteger(changes.indexNotBefore) &&
          changes.indexNotBefore > 0),
    );
    const state = { ...changes, revision: changes.revision + 1 };
    const unique = new Set();
    let size = 0;
    const objects = state.pages.map((p) => {
      checkPage(p);
      ok(!unique.has(p.repo.toLowerCase()));
      unique.add(p.repo.toLowerCase());
      const blob = bytes(p);
      size += blob.length;
      return { repo: p.repo, hash: hash(blob), blob };
    });
    ok(size <= 12 * oneMiB);
    ok(Array.isArray(state.mcps) && state.mcps.length <= 120);
    const meta = bytes({
      schema: 1,
      revision: state.revision,
      published: at,
      pages: objects.map(({ repo, hash }) => ({ repo, hash })),
      mcps: state.mcps.slice(0, 40),
      mcpTime: state.mcpTime,
      metricsAt: state.metricsAt,
      // Older clients still verify the full signature and read the first 40.
      ...(state.mcps.length > 40 ? { moreMcps: state.mcps.slice(40) } : {}),
    });
    const manifest = JSON.stringify({
      payload: meta.toString("base64url"),
      signature: sign(null, meta, key).toString("base64url"),
    });
    ok(Buffer.byteLength(manifest) <= oneMiB);
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = latest.get()?.revision ?? 0;
      // An empty runner may import a previously signed revision, but it
      // cannot replace an existing head or change any bytes during import.
      const importing =
        !current &&
        restore &&
        restore.manifest === manifest &&
        restore.state.revision === state.revision;
      if (current !== changes.revision && !importing)
        throw Error("A newer catalog was published. Restart this collection.");
      for (const o of objects)
        putObject.run(o.hash, state.revision, o.blob.toString());
      db.prepare("INSERT INTO generations VALUES (?,?,?,?)").run(
        state.revision,
        JSON.stringify(state),
        manifest,
        hash(manifest),
      );
      for (const table of ["objects", "generations"])
        db.prepare("DELETE FROM " + table + " WHERE revision < ?").run(
          state.revision - 1,
        );
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return state;
  }
  try {
    if (!read()) {
      if (restore) {
        ok(restore.id === id && restore.state.revision > 0);
        publish(
          { ...restore.state, revision: restore.state.revision - 1 },
          restore.published,
        );
        ok(latest.get().manifest === restore.manifest);
      } else publish(initial(seeds));
    }
  } catch (e) {
    db.close();
    throw e;
  }
  return {
    id,
    read,
    publish,
    close: () => db.close(),
    manifest: () =>
      db
        .prepare(
          "SELECT manifest,etag FROM generations ORDER BY revision DESC LIMIT 1",
        )
        .get(),
    object: (h) => loadObject.get(h)?.value,
  };
}

export function serveCatalog(store) {
  const server = createServer(
    { requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 8192 },
    (req, res) => {
      const end = (s) => {
        res.writeHead(s);
        res.end();
      };
      if (!["GET", "HEAD"].includes(req.method)) return end(405);
      let data, tag;
      if (req.url === "/v1/catalog") {
        const row = store.manifest();
        data = row.manifest;
        tag = row.etag;
      } else {
        const m = /^\/v1\/objects\/([a-f0-9]{64})$/.exec(req.url);
        if (!m) return end(404);
        tag = m[1];
        data = store.object(tag);
      }
      if (!data) return end(404);
      const etag = '"' + tag + '"';
      res.setHeader("ETag", etag);
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (req.headers["if-none-match"] === etag) return end(304);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(data),
      });
      res.end(req.method === "HEAD" ? undefined : data);
    },
  );
  return server;
}
