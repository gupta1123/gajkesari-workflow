import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { RECONCILE_EVERY_MS } from "./company-evidence-cache.mjs";

const SCHEMA = 1;
const RETRY_AFTER_FAILURE_MS = 10 * 60_000;
const WAIT_FOR_REFRESH_MS = 90_000;

function sameCounters(left, right) {
  return left.altVchId === right.altVchId && left.altMstId === right.altMstId;
}

export function createCustomerDues({ dir, normalizeLedger, readActiveCompany, readCounters, scan, today, onStatus = () => {} }) {
  const snapshots = new Map();
  const externalChecks = new Map();
  let running = null;
  let progress = "";
  let failure = null;
  const directory = (company) => path.join(dir, createHash("sha256")
    .update(JSON.stringify([company.tallyUrl, company.guid, company.financialYear])).digest("hex"));
  const filename = (company) => path.join(directory(company), "dues.json");
  const checkFilename = (company) => path.join(directory(company), "last-check.json");

  function get(company) {
    const key = filename(company);
    if (!snapshots.has(key)) {
      let saved = null;
      try {
        const value = JSON.parse(fs.readFileSync(key, "utf8"));
        if (value.schema === SCHEMA && Array.isArray(value.buckets) && value.counters) saved = value;
      } catch {
        // A missing or unreadable snapshot can be prepared again from Tally.
      }
      snapshots.set(key, saved);
    }
    return snapshots.get(key);
  }

  function getExternalCheck(company) {
    const key = filename(company);
    if (!externalChecks.has(key)) {
      let savedCheck = null;
      try {
        const value = JSON.parse(fs.readFileSync(checkFilename(company), "utf8"));
        if (value && typeof value.checkedAt === "string") {
          savedCheck = {
            checkedAt: value.checkedAt,
            customers: Number.isFinite(value.customers) ? value.customers : null,
            openBills: Number.isFinite(value.openBills) ? value.openBills : null,
          };
        }
      } catch {
        // Optional metadata file; missing or corrupt is safe to ignore.
      }
      externalChecks.set(key, savedCheck);
    }
    return externalChecks.get(key);
  }

  // `ignoreAge` is for answering a page: Tally's change counters already prove
  // nothing changed, so an old snapshot is still right. The hourly rebuild is
  // done in the background and must never leave a page waiting on a full export.
  function isCurrent(snapshot, date, counters, ignoreAge = false) {
    return snapshot?.asOfDate === date && sameCounters(snapshot.counters, counters) &&
      (ignoreAge || Date.now() - Date.parse(snapshot.preparedAt) < RECONCILE_EVERY_MS);
  }

  function status(company) {
    if (!company) return { status: "no_company", hasSnapshot: false };
    const key = filename(company);
    const saved = get(company);
    const ext = getExternalCheck(company);
    const savedAt = saved?.checkedAt ? Date.parse(saved.checkedAt) : 0;
    const extAt = ext?.checkedAt ? Date.parse(ext.checkedAt) : 0;
    const useExt = Boolean(ext && extAt >= savedAt);
    const checkedAt = useExt ? ext.checkedAt : (saved?.checkedAt ?? null);
    const customers = useExt
      ? ext.customers
      : (saved ? saved.buckets.length : null);
    const openBills = useExt
      ? ext.openBills
      : (saved ? saved.buckets.reduce((count, bucket) => count + bucket.openBills.length, 0) : null);
    return {
      status: running ? "checking" : (saved || ext) ? "prepared" : "not_prepared",
      hasSnapshot: Boolean(saved),
      companyName: company.companyName,
      financialYear: company.financialYear,
      checkedAt,
      customers,
      openBills,
      lastError: failure?.file === key ? failure.message : null,
      progress,
    };
  }

  function recordExternalCheck(company, info = {}) {
    if (!company?.guid || !company?.tallyUrl) return;
    const key = filename(company);
    const entry = {
      checkedAt: info.checkedAt || new Date().toISOString(),
      customers: Number.isFinite(info.customers) ? info.customers : null,
      openBills: Number.isFinite(info.openBills) ? info.openBills : null,
    };
    externalChecks.set(key, entry);
    try {
      fs.mkdirSync(directory(company), { recursive: true });
      const checkFile = checkFilename(company);
      const temp = `${checkFile}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(entry));
      fs.renameSync(temp, checkFile);
    } catch {
      // Non-fatal: in-memory status is already updated.
    }
    if (failure?.file === key) failure = null;
    onStatus();
  }

  function prepare({ full = false, automatic = false, target, signal } = {}) {
    if (running && target) throw new Error("Customer dues are already being checked. Retry when idle.");
    if (running) return running;
    let file;
    const report = (message) => { progress = message; onStatus(); };
    running = (async () => {
      const company = await readActiveCompany();
      if (!company) {
        if (automatic) return null;
        throw new Error("Open a company in Tally Prime and try again.");
      }
      signal?.throwIfAborted();
      if (target && (target.company_guid.toLowerCase() !== company.guid || target.financial_year !== company.financialYear)) throw new Error("Open the selected company and financial year before refreshing dues.");
      const saved = get(company);
      if (automatic && !saved) return company;
      file = filename(company);
      // A rebuild that just failed (Tally busy or slow) is not retried every minute.
      if (automatic && failure?.file === file && Date.now() - failure.at < RETRY_AFTER_FAILURE_MS) return company;
      if (failure?.file === file) failure = null;
      report("Checking Tally for changes…");
      const date = today();
      const before = await readCounters(company);
      let snapshot;
      if (!full && isCurrent(saved, date, before)) {
        snapshot = { ...saved, checkedAt: new Date().toISOString() };
      } else {
        const result = await scan(company, {
          date, counters: before, cacheDir: directory(company), forceRebuild: full, onProgress: report,
        });
        signal?.throwIfAborted();
        const active = await readActiveCompany();
        if (!active || directory(active) !== directory(company)) throw new Error("The active company in Tally changed. Check customer dues again.");
        const after = await readCounters(company);
        if (today() !== date || !sameCounters(before, after)) throw new Error("Tally changed during the scan. Check customer dues again.");
        const checkedAt = new Date().toISOString();
        const buckets = Object.values(result.byLedger);
        snapshot = {
          schema: SCHEMA, asOfDate: date, counters: before, checkedAt, preparedAt: checkedAt, buckets,
        };
        fs.mkdirSync(directory(company), { recursive: true });
        const temp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temp, JSON.stringify(snapshot));
        fs.renameSync(temp, file);
      }
      snapshots.set(file, snapshot);
      return company;
    })().catch((error) => {
      if (file) failure = { file, message: error.message, at: Date.now() };
      throw error;
    }).finally(() => { running = null; progress = ""; onStatus(); });
    onStatus();
    return running;
  }

  async function read(company, ledgerNames, verifyCounters) {
    let saved = get(company);
    if (!saved || saved.asOfDate !== today()) return null;
    let counters = await verifyCounters();
    if (!isCurrent(saved, today(), counters, true) && running) {
      // Tally changed and a refresh is already under way: wait for it instead of
      // starting a second full read of the same data.
      let timer;
      await Promise.race([running.catch(() => null), new Promise((resolve) => { timer = setTimeout(resolve, WAIT_FOR_REFRESH_MS); })]);
      clearTimeout(timer);
      saved = get(company);
      if (!saved || saved.asOfDate !== today()) return null;
      counters = await verifyCounters();
    }
    if (!isCurrent(saved, today(), counters, true)) return null;
    const indexed = new Map(saved.buckets.map((bucket) => [normalizeLedger(bucket.ledgerName), bucket]));
    const byLedger = Object.fromEntries(ledgerNames.map((name) => {
      const bucket = indexed.get(normalizeLedger(name));
      return [name, bucket
        ? { ...bucket, ledgerName: name }
        : { ledgerName: name, openBills: [], existingAdvances: [], rawCount: 0 }];
    }));
    const ledgerName = ledgerNames[0];
    return {
      ledgerName, ledgerNames, byLedger,
      openBills: byLedger[ledgerName].openBills,
      existingAdvances: byLedger[ledgerName].existingAdvances,
      rawCount: Object.values(byLedger).reduce((sum, bucket) => sum + bucket.rawCount, 0),
      dataSource: "prepared_customer_dues",
      checkedAt: new Date().toISOString(),
      queryDiagnostics: { scanMode: "prepared_customer_dues", evidenceCache: { mode: "unchanged" } },
    };
  }

  function summary(company) {
    const saved = get(company);
    return { status: status(company).status, preparedAt: saved?.preparedAt ?? null, checkedAt: saved?.checkedAt ?? null,
      customers: saved?.buckets.length ?? null,
      openBills: saved ? saved.buckets.reduce((count, bucket) => count + bucket.openBills.length, 0) : null };
  }
  return { prepare, read, status, summary, recordExternalCheck };
}
