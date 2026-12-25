import {
  invoiceIdentityKey,
  normalizeLedgerName,
  serializePaymentFollowUp,
  serializeTallyCandidate,
  todayText,
  type OpenBillRow,
  type TallyLedgerRow,
} from "@/lib/collections-dashboard";
import {
  derivePaymentFollowUpTiming,
  isCollectionOnlyPaymentFollowUp,
  sortPaymentFollowUpsByPriority,
  type FollowupTermTimingConfig,
} from "@/lib/payment-follow-up";
import {
  analyseCashDiscountNarration,
  isCashDiscountRecoveryStatus,
  type CashDiscountNarrationAnalysis,
} from "@/lib/cash-discount-narration";
import { serializeDebitNoteProposal, toNumber, toText, type DebitNoteProposalRow } from "@/lib/collections";
import { isNonSalesVoucher } from '@/lib/payment-terms';

export type LiveCashDiscountLedger = {
  name?: string | null;
  parent?: string | null;
  gstin?: string | null;
  raw?: Record<string, unknown> | null;
};

export function liveCashDiscountLedgerRow(value: LiveCashDiscountLedger): TallyLedgerRow | null {
  const name = toText(value.name, 500);
  if (!name) return null;
  return {
    tally_name: name,
    parent_name: toText(value.parent, 500) || null,
    gstin: toText(value.gstin, 32) || null,
    raw_payload: value.raw && typeof value.raw === "object" ? value.raw : {},
  };
}

export function analyseLiveCashDiscountSnapshot(params: {
  connectionId: string;
  companyName: string;
  financialYear: string | null;
  openBillsResult: Record<string, unknown>;
  ledgers: TallyLedgerRow[];
  createdProposals?: DebitNoteProposalRow[];
  connectionStatus?: string | null;
  lastHeartbeatAt?: string | null;
  preview?: boolean;
  mode?: "all" | "cd" | "followups";
  followupTermSettings?: FollowupTermTimingConfig | null;
}) {
  const mode = params.mode ?? "all";
  const includeFollowUps = mode === "all" || mode === "followups";
  const includeCashDiscount = mode === "all" || mode === "cd";
  const includeNarrationAnalysis = mode === "all";
  const ledgerByName = new Map(params.ledgers.map((ledger) => [normalizeLedgerName(ledger.tally_name), ledger]));
  const createdProposals = includeCashDiscount ? (params.createdProposals ?? []) : [];
  const createdReversalByInvoice = new Map<string, number>();
  for (const proposal of createdProposals) {
    if (!String(proposal.reason_code || "").startsWith("cash_discount_")) continue;
    const key = invoiceIdentityKey(proposal.party_ledger_name, proposal.linked_invoice_number);
    createdReversalByInvoice.set(key, (createdReversalByInvoice.get(key) ?? 0) + toNumber(proposal.recoverable_amount));
  }

  const today = todayText();
  const seenBillKeys = new Set<string>();
  const narrationReviewRows: Array<{
    ledgerName: string;
    bill: OpenBillRow;
    analysis: CashDiscountNarrationAnalysis;
  }> = [];
  const result = params.openBillsResult?.result && typeof params.openBillsResult.result === "object"
    ? params.openBillsResult.result as Record<string, unknown>
    : params.openBillsResult;
  const byLedger = result?.byLedger && typeof result.byLedger === "object"
    ? result.byLedger as Record<string, { ledgerName?: string | null; openBills?: OpenBillRow[]; settledBills?: OpenBillRow[]; complete?: boolean }>
    : {};

  const incompleteReviewRows: Array<{ customer: string; reference: string | null; reason: string }> = [];
  for (const [bucketLedgerName, bucket] of Object.entries(byLedger)) {
    if (bucket.complete === false) {
      incompleteReviewRows.push({
        customer: toText(bucket?.ledgerName ?? bucketLedgerName, 500) || bucketLedgerName,
        reference: null,
        reason: "Tally did not return a complete balance read for this customer. Refresh and try again.",
      });
      continue;
    }
    const billsToScan = includeCashDiscount
      ? [...(bucket.openBills ?? []), ...(bucket.settledBills ?? [])]
      : (bucket.openBills ?? []);
    for (const bill of billsToScan) {
      const ledgerName = toText(bill.ledgerName ?? bucket?.ledgerName ?? bucketLedgerName, 500);
      const invoiceDate = String(bill.invoiceDate ?? "").slice(0, 10);
      const billKey = `${normalizeLedgerName(ledgerName)}|${normalizeLedgerName(bill.referenceName)}|${normalizeLedgerName(bill.voucherNumber)}|${invoiceDate}`;
      if (seenBillKeys.has(billKey)) continue;
      seenBillKeys.add(billKey);
      const originalAmount = toNumber(bill.originalAmount);
      const rawPending = toNumber(bill.pendingAmount);
      const pendingAmount = Math.abs(rawPending) <= 0.005 ? 0 : rawPending;
      if (!ledgerName || bill.kind === "advance" || isNonSalesVoucher(bill.sourceVoucherType) || originalAmount <= 0 || pendingAmount < 0) continue;
      narrationReviewRows.push({
        ledgerName,
        bill,
        analysis: analyseCashDiscountNarration({
          narration: bill.narration,
          invoiceDate,
          originalAmount,
          pendingAmount,
          receiptDate: bill.receiptDate,
          matchedReceiptAmount: toNumber(bill.matchedReceiptAmount, Number.NaN),
          invoiceEvidenceAmbiguous: bill.invoiceEvidenceAmbiguous,
          today,
        }),
      });
    }
  }

  const narratedDiscountRows = includeCashDiscount
    ? narrationReviewRows.filter((row) => row.analysis.terms.length > 0)
    : [];
  const narrationAnalysis = includeNarrationAnalysis
    ? narrationReviewRows.map((row) => ({
        partyLedgerName: row.ledgerName,
        linkedInvoiceNumber: toText(row.bill.referenceName ?? row.bill.voucherNumber, 240) || null,
        linkedInvoiceDate: String(row.bill.invoiceDate ?? "").slice(0, 10) || null,
        originalInvoiceAmount: toNumber(row.bill.originalAmount),
        pendingAmount: toNumber(row.bill.pendingAmount),
        analysis: {
          paymentCategory: row.analysis.paymentCategory,
          sourceNarration: row.analysis.sourceNarration,
          matchedCashDiscountContext: row.analysis.matchedCashDiscountContext,
          terms: row.analysis.terms,
          termsLabel: row.analysis.termsLabel,
          finalEligibilityDays: row.analysis.finalEligibilityDays,
          discountDeadline: row.analysis.discountDeadline,
          receiptDate: row.analysis.receiptDate,
          matchedReceiptAmount: row.analysis.matchedReceiptAmount,
          expectedDiscounts: row.analysis.expectedDiscounts,
          reversalPlan: row.analysis.reversalPlan,
          deterministicStatus: row.analysis.deterministicStatus,
          deterministicReason: row.analysis.deterministicReason,
          calculationVersion: "collections_rtgs_v4",
        },
      }))
    : [];

  const paymentFollowUps = includeFollowUps
    ? sortPaymentFollowUpsByPriority(narrationReviewRows
        .flatMap((row) => {
          if (toNumber(row.bill.pendingAmount) <= 0.005) return [];
          const timing = derivePaymentFollowUpTiming(row.bill, today, params.followupTermSettings);
          if (!timing.eligible) return [];
          const serialized = serializePaymentFollowUp({
            bill: row.bill,
            ledgerName: row.ledgerName,
            ledger: ledgerByName.get(normalizeLedgerName(row.ledgerName)),
            analysis: row.analysis,
            today,
            timing,
            createdTierReversalAmount: createdReversalByInvoice.get(
              invoiceIdentityKey(row.ledgerName, toText(row.bill.referenceName ?? row.bill.voucherNumber, 240) || null)
            ),
          });
          return isCollectionOnlyPaymentFollowUp(serialized) ? [serialized] : [];
        }))
    : [];

  const tallyCandidates = includeCashDiscount
    ? narratedDiscountRows
        .filter((row) => isCashDiscountRecoveryStatus(row.analysis.deterministicStatus))
        .map((row) => {
          const invoiceNumber = toText(row.bill.referenceName ?? row.bill.voucherNumber, 240) || null;
          const alreadyCreatedReversalAmount = createdReversalByInvoice.get(invoiceIdentityKey(row.ledgerName, invoiceNumber)) ?? 0;
          const requiredReversalAmount = toNumber(row.analysis.reversalPlan?.totalReversalRequired);
          const stagedReversalAmount = Math.max(0, Math.round((requiredReversalAmount - alreadyCreatedReversalAmount) * 100) / 100);
          if (stagedReversalAmount <= 0.01) return null;
          return serializeTallyCandidate({
            bill: row.bill,
            ledgerName: row.ledgerName,
            ledger: ledgerByName.get(normalizeLedgerName(row.ledgerName)),
            companyName: params.companyName,
            connectionId: params.connectionId,
            financialYear: params.financialYear,
            today,
            analysis: row.analysis,
            stagedReversalAmount,
            alreadyCreatedReversalAmount,
          });
        })
        .filter((candidate): candidate is NonNullable<typeof candidate> => Boolean(candidate))
        .sort((left, right) => {
          const leftDate = Date.parse(`${left.linkedInvoiceDate ?? ""}T00:00:00.000Z`) || 0;
          const rightDate = Date.parse(`${right.linkedInvoiceDate ?? ""}T00:00:00.000Z`) || 0;
          return leftDate !== rightDate ? leftDate - rightDate : String(left.partyLedgerName).localeCompare(String(right.partyLedgerName));
        })
    : [];

  const serializedCreated = createdProposals.map(serializeDebitNoteProposal);
  const proposals = [...tallyCandidates, ...serializedCreated];
  const recoverableAmount = tallyCandidates.reduce((sum, row) => sum + row.recoverableAmount, 0);
  const createdAmount = createdProposals.reduce((sum, row) => sum + toNumber(row.recoverable_amount), 0);
  const paymentFollowUpAmount = paymentFollowUps.reduce((sum, row) => sum + row.outstandingAmount, 0);

  return {
    setupRequired: false,
    preview: params.preview === true,
    company: {
      connectionId: params.connectionId,
      companyName: params.companyName,
      status: params.connectionStatus || "company_loaded",
      lastHeartbeatAt: params.lastHeartbeatAt ?? null,
      tallyReachable: true,
      companyLoaded: true,
    },
    filters: { connectionId: params.connectionId, compatibleConnectionIds: [params.connectionId] },
    kpis: {
      totalOutstanding: recoverableAmount,
      overdueOutstanding: null,
      dueThisWeek: null,
      cdAtRisk: null,
      cdExpired: tallyCandidates.length,
      lateShortPayments: narrationReviewRows.filter((row) => ["existing_balance_due", "late_short_payment"].includes(row.analysis.deterministicStatus)).length,
      debitNotesPendingApproval: tallyCandidates.length,
      narratedDiscountInvoices: narratedDiscountRows.length,
      unpaidInvoices: paymentFollowUps.filter((row) => Math.abs(row.outstandingAmount - row.originalInvoiceAmount) <= 1).length,
      partialUnpaidInvoices: paymentFollowUps.filter((row) => row.outstandingAmount < row.originalInvoiceAmount - 1).length,
      paymentFollowUps: paymentFollowUps.length,
      paymentFollowUpAmount,
      needsAttention: tallyCandidates.length,
      createdDebitNotes: createdProposals.length,
      createdDebitNoteAmount: createdAmount,
    },
    tabs: {
      overduePayments: [],
      paymentFollowUps,
      cashDiscountTracker: proposals,
      debitNoteQueue: proposals,
    },
    settlementReviews: [
      ...incompleteReviewRows,
      ...narrationReviewRows
        .filter((row) =>
          includeCashDiscount &&
          ["receipt_amount_unverified", "receipt_date_not_found", "cash_discount_rate_missing"].includes(row.analysis.deterministicStatus)
        )
        .map(({ ledgerName, bill, analysis }) => ({
          customer: ledgerName, reference: bill.referenceName || bill.voucherNumber,
          reason: analysis.deterministicReason,
        })),
    ],
    narrationAnalysis,
    notes: params.preview
      ? ["Live Tally results are ready; confirmed debit-note history is being reconciled in the background."]
      : [
          "Cash-discount terms are calculated from a live Tally response held only in memory.",
          "Debit notes are never created automatically; an eligible result requires a user action and a fresh Tally recheck.",
          "Only confirmed debit notes are saved as the audit trail.",
        ],
  };
}
