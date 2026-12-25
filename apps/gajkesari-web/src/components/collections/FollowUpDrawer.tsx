"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowDownLeft, CheckCircle2, CircleAlert, FileText, Phone, RefreshCw, X } from "lucide-react";
import type { CustomerBalance } from "@/lib/cash-discount-live-dashboard";
import "./followup-drawer.css";
import { CreditSuggestions } from "./SettlementReview";

type Invoice = {
  reference: string; outstanding: number; date: string | null; dueDate?: string | null;
  dueDateReason?: string | null; dueDateSource?: string | null;
  age: number | null; terms: string; narration: string | null; phone: string; email?: string | null; tracking: string;
};
type Props = {
  name: string; balance: CustomerBalance; invoice?: Invoice; checked: Date | null;
  busy: boolean; error: string; refresh: () => Promise<void>; close: () => void; start?: () => void; startLabel?: string;
};

const currency = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 });
const dateFmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" });
const dateTimeFmt = new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" });

const money = (n: number) => currency.format(n);
const signed = (n: number | null) => n === null ? "Unverified" :
  money(Math.abs(n)) + (n < 0 ? " Cr" : n > 0 ? " Dr" : "");
const fmtDate = (s?: string | null) => s ? dateFmt.format(new Date(s.slice(0, 10) + "T00:00:00")) : "Unavailable";

function statusOf(balance: CustomerBalance, incomplete: boolean, hasInvoice: boolean) {
  if (!balance.verified || balance.net === null)
    return ["warn", "Balance unverified", "Compare the customer balance with Tally before following up."];
  if (incomplete)
    return ["warn", "Check invoice history", "Review the unexplained invoice adjustment in Tally before reminding."];
  if (balance.net <= 0)
    return ["blue", "Nothing due", balance.net < 0 ? "The customer has credit remaining." : "The customer owes nothing overall."];
  if (balance.credits > 0)
    return ["warn", "Reminder on hold", `${money(balance.credits)} in unallocated credit. Adjust it in Tally, then click Recheck Tally.`];
  if (balance.hold) return ["warn", "Reminder on hold", balance.hold];
  return ["green", hasInvoice ? "Ready to remind" : "Verified in Tally", ""];
}

function unappliedTitle(e: CustomerBalance["entries"][number]) {
  if (e.type && e.number) return `${e.type} ${e.number}`;
  if (e.type && e.kind === "On account" && e.reference) return `${e.type} ${e.reference}`;
  if (e.kind !== "On account" && e.reference) return `${e.kind} · ${e.reference}`;
  return e.kind;
}

function unappliedMeta(e: CustomerBalance["entries"][number]) {
  const parts: string[] = [];
  if (e.date) parts.push(fmtDate(e.date));
  const usedVoucher = Boolean(e.type && (e.number || (e.kind === "On account" && e.reference)));
  if (usedVoucher) {
    parts.push(e.kind);
    if (e.kind !== "On account" && e.reference && e.reference !== e.number) parts.push(e.reference);
  } else if (e.type) {
    parts.push(e.type);
  }
  return parts.join(" · ") || "Date unavailable";
}

export function FollowUpDrawer({ name, invoice, balance, checked, busy, error, close, refresh, start, startLabel }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  const matches = invoice ? balance.entries.filter(e => e.kind === "Invoice" &&
    e.reference === invoice.reference && (!invoice.date || e.date?.slice(0, 10) === invoice.date.slice(0, 10))) : [];
  const entry = matches.length === 1 ? matches[0] : undefined;
  const history = entry?.history;
  const incomplete = !!history?.difference;
  const [tone, label, message] = statusOf(balance, incomplete, !!invoice);
  const canStart = !!start && balance.verified && !balance.hold && !incomplete &&
    balance.net !== null && balance.net > 0 && !balance.credits;
  const StatusIcon = tone === "warn" ? CircleAlert : CheckCircle2;

  const events = history?.events ?? [];
  const hasRealActivity = events.some(e => e.kind !== "Sale" && e.kind !== "Bill opened");
  const openInvoicesCount = balance.entries.filter(e => e.kind === "Invoice").length;
  const references = balance.entries.filter(e => e !== entry).sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));

  const sumByKind = (kind: string) => balance.entries.reduce((n, e) => e.kind === kind ? n + e.amount : n, 0);
  const extraBalanceLines = ["Advance", "Credit note", "Other credit", "On account", "Other debit"]
    .map((kind) => ({
      kind,
      label: kind === "Advance" ? "Remaining advance" : kind === "Credit note" ? "Unapplied credit notes" : kind,
      amount: kind === "On account" ? balance.onAccount : sumByKind(kind),
    }))
    .filter((row) => Boolean(row.amount));

  const partiallyPaid = Boolean(invoice && history && Math.abs(history.original - invoice.outstanding) > 0.01);
  const missingPhone = Boolean(invoice && (!invoice.phone || /no number/i.test(invoice.phone)));
  const unappliedCredits = balance.entries
    .filter(e => e.kind !== "Invoice" && e.amount < 0)
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
  const otherDebits = balance.entries
    .filter(e => e.kind === "Other debit" || (e.kind === "On account" && e.amount > 0))
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? ""));
  const refCounts = new Map<string, number>();
  for (const e of balance.entries) {
    if (e.reference) refCounts.set(e.reference, (refCounts.get(e.reference) ?? 0) + 1);
  }
  const duplicateEntries = balance.entries.filter(e => e.reference && (refCounts.get(e.reference) ?? 0) > 1);
  const isNothingDue = Boolean(balance.verified && !incomplete && tone === "blue");
  const isCreditHold = Boolean(
    balance.verified && !incomplete && tone === "warn" && !canStart && (balance.credits > 0 || unappliedCredits.length > 0),
  );
  const flaggedEntries = !isNothingDue && !isCreditHold && tone === "warn" && balance.verified && !incomplete
    ? (/duplicate/i.test(balance.hold ?? "") && duplicateEntries.length > 0 ? duplicateEntries
      : /other debit/i.test(balance.hold ?? "") && otherDebits.length > 0 ? otherDebits : [])
    : [];
  const hasSuggestions = Boolean(balance.suggestions?.length);
  const ageText = !invoice ? ""
    : invoice.age == null ? "Check payment terms"
    : invoice.age > 0 ? `${invoice.age} ${invoice.age === 1 ? "day" : "days"} overdue`
    : invoice.age === 0 ? "Due today"
    : "Not due yet";
  const shortAgeText = !invoice ? ""
    : invoice.age == null ? "check terms"
    : invoice.age > 0 ? `${invoice.age}d overdue`
    : invoice.age === 0 ? "due today"
    : "not due yet";

  // Keep details collapsed by default so clean, credit-held, nothing-due, and customer drawers stay scannable;
  // auto-expand only for unverified balances, unexplained adjustments, or multi-invoice CN mismatches.
  const expandDetailsByDefault = !balance.verified || incomplete ||
    (tone === "warn" && !isCreditHold && flaggedEntries.length === 0);
  const [detailsOpen, setDetailsOpen] = useState(expandDetailsByDefault);
  const detailsCount = references.length + (hasRealActivity ? events.length : 0);

  return (
    <dialog className="fu-drawer" aria-labelledby="fd-heading" ref={dialog} onCancel={close}
      onClick={e => { if (e.target === dialog.current) close(); }}>
      <div className="fd-shell">
        <header>
          <div>
            <h2 id="fd-heading">{invoice?.reference ?? name}</h2>
            <p>{invoice ? name : "Customer account"}</p>
          </div>
          <button className="fd-close" aria-label="Close" onClick={close}><X size={16} /></button>
        </header>

        <div className="fd-body">
          {error && <p role="alert" className="fd-error">{error}</p>}

          {isNothingDue ? (
            <div role="status" className="fd-hero fd-blue">
              <div className="fd-hero-top">
                <strong>{signed(balance.net)}</strong>
                <span className="fd-pill fd-blue"><StatusIcon size={12} />{label}</span>
              </div>
              <p className="fd-hero-why">
                {invoice ? (
                  <>
                    Credits cover this <b>{money(invoice.outstanding)}</b> bill
                    {openInvoicesCount > 1 ? ` and ${openInvoicesCount - 1} other open ${openInvoicesCount - 1 === 1 ? "bill" : "bills"}` : ""} — no reminder needed.
                  </>
                ) : openInvoicesCount > 0 ? (
                  <>Credits cover all {openInvoicesCount} open {openInvoicesCount === 1 ? "bill" : "bills"} — no reminder needed.</>
                ) : (
                  message
                )}
              </p>
              {unappliedCredits.length > 0 && (
                <ul className="fd-hold-list" aria-label="Unapplied entries in Tally">
                  {unappliedCredits.slice(0, 4).map((e, i) => (
                    <li key={i}>
                      <div>
                        <b>{unappliedTitle(e)}</b>
                        <small>{unappliedMeta(e)}</small>
                      </div>
                      <b className="fd-credit">{signed(e.amount)}</b>
                    </li>
                  ))}
                  {unappliedCredits.length > 4 && (
                    <li className="fd-hold-more">+{unappliedCredits.length - 4} more below</li>
                  )}
                </ul>
              )}
            </div>
          ) : isCreditHold ? (
            <div role="status" className="fd-hero fd-warn">
              <div className="fd-hero-top">
                <strong>{money(balance.credits > 0 ? balance.credits : Math.abs(unappliedCredits.reduce((s, e) => s + e.amount, 0)))}</strong>
                <span className="fd-pill fd-warn"><StatusIcon size={12} />Unallocated in Tally</span>
              </div>
              <p className="fd-hero-why">
                {invoice ? (
                  <>
                    This bill is <b>{money(invoice.outstanding)}</b>
                    {shortAgeText ? ` (${shortAgeText})` : ""}. Customer net due is <b>{signed(balance.net)}</b>
                    {openInvoicesCount > 1 ? ` across ${openInvoicesCount} bills` : ""}.
                  </>
                ) : (
                  <>
                    Customer net due is <b>{signed(balance.net)}</b>
                    {openInvoicesCount > 0 ? ` across ${openInvoicesCount} open ${openInvoicesCount === 1 ? "bill" : "bills"}` : ""}.
                  </>
                )}
              </p>
              {unappliedCredits.length > 0 && (
                <ul className="fd-hold-list" aria-label="Unapplied entries in Tally">
                  {unappliedCredits.slice(0, 4).map((e, i) => (
                    <li key={i}>
                      <div>
                        <b>{unappliedTitle(e)}</b>
                        <small>{unappliedMeta(e)}</small>
                      </div>
                      <b className="fd-credit">{signed(e.amount)}</b>
                    </li>
                  ))}
                  {unappliedCredits.length > 4 && (
                    <li className="fd-hold-more">+{unappliedCredits.length - 4} more below</li>
                  )}
                </ul>
              )}
              {!hasSuggestions && (
                <p className="fd-hero-msg">Adjust this credit in Tally, then click Recheck Tally.</p>
              )}
            </div>
          ) : (
            <div role="status" className={"fd-hero fd-" + tone}>
              {invoice ? (
                <>
                  <div className="fd-hero-top">
                    <div className="fd-hero-amount">
                      <strong>{money(invoice.outstanding)}</strong>
                      {partiallyPaid && history && <span className="fd-hero-orig">of {money(history.original)}</span>}
                    </div>
                    <span className={`fd-pill fd-${tone}`}><StatusIcon size={12} />{label}</span>
                  </div>
                  <p className="fd-hero-why">
                    Billed {fmtDate(invoice.date)}
                    {invoice.dueDate ? ` · Due ${fmtDate(invoice.dueDate)}` : ""}
                    {ageText ? ` (${ageText})` : ""}.
                  </p>
                  <div className="fd-hero-foot">
                    <span>Customer net balance</span>
                    <b>
                      {signed(balance.net)}
                      {openInvoicesCount > 1 ? ` (${openInvoicesCount} bills)` : ""}
                    </b>
                  </div>
                </>
              ) : (
                <>
                  <div className="fd-hero-top">
                    <strong>{balance.net === null ? "Unavailable" : signed(balance.net)}</strong>
                    <span className={`fd-pill fd-${tone}`}><StatusIcon size={12} />{label}</span>
                  </div>
                  {openInvoicesCount > 0 && (
                    <p className="fd-hero-why">{openInvoicesCount} open {openInvoicesCount === 1 ? "invoice" : "invoices"} in Tally.</p>
                  )}
                </>
              )}
              {message && <p className="fd-hero-msg">{message}</p>}
              {incomplete && history && history.difference !== 0 && (
                <p className="fd-hero-why">Unexplained difference on this bill: <b>{signed(history.difference)}</b></p>
              )}
              {flaggedEntries.length > 0 && (
                <ul className="fd-hold-list" aria-label="Entries requiring review">
                  {flaggedEntries.slice(0, 4).map((e, i) => (
                    <li key={i}>
                      <div>
                        <b>{unappliedTitle(e)}</b>
                        <small>{unappliedMeta(e)}</small>
                      </div>
                      <b className={e.amount < 0 ? "fd-credit" : undefined}>{signed(e.amount)}</b>
                    </li>
                  ))}
                  {flaggedEntries.length > 4 && (
                    <li className="fd-hold-more">+{flaggedEntries.length - 4} more below</li>
                  )}
                </ul>
              )}
            </div>
          )}

          <CreditSuggestions suggestions={balance.suggestions} />

          {invoice && tone === "green" && (
            <dl className="fd-meta" aria-label="Reminder readiness">
              <div>
                <dt><Phone size={12} /> WhatsApp</dt>
                <dd className={missingPhone ? "fd-warn-text" : undefined}>
                  {missingPhone ? "Add on next step" : invoice.phone}
                </dd>
              </div>
              <div>
                <dt>Reminders</dt>
                <dd>{invoice.tracking}</dd>
              </div>
            </dl>
          )}

          <details className="fd-more" open={detailsOpen} onToggle={(e) => setDetailsOpen(e.currentTarget.open)}>
            <summary>
              {invoice
                ? `Tally breakdown & other entries${detailsCount > 0 ? ` (${detailsCount})` : ""}`
                : `Account entries (${references.length})`}
            </summary>

            <div className="fd-more-inner">
              {(extraBalanceLines.length > 0 || !balance.verified) && (
                <div className="fd-section">
                  <h3>Customer balance math</h3>
                  <dl>
                    <div><dt>All open invoices</dt><dd>{money(sumByKind("Invoice"))}</dd></div>
                    {extraBalanceLines.map(row => (
                      <div key={row.kind}>
                        <dt>{row.label}</dt>
                        <dd className={row.amount < 0 ? "fd-credit" : undefined}>{signed(row.amount)}</dd>
                      </div>
                    ))}
                    <div className="fd-total"><dt>Net balance</dt><dd>{signed(balance.net)}</dd></div>
                    {!balance.verified && <>
                      <div><dt>Tally closing balance</dt><dd>{signed(balance.ledger)}</dd></div>
                      <div><dt>Unexplained difference</dt><dd>{signed(balance.difference)}</dd></div>
                    </>}
                  </dl>
                </div>
              )}

              {invoice && (
                <div className="fd-section">
                  <h3>Payment dates &amp; terms</h3>
                  <div className="fd-dates">
                    <div>Invoice date<b>{fmtDate(invoice.date)}</b></div>
                    <div>Due date<b>{fmtDate(invoice.dueDate)}</b></div>
                  </div>
                  {(invoice.dueDateReason || invoice.terms) && (
                    <p className="fd-subnote">
                      {invoice.terms}
                      {invoice.dueDateReason && !invoice.dueDateReason.toLowerCase().startsWith(invoice.terms.toLowerCase())
                        ? ` · ${invoice.dueDateReason}`
                        : ""}
                    </p>
                  )}
                  {entry?.tallyDueDate && invoice.date && entry.tallyDueDate > invoice.date && entry.tallyDueDate !== invoice.dueDate && (
                    <p className="fd-subnote">Tally bill due date: {fmtDate(entry.tallyDueDate)}</p>
                  )}
                  {!history && <p className="fd-note">Original voucher details unavailable. Check this bill in Tally.</p>}
                  {history && !history.single && <p className="fd-note">Part of a larger voucher; only this reference’s share is shown.</p>}
                  {history && history.difference !== 0 && (
                    <p className="fd-note">Unmatched invoice adjustment: {signed(history.difference)}</p>
                  )}
                </div>
              )}

              {hasRealActivity && (
                <div className="fd-section">
                  <h3>Payments &amp; adjustments ({events.length})</h3>
                  <ol className="fd-history">{events.map((e, i) => (
                    <li key={i}>
                      <span className="fd-icon">{e.kind === "Sale" || e.kind === "Bill opened" ? <FileText size={14} /> : <ArrowDownLeft size={14} />}</span>
                      <div>
                        <b>{e.kind}</b>
                        <small>{fmtDate(e.date)} · {e.type} {e.number}</small>
                        {e.reference !== invoice?.reference && <small>{e.reference}</small>}
                        {e.voucherTotal != null && (
                          <p className="fd-split">
                            {money(e.voucherTotal)} total · {money(e.amount)} applied here
                            {e.onAccount ? ` · ${money(e.onAccount)} on account` : ""}
                            {Math.round((e.voucherTotal - e.amount - (e.onAccount ?? 0)) * 100) > 0 && " · remainder on other references"}
                          </p>
                        )}
                      </div>
                      <b>{money(e.amount)}</b>
                    </li>
                  ))}</ol>
                </div>
              )}

              {references.length > 0 && (
                <div className="fd-section">
                  <h3>{invoice ? "Other customer entries" : "Account entries"} ({references.length})</h3>
                  <ul className="fd-history">{references.slice(0, 30).map((e, i) => (
                    <li key={i}>
                      <div>
                        <b>{e.kind}{e.kind !== "On account" && e.reference ? ` · ${e.reference}` : ""}</b>
                        <small>{fmtDate(e.date)} · {e.type} {e.number ?? (e.kind === "On account" ? e.reference : "")}</small>
                      </div>
                      <b className={e.amount < 0 ? "fd-credit" : undefined}>{signed(e.amount)}</b>
                    </li>
                  ))}
                  {references.length > 30 && (
                    <li className="fd-hold-more">+{references.length - 30} more entries in Tally</li>
                  )}
                  </ul>
                </div>
              )}

              {invoice?.email && (
                <div className="fd-section">
                  <dl><div><dt>Email</dt><dd>{invoice.email}</dd></div></dl>
                </div>
              )}

              {invoice?.narration && (
                <div className="fd-section">
                  <h3>Narration in Tally</h3>
                  <blockquote className="fd-narration">{invoice.narration}</blockquote>
                </div>
              )}
            </div>
          </details>
        </div>

        <footer>
          <span>Last checked<b>{checked ? dateTimeFmt.format(checked) : "Unavailable"}</b></span>
          <button className={canStart ? "btn" : "btn primary"} disabled={busy} onClick={() => void refresh()}>
            <RefreshCw size={14} />{busy ? "Checking…" : "Recheck Tally"}
          </button>
          {canStart && (
            <button className="btn primary" disabled={busy || !!error} onClick={start}>
              {startLabel ?? (invoice ? "Start reminders" : "Remind customer")}
            </button>
          )}
        </footer>
      </div>
    </dialog>
  );
}
