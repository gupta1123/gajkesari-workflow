import { classifyPaymentNarration, collectionPaymentRequirement, type PaymentCategory } from './payment-terms.ts';
export const PAYMENT_FOLLOW_UP_GRACE_DAYS = 0;

export type PaymentFollowUpAgeBasis = "due_date" | "invoice_date" | "missing_dates";
export type PaymentFollowUpDueDateSource = "advance_rtgs" | "same_day_rtgs" | "tally" | "default" | "missing";

export type FollowupTermRuleConfig = {
  dueDaysOffset: number;
  graceDays: number;
  defaultPlanId?: string | null;
};

export type FollowupTermTimingConfig = {
  regularCreditDueDateSource: "tally_or_default" | "always_default" | "always_tally";
  advance_rtgs: FollowupTermRuleConfig;
  same_day_rtgs: FollowupTermRuleConfig;
  regular_credit: FollowupTermRuleConfig;
};

export const DEFAULT_FOLLOWUP_TERM_TIMING_CONFIG: FollowupTermTimingConfig = {
  regularCreditDueDateSource: "tally_or_default",
  advance_rtgs: { dueDaysOffset: -1, graceDays: 0, defaultPlanId: null },
  same_day_rtgs: { dueDaysOffset: 0, graceDays: 0, defaultPlanId: null },
  regular_credit: { dueDaysOffset: 30, graceDays: 0, defaultPlanId: null },
};

export type PaymentFollowUpTiming = {
  eligible: boolean;
  ageBasis: PaymentFollowUpAgeBasis;
  ageDays: number | null;
  ageLabel: string;
  dueDate: string | null;
  invoiceDate: string | null;
  dueDateSource: PaymentFollowUpDueDateSource;
  dueDateReason: string | null;
};

export type PaymentFollowUpStatus =
  | "debit_note_required"
  | "needs_follow_up"
  | "escalate"
  | "needs_review";

type BillDates = {
  narration?: string | null;
  dueDate?: string | null;
  invoiceDate?: string | null;
};

type PriorityFollowUp = {
  followUpStatus: PaymentFollowUpStatus;
  ageBasis: PaymentFollowUpAgeBasis;
  ageDays: number | null;
  outstandingAmount: number;
  partyLedgerName: string;
};

export function isCollectionOnlyPaymentFollowUp(row: { followUpStatus: PaymentFollowUpStatus; paymentCategory?: PaymentCategory | null }) {
  // CD review never prevents collection of an outstanding invoice.
  return Boolean(row);
}

function validDateText(value: string | null | undefined) {
  const dateText = String(value ?? "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText)) return null;
  const parsed = Date.parse(`${dateText}T00:00:00.000Z`);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString().slice(0, 10) === dateText ? dateText : null;
}

function shiftDate(isoDate: string, days: number) {
  return new Date(Date.parse(`${isoDate}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function elapsedDays(fromDate: string, toDate: string) {
  return Math.floor(
    (Date.parse(`${toDate}T00:00:00.000Z`) - Date.parse(`${fromDate}T00:00:00.000Z`)) /
      86_400_000
  );
}

export function derivePaymentFollowUpTiming(
  bill: BillDates,
  today: string,
  termSettings?: FollowupTermTimingConfig | null
): PaymentFollowUpTiming {
  const currentDate = validDateText(today);
  const tallyDueDate = validDateText(bill.dueDate);
  const invoiceDate = validDateText(bill.invoiceDate);

  if (!currentDate) {
    return {
      eligible: false,
      ageBasis: "missing_dates",
      ageDays: null,
      ageLabel: "Current business date unavailable",
      dueDate: tallyDueDate,
      invoiceDate,
      dueDateSource: "missing",
      dueDateReason: null,
    };
  }

  const parsed = classifyPaymentNarration(bill.narration);
  if (parsed.ambiguous || !invoiceDate) {
    // Fallback check against legacy requirement behavior
    const requirement = collectionPaymentRequirement(bill.narration, invoiceDate);
    if (!requirement) {
      return {
        eligible: true,
        ageBasis: "missing_dates",
        ageDays: null,
        ageLabel: "Invoice date or payment terms need review",
        dueDate: null,
        invoiceDate,
        dueDateSource: "missing",
        dueDateReason: null,
      };
    }
  }

  const cfg = termSettings ?? DEFAULT_FOLLOWUP_TERM_TIMING_CONFIG;
  const category = parsed.category ?? "regular_credit";
  const rule = cfg[category];
  const graceDays = Math.max(0, Math.round(rule?.graceDays ?? 0));

  let deadline: string;
  let dueDateSource: PaymentFollowUpDueDateSource;
  let dueDateReason: string;

  if (category === "advance_rtgs") {
    const offset = Math.round(rule?.dueDaysOffset ?? -1);
    deadline = shiftDate(invoiceDate!, offset);
    dueDateSource = "advance_rtgs";
    dueDateReason = offset === -1
      ? "Advance RTGS (1.5%)"
      : offset === 0
        ? "Advance RTGS (due on invoice date)"
        : offset < 0
          ? `Advance RTGS (${Math.abs(offset)} days before invoice)`
          : `Advance RTGS (${offset}-day term)`;
  } else if (category === "same_day_rtgs") {
    const offset = Math.round(rule?.dueDaysOffset ?? 0);
    deadline = shiftDate(invoiceDate!, offset);
    dueDateSource = "same_day_rtgs";
    dueDateReason = offset === 0
      ? "Same day RTGS (1%)"
      : offset < 0
        ? `Same day RTGS (${Math.abs(offset)} days before invoice)`
        : `Same day RTGS (${offset}-day term)`;
  } else {
    const defaultDays = Math.max(0, Math.round(rule?.dueDaysOffset ?? 30));
    const sourceMode = cfg.regularCreditDueDateSource ?? "tally_or_default";
    const hasTallyCreditPeriod = Boolean(tallyDueDate && tallyDueDate > invoiceDate!);
    if (sourceMode === "tally_or_default" && hasTallyCreditPeriod && tallyDueDate) {
      const creditDays = elapsedDays(invoiceDate!, tallyDueDate);
      deadline = tallyDueDate;
      dueDateSource = "tally";
      dueDateReason = `${creditDays} day${creditDays === 1 ? "" : "s"} from Tally`;
    } else if (sourceMode === "always_tally" && tallyDueDate) {
      const creditDays = elapsedDays(invoiceDate!, tallyDueDate);
      deadline = tallyDueDate;
      dueDateSource = "tally";
      dueDateReason = creditDays === 0
        ? "Due on invoice date (from Tally)"
        : `${creditDays} day${creditDays === 1 ? "" : "s"} from Tally`;
    } else {
      deadline = shiftDate(invoiceDate!, defaultDays);
      dueDateSource = "default";
      dueDateReason = sourceMode === "tally_or_default"
        ? `${defaultDays}-day default (no credit days in Tally)`
        : `${defaultDays}-day default`;
    }
  }

  if (graceDays > 0) {
    dueDateReason = `${dueDateReason} · +${graceDays}d grace`;
  }

  const followUpAnchor = graceDays > 0 ? shiftDate(deadline, graceDays) : deadline;
  const ageDays = elapsedDays(deadline, currentDate);
  const eligible = elapsedDays(followUpAnchor, currentDate) > 0;
  const shownDays = Math.max(ageDays, 0);

  return {
    eligible,
    ageBasis: "due_date",
    ageDays,
    ageLabel: `${shownDays} day${shownDays === 1 ? "" : "s"} overdue`,
    dueDate: deadline,
    invoiceDate,
    dueDateSource,
    dueDateReason,
  };
}

export function sortPaymentFollowUpsByPriority<T extends PriorityFollowUp>(rows: T[]) {
  const basisRank: Record<PaymentFollowUpAgeBasis, number> = {
    due_date: 1,
    invoice_date: 2,
    missing_dates: 3,
  };

  return [...rows].sort((left, right) => {
    const leftRank = basisRank[left.ageBasis];
    const rightRank = basisRank[right.ageBasis];
    if (leftRank !== rightRank) return leftRank - rightRank;

    const ageDifference = (right.ageDays ?? -1) - (left.ageDays ?? -1);
    if (ageDifference !== 0) return ageDifference;

    const amountDifference = right.outstandingAmount - left.outstandingAmount;
    if (amountDifference !== 0) return amountDifference;

    return left.partyLedgerName.localeCompare(right.partyLedgerName);
  });
}
