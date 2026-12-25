// Storage behind the Cash Discount evidence cache.
//
// The refresh rules live in company-evidence-cache.mjs. This file only decides
// where the vouchers are kept: a SQLite file per company (changed vouchers are
// updated in place), or the older single JSON file when SQLite is unavailable.
// Both give the bridge the same small interface:
//   store.meta                        counters and coverage, or null when empty
//   store.reset({ companyName, companyGuid })   discard everything, return fresh meta
//   store.put(entries)                add or replace vouchers
//   store.dropMissing(keys, range)    delete vouchers in range that Tally no longer lists
//   store.window(from, to)            voucher XML dated inside the range (undated included)
//   store.count()
//   store.commit()                    persist meta (call once a scan has finished)

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import {
  EVIDENCE_CACHE_SCHEMA, dropVouchersMissingFrom, emptyEvidenceCache, evidenceCachePath,
  loadEvidenceCache, saveEvidenceCache, storeVouchers,
} from "./company-evidence-cache.mjs";

const require = createRequire(import.meta.url);

// GAJKESARI_SQLITE_PATH points at a better-sqlite3 build for this runtime when the
// package next to the bridge was built for a different one (a dev connector that
// shares the repo's node_modules, for example). Each candidate must actually open.
export function loadSqliteDriver() {
  for (const candidate of [process.env.GAJKESARI_SQLITE_PATH, "better-sqlite3"]) {
    if (!candidate) continue;
    try {
      const Database = require(candidate);
      new Database(":memory:").close();
      return Database;
    } catch { /* try the next one */ }
  }
  return null;
}

export function evidenceDbPath(dir, companyName, companyGuid = "") {
  const guidPart = String(companyGuid ?? "").trim().toLowerCase();
  const baseKey = String(companyName ?? "").trim().toLowerCase();
  const id = createHash("sha1").update(guidPart ? `${baseKey}|${guidPart}` : baseKey).digest("hex").slice(0, 16);
  return path.join(dir, "evidence-cache", `${id}.db`);
}

const META_FIELDS = ["companyName", "companyGuid", "altVchId", "altMstId", "coveredFrom", "coveredTo", "lastReconciledAt"];

function openJsonStore({ dir, companyName }) {
  const file = evidenceCachePath(dir, companyName);
  let cache = loadEvidenceCache(file);
  let parsedIndex = null;
  const resetParsedIndex = () => { parsedIndex = null; };
  const ensureParsedIndex = (parseFn) => {
    if (parsedIndex) return parsedIndex;
    const entries = new Map();
    const byLedger = new Map();
    const indexOne = (key, date, parsed) => {
      entries.set(key, { date, parsed });
      if (parsed && !parsed.s && Array.isArray(parsed.l)) {
        for (const line of parsed.l) {
          const lk = line?.[0];
          if (!lk) continue;
          let set = byLedger.get(lk);
          if (!set) { set = new Set(); byLedger.set(lk, set); }
          set.add(key);
        }
      }
    };
    if (cache?.vouchers) {
      for (const [key, voucher] of Object.entries(cache.vouchers)) {
        const parsed = parseStoredVoucherPayload(voucher.xml, parseFn);
        indexOne(key, voucher.date || "", parsed);
      }
    }
    parsedIndex = { entries, byLedger, parseFn, indexOne };
    return parsedIndex;
  };
  return {
    backend: "json",
    get meta() { return cache; },
    reset(fresh) { resetParsedIndex(); cache = emptyEvidenceCache(fresh); return cache; },
    put(entries) {
      storeVouchers(cache, entries);
      if (parsedIndex) {
        for (const entry of entries) {
          removeIndexedVoucher(parsedIndex, entry.key);
          const parsed = entry.parsed !== undefined ? entry.parsed : parseStoredVoucherPayload(entry.xml, parsedIndex.parseFn);
          parsedIndex.indexOne(entry.key, entry.date || "", parsed);
        }
      }
    },
    dropMissing(keys, range) {
      const removed = dropVouchersMissingFrom(cache, keys, range);
      if (removed > 0 && parsedIndex) {
        for (const [key, item] of [...parsedIndex.entries.entries()]) {
          if (item.date && item.date >= range.from && item.date <= range.to && !keys.has(key)) {
            removeIndexedVoucher(parsedIndex, key);
          }
        }
      }
      return removed;
    },
    window(from, to) {
      return Object.values(cache.vouchers).filter((v) => !v.date || (v.date >= from && v.date <= to)).map((v) => v.xml);
    },
    windowParsed(from, to, parseFn, ledgerKeys = null) {
      return queryParsedIndex(ensureParsedIndex(parseFn), from, to, ledgerKeys);
    },
    count() { return Object.keys(cache.vouchers).length; },
    commit() { saveEvidenceCache(file, cache); },
    close() { resetParsedIndex(); },
  };
}

function parseStoredVoucherPayload(payload, parseFn) {
  if (!payload || typeof payload !== "string") return null;
  if (payload.charCodeAt(0) === 123 /* '{' */) {
    try { return JSON.parse(payload); } catch { /* fall through */ }
  }
  return typeof parseFn === "function" ? parseFn(payload) : null;
}

function removeIndexedVoucher(index, key) {
  const prev = index.entries.get(key);
  if (!prev) return;
  if (prev.parsed && !prev.parsed.s && Array.isArray(prev.parsed.l)) {
    for (const line of prev.parsed.l) {
      const lk = line?.[0];
      if (!lk) continue;
      const set = index.byLedger.get(lk);
      if (set) {
        set.delete(key);
        if (set.size === 0) index.byLedger.delete(lk);
      }
    }
  }
  index.entries.delete(key);
}

function queryParsedIndex(index, from, to, ledgerKeys) {
  const out = [];
  if (ledgerKeys && ledgerKeys.size > 0) {
    const seen = new Set();
    for (const lk of ledgerKeys) {
      const set = index.byLedger.get(lk);
      if (!set) continue;
      for (const key of set) {
        if (seen.has(key)) continue;
        seen.add(key);
        const item = index.entries.get(key);
        if (!item?.parsed || item.parsed.s) continue;
        if (!item.date || (item.date >= from && item.date <= to)) out.push(item.parsed);
      }
    }
    return out;
  }
  for (const item of index.entries.values()) {
    if (!item?.parsed || item.parsed.s) continue;
    if (!item.date || (item.date >= from && item.date <= to)) out.push(item.parsed);
  }
  return out;
}

function createSchema(db) {
  db.exec(`
    create table if not exists meta (key text primary key, value text);
    create table if not exists vouchers (key text primary key, alter_id integer not null, date text, xml text not null);
    create index if not exists vouchers_date on vouchers (date);
  `);
}

function readMeta(db) {
  const rows = db.prepare("select key, value from meta").all();
  if (!rows.length) return null;
  const meta = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  if (Number(meta.schema) !== EVIDENCE_CACHE_SCHEMA) return null;
  return {
    schema: EVIDENCE_CACHE_SCHEMA,
    companyName: meta.companyName ?? null,
    companyGuid: meta.companyGuid || null,
    altVchId: Number(meta.altVchId || 0),
    altMstId: Number(meta.altMstId || 0),
    coveredFrom: meta.coveredFrom || null,
    coveredTo: meta.coveredTo || null,
    lastReconciledAt: Number(meta.lastReconciledAt || 0),
  };
}

function applySqlitePragmas(db) {
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("temp_store = MEMORY");
  db.pragma("cache_size = -32000");
  try { db.pragma("mmap_size = 134217728"); } catch { /* optional on restricted environments */ }
}

function openDatabase(Database, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  try {
    applySqlitePragmas(db);
    createSchema(db);
    readMeta(db);
    try { db.pragma("wal_checkpoint(PASSIVE)"); } catch { /* a reader holds it; try next time */ }
    return db;
  } catch (error) {
    // Unreadable or damaged: the cache can always be rebuilt from Tally.
    try { db.close(); } catch { /* ignore */ }
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${file}${suffix}`, { force: true });
    const fresh = new Database(file);
    applySqlitePragmas(fresh);
    createSchema(fresh);
    return fresh;
  }
}

function openSqliteStore({ dir, companyName, companyGuid, compact = false }, Database) {
  const file = evidenceDbPath(dir, companyName, companyGuid);
  const db = openDatabase(Database, file);
  let meta = readMeta(db);
  let parsedIndex = null;
  let dirtyFullReset = false;

  const upsert = db.prepare("insert into vouchers (key, alter_id, date, xml) values (?, ?, ?, ?) on conflict(key) do update set alter_id = excluded.alter_id, date = excluded.date, xml = excluded.xml");
  const updateXmlOnly = db.prepare("update vouchers set xml = ? where key = ?");
  const writeMeta = db.prepare("insert into meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value");
  const selectAllVouchers = db.prepare("select key, date, xml from vouchers");
  const selectKeysInRange = db.prepare("select key from vouchers where date is not null and date <> '' and date >= ? and date <= ?");
  const deleteByKey = db.prepare("delete from vouchers where key = ?");
  const selectWindowXml = db.prepare("select xml from vouchers where date = '' or date is null or (date >= ? and date <= ?)");
  const countVouchers = db.prepare("select count(*) as n from vouchers");

  const persistMeta = () => {
    db.transaction(() => {
      writeMeta.run("schema", String(EVIDENCE_CACHE_SCHEMA));
      for (const field of META_FIELDS) writeMeta.run(field, meta[field] == null ? "" : String(meta[field]));
    })();
  };

  const ensureParsedIndex = (parseFn) => {
    if (parsedIndex) return parsedIndex;
    const entries = new Map();
    const byLedger = new Map();
    const indexOne = (key, date, parsed) => {
      entries.set(key, { date, parsed });
      if (parsed && !parsed.s && Array.isArray(parsed.l)) {
        for (const line of parsed.l) {
          const lk = line?.[0];
          if (!lk) continue;
          let set = byLedger.get(lk);
          if (!set) { set = new Set(); byLedger.set(lk, set); }
          set.add(key);
        }
      }
    };
    const toCompact = [];
    for (const row of selectAllVouchers.iterate()) {
      const payload = row.xml || "";
      const isCompact = payload.charCodeAt(0) === 123 /* '{' */;
      const parsed = parseStoredVoucherPayload(payload, parseFn);
      indexOne(row.key, row.date || "", parsed);
      if (compact && !isCompact && parsed) {
        toCompact.push([JSON.stringify(parsed), row.key]);
      }
    }
    if (toCompact.length > 0) {
      // One-time in-place compaction of legacy raw-XML rows shrinks the DB ~9-10x without re-reading Tally.
      try {
        db.transaction(() => {
          for (const [compactJson, key] of toCompact) updateXmlOnly.run(compactJson, key);
        })();
        dirtyFullReset = true;
      } catch { /* non-fatal; in-memory index is still warm */ }
    }
    parsedIndex = { entries, byLedger, parseFn, indexOne };
    return parsedIndex;
  };

  // A cache written by the JSON backend is imported once, so a machine that
  // already scanned does not have to read Tally again.
  if (!meta) {
    const legacyFile = evidenceCachePath(dir, companyName);
    const legacy = loadEvidenceCache(legacyFile);
    if (legacy) {
      db.transaction(() => {
        for (const [key, voucher] of Object.entries(legacy.vouchers)) upsert.run(key, voucher.alterId ?? 0, voucher.date ?? "", voucher.xml);
      })();
      meta = { ...legacy };
      delete meta.vouchers;
      persistMeta();
      try { fs.renameSync(legacyFile, `${legacyFile}.imported`); } catch { /* keep the old file */ }
    }
  }

  return {
    backend: "sqlite",
    get isOpen() { return Boolean(db?.open); },
    get meta() { return meta; },
    reset(fresh) {
      parsedIndex = null;
      dirtyFullReset = true;
      db.transaction(() => { db.exec("delete from vouchers; delete from meta;"); })();
      const { vouchers, ...empty } = emptyEvidenceCache(fresh);
      meta = empty;
      return meta;
    },
    put(entries) {
      if (!entries || entries.length === 0) return;
      db.transaction(() => { for (const e of entries) upsert.run(e.key, e.alterId ?? 0, e.date ?? "", e.xml); })();
      if (parsedIndex) {
        for (const e of entries) {
          removeIndexedVoucher(parsedIndex, e.key);
          const parsed = e.parsed !== undefined ? e.parsed : parseStoredVoucherPayload(e.xml, parsedIndex.parseFn);
          parsedIndex.indexOne(e.key, e.date || "", parsed);
        }
      }
    },
    dropMissing(keys, { from, to }) {
      const inRange = selectKeysInRange.all(from, to);
      const gone = inRange.filter((row) => !keys.has(row.key));
      if (gone.length === 0) return 0;
      db.transaction(() => { for (const row of gone) deleteByKey.run(row.key); })();
      if (parsedIndex) {
        for (const row of gone) removeIndexedVoucher(parsedIndex, row.key);
      }
      return gone.length;
    },
    window(from, to) {
      return selectWindowXml.all(from, to).map((row) => row.xml);
    },
    windowParsed(from, to, parseFn, ledgerKeys = null) {
      return queryParsedIndex(ensureParsedIndex(parseFn), from, to, ledgerKeys);
    },
    clearMemoryIndex() { parsedIndex = null; },
    count() { return countVouchers.get().n; },
    commit() {
      if (!meta) return;
      persistMeta();
      // Keep delta commits non-blocking; only truncate WAL after full resets or compaction.
      try { db.pragma(dirtyFullReset ? "wal_checkpoint(TRUNCATE)" : "wal_checkpoint(PASSIVE)"); } catch { /* a reader holds it; try next time */ }
      dirtyFullReset = false;
    },
    close() {
      parsedIndex = null;
      try { db.pragma("wal_checkpoint(TRUNCATE)"); } catch { /* ignore */ }
      try { db.close(); } catch { /* ignore */ }
    },
  };
}

const openStores = new Map();
const MAX_OPEN_EVIDENCE_STORES = 4;

/**
 * Opens (once per file) the evidence store for a company. SQLite is used when
 * the driver loads and the database opens; otherwise the JSON file is used.
 * Set GAJKESARI_EVIDENCE_BACKEND=json to force the older storage.
 */
export function getEvidenceStore({ dir, companyName, companyGuid, compact = false, backend = process.env.GAJKESARI_EVIDENCE_BACKEND || "auto" }) {
  const wantsSqlite = backend !== "json";
  const guidKey = String(companyGuid ?? "").trim().toLowerCase();
  const mapKey = `${wantsSqlite ? "sqlite" : "json"}:${evidenceCachePath(dir, companyName)}:${guidKey}`;
  const existing = openStores.get(mapKey);
  if (existing) {
    if (existing.isOpen === false) {
      openStores.delete(mapKey);
    } else {
      // LRU touch
      openStores.delete(mapKey);
      openStores.set(mapKey, existing);
      return existing;
    }
  }
  let store = null;
  if (wantsSqlite) {
    const Database = loadSqliteDriver();
    if (Database) {
      try { store = openSqliteStore({ dir, companyName, companyGuid, compact }, Database); } catch (err) {
        console.warn("[evidence-store] SQLite open failed, falling back to JSON:", err instanceof Error ? err.message : String(err));
        store = null;
      }
    }
  }
  store ??= openJsonStore({ dir, companyName });
  // Release in-memory parsed indexes on older companies before adding a new one so switching companies never leaks RAM.
  if (openStores.size >= MAX_OPEN_EVIDENCE_STORES) {
    const oldestKey = openStores.keys().next().value;
    if (oldestKey !== undefined) {
      const oldest = openStores.get(oldestKey);
      openStores.delete(oldestKey);
      oldest?.close?.();
    }
  } else {
    for (const other of openStores.values()) other?.clearMemoryIndex?.();
  }
  openStores.set(mapKey, store);
  return store;
}

export function closeEvidenceStores() {
  for (const store of openStores.values()) store.close();
  openStores.clear();
}
