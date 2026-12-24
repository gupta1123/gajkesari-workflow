"use client";

import { useEffect, type ReactNode } from "react";
import "./invoice-panel.css";

export type PanelTone = "bad" | "warn" | "ok" | "quiet";
export type PanelDate = { label: string; date: string | null | undefined; note?: string; tone?: PanelTone };
export type PanelReceipt = { date: string | null; amount: number; reference?: string | null };

export type InvoicePanelProps = {
  invoice: string;
  customer: string;
  status: { label: string; tone: PanelTone };
  /** Primary metric shown at the top of the drawer (e.g. Debit note recovery amount). */
  hero?: { label: string; amount: number | null; note?: string | null };
  /** What is still to be paid, and how much of the invoice that is. */
  invoiceAmount: number | null;
  received: number | null;
  outstanding: number | null;
  /** Dates in the order they happen. */
  dates: PanelDate[];
  facts?: Array<{ label: string; value: ReactNode }>;
  narration?: string | null;
  receipts?: PanelReceipt[];
  onClose: () => void;
  children?: ReactNode;
};

const INR_FMT = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 });
const DAY_FMT = new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "numeric" });

const rupees = (value: number | null | undefined) =>
  value == null ? "—" : INR_FMT.format(value);

const day = (value: string | null | undefined) =>
  value ? DAY_FMT.format(new Date(`${value.slice(0, 10)}T00:00:00`)) : "Not recorded";

/** Right-hand panel that explains one invoice or Cash Discount recovery at a glance. */
export function InvoicePanel({
  invoice, customer, status, hero, invoiceAmount, received, outstanding, dates, facts, narration, receipts, onClose, children,
}: InvoicePanelProps) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const total = invoiceAmount ?? (received ?? 0) + (outstanding ?? 0);
  const paidShare = total > 0 && received ? Math.min(100, Math.max(0, (received / total) * 100)) : 0;
  const listed = (receipts ?? []).filter((r) => r.amount > 0);
  const showHero = Boolean(hero);

  return (
    <>
      <div className="ip-scrim" onClick={onClose} />
      <aside className="ip" role="dialog" aria-label={`Invoice ${invoice}`}>
        <header className="ip-head">
          <div>
            <h2>{invoice}</h2>
            <p title={customer}>{customer}</p>
          </div>
          <button className="ip-x" aria-label="Close" onClick={onClose}>×</button>
        </header>

        <div className="ip-body">
          <section className={`ip-money ${showHero ? `ip-tone-${status.tone}` : ""}`} aria-label="Summary">
            {hero ? (
              <>
                <div className="ip-hero-row">
                  <b className="ip-hero-num">{rupees(hero.amount)}</b>
                  <span className={`ip-status ${status.tone}`}>{hero.label}</span>
                </div>
                {hero.note && <p className="ip-hero-note">{hero.note}</p>}
                <div className="ip-hero-strip">
                  <span>Invoice <b>{rupees(invoiceAmount)}</b></span>
                  <span>Open <b>{rupees(outstanding)}</b></span>
                </div>
              </>
            ) : (
              <>
                <div className="ip-hero-row">
                  <b className="ip-hero-num">{rupees(outstanding)}</b>
                  <span className={`ip-status ${status.tone}`}>{status.label}</span>
                </div>
                {paidShare > 0 && (
                  <>
                    <div className="ip-bar" role="img" aria-label={`${Math.round(paidShare)}% of the invoice is paid`}>
                      <i style={{ width: `${paidShare}%` }} />
                    </div>
                    <div className="ip-hero-strip">
                      <span>Invoice <b>{rupees(invoiceAmount)}</b></span>
                      <span>Received <b>{rupees(received)}</b></span>
                    </div>
                  </>
                )}
              </>
            )}
          </section>

          {facts && facts.length > 0 && (
            <dl className="ip-facts" aria-label="Details">
              {facts.map((fact) => <div key={fact.label}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}
            </dl>
          )}

          {(dates.length > 0 || listed.length > 0 || narration) && (
            <details className="ip-more">
              <summary>Dates, payments &amp; narration</summary>
              <div className="ip-more-inner">
                {dates.length > 0 && (
                  <section aria-label="Dates">
                    <h3>Timeline</h3>
                    <ol className="ip-dates">
                      {dates.map((entry) => (
                        <li key={entry.label} className={entry.tone ?? "quiet"}>
                          <span className="ip-dot" />
                          <div>
                            <b>{entry.label}</b>
                            <span>{day(entry.date)}</span>
                            {entry.note && <em>{entry.note}</em>}
                          </div>
                        </li>
                      ))}
                    </ol>
                  </section>
                )}

                {listed.length > 0 && (
                  <section aria-label="Receipts">
                    <h3>Payments received</h3>
                    <ul className="ip-receipts">
                      {listed.map((r, index) => (
                        <li key={`${r.reference ?? ""}${r.date ?? ""}${index}`}>
                          <span>{day(r.date)}{r.reference ? <small>{r.reference}</small> : null}</span>
                          <b>{rupees(r.amount)}</b>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {narration && (
                  <section aria-label="Tally narration">
                    <h3>Narration</h3>
                    <blockquote>{narration}</blockquote>
                  </section>
                )}
              </div>
            </details>
          )}
        </div>

        {children && <footer className="ip-foot">{children}</footer>}
      </aside>
    </>
  );
}
