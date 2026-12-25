import { apiFetch } from "@/lib/api-client";
import { runCashDiscountLiveRequest } from "@/lib/cash-discount-live";
import { chunk, resolveScopedLedgers, type CustomerScope, type ScopeMaster } from "@/lib/cash-discount-scope-ledgers";

// The connector answers one small, filtered open-bills question at a time.
const LEDGERS_PER_READ = 50;

// How the open bills were read, so the page can say so plainly.
export type ScanInfo = { mode: "fast" | "batch"; label: string; detail: string };

export const DEFAULT_CUSTOMER_SCOPE: CustomerScope = {
  mode: "automatic",
  selectedGroupNames: ["Sundry Debtors"],
  includeNestedGroups: true,
  excludedGroupNames: [],
  excludedLedgerNames: [],
};

// "2026-27" -> "2026-04-01". Limiting the voucher history Tally scans keeps one
// read inside Tally's own 60-second export limit on large companies.
export function financialYearStart(financialYear: string | null | undefined) {
  const match = /^(\d{4})\s*-\s*\d{2,4}$/.exec(String(financialYear ?? "").trim());
  return match ? `${match[1]}-04-01` : null;
}

type LiveLedger = ScopeMaster & { gstin?: string | null };
// Only the contact details travel with the scan, so the request stays small.
function contactFields(ledger: LiveLedger) {
  const raw = ((ledger as { raw?: Record<string, unknown> }).raw ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ["phone", "email", "contactPerson"]) if (raw[key]) out[key] = raw[key];
  return out;
}
export type InvoiceEvent = {
  kind: string; number: string | null; type: string; reference: string;
  date: string | null; amount: number; onAccount?: number; voucherTotal?: number;
};
export type InvoiceHistory = {
  original: number; single: boolean; difference: number; events: InvoiceEvent[];
};
export type AllocationSuggestion = { reference: string; date: string; amount: number };
export type SettlementCheck = { verified: boolean; credits: number; reason: string | null; suggestions: AllocationSuggestion[] };
export type CustomerBalance = {
  suggestions?: AllocationSuggestion[];
  verified: boolean;
  hold: string | null;
  net: number | null;
  credits: number;
  ledger: number | null;
  difference: number | null;
  onAccount: number;
  entries: Array<{ tallyDueDate?: string | null; history?: InvoiceHistory | null; kind: string; reference: string | null; number?: string; date: string | null; type: string; amount: number }>;
};
type LedgerBucket = { settlementCheck?: SettlementCheck; balance?: CustomerBalance; complete?: boolean; openBills?: unknown[]; settledBills?: unknown[] };

// Says how much of the scan came from the connector's local copy of Tally's vouchers.
function describeCache(cache: { mode?: string; vouchersRead?: number; cachedVouchers?: number } | undefined, customerCount: number) {
  const base = `Read ${customerCount} customers in one pass.`;
  if (cache?.mode === "unchanged") return `${base} Nothing changed in Tally since the last scan, so saved vouchers were reused.`;
  if (cache?.mode === "delta") return `${base} Only ${cache.vouchersRead ?? 0} changed voucher(s) were read; the rest came from the saved copy.`;
  if (cache?.mode === "rebuilt") return `${base} First scan: all vouchers were read and saved, so later scans will be much faster.`;
  return base;
}

// Tally serves one request at a time; a batch that queued behind the previous
// export is safe to repeat after a short pause.
async function withBusyRetry<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const busy = error instanceof Error && /tally is busy/i.test(error.message);
      if (!busy || attempt >= 8) throw error;
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) { reject(signal.reason ?? new DOMException("Aborted", "AbortError")); return; }
        const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new DOMException("Aborted", "AbortError")); };
        const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, 5000);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      signal?.throwIfAborted();
    }
  }
}

async function readError(response: Response) {
  const payload = (await response.json().catch(() => ({}))) as { error?: string };
  return payload.error || `Request failed with status ${response.status}`;
}

export async function loadCustomerScope(connectionId: string, companyName: string): Promise<CustomerScope> {
  const params = new URLSearchParams({ connectionId, companyName });
  const response = await apiFetch(`/api/settings/cash-discount-customer-scope?${params}`, { cache: "no-store" });
  // 409 = the scope table has not been installed yet: use the default scope.
  if (response.status === 409) return DEFAULT_CUSTOMER_SCOPE;
  if (!response.ok) throw new Error(await readError(response));
  const payload = (await response.json()) as { settings?: Partial<CustomerScope> };
  return { ...DEFAULT_CUSTOMER_SCOPE, ...payload.settings };
}

// Tally answers one request at a time, so a second scan for the same company
// (a refresh click, StrictMode remount, or cache-to-live company update racing
// the initial load) shares the scan that is already running. Each caller keeps
// its own AbortSignal so one caller cancelling never poisons another caller.
type SharedEntry<T> = {
  promise: Promise<T>;
  controller: AbortController;
  waiters: number;
  cancelTimer?: ReturnType<typeof setTimeout>;
  progressListeners: Set<(message: string) => void>;
  scanInfoListeners: Set<(info: ScanInfo) => void>;
  lastProgress?: string;
  lastScanInfo?: ScanInfo;
};

const scansInFlight = new Map<string, SharedEntry<unknown>>();

// The last finished result per company, kept in memory only (never written to
// browser storage), so reopening a page shows it at once while Tally is re-read.
const MAX_LAST_RESULTS = 2;
const lastResults = new Map<string, { at: number; payload: unknown }>();
const scanKey = (params: Pick<LiveReadParams, "analysePath" | "connectionId" | "companyName" | "financialYear">) =>
  `${params.analysePath ?? ""}::${params.connectionId}::${params.companyName}::${params.financialYear ?? ""}`;

function setLastResult(key: string, payload: unknown) {
  if (lastResults.has(key)) lastResults.delete(key);
  lastResults.set(key, { at: Date.now(), payload });
  while (lastResults.size > MAX_LAST_RESULTS) {
    const oldest = lastResults.keys().next().value;
    if (oldest !== undefined) lastResults.delete(oldest);
  }
}

export function peekLiveDashboard<T>(params: Pick<LiveReadParams, "analysePath" | "connectionId" | "companyName" | "financialYear">) {
  return (lastResults.get(scanKey(params)) as { at: number; payload: T } | undefined) ?? null;
}

export function clearLiveDashboardCache(connectionId?: string, companyName?: string) {
  if (!connectionId && !companyName) {
    lastResults.clear();
    recentMastersCache.clear();
    return;
  }
  const needle = `::${connectionId ?? ""}::${companyName ?? ""}`;
  for (const key of [...lastResults.keys()]) {
    if (key.includes(needle)) lastResults.delete(key);
  }
  if (connectionId && companyName) {
    recentMastersCache.delete(`${connectionId}::${companyName}`);
  }
}

function runSharedInFlight<T>(
  map: Map<string, SharedEntry<unknown>>,
  key: string,
  params: LiveReadParams,
  start: (shared: SharedEntry<T>) => Promise<T>,
): Promise<T> {
  let entry = map.get(key) as SharedEntry<T> | undefined;
  if (entry?.controller.signal.aborted) {
    map.delete(key);
    entry = undefined;
  }
  if (!entry) {
    const controller = new AbortController();
    const created: SharedEntry<T> = {
      promise: null as unknown as Promise<T>,
      controller,
      waiters: 0,
      progressListeners: new Set(),
      scanInfoListeners: new Set(),
    };
    created.promise = start(created).finally(() => {
      if (created.cancelTimer !== undefined) {
        clearTimeout(created.cancelTimer);
        created.cancelTimer = undefined;
      }
      if (map.get(key) === created) map.delete(key);
    });
    created.promise.catch(() => undefined);
    map.set(key, created as SharedEntry<unknown>);
    entry = created;
  }

  if (entry.cancelTimer !== undefined) {
    clearTimeout(entry.cancelTimer);
    entry.cancelTimer = undefined;
  }

  const shared = entry;
  shared.waiters += 1;
  if (params.onProgress) {
    shared.progressListeners.add(params.onProgress);
    if (shared.lastProgress) params.onProgress(shared.lastProgress);
  }
  if (params.onScanInfo) {
    shared.scanInfoListeners.add(params.onScanInfo);
    if (shared.lastScanInfo) params.onScanInfo(shared.lastScanInfo);
  }

  const detach = () => {
    if (params.onProgress) shared.progressListeners.delete(params.onProgress);
    if (params.onScanInfo) shared.scanInfoListeners.delete(params.onScanInfo);
  };

  if (!params.signal) {
    return shared.promise.finally(() => {
      detach();
      shared.waiters = Math.max(0, shared.waiters - 1);
    });
  }

  const callerSignal = params.signal;
  if (callerSignal.aborted) {
    detach();
    shared.waiters = Math.max(0, shared.waiters - 1);
    return Promise.reject(callerSignal.reason ?? new DOMException("Aborted", "AbortError"));
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      detach();
      shared.waiters = Math.max(0, shared.waiters - 1);
      // Short grace window lets StrictMode remounts or immediate refreshes
      // seamlessly adopt the running Tally scan instead of cancelling it.
      if (shared.waiters === 0 && !shared.controller.signal.aborted) {
        shared.cancelTimer = setTimeout(() => {
          shared.cancelTimer = undefined;
          if (shared.waiters === 0 && !shared.controller.signal.aborted) {
            if (map.get(key) === shared) map.delete(key);
            shared.controller.abort();
          }
        }, 150);
      }
      reject(callerSignal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    callerSignal.addEventListener("abort", onAbort, { once: true });
    shared.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        callerSignal.removeEventListener("abort", onAbort);
        detach();
        shared.waiters = Math.max(0, shared.waiters - 1);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        callerSignal.removeEventListener("abort", onAbort);
        detach();
        shared.waiters = Math.max(0, shared.waiters - 1);
        reject(error);
      },
    );
  });
}

export function loadLiveCashDiscountDashboard<T>(params: LiveReadParams): Promise<T> {
  const key = scanKey(params);
  return runSharedInFlight<T>(scansInFlight, key, params, (shared) =>
    runLiveCashDiscountDashboard<T>({
      ...params,
      signal: shared.controller.signal,
      onProgress: (message) => {
        shared.lastProgress = message;
        for (const fn of shared.progressListeners) fn(message);
      },
      onScanInfo: (info) => {
        shared.lastScanInfo = info;
        for (const fn of shared.scanInfoListeners) fn(info);
      },
    }).then((payload) => {
      setLastResult(key, payload);
      return payload;
    }),
  );
}

export type LiveReadParams = {
  connectionId: string;
  companyName: string;
  financialYear?: string | null;
  signal?: AbortSignal;
  // Which analysis the API runs; the follow-ups page asks for its own, lighter one.
  analysePath?: string;
  onProgress?: (message: string) => void;
  onScanInfo?: (info: ScanInfo) => void;
};

export type LiveOpenBills = { customers: LiveLedger[]; byLedger: Record<string, LedgerBucket> };

// Cash Discount and follow-ups read the same data; callers on the same company
// share one running read so Tally is never asked twice at once.
const readsInFlight = new Map<string, SharedEntry<unknown>>();

export function readLiveOpenBills(params: LiveReadParams): Promise<LiveOpenBills> {
  const key = `${params.analysePath ?? ""}::${params.connectionId}::${params.companyName}::${params.financialYear ?? ""}`;
  return runSharedInFlight<LiveOpenBills>(readsInFlight, key, params, (shared) =>
    readLiveOpenBillsNow({
      ...params,
      signal: shared.controller.signal,
      onProgress: (message) => {
        shared.lastProgress = message;
        for (const fn of shared.progressListeners) fn(message);
      },
      onScanInfo: (info) => {
        shared.lastScanInfo = info;
        for (const fn of shared.scanInfoListeners) fn(info);
      },
    }),
  );
}

/**
 * Reads the in-scope customers' open bills live from Tally. A whole-company scan
 * is tried first; connectors without it fall back to per-customer batches.
 * Nothing partial is ever returned: a failed read fails the whole refresh.
 */
// Short-lived cache of company ledger masters (30s) so bulk Debit Note
// creation does not re-download all company ledgers once per proposal.
const recentMastersCache = new Map<string, { at: number; ledgers: LiveLedger[] }>();
const MASTERS_CACHE_TTL_MS = 30_000;

async function readLiveOpenBillsNow(params: LiveReadParams): Promise<LiveOpenBills> {
  const { connectionId, companyName, signal, onProgress, onScanInfo } = params;
  const financialYear = params.financialYear ?? null;
  const queryPurpose = params.analysePath === "/api/collections/follow-ups/analyse" ? "followup_balances" : "cd_balances";
  const dateFrom = financialYearStart(financialYear);

  onProgress?.("Updating from Tally…");
  const [scope, masters] = await Promise.all([
    loadCustomerScope(connectionId, companyName),
    withBusyRetry(signal, () => runCashDiscountLiveRequest<{ ledgers?: LiveLedger[]; groups?: ScopeMaster[] }>({
      connectionId, companyName, financialYear, signal, onProgress,
      operation: "ledger_masters",
      payload: { requestedMasterTypes: ["ledger", "group"], fieldProfile: "collections" },
    })),
  ]);
  if (masters.ledgers?.length) {
    const now = Date.now();
    for (const [k, v] of recentMastersCache.entries()) {
      if (now - v.at >= MASTERS_CACHE_TTL_MS) recentMastersCache.delete(k);
    }
    if (recentMastersCache.size >= 4) {
      const oldest = recentMastersCache.keys().next().value;
      if (oldest !== undefined) recentMastersCache.delete(oldest);
    }
    recentMastersCache.set(`${connectionId}::${companyName}`, { at: now, ledgers: masters.ledgers });
  }
  const customers = resolveScopedLedgers({ groups: masters.groups ?? [], ledgers: masters.ledgers ?? [] }, scope) as LiveLedger[];
  if (!customers.length) throw new Error("No customers match the Cash Discount customer scope. Review it in Settings.");

  const byLedger: Record<string, LedgerBucket> = Object.create(null);

  // Preferred: one whole-company read inside the connector. Older connectors
  // reject it immediately, and then we fall back to per-customer batches.
  let scanned = false;
  try {
    onScanInfo?.({ mode: "fast", label: "Fast scan", detail: `Reading all ${customers.length} customers in one pass.` });
    onProgress?.("Reading invoices from Tally…");
    const read = await withBusyRetry(signal, () => runCashDiscountLiveRequest<{ byLedger?: Record<string, LedgerBucket>; queryDiagnostics?: { evidenceCache?: { mode?: string; vouchersRead?: number; cachedVouchers?: number } } }>({
      connectionId, companyName, financialYear, signal, onProgress,
      operation: "fetch_customer_open_bills",
      payload: { companyName, financialYear, queryPurpose, queryStrategy: "company_scan", ledgerNames: [], scopeLedgerNames: customers.map((customer) => customer.name) },
    }));
    Object.assign(byLedger, read.byLedger ?? {});
    scanned = true;
    onScanInfo?.({ mode: "fast", label: "Fast scan", detail: describeCache(read.queryDiagnostics?.evidenceCache, customers.length) });
  } catch (error) {
    if (!(error instanceof Error) || !/requires ledgerName/i.test(error.message)) throw error;
  }

  const batches = scanned ? [] : chunk(customers.map((customer) => customer.name), LEDGERS_PER_READ);
  if (!scanned) onScanInfo?.({
    mode: "batch",
    label: "Batch mode (slower)",
    detail: `${customers.length} customers in ${batches.length} reads of up to ${LEDGERS_PER_READ}. This connector version cannot scan the whole company in one pass; update the connector for the fast scan.`,
  });
  for (const [index, ledgerNames] of batches.entries()) {
    signal?.throwIfAborted();
    onProgress?.(`Batch mode: read ${index + 1} of ${batches.length} (${index * LEDGERS_PER_READ + ledgerNames.length} of ${customers.length} customers)...`);
    const read = await withBusyRetry(signal, () => runCashDiscountLiveRequest<{ byLedger?: Record<string, LedgerBucket> }>({
      connectionId, companyName, financialYear, signal, onProgress,
      operation: "fetch_customer_open_bills",
      payload: { companyName, financialYear, queryPurpose, ledgerNames, ...(dateFrom ? { dateFrom } : {}) },
    }));
    Object.assign(byLedger, read.byLedger ?? {});
  }

  const bucketFor = (name: string) => byLedger[name] ?? byLedger[name.trim()];
  if (queryPurpose === "cd_balances" && customers.some(c => !bucketFor(c.name)?.settlementCheck)) {
    throw new Error("Update the Tally connector to check payments and credits before creating debit notes.");
  }
  return { customers, byLedger };
}

// The scan is several MB of repeating text. Sent gzipped it is about a tenth of
// that. An API that predates this answers 400 or rejects the request; the plain
// body is then sent instead.
async function postAnalysis(path: string, signal: AbortSignal | undefined, payload: unknown) {
  const text = JSON.stringify(payload);
  const send = (body: BodyInit, type: string) => apiFetch(path, { method: "POST", headers: { "Content-Type": type }, signal, body });
  if (typeof CompressionStream !== "undefined") {
    try {
      const packed = await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
      const response = await send(packed, "application/x-gzip-json");
      if (response.status !== 400) return response;
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  return send(text, "application/json");
}

/** Reads the open bills, then has the API analyse them for the Cash Discount page. */
async function runLiveCashDiscountDashboard<T>(params: LiveReadParams): Promise<T> {
  const { connectionId, companyName, signal, onProgress } = params;
  const financialYear = params.financialYear ?? null;
  const { customers, byLedger } = await readLiveOpenBills(params);
  const followUps = params.analysePath === "/api/collections/follow-ups/analyse";
  const balances: Record<string, CustomerBalance> = Object.create(null);
  if (followUps) {
    for (const customer of customers) {
      const balance = (byLedger[customer.name] ?? byLedger[customer.name.trim()])?.balance;
      if (!balance) throw new Error("Balance checks require connector 0.1.103 or later. Update the connector and refresh.");
      const unexplained = balance.entries.some(entry => entry.history && entry.history.difference !== 0);
      const resolvedBalance = !balance.hold && unexplained
        ? { ...balance, hold: "Review unexplained invoice adjustments in Tally." } : balance;
      // Key by canonical trimmed name so whitespace-padded Tally ledgers never create duplicate rows.
      const canonical = customer.name.trim() || customer.name;
      balances[canonical] = resolvedBalance;
    }
  }
  onProgress?.("Updating from Tally…");
  const followUpOpenBillsByLedger = followUps
    ? Object.fromEntries(
        Object.entries(byLedger).map(([name, bucket]) => {
          const tallyDueByRef = new Map<string, string>();
          for (const e of bucket.balance?.entries ?? []) {
            if (e.kind === "Invoice" && e.reference && e.tallyDueDate) {
              tallyDueByRef.set(e.reference, e.tallyDueDate);
            }
          }
          const openBills = (bucket.openBills ?? []).map((rawBill) => {
            const bill = rawBill as Record<string, unknown>;
            if (bill.dueDate || tallyDueByRef.size === 0) return bill;
            const ref = String(bill.referenceName ?? bill.voucherNumber ?? "");
            const tallyDue = ref ? tallyDueByRef.get(ref) : undefined;
            return tallyDue ? { ...bill, dueDate: tallyDue } : bill;
          });
          return [name, { openBills }];
        })
      )
    : byLedger;
  const response = await postAnalysis(params.analysePath ?? "/api/collections/live/analyse", signal, {
      connectionId,
      companyName,
      financialYear,
      scan: {
        financialYear,
        openBillsResult: { result: { byLedger: followUpOpenBillsByLedger } },
        ledgers: customers.map((customer) => ({ name: customer.name, parent: customer.parent ?? null, gstin: customer.gstin ?? null, raw: contactFields(customer) })),
        scanSummary: { complete: true, customerCount: customers.length },
      },
    });
  if (!response.ok) throw new Error(await readError(response));
  const dashboard = await response.json();
  if (followUps) return { ...dashboard, balances } as T;
  const reviews = new Map<string, { customer: string; references: string[]; reason: string; suggestions: AllocationSuggestion[] }>();
  for (const row of dashboard.settlementReviews ?? []) {
    const check = byLedger[row.customer]?.settlementCheck;
    const review = reviews.get(row.customer) ?? { customer: row.customer, references: [] as string[],
      reason: check?.reason || row.reason, suggestions: check?.suggestions ?? [] };
    review.references.push(row.reference);
    reviews.set(row.customer, review);
  }
  return { ...dashboard, settlementReviews: Array.from(reviews.values()) } as T;
}

/**
 * Queues one Cash Discount debit note. The customer's bills are re-read from
 * Tally just now and the server re-checks eligibility on that fresh evidence
 * before it queues the create command, so a stale dashboard row can never post.
 */
export async function queueLiveDebitNote(params: {
  connectionId: string;
  companyName: string;
  financialYear?: string | null;
  proposal: { partyLedgerName: string; linkedInvoiceNumber: string | null };
}) {
  const { connectionId, companyName, proposal } = params;
  const financialYear = params.financialYear ?? null;
  const cacheKey = `${connectionId}::${companyName}`;
  const cached = recentMastersCache.get(cacheKey);
  let ledgersList: LiveLedger[];
  if (cached && Date.now() - cached.at < MASTERS_CACHE_TTL_MS) {
    ledgersList = cached.ledgers;
  } else {
    const masters = await withBusyRetry(undefined, () => runCashDiscountLiveRequest<{ ledgers?: LiveLedger[] }>({
      connectionId, companyName, financialYear,
      operation: "ledger_masters",
      payload: { requestedMasterTypes: ["ledger"] },
    }));
    ledgersList = masters.ledgers ?? [];
    if (ledgersList.length) recentMastersCache.set(cacheKey, { at: Date.now(), ledgers: ledgersList });
  }
  const ledger = ledgersList.find((entry) => entry.name === proposal.partyLedgerName);
  const response = await apiFetch("/api/collections/live/prepare-debit-note", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      connectionId,
      companyName,
      queue: true,
      proposal: { partyLedgerName: proposal.partyLedgerName, linkedInvoiceNumber: proposal.linkedInvoiceNumber, financialYear },
      scan: {
        financialYear,
        ledgers: ledger ? [{ name: ledger.name, parent: ledger.parent ?? null, gstin: ledger.gstin ?? null, raw: (ledger as { raw?: unknown }).raw ?? {} }] : [],
        scanSummary: { complete: true, customerCount: 1 },
      },
    }),
  });
  if (!response.ok) throw new Error(await readError(response));
  return (await response.json()) as { command?: { id: string; connectionId?: string } };
}
