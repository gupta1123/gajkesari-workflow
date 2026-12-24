// All internal amounts are integer paise. A pool belongs to one customer
// and one Tally bill reference. Never infer an allocation from an amount.
export function normalizeBillRefKey(ref) {
  return String(ref || "").trim().toLowerCase();
}

export function traceAdvances(customer) {
  const pools = new Map();
  const seenOrigins = new Set();
  const events = customer.allocations.slice().sort((a, b) =>
    (a.date || "9999-99-99").localeCompare(b.date || "9999-99-99") ||
    ((a.value < 0 ? 0 : 1) - (b.value < 0 ? 0 : 1)) ||
    a.order - b.order ||
    a.value - b.value);
  for (const event of events) {
    const { ref, value, kind, line } = event;
    const refKey = normalizeBillRefKey(ref);
    if (!refKey) continue;
    const pool = pools.get(refKey) ?? [];
    const origin = /^(advance|new ref)$/i.test(kind);
    if (value < 0 && (origin || (/^agst ref$/i.test(kind) && pool.length))) {
      if (origin && (seenOrigins.has(refKey) || pool.some(part => part.event.line !== line))) {
        customer.uncertain.add(refKey);
      }
      if (origin) seenOrigins.add(refKey);
      pool.push({ event, remaining: -value });
      pools.set(refKey, pool);
    } else if (value > 0 && /^agst ref$/i.test(kind)) {
      let needed = value;
      event.funding = [];
      while (needed && pool.length) {
        const part = pool[0];
        const used = Math.min(needed, part.remaining);
        event.funding.push({ source: part.event, used });
        needed -= used;
        part.remaining -= used;
        if (!part.remaining) pool.shift();
      }
      if (needed || customer.uncertain.has(refKey)) event.unresolved = true;
    }
  }
}

// Suggestions are for review only. Do not mutate invoice amounts, receipt
// dates, ledger balances or payment eligibility. Never spend a rupee twice.
export function suggestOnAccount(entries, onAccount) {
  if (onAccount >= 0) return [];
  const invoices = entries.filter(e => e.kind === "Invoice");
  if (invoices.some(e => !e.reference || !/^\d{4}-\d\d-\d\d$/.test(e.date) ||
    !Number.isFinite(Date.parse(e.date)) || new Date(e.date).toISOString().slice(0, 10) !== e.date)) return [];
  invoices.sort((a, b) => a.date.localeCompare(b.date) || a.reference.localeCompare(b.reference, undefined, { numeric: true }));
  const suggestions = [];
  let free = -onAccount;
  for (const invoice of invoices) {
    if (!free) break;
    const amount = Math.min(free, Math.round(invoice.amount * 100));
    suggestions.push({ reference: invoice.reference, date: invoice.date, amount: amount / 100 });
    free -= amount;
  }
  return suggestions;
}

// A narrated list is evidence for review, never authority to spread the
// whole note amount across its bills. Match serials only after a bill label.
export function noteReferences(text) {
  const serials = new Set();
  // Strip Indian FY suffixes like "-25-26", "/26-27", "-2025-26" so they are not expanded as serial ranges.
  const cleaned = String(text || "").replace(/[-/](?:20)?(\d{2})[-/](\d{2})\b/g, (full, y1, y2) =>
    ((Number(y1) + 1) % 100 === Number(y2) ? "" : full));
  for (const match of cleaned.matchAll(/\b(?:b(?:ill)?\.?|inv(?:oice)?\.?)\s*nos?\.?\s*[:#-]?\s*(\d+(?:\s*(?:,|&|and|-)\s*\d+)*)/gi)) {
    for (const range of match[1].split(/,|&|and/i)) {
      const [from, to = from] = range.split("-").map(Number);
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to < from || to - from > 500) continue;
      for (let i = from; i <= to; i++) serials.add(i);
    }
  }
  return serials;
}

export function sale(source) {
  return source?.value > 0 && /sales|invoice/i.test(source.type) && !/return|credit|purchase/i.test(source.type);
}

// An applied credit explains a ledger movement but is not proof of RTGS.
// Only a dated receipt or a draw from a traced receipt proves cash.
export function settlementProof(customer, ref, source, pending) {
  const refKey = normalizeBillRefKey(ref);
  const offsets = source.line.allocations.filter(a => /^agst ref$/i.test(a.kind));
  const single = source.line.allocations.length === offsets.length + 1 && !source.line.remainder;
  const original = single ? source.line.amount : source.value;
  const receipts = [];
  let uncertain = customer.uncertain.has(refKey) || !source.date || !!source.line.remainder ||
    (!single && offsets.length > 0);
  function add(event, amount) {
    if (!event.date || !/receipt/i.test(event.type) || event.opening || amount <= 0 ||
      event.line.allocations.some(a => a.value > 0)) {
      uncertain = true;
      return;
    }
    receipts.push({ date: event.date, amount: amount / 100, voucherNumber: event.number, voucherType: event.type });
  }
  for (const draw of offsets) {
    if (draw.unresolved || !draw.funding?.length || draw.value <= 0) uncertain = true;
    for (const part of draw.funding ?? []) add(part.source, part.used);
  }
  for (const payment of customer.applied.get(refKey) ?? []) add(payment, -payment.value);
  const paid = receipts.reduce((n, r) => n + Math.round(r.amount * 100), 0);
  receipts.sort((a, b) => a.date.localeCompare(b.date));
  return { originalAmount: original / 100, receipts, matchedReceiptAmount: paid ? paid / 100 : null,
    receiptDate: receipts.at(-1)?.date ?? null, sourceSalesLedgerName: source.salesLedger,
    invoiceEvidenceAmbiguous: uncertain || original - paid !== pending };
}
