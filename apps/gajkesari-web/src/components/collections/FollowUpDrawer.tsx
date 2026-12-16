"use client";

import { useEffect, useRef } from "react";
import { ArrowDownLeft, CheckCircle2, CircleAlert, Clock3, FileText, RefreshCw, X } from "lucide-react";
import type { CustomerBalance, InvoiceHistory } from "@/lib/cash-discount-live-dashboard";
import "./followup-drawer.css";

type Invoice = {
  reference: string; outstanding: number; date: string | null; dueDate?: string | null;
  age: number | null; terms: string; narration: string | null; phone: string; email?: string | null; tracking: string;
};
type Props = {
  name: string; balance: CustomerBalance; invoice?: Invoice; checked: Date | null;
  busy: boolean; error: string; refresh: () => Promise<void>; close: () => void; start?: () => void;
};
const currency = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });
const money = (n: number) => currency.format(n);
const signed = (n: number | null) => n === null ? "Unverified" :
  money(Math.abs(n)) + (n < 0 ? " Cr" : n > 0 ? " Dr" : "");
const date = (s?: string | null) => s ? new Date(s.slice(0, 10) + "T00:00:00").toLocaleDateString("en-IN",
  { day: "numeric", month: "short", year: "numeric" }) : "Unavailable";

function Breakdown({ history, outstanding }: { history?: InvoiceHistory | null; outstanding: number }) {
  const totals = new Map<string, number>();
  for (const event of history?.events ?? []) {
    if (["Payment applied", "Credit note applied", "Advance applied", "Other adjustment", "Debit adjustment"].includes(event.kind)) {
      totals.set(event.kind, (totals.get(event.kind) ?? 0) + event.amount);
    }
  }
  return <section className="fd-breakdown">
    <h3>Invoice breakdown</h3>
    <dl>
      {history && <div><dt>{history.single ? "Original invoice" : "Original bill reference"}</dt><dd>{money(history.original)}</dd></div>}
      {[...totals].map(([label, amount]) => <div key={label}>
        <dt>{label}</dt><dd className="fd-credit">{label === "Debit adjustment" ? "+" : "−"}{money(amount)}</dd>
      </div>)}
      {history && history.difference !== 0 && <div><dt>Unexplained movement</dt><dd>{signed(history.difference)}</dd></div>}
      <div className="fd-total"><dt>Open on this invoice</dt><dd>{money(outstanding)}</dd></div>
    </dl>
    {!history && <p className="fd-note">Original voucher details unavailable. Check this bill in Tally.</p>}
    {history && !history.single && <p className="fd-note">This reference is part of a larger voucher. Only its share is shown.</p>}
  </section>;
}

function AccountSummary({ balance }: { balance: CustomerBalance }) {
  const sum = (kind: string) => balance.entries.reduce((n, e) => e.kind === kind ? n + e.amount : n, 0);
  return <section className="account-summary">
    <h3>Customer balance <small>All invoices</small></h3>
      {balance.verified && balance.credits > 0 && <p className="fd-available">Available credits <b>{money(balance.credits)}</b></p>}
    <dl>
      <div><dt>All open invoices</dt><dd>{money(sum("Invoice"))}</dd></div>
      {["Advance", "Credit note", "Other credit", "On account", "Other debit"].map(kind => {
        const amount = kind === "On account" ? balance.onAccount : sum(kind);
        if (!amount) return null;
        return <div key={kind}><dt>{kind === "Advance" ? "Remaining advance" : kind === "Credit note" ? "Unapplied credit notes" : kind}</dt>
          <dd className={amount < 0 ? "fd-credit" : undefined}>{signed(amount)}</dd></div>;
      })}
      <div className="fd-total"><dt>Net balance</dt><dd>{signed(balance.net)}</dd></div>
      {!balance.verified && <>
        <div><dt>Tally closing balance</dt><dd>{signed(balance.ledger)}</dd></div>
        <div><dt>Unexplained difference</dt><dd>{signed(balance.difference)}</dd></div>
      </>}
    </dl>
  </section>;
}

function status(balance: CustomerBalance, invoice?: Invoice) {
  const net = balance.net;
  if (!balance.verified || net === null) return ["warn", "Unverified balance", "Check the difference in Tally before following up."];
  if (net < 0) return ["blue", "Excess credit", "Customer has " + money(-net) + " in credit. No payment is due."];
  if (net === 0) return balance.entries.some(e => e.kind === "Invoice")
    ? ["green", "Fully covered", "Credits cover the open invoices. No payment is due."]
    : ["green", "No balance due", "No outstanding amount to collect."];
  if (balance.credits) return ["warn", "Credits to review", "Review " + money(balance.credits) + " in unapplied credits in Tally."];
  if (balance.hold) return ["warn", "Needs review", balance.hold];
  return ["green", "Balance verified", invoice ? "The open amount agrees with Tally." : "Customer balance agrees with Tally."];
}

export function FollowUpDrawer({ name, invoice, balance, checked, busy, error, close, refresh, start }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  const matches = invoice ? balance.entries.filter(e => e.kind === "Invoice" &&
    e.reference === invoice.reference && (!invoice.date || e.date === invoice.date)) : [];
  const entry = matches.length === 1 ? matches[0] : undefined;
  const history = entry?.history;
  const incomplete = !!history?.difference;
  const [tone, label, message] = incomplete
    ? ["warn", "Check invoice history", "The voucher adjustments do not explain the open invoice amount."]
    : status(balance, invoice);
  const StatusIcon = tone === "warn" ? CircleAlert : CheckCircle2;
  const events = history?.events ?? [];
  const references = balance.entries.filter(e => e !== entry).sort((a,b) => (a.date ?? "").localeCompare(b.date ?? ""));
  return <dialog className="fu-drawer" aria-labelledby="fd-heading" ref={dialog} onCancel={close}
    onClick={e => { if (e.target === dialog.current) close(); }}>
    <div className="fd-shell">
      <header>
        <div><span className="fd-kicker">{invoice ? "Invoice details" : "Customer account"}</span>
          <h2 id="fd-heading">{invoice?.reference ?? name}</h2>{invoice && <p>{name}</p>}</div>
        <button className="fd-close" aria-label="Close" onClick={close}><X size={18} /></button>
      </header>
      <div className="fd-body">
        {error && <p role="alert" className="fd-error">{error}</p>}
        <div className={"fd-hero fd-" + tone}>
          <div className="fd-badge"><StatusIcon size={16}/>{label}</div>
          <span>{balance.net !== null && balance.net < 0 ? "Customer credit" : "Net customer receivable"}</span>
          <strong>{balance.net === null ? "Unverified" : money(Math.abs(balance.net))}</strong>
          <p>{message} {(balance.hold || incomplete) && <b>Reminder held.</b>}</p>
        </div>
        {invoice && <Breakdown history={history} outstanding={invoice.outstanding} />}
        <AccountSummary balance={balance} />
        {invoice && <section>
          <h3>Payment dates</h3>
          <div className="fd-dates">
            <div>Invoice date<b>{date(invoice.date)}</b></div>
            <div>Tally due date<b>{date(entry?.tallyDueDate)}</b></div>
            <div>Follow-up due<b>{date(invoice.dueDate)}</b></div>
          </div>
          <p className="fd-note"><Clock3 size={14}/>{invoice.terms} · {invoice.age == null ? "Check follow-up terms" :
            invoice.age > 0 ? invoice.age + (invoice.age === 1 ? " day" : " days") + " overdue by follow-up rules" : "Due today"}</p>
        </section>}
        {events.length > 0 && <section>
          <h3>Transaction history</h3>
          <ol className="fd-history">{events.map((e, i) => <li key={i}>
            <span className="fd-icon">{e.kind === "Sale" || e.kind === "Bill opened" ? <FileText size={15}/> : <ArrowDownLeft size={15}/>}</span>
            <div><b>{e.kind}</b><small>{date(e.date)} · {e.type} {e.number}</small>
              {e.reference !== invoice?.reference && <small>{e.reference}</small>}
              {e.voucherTotal != null && <p className="fd-split">{money(e.voucherTotal)} total · {money(e.amount)} applied here{e.onAccount ? " · " + money(e.onAccount) + " on account" : ""}
                {Math.round((e.voucherTotal - e.amount - (e.onAccount ?? 0)) * 100) > 0 && " · remainder on other references"}</p>}
            </div>
            <b>{money(e.amount)}</b>
          </li>)}</ol>
        </section>}
        {references.length > 0 && <details open={!invoice || references.length <= 4}>
          <summary>{invoice ? "Other customer entries" : "Open references and on-account activity"} ({references.length})</summary>
          <ul className="fd-history">{references.map((e,i) => <li key={i}>
            <div><b>{e.kind}{e.kind !== "On account" && e.reference ? " · " + e.reference : ""}</b>
              <small>{date(e.date)} · {e.type} {e.number ?? (e.kind === "On account" ? e.reference : "")}</small></div>
            <b className={e.amount < 0 ? "fd-credit" : undefined}>{signed(e.amount)}</b>
          </li>)}</ul>
        </details>}
        {invoice && <details>
          <summary>Contact and reminder details</summary>
          <dl><div><dt>WhatsApp</dt><dd>{invoice.phone}</dd></div>
            {invoice.email && <div><dt>Email</dt><dd>{invoice.email}</dd></div>}
            <div><dt>Reminders</dt><dd>{invoice.tracking}</dd></div>
          </dl>
          {invoice.narration && <><h3>Narration in Tally</h3><p>{invoice.narration}</p></>}
        </details>}
      </div>
      <footer>
        <span>Last checked<b>{checked?.toLocaleString("en-IN", {dateStyle:"medium",timeStyle:"short"}) ?? "Unavailable"}</b></span>
        <button className="btn" disabled={busy} onClick={() => void refresh()}><RefreshCw size={14}/>{busy ? "Checking…" : "Recheck Tally"}</button>
        {start && !incomplete && !balance.hold && balance.verified && <button className="btn primary" disabled={busy || !!error} onClick={start}>Start reminders</button>}
      </footer>
    </div>
  </dialog>;
}
