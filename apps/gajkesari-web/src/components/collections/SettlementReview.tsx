import type { AllocationSuggestion } from "@/lib/cash-discount-live-dashboard";
import "./settlement-review.css";

export type ReviewCustomer = {
  customer: string;
  references: string[];
  reason: string;
  suggestions: AllocationSuggestion[];
};

const amount = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });
const date = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export function CreditSuggestions({ suggestions }: { suggestions?: AllocationSuggestion[] }) {
  if (!suggestions?.length) return null;
  return <div className="credit-suggestions">
    <strong>Suggested allocation</strong>
    <p>Oldest invoices first. Apply in Tally only if correct.</p>
    <ul>{suggestions.map(item => <li key={item.reference + item.date}>
      <span>{item.reference}<small>{date.format(new Date(item.date))}</small></span>
      <b>{amount.format(item.amount)}</b>
    </li>)}</ul>
  </div>;
}

export function SettlementReview({ customers }: { customers?: ReviewCustomer[] }) {
  if (!customers?.length) return null;
  const count = customers.reduce((total, row) => total + row.references.length, 0);
  return <details className="settlement-review">
    <summary>{count} {count === 1 ? "invoice" : "invoices"} held for review</summary>
    <div>{customers.map(row => <article key={row.customer}>
      <strong>{row.customer}</strong>
      <p>{row.references.join(", ")}</p>
      <p>{row.reason} Then select Refresh.</p>
      <CreditSuggestions suggestions={row.suggestions} />
    </article>)}</div>
  </details>;
}
