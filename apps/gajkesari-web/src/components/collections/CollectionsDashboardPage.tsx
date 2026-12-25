"use client";

import { ConnectorSupport } from "./ConnectorSupport";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { InvoicePanel, type PanelDate } from "./InvoicePanel";
import { clearCompaniesCache, readCompaniesCache, writeCompaniesCache } from "@/lib/company-cache";
import { readPreferredTallyConnectionId } from "@/lib/tally-company-selection";
import {
  CheckCircle2,
  Loader2,
  MessageCircle,
  RefreshCw,
  Send,
  Settings2,
  Sparkles,
  TriangleAlert,
} from "lucide-react";

import { apiFetch } from "@/lib/api-client";
import { resolveTallyConnectionId } from "@/lib/resolve-tally-connection";
import { loadLiveCashDiscountDashboard, peekLiveDashboard, queueLiveDebitNote, type ScanInfo } from "@/lib/cash-discount-live-dashboard";
import { SettlementReview, type ReviewCustomer } from "./SettlementReview";

type CompanyOption = {
  id: string;
  connectionId: string;
  companyName: string;
  financialYear: string;
  status: string;
  bridgeConnected: boolean;
  tallyReachable: boolean;
  companyLoaded: boolean;
  bankAccountCount: number | null;
  lastSyncAt: string | null;
  lastHeartbeatAt: string | null;
  lastError: string | null;
};

function uniqueCompanyOptions(options: CompanyOption[]) {
  const seen = new Set<string>();
  return options.filter((option) => {
    const key = `${option.companyName.trim().toLowerCase()}::${option.financialYear.trim().toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function formatCompanyOptionLabel(company: CompanyOption) {
  return [company.companyName, company.financialYear].filter(Boolean).join(" - ");
}

type CashDiscountRule = {
  id: string;
  ruleName: string;
  discountType: string;
  discountValue: number;
  eligibilityDays: number;
  graceDays: number;
  missedCdTreatment: string;
  label: string;
};

type DebitNoteProposal = {
  id: string;
  sourceKind?: "tally_open_bill" | "supabase_proposal" | null;
  issueType?: "discount_shortfall" | "invoice_unpaid" | "partial_unpaid" | null;
  canCreateDebitNote?: boolean | null;
  expectedDiscount?: number | null;
  pendingAmount?: number | null;
  connectionId?: string | null;
  companyName?: string | null;
  financialYear?: string | null;
  partyLedgerName: string;
  partyGstin: string | null;
  partyEmail: string | null;
  partyPhone: string | null;
  partyContactPerson: string | null;
  partyAddress: string | null;
  linkedInvoiceNumber: string | null;
  linkedInvoiceDate: string | null;
  originalInvoiceAmount: number | null;
  cashDiscountRuleId?: string | null;
  cashDiscountRuleName?: string | null;
  amountReceived: number | null;
  recoverableAmount: number;
  remainingRecoverableAmount: number | null;
  receiptDate: string | null;
  discountDeadline: string | null;
  debitNoteDate: string;
  status: string;
  tallyVoucherGuid: string | null;
  tallyVoucherId: string | null;
  tallyVoucherNumber: string | null;
  tallyVoucherDate: string | null;
  lastError: string | null;
  narration: string | null;
  tallyOpenReferenceName: string | null;
  createdInTallyAt: string | null;
  communicationStatus: string | null;
  communicationRecipient?: string | null;
  communicationSentAt?: string | null;
  reasonCode?: string | null;
  gstMode?: string | null;
};

type TallyMaster = {
  name: string;
  parent?: string | null;
  type?: string | null;
  billWiseEnabled?: boolean | null;
  phone?: string | null;
};

type WhatsappSendResult = {
  phoneSaveCommandId?: string | null;
  phoneSaveConnectionId?: string | null;
  phoneSaveQueueError?: string | null;
};

type TallyCommand = {
  id: string;
  connectionId?: string;
  payload?: { referenceNumber?: string };
  status: "queued" | "claimed" | "succeeded" | "failed" | "canceled";
  error?: string | null;
};

type LiveTallyConnection = {
  id: string;
  status: string;
  lastCompanyName?: string | null;
  companyLoaded?: boolean;
  tallyReachable?: boolean;
};

type DashboardPayload = {
  settlementReviews?: ReviewCustomer[];
  setupRequired?: boolean;
  error?: string;
  company?: {
    companyName: string;
    status: string;
    tallyReachable: boolean;
    companyLoaded: boolean;
    lastHeartbeatAt: string | null;
  };
  kpis?: Record<string, number | null>;
  tabs?: {
    overduePayments?: unknown[];
    cashDiscountTracker?: DebitNoteProposal[];
    debitNoteQueue?: DebitNoteProposal[];
  };
  rules?: CashDiscountRule[];
  notes?: string[];
};

// Live mode reads the paired connector directly (customer scope, no cached scan)
// instead of the queued-command snapshot. Off unless the build turns it on.
const CASH_DISCOUNT_LIVE = process.env.NEXT_PUBLIC_CASH_DISCOUNT_LIVE === "true";

type ActiveView = "needsAction" | "done" | "rules";

const CD_INR_FMT = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});
const CD_INR_EXACT_FMT = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 2,
});
const CD_DATE_FMT = new Intl.DateTimeFormat("en-IN", {
  day: "2-digit",
  month: "short",
  year: "numeric",
});

function formatMoney(value?: number | null) {
  if (value === null || value === undefined || Number.isNaN(value)) return "-";
  return CD_INR_FMT.format(value);
}

function formatExactMoney(value?: number | null) {
  if (value === null || value === undefined || Number.isNaN(value)) return "-";
  return CD_INR_EXACT_FMT.format(value);
}

function formatDate(value?: string | null) {
  if (!value) return "-";
  return CD_DATE_FMT.format(new Date(value));
}

function daysPast(value?: string | null) {
  if (!value) return null;
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return null;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.max(0, Math.floor((today.getTime() - date.getTime()) / 86_400_000));
}

function sumRecoverable(values: DebitNoteProposal[]) {
  return values.reduce((total, item) => total + (Number(item.recoverableAmount) || 0), 0);
}

function statusClass(value?: string) {
  if (value === "created_in_tally") return "border-emerald-200 bg-emerald-50 text-emerald-800";
  if (value === "queued_in_tally" || value === "approved") return "border-amber-200 bg-amber-50 text-amber-800";
  if (value === "failed") return "border-red-200 bg-red-50 text-red-800";
  // A proposal that is ready to create reads as positive, not as an empty outline.
  return "border-emerald-200 bg-emerald-50 text-emerald-800";
}

function messageStatusClass(value?: string | null) {
  if (value === "sent") return "border-emerald-200 bg-emerald-50 text-emerald-800";
  if (value === "failed") return "border-red-200 bg-red-50 text-red-800";
  return "border-slate-200 bg-white text-slate-500";
}

function proposalStatusLabel(value: string) {
  return value.replace(/_/g, " ");
}

function actionStatusLabel(proposal: DebitNoteProposal) {
  if (proposal.lastError) return "Retry";
  if (proposal.status === "approved" || proposal.status === "queued_in_tally") return "Queued";
  if (proposal.sourceKind === "tally_open_bill") return "Ready";
  return proposalStatusLabel(proposal.status);
}

function isPendingDebitNote(proposal: DebitNoteProposal) {
  return ["draft", "pending_approval", "approved", "queued_in_tally", "failed"].includes(proposal.status);
}

function isCreatedDebitNote(proposal: DebitNoteProposal) {
  return proposal.status === "created_in_tally";
}

function shortText(value?: string | null, fallback = "-") {
  const text = String(value ?? "").trim();
  return text || fallback;
}

function normalizeCompanyName(value?: string | null) {
  return String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function calculateShortfall(proposal: DebitNoteProposal) {
  if (typeof proposal.originalInvoiceAmount !== "number" || typeof proposal.amountReceived !== "number") return null;
  return proposal.originalInvoiceAmount - proposal.amountReceived;
}

function issueLabel(proposal: DebitNoteProposal) {
  if (proposal.lastError) return "Tally action failed";
  if (proposal.status === "queued_in_tally" || proposal.status === "approved") return "Creating debit note";
  if (proposal.issueType === "invoice_unpaid") return "Invoice still unpaid";
  if (proposal.issueType === "partial_unpaid") return "Part paid";
  return "Late short payment";
}

// Tally keeps the debit note open until the customer pays it, so what is left
// on it says whether the discount has actually been recovered.
function recoveryState(proposal: DebitNoteProposal): { label: string; tone: "ok" | "warn" | "quiet" } {
  const left = proposal.remainingRecoverableAmount;
  if (left === null || left === undefined) return { label: "Payment not checked yet", tone: "quiet" };
  if (left <= 0.5) return { label: "Recovered", tone: "ok" };
  if (left < proposal.recoverableAmount - 0.5) return { label: `${formatMoney(left)} still to recover`, tone: "warn" };
  return { label: "Not paid yet", tone: "warn" };
}

function createButtonLabel(proposal: DebitNoteProposal) {
  const status = proposal.status;
  if (status === "failed") return "Retry";
  if (status === "approved" || status === "queued_in_tally") return "Queued";
  return "Review";
}

function canCreateInTally(proposal: DebitNoteProposal) {
  if (proposal.canCreateDebitNote === false) return false;
  return ["draft", "pending_approval", "failed"].includes(proposal.status);
}

function messageLabel(proposal: DebitNoteProposal) {
  if (proposal.communicationStatus === "sent") return "Sent";
  if (proposal.communicationStatus === "failed") return "Retry";
  if (!proposal.partyPhone) return "No phone";
  return "Send";
}

function contactStatus(proposal: DebitNoteProposal) {
  if (proposal.partyPhone) return "WhatsApp ready";
  if (proposal.partyEmail) return "Email only";
  return "No contact";
}

type DiscountType = "advance" | "same_day" | "other";

// The rule name carries the rate: 1.5% is the advance RTGS rule, 1% is same day.
function discountType(proposal: DebitNoteProposal): DiscountType {
  const rate = Number(/(\d+(?:\.\d+)?)\s*%/.exec(proposal.cashDiscountRuleName ?? "")?.[1]);
  if (rate === 1.5) return "advance";
  if (rate === 1) return "same_day";
  return "other";
}

const DISCOUNT_TYPE_LABEL: Record<DiscountType, string> = {
  advance: "Advance RTGS",
  same_day: "Same-day RTGS",
  other: "Other terms",
};

function customerInitials(name: string) {
  const letters = name.split(/\s+/).filter(Boolean).map((word) => word[0]).join("");
  return (letters.slice(0, 2) || "?").toUpperCase();
}

function getTenDigitPhone(value: string) {
  const digits = value.replace(/\D/g, "");
  const ten = digits.length === 10 ? digits : digits.length === 12 && digits.startsWith("91") ? digits.slice(2) : null;
  return ten && /^[6-9]\d{9}$/.test(ten) ? ten : null;
}

function ContactMeta({ proposal }: { proposal: DebitNoteProposal }) {
  const items = [proposal.partyEmail, proposal.partyPhone, proposal.partyGstin].filter(Boolean);
  if (items.length === 0) return null;

  return (
    <div className="mt-1 max-w-[280px] truncate text-xs text-[#8a7f72]">
      {items.join(" / ")}
    </div>
  );
}

function Section({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section>
      <div className="flex flex-col gap-2 pb-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h3 className="text-sm font-semibold text-[#1a1a1a]">{title}</h3>
          {description ? <p className="mt-0.5 text-[11px] font-semibold text-slate-400">{description}</p> : null}
        </div>
        {action}
      </div>
      <div>{children}</div>
    </section>
  );
}

function WorkflowButton({
  active,
  count,
  detail,
  label,
  onClick,
}: {
  active: boolean;
  count: number | string;
  detail: string;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      aria-pressed={active}
      className={`rounded-xl border px-4 py-3 text-left transition-colors ${
        active
          ? "border-[#2d2d2d] bg-white text-[#1a1a1a] ring-1 ring-[#2d2d2d]"
          : "border-[#e5ddd0] bg-white text-[#1a1a1a] hover:border-[#cbd5e1] hover:bg-[#faf8f4] shadow-[0_2px_8px_rgba(0,0,0,0.02)]"
      }`}
      onClick={onClick}
      type="button"
    >
      <span className={`text-[11px] font-semibold text-slate-500`}>
        {label}
      </span>
      <span className="mt-1 block text-2xl font-semibold tracking-tight leading-none">{count}</span>
      <span className="mt-1.5 block text-[11px] font-medium text-slate-500">{detail}</span>
    </button>
  );
}

function EmptyState({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-2xl border-2 border-dashed border-[#e5ddd0] bg-white px-4 py-12 text-center text-xs font-semibold text-slate-400">
      {children}
    </div>
  );
}

async function readError(response: Response) {
  const payload = (await response.json().catch(() => ({}))) as { error?: string };
  return payload.error || `Request failed with status ${response.status}`;
}

function wait(ms: number) {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function isDebtorLedger(master: TallyMaster) {
  return String(master.parent ?? "").trim().toLowerCase() === "sundry debtors";
}

function chunkValues<T>(values: T[], size: number) {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

export function CollectionsDashboardPage() {
  const [companies, setCompanies] = useState<CompanyOption[]>([]);
  const [selectedConnectionId, setSelectedConnectionId] = useState("");
  const [selectedCompanyId, setSelectedCompanyId] = useState("");
  const [dashboard, setDashboard] = useState<DashboardPayload | null>(null);
  const [liveTallyConnection, setLiveTallyConnection] = useState<LiveTallyConnection | null>(null);
  const [checkingLiveTallyCompany, setCheckingLiveTallyCompany] = useState(true);
  const [activeView, setActiveView] = useState<ActiveView>("needsAction");
  const [loading, setLoading] = useState(true);
  const [savingRule, setSavingRule] = useState(false);
  const [approvingId, setApprovingId] = useState("");
  const [bulkCreating, setBulkCreating] = useState(false);
  const [sendingWhatsappId, setSendingWhatsappId] = useState("");
  const [bulkSendingWhatsapp, setBulkSendingWhatsapp] = useState(false);
  const [selectedPendingIds, setSelectedPendingIds] = useState<Set<string>>(() => new Set());
  const [selectedCreatedIds, setSelectedCreatedIds] = useState<Set<string>>(() => new Set());
  const [whatsappDialogProposals, setWhatsappDialogProposals] = useState<DebitNoteProposal[]>([]);
  const [whatsappPhoneInputs, setWhatsappPhoneInputs] = useState<Record<string, string>>({});
  const [whatsappSaveToTally, setWhatsappSaveToTally] = useState(true);
  const [whatsappDialogSending, setWhatsappDialogSending] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "error" | "info"; text: string } | null>(null);
  const [scanProgress, setScanProgress] = useState<string | null>(null);
  const [scannedAt, setScannedAt] = useState<Date | null>(null);
  const [panelId, setPanelId] = useState("");
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<"all" | DiscountType>("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "ready" | "retry" | "queued">("all");
  const [sortKey, setSortKey] = useState<"recovery" | "newest" | "customer">("recovery");
  // What the person is about to confirm: one debit note, or every selected one.
  const [reviewTarget, setReviewTarget] = useState<{ kind: "one"; id: string } | { kind: "bulk" } | null>(null);
  const [reviewChecked, setReviewChecked] = useState(false);
  // The debit notes in the bulk review, kept while they are created one by one.
  const [bulkBatch, setBulkBatch] = useState<DebitNoteProposal[]>([]);
  const [bulkStatus, setBulkStatus] = useState<Record<string, "waiting" | "creating" | "done" | "failed">>({});
  const loadErrorRef = useRef("");
  const initialLoadStartedRef = useRef(false);
  const lastLoadedConnectionRef = useRef("");

  const selectedCompany = useMemo(
    () =>
      companies.find((company) => company.id === selectedCompanyId) ??
      companies.find((company) => company.connectionId === selectedConnectionId) ??
      companies[0] ??
      null,
    [companies, selectedCompanyId, selectedConnectionId]
  );

  const loadSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const cachedCompanyIdRef = useRef<string>("");
  const lastLiveCheckConnectionRef = useRef<string>("");

  const loadCompanies = useCallback(async (fromCache = false, knownConnectionId?: string) => {
    const cached = fromCache ? readCompaniesCache<CompanyOption>() : null;
    if (cached) {
      const known = uniqueCompanyOptions(cached.companies);
      const cachedConnId = known.find((company) => company.id === cached.selectedCompanyId)?.connectionId ?? known[0]?.connectionId ?? "";
      const preferredConnId = readPreferredTallyConnectionId();
      // If the user paired a newer connection since this cache was written, discard the stale cache immediately.
      if (preferredConnId && cachedConnId && preferredConnId !== cachedConnId) {
        clearCompaniesCache();
      } else {
        // Start from the last known company so the scan begins now; the fresh list replaces it when it arrives.
        cachedCompanyIdRef.current = cached.selectedCompanyId;
        setCompanies(known);
        setSelectedCompanyId(cached.selectedCompanyId);
        setSelectedConnectionId(cachedConnId);
        void loadCompanies(false, cachedConnId).catch(() => undefined);
        return known;
      }
    }
    const fetchForConnection = async (connectorId: string) => {
      const response = await apiFetch(`/api/tally/companies?connectionId=${encodeURIComponent(connectorId)}`, { cache: "no-store" });
      return response;
    };
    let connectorId = knownConnectionId || selectedConnectionId || (await resolveTallyConnectionId());
    if (!connectorId) throw new Error("Connect a Tally connector first.");
    let response = await fetchForConnection(connectorId);
    // If the cached/remembered connectionId is stale (e.g., user re-paired on this PC),
    // resolve the active paired connection owned by this browser and retry once.
    if (!response.ok && (response.status === 401 || response.status === 403 || response.status === 404)) {
      clearCompaniesCache();
      const freshId = await resolveTallyConnectionId();
      if (freshId && freshId !== connectorId) {
        connectorId = freshId;
        response = await fetchForConnection(connectorId);
      }
    }
    if (!response.ok) throw new Error(await readError(response));
    const payload = (await response.json()) as { companies?: CompanyOption[]; selectedCompanyId?: string | null };
    const nextCompanies = uniqueCompanyOptions(payload.companies ?? []);
    writeCompaniesCache(nextCompanies, payload.selectedCompanyId || nextCompanies[0]?.id || "");
    setCompanies(nextCompanies);
    setSelectedCompanyId((current) =>
      current && nextCompanies.some((company) => company.id === current)
        ? current
        : payload.selectedCompanyId || nextCompanies[0]?.id || ""
    );
    setSelectedConnectionId((current) => {
      const selectedOption =
        nextCompanies.find((company) => company.id === selectedCompanyId) ??
        nextCompanies.find((company) => company.id === payload.selectedCompanyId) ??
        nextCompanies[0];
      if (selectedOption) return selectedOption.connectionId;
      return nextCompanies.some((company) => company.connectionId === current) ? current : connectorId;
    });
    return nextCompanies;
  }, [selectedCompanyId, selectedConnectionId]);

  const loadDashboard = useCallback(
    async (
      connectionId = selectedConnectionId,
      companyName = selectedCompany?.companyName ?? "",
      financialYear: string | null = selectedCompany?.financialYear ?? null
    ) => {
      loadAbortRef.current?.abort();
      const seq = ++loadSeqRef.current;
      if (!connectionId) {
        setDashboard(null);
        return;
      }
      const controller = new AbortController();
      loadAbortRef.current = controller;
      if (CASH_DISCOUNT_LIVE && companyName) {
        // Show the last result for this company at once; Tally is re-read behind it.
        const previous = peekLiveDashboard<DashboardPayload>({ connectionId, companyName, financialYear });
        if (previous) {
          setDashboard(previous.payload);
          setScannedAt(new Date(previous.at));
        }
        setScanProgress("Updating from Tally…");
        try {
          const result = await loadLiveCashDiscountDashboard<DashboardPayload>({
            connectionId, companyName, financialYear,
            signal: controller.signal,
            onProgress: (msg) => { if (seq === loadSeqRef.current) setScanProgress(msg); },
          });
          if (seq !== loadSeqRef.current || controller.signal.aborted) return;
          setDashboard(result);
          setScannedAt(new Date());
          // Clear any earlier load error once live Tally data succeeds.
          loadErrorRef.current = "";
          setMessage((current) => (current?.tone === "error" ? null : current));
        } catch (error) {
          if (seq !== loadSeqRef.current || controller.signal.aborted) return;
          if (error instanceof DOMException && error.name === "AbortError") return;
          throw error;
        } finally {
          if (seq === loadSeqRef.current) setScanProgress(null);
        }
        return;
      }
      const params = new URLSearchParams({ connectionId });
      if (companyName) params.set("companyName", companyName);
      const response = await apiFetch(`/api/collections/dashboard?${params.toString()}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (seq !== loadSeqRef.current || controller.signal.aborted) return;
      const payload = (await response.json().catch(() => ({}))) as DashboardPayload;
      if (!response.ok) throw new Error(payload.error || `Request failed with status ${response.status}`);
      setDashboard(payload);
    },
    [selectedCompany?.companyName, selectedCompany?.financialYear, selectedConnectionId]
  );

  const loadDebtorLedgers = useCallback(async (connectionId: string) => {
    const response = await apiFetch(`/api/tally/connections/${connectionId}/masters?type=ledger&limit=5000`, {
      cache: "no-store",
    });
    if (!response.ok) throw new Error(await readError(response));
    const payload = (await response.json()) as { masters?: TallyMaster[] };
    return (payload.masters ?? []).filter(isDebtorLedger).map((master) => master.name).filter(Boolean);
  }, []);

  const pollCommand = useCallback(async (connectionId: string, commandId: string, debitNoteReference?: string) => {
    for (let attempt = 0; attempt < 45; attempt += 1) {
      await wait(1000);
      const response = await apiFetch(
        `/api/tally/connections/${connectionId}/commands?${new URLSearchParams({
          ids: commandId,
          limit: "1",
        }).toString()}`,
        { cache: "no-store" }
      );
      if (!response.ok) throw new Error(await readError(response));
      const payload = (await response.json()) as { commands?: TallyCommand[] };
      const command = payload.commands?.find((item) => item.id === commandId);
      if (command?.status === "succeeded") return;
      if (command?.status === "failed" || command?.status === "canceled") {
        if (debitNoteReference && /Debit Note Voucher Lookup timed out/i.test(command.error || "")) {
          throw new Error(`The posting request was sent, but the connector could not verify the voucher. Check ${debitNoteReference} in Tally before retrying.`);
        }
        throw new Error(command.error || (debitNoteReference ? "Debit note command stopped." : "Tally command stopped."));
      }
    }
    throw new Error(debitNoteReference
      ? `The connector has not reported a final result. Check ${debitNoteReference} in Tally before retrying.`
      : "Tally has not reported a final result. Keep the connector open and refresh again.");
  }, []);

  const refreshLiveTallyCompany = useCallback(async (connectionId: string) => {
    if (!connectionId) {
      setLiveTallyConnection(null);
      setCheckingLiveTallyCompany(false);
      return null;
    }
    setCheckingLiveTallyCompany(true);
    try {
      const response = await apiFetch(`/api/tally/connections/${connectionId}/status`, { cache: "no-store" });
      if (!response.ok) throw new Error(await readError(response));
      const payload = (await response.json()) as { connection?: LiveTallyConnection };
      const nextConnection = payload.connection ?? null;
      setLiveTallyConnection(nextConnection);
      return nextConnection;
    } finally {
      setCheckingLiveTallyCompany(false);
    }
  }, []);

  const syncCurrentCompanyLedgers = useCallback(
    async (connectionId: string, companyName?: string | null) => {
      const response = await apiFetch(`/api/tally/connections/${connectionId}/commands`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          commandType: "sync_masters",
          payload: {
            companyName,
            requestedMasterTypes: ["ledger"],
          },
        }),
      });
      if (!response.ok) throw new Error(await readError(response));
      const payload = (await response.json()) as { command?: TallyCommand };
      if (!payload.command?.id) throw new Error("Tally ledger sync could not be started.");
      await pollCommand(connectionId, payload.command.id);
    },
    [pollCommand]
  );

  const refreshTallyOpenBills = useCallback(
    async (connectionId: string, companyName?: string | null) => {
      // Refresh the ledger list first. A connection may have previously synced a
      // different company, in which case using its old debtor list would omit
      // valid bills or query the wrong parties.
      await syncCurrentCompanyLedgers(connectionId, companyName);
      const ledgerNames = await loadDebtorLedgers(connectionId);
      if (ledgerNames.length === 0) return;

      // One page refresh can require several Tally commands when there are many
      // customer ledgers. Keep those commands together so the dashboard can use
      // this refresh as one consistent snapshot rather than mixing old chunks.
      const scanId = crypto.randomUUID();

      for (const chunk of chunkValues(ledgerNames, 80)) {
        const response = await apiFetch(`/api/tally/connections/${connectionId}/commands`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            commandType: "fetch_customer_open_bills",
            payload: {
              ledgerName: chunk[0],
              ledgerNames: chunk,
              queryPurpose: "cd_balances",
              companyName,
              scanId,
            },
          }),
        });
        if (!response.ok) throw new Error(await readError(response));
        const payload = (await response.json()) as { command?: TallyCommand };
        if (payload.command?.id) {
          await pollCommand(connectionId, payload.command.id);
        }
      }
    },
    [loadDebtorLedgers, pollCommand, syncCurrentCompanyLedgers]
  );

  const refreshAll = useCallback(
    async (options?: { quiet?: boolean; refreshTally?: boolean; fromCache?: boolean }) => {
      const myRefreshSeq = ++refreshSeqRef.current;
      const startLoadSeq = loadSeqRef.current;
      try {
        if (!options?.quiet) setLoading(true);
        setMessage(null);
        if (!options?.quiet && !options?.fromCache) setDashboard(null);
        const nextCompanies = await loadCompanies(options?.fromCache);
        if (myRefreshSeq !== refreshSeqRef.current) return;
        const preferredId = selectedCompanyId || (options?.fromCache ? cachedCompanyIdRef.current : "");
        const company =
          nextCompanies.find((item) => item.id === preferredId) ??
          nextCompanies.find((item) => item.connectionId === selectedConnectionId) ??
          nextCompanies[0] ??
          null;
        const connectionId = company?.connectionId || selectedConnectionId || "";
        if (company) setSelectedCompanyId(company.id);
        if (connectionId) setSelectedConnectionId(connectionId);
        if (connectionId) lastLiveCheckConnectionRef.current = connectionId;
        const liveCheck = connectionId ? refreshLiveTallyCompany(connectionId) : Promise.resolve();
        liveCheck.catch(() => undefined); // reported through Promise.all below
        // Set this before the asynchronous Tally scan so the selection effect
        // does not start a second, overlapping scan for the same company.
        const loadKey = `${connectionId}::${company?.companyName ?? ""}::${company?.financialYear ?? ""}`;
        lastLoadedConnectionRef.current = loadKey;
        if (!CASH_DISCOUNT_LIVE && connectionId && options?.refreshTally !== false) {
          await refreshTallyOpenBills(connectionId, company?.companyName);
        }
        await Promise.all([liveCheck, loadDashboard(connectionId, company?.companyName, company?.financialYear ?? null)]);
        if (myRefreshSeq !== refreshSeqRef.current) return;
        lastLoadedConnectionRef.current = loadKey;
      } catch (error) {
        // Ignore stale failures if a newer refresh or connection switch already took over.
        if (myRefreshSeq !== refreshSeqRef.current || loadSeqRef.current > startLoadSeq + 1) return;
        const text = error instanceof Error ? error.message : "Could not load Cash Discounts data.";
        // The last company is saved in the browser. If its connection no longer belongs
        // to this browser (e.g. re-paired), clear the cache and read the active connection.
        if (options?.fromCache && /connection not found|pair this browser|local connector first|not paired|unauthorized/i.test(text)) {
          clearCompaniesCache();
          void refreshAll({ quiet: true });
          return;
        }
        loadErrorRef.current = text;
        setMessage({ tone: "error", text });
      } finally {
        if (myRefreshSeq === refreshSeqRef.current) setLoading(false);
      }
    },
    [loadCompanies, loadDashboard, refreshLiveTallyCompany, refreshTallyOpenBills, selectedCompanyId, selectedConnectionId]
  );

  async function createDefaultRule() {
    if (!selectedConnectionId) return;
    try {
      setSavingRule(true);
      const response = await apiFetch("/api/collections/cash-discount-rules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          connectionId: selectedConnectionId,
          ruleName: "2% CD within 15 days",
          discountType: "percentage",
          discountValue: 2,
          eligibilityDays: 15,
          graceDays: 0,
          paymentCondition: "full_payment",
          missedCdTreatment: "debit_note_proposal",
        }),
      });
      if (!response.ok) throw new Error(await readError(response));
      setMessage({ tone: "success", text: "Cash Discount rule added." });
      await loadDashboard();
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Could not add rule." });
    } finally {
      setSavingRule(false);
    }
  }

  async function approveTallySuggestion(proposal: DebitNoteProposal) {
    const response = await apiFetch("/api/collections/tally-debit-notes/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        connectionId: selectedConnectionId,
        companyName: selectedCompany?.companyName ?? proposal.companyName,
        proposal: {
          ...proposal,
          financialYear: selectedCompany?.financialYear ?? proposal.financialYear,
        },
      }),
    });
    if (!response.ok) throw new Error(await readError(response));
    const payload = (await response.json().catch(() => ({}))) as { command?: TallyCommand };
    return payload.command ?? null;
  }

  async function createDebitNoteForProposal(proposal: DebitNoteProposal) {
    const id = proposal.id;
    let command: TallyCommand | null = null;
    if (CASH_DISCOUNT_LIVE) {
      const queued = await queueLiveDebitNote({
        connectionId: selectedConnectionId,
        companyName: selectedCompany?.companyName ?? proposal.companyName,
        financialYear: selectedCompany?.financialYear ?? proposal.financialYear,
        proposal: { partyLedgerName: proposal.partyLedgerName, linkedInvoiceNumber: proposal.linkedInvoiceNumber },
      });
      command = (queued.command as TallyCommand | undefined) ?? null;
    } else if (proposal.sourceKind === "tally_open_bill" || id.startsWith("tally:")) {
      command = await approveTallySuggestion(proposal);
    } else {
      const response = await apiFetch(`/api/collections/debit-note-proposals/${id}/approve`, {
        method: "POST",
      });
      if (!response.ok) throw new Error(await readError(response));
      const payload = (await response.json().catch(() => ({}))) as { command?: TallyCommand };
      command = payload.command ?? null;
    }

    const commandConnectionId = command?.connectionId ?? selectedConnectionId;
    if (command?.id && commandConnectionId) {
      await pollCommand(commandConnectionId, command.id, command.payload?.referenceNumber || proposal.linkedInvoiceNumber || "the debit note");
    } else {
      await wait(1800);
    }
  }

  async function approveProposal(proposal: DebitNoteProposal) {
    if (!tallyCompanyVerified) {
      setMessage({ tone: "error", text: `Tally is open to ${activeTallyCompanyName || "another company"}. Switch it to ${selectedCompany?.companyName || "the selected company"}, refresh, then create the debit note.` });
      return;
    }
    const id = proposal.id;
    try {
      setApprovingId(id);
      setMessage({ tone: "info", text: "Creating debit note in Tally..." });
      await createDebitNoteForProposal(proposal);
      if (selectedConnectionId) {
        if (!CASH_DISCOUNT_LIVE) await refreshTallyOpenBills(selectedConnectionId, selectedCompany?.companyName);
        await loadDashboard(selectedConnectionId, selectedCompany?.companyName);
      } else {
        await loadDashboard();
      }
      setActiveView("done");
      setMessage({ tone: "success", text: "Debit note created in Tally." });
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Could not approve proposal." });
    } finally {
      setApprovingId("");
    }
  }

  async function sendWhatsappForProposal(
    proposal: DebitNoteProposal,
    options?: { recipientPhone?: string; savePhoneToTally?: boolean; connectionId?: string }
  ) {
    const response = await apiFetch(`/api/collections/debit-note-proposals/${proposal.id}/whatsapp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(options ?? {}),
    });
    if (!response.ok) throw new Error(await readError(response));
    return (await response.json().catch(() => ({}))) as WhatsappSendResult;
  }

  async function readTallyLedgerPhone(connectionId: string, ledgerName: string) {
    const response = await apiFetch(`/api/tally/connections/${connectionId}/masters?type=ledger&limit=5000`, {
      cache: "no-store",
    });
    if (!response.ok) throw new Error(await readError(response));
    const payload = (await response.json()) as { masters?: TallyMaster[] };
    const ledger = (payload.masters ?? []).find(
      (master) => master.name.trim().toLowerCase() === ledgerName.trim().toLowerCase()
    );
    return ledger?.phone ?? null;
  }

  function openWhatsappDialog(proposalsToSend: DebitNoteProposal[]) {
    const sendable = proposalsToSend.filter((proposal) => proposal.communicationStatus !== "sent");
    if (sendable.length === 0) return;
    const nextInputs: Record<string, string> = {};
    for (const proposal of sendable) {
      if (!proposal.partyPhone) nextInputs[proposal.id] = "";
    }
    setWhatsappDialogProposals(sendable);
    setWhatsappPhoneInputs(nextInputs);
    setWhatsappSaveToTally(true);
    setMessage(null);
  }

  async function sendWhatsappFromDialog() {
    if (whatsappDialogProposals.length === 0) return;

    for (const proposal of whatsappDialogProposals) {
      if (proposal.partyPhone) continue;
      const phone = getTenDigitPhone(whatsappPhoneInputs[proposal.id] ?? "");
      if (!phone) {
        setMessage({ tone: "error", text: "Enter valid 10-digit WhatsApp numbers for all selected debit notes." });
        return;
      }
    }

    const pendingTallyPhoneSaves: Array<{ ledgerName: string; phone: string; commandId: string; connectionId: string }> = [];
    let requestedTallyPhoneSaves = 0;
    let failedTallyPhoneQueues = 0;
    const sentIds = new Set<string>();
    const totalRequested = whatsappDialogProposals.length;

    const verifyQueuedPhoneSaves = async () => {
      let verified = 0;
      if (pendingTallyPhoneSaves.length > 0 && selectedConnectionId) {
        for (const save of pendingTallyPhoneSaves) {
          await pollCommand(save.connectionId, save.commandId);
        }
        await syncCurrentCompanyLedgers(selectedConnectionId, selectedCompany?.companyName);
        // Fetch company ledgers once for the whole batch instead of once per phone number.
        const mastersResp = await apiFetch(`/api/tally/connections/${selectedConnectionId}/masters?type=ledger&limit=5000`, {
          cache: "no-store",
        });
        if (!mastersResp.ok) throw new Error(await readError(mastersResp));
        const mastersPayload = (await mastersResp.json()) as { masters?: TallyMaster[] };
        const phoneByLedger = new Map(
          (mastersPayload.masters ?? []).map((m) => [m.name.trim().toLowerCase(), m.phone ?? null])
        );
        for (const save of pendingTallyPhoneSaves) {
          const storedPhone = phoneByLedger.get(save.ledgerName.trim().toLowerCase()) ?? null;
          if (getTenDigitPhone(storedPhone ?? "") === save.phone) verified += 1;
        }
      }
      return verified;
    };

    try {
      setWhatsappDialogSending(true);
      setBulkSendingWhatsapp(totalRequested > 1);
      for (const proposal of whatsappDialogProposals) {
        if (proposal.communicationStatus === "sent") {
          sentIds.add(proposal.id);
          continue;
        }
        setSendingWhatsappId(proposal.id);
        const phone = proposal.partyPhone ? undefined : getTenDigitPhone(whatsappPhoneInputs[proposal.id] ?? "");
        const sendResult = await sendWhatsappForProposal(
          proposal,
          phone
            ? {
                recipientPhone: phone,
                savePhoneToTally: whatsappSaveToTally,
                connectionId: selectedConnectionId,
              }
            : undefined
        );
        sentIds.add(proposal.id);
        if (phone && sendResult.phoneSaveCommandId && sendResult.phoneSaveConnectionId) {
          requestedTallyPhoneSaves += 1;
          pendingTallyPhoneSaves.push({
            ledgerName: proposal.partyLedgerName,
            phone,
            commandId: sendResult.phoneSaveCommandId,
            connectionId: sendResult.phoneSaveConnectionId,
          });
        } else if (phone && whatsappSaveToTally) {
          requestedTallyPhoneSaves += 1;
          failedTallyPhoneQueues += 1;
        }
      }

      const verifiedTallyPhoneSaves = await verifyQueuedPhoneSaves();
      setMessage({
        tone: "success",
        text: `${
          totalRequested === 1
            ? "WhatsApp message sent."
            : `${totalRequested} WhatsApp messages sent.`
        }${
          requestedTallyPhoneSaves === 0
            ? ""
            : failedTallyPhoneQueues === 0 && verifiedTallyPhoneSaves === requestedTallyPhoneSaves
              ? ` ${verifiedTallyPhoneSaves === 1 ? "Number was" : "Numbers were"} saved and verified in Tally.`
              : ` ${requestedTallyPhoneSaves - verifiedTallyPhoneSaves} number${requestedTallyPhoneSaves - verifiedTallyPhoneSaves === 1 ? " was" : "s were"} not saved or verified in Tally.`
        }`,
      });
      setWhatsappDialogProposals([]);
      setWhatsappPhoneInputs({});
      setSelectedCreatedIds(new Set());
      await loadDashboard();
    } catch (error) {
      // Remove already-sent items from the dialog so retrying never double-sends WhatsApp.
      if (sentIds.size > 0) {
        setWhatsappDialogProposals((current) => current.filter((p) => !sentIds.has(p.id)));
      }
      if (pendingTallyPhoneSaves.length > 0) {
        await verifyQueuedPhoneSaves().catch(() => undefined);
      }
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Could not send WhatsApp message." });
      await loadDashboard().catch(() => undefined);
    } finally {
      setWhatsappDialogSending(false);
      setBulkSendingWhatsapp(false);
      setSendingWhatsappId("");
    }
  }

  function chooseView(view: ActiveView) {
    setActiveView(view);
  }

  useEffect(() => {
    if (initialLoadStartedRef.current) return;
    initialLoadStartedRef.current = true;
    void refreshAll({ fromCache: true });
  }, [refreshAll]);

  useEffect(() => {
    if (!selectedConnectionId) {
      lastLiveCheckConnectionRef.current = "";
      setLiveTallyConnection(null);
      setCheckingLiveTallyCompany(false);
      return;
    }
    if (lastLiveCheckConnectionRef.current === selectedConnectionId) return;
    lastLiveCheckConnectionRef.current = selectedConnectionId;
    void refreshLiveTallyCompany(selectedConnectionId).catch(() => undefined);
  }, [refreshLiveTallyCompany, selectedConnectionId]);

  useEffect(() => {
    if (!selectedConnectionId) return;
    const company = selectedCompany;
    const loadKey = `${selectedConnectionId}::${company?.companyName ?? ""}::${company?.financialYear ?? ""}`;
    if (lastLoadedConnectionRef.current === loadKey) return;
    lastLoadedConnectionRef.current = loadKey;
    setSelectedPendingIds(new Set());
    setSelectedCreatedIds(new Set());
    setPanelId("");
    setReviewTarget(null);
    setBulkBatch([]);
    setBulkStatus({});
    setWhatsappDialogProposals([]);
    setWhatsappPhoneInputs({});
    setSearch("");
    setTypeFilter("all");
    setStatusFilter("all");
    void (async () => {
      setLoading(true);
      setDashboard(null);
      try {
        // A company switch must read a new live snapshot. Loading the old saved
        // scan here can show bills belonging to the previously selected company.
        if (!CASH_DISCOUNT_LIVE) await refreshTallyOpenBills(selectedConnectionId, company?.companyName);
        await loadDashboard(selectedConnectionId, company?.companyName, company?.financialYear ?? null);
      } catch (error) {
        const text = error instanceof Error ? error.message : "Could not load Cash Discounts data.";
        loadErrorRef.current = text;
        setMessage({ tone: "error", text });
      } finally {
        setLoading(false);
      }
    })();
  }, [loadDashboard, refreshTallyOpenBills, selectedCompany, selectedConnectionId]);

  const proposals = useMemo(() => dashboard?.tabs?.debitNoteQueue ?? [], [dashboard]);
  const rules = dashboard?.rules ?? [];

  const activeTallyCompanyName = liveTallyConnection?.lastCompanyName?.trim() ?? "";
  const tallyCompanyVerified = Boolean(
    !checkingLiveTallyCompany &&
      selectedCompany?.companyName &&
      activeTallyCompanyName &&
      liveTallyConnection?.tallyReachable === true &&
      liveTallyConnection?.companyLoaded === true &&
      normalizeCompanyName(selectedCompany.companyName) === normalizeCompanyName(activeTallyCompanyName)
  );

  const pendingProposals = useMemo(() => proposals.filter(isPendingDebitNote), [proposals]);
  const createdProposals = useMemo(() => proposals.filter(isCreatedDebitNote), [proposals]);
  const panelProposal = proposals.find((proposal) => proposal.id === panelId);
  const visiblePending = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const matches = pendingProposals.filter((proposal) => {
      if (typeFilter !== "all" && discountType(proposal) !== typeFilter) return false;
      if (statusFilter === "retry" && !proposal.lastError) return false;
      if (statusFilter === "queued" && !(proposal.status === "approved" || proposal.status === "queued_in_tally")) return false;
      if (statusFilter === "ready" && (proposal.lastError || proposal.status === "approved" || proposal.status === "queued_in_tally")) return false;
      if (!needle) return true;
      return `${proposal.partyLedgerName} ${proposal.linkedInvoiceNumber ?? ""}`.toLowerCase().includes(needle);
    });
    return matches.sort((a, b) => {
      if (sortKey === "customer") return a.partyLedgerName.localeCompare(b.partyLedgerName);
      if (sortKey === "newest") return String(b.linkedInvoiceDate ?? "").localeCompare(String(a.linkedInvoiceDate ?? ""));
      return (Number(b.recoverableAmount) || 0) - (Number(a.recoverableAmount) || 0);
    });
  }, [pendingProposals, search, typeFilter, statusFilter, sortKey]);
  const reviewProposal = reviewTarget?.kind === "one" ? proposals.find((proposal) => proposal.id === reviewTarget.id) : undefined;
  const selectablePendingProposals = tallyCompanyVerified ? pendingProposals.filter(canCreateInTally) : [];
  const selectableVisiblePending = tallyCompanyVerified ? visiblePending.filter(canCreateInTally) : [];
  const selectedPendingProposals = selectablePendingProposals.filter((proposal) => selectedPendingIds.has(proposal.id));
  const selectableCreatedProposals = createdProposals.filter((proposal) => proposal.communicationStatus !== "sent");
  const selectedCreatedProposals = selectableCreatedProposals.filter((proposal) => selectedCreatedIds.has(proposal.id));
  const allPendingSelected =
    selectableVisiblePending.length > 0 && selectableVisiblePending.every((proposal) => selectedPendingIds.has(proposal.id));
  const allCreatedSelected =
    selectableCreatedProposals.length > 0 && selectableCreatedProposals.every((proposal) => selectedCreatedIds.has(proposal.id));
  const pendingRecoverableTotal = sumRecoverable(pendingProposals);
  const createdRecoverableTotal = sumRecoverable(createdProposals);
  const createdRecoveredTotal = createdProposals.reduce((sum, proposal) => {
    const left = proposal.remainingRecoverableAmount;
    return left === null || left === undefined ? sum : sum + Math.max(0, proposal.recoverableAmount - left);
  }, 0);
  const createdUnchecked = createdProposals.filter((proposal) => proposal.remainingRecoverableAmount == null).length;
  const activeRule = rules[0];
  const companyReady = tallyCompanyVerified;
  const whatsappDialogMissingCount = whatsappDialogProposals.filter((proposal) => !proposal.partyPhone).length;

  function togglePendingSelection(id: string, checked: boolean) {
    setSelectedPendingIds((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function toggleAllPending(checked: boolean) {
    setSelectedPendingIds((current) => {
      const next = new Set(current);
      for (const proposal of selectableVisiblePending) {
        if (checked) next.add(proposal.id);
        else next.delete(proposal.id);
      }
      return next;
    });
  }

  function toggleCreatedSelection(id: string, checked: boolean) {
    setSelectedCreatedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function toggleAllCreated(checked: boolean) {
    setSelectedCreatedIds((current) => {
      const next = new Set(current);
      for (const proposal of selectableCreatedProposals) {
        if (checked) next.add(proposal.id);
        else next.delete(proposal.id);
      }
      return next;
    });
  }

  async function approveSelectedProposals() {
    if (!tallyCompanyVerified) {
      setMessage({ tone: "error", text: `Tally is open to ${activeTallyCompanyName || "another company"}. Switch it to ${selectedCompany?.companyName || "the selected company"}, refresh, then create debit notes.` });
      return;
    }
    // The review drawer is the confirmation; there is no second pop-up.
    const batch = bulkBatch;
    if (batch.length === 0) return;

    try {
      setBulkCreating(true);
      const remaining = batch.filter((proposal) => bulkStatus[proposal.id] !== "done");
      setBulkStatus((current) => ({
        ...current,
        ...Object.fromEntries(remaining.map((proposal) => [proposal.id, "waiting" as const])),
      }));
      setMessage({ tone: "info", text: `Creating ${remaining.length} debit note${remaining.length === 1 ? "" : "s"} in Tally...` });
      for (const proposal of remaining) {
        setApprovingId(proposal.id);
        setBulkStatus((current) => ({ ...current, [proposal.id]: "creating" }));
        try {
          await createDebitNoteForProposal(proposal);
        } catch (error) {
          setBulkStatus((current) => ({ ...current, [proposal.id]: "failed" }));
          throw error;
        }
        setBulkStatus((current) => ({ ...current, [proposal.id]: "done" }));
      }
      if (selectedConnectionId) {
        if (!CASH_DISCOUNT_LIVE) await refreshTallyOpenBills(selectedConnectionId, selectedCompany?.companyName);
        await loadDashboard(selectedConnectionId, selectedCompany?.companyName, selectedCompany?.financialYear ?? null);
      } else {
        await loadDashboard();
      }
      setSelectedPendingIds(new Set());
      setReviewTarget(null);
      setBulkBatch([]);
      setBulkStatus({});
      setActiveView("done");
      setMessage({ tone: "success", text: `${batch.length} debit notes created in Tally.` });
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : "Could not create selected debit notes." });
      await loadDashboard().catch(() => undefined);
    } finally {
      setApprovingId("");
      setBulkCreating(false);
    }
  }

  async function sendSelectedWhatsappMessages() {
    if (selectedCreatedProposals.length === 0) return;
    openWhatsappDialog(selectedCreatedProposals);
  }

  return (
    <div className="flex min-h-[calc(100vh-4rem)] flex-col overflow-y-auto px-6 pb-8 pt-4 text-[#1a1a1a] animate-in fade-in slide-in-from-bottom-4 duration-500">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-3 border-b border-[#e5ddd0] pb-3">
        <h1 className="text-xl font-semibold tracking-tight text-[#1a1a1a]">Cash Discounts</h1>
        <div className="flex flex-wrap items-center gap-2">
          <label>
            <span className="sr-only">Company</span>
            <select
              className="h-9 w-[240px] rounded-lg border border-[#e5ddd0] bg-white px-3 text-xs font-medium text-[#1a1a1a] outline-none focus:border-[#2d2d2d]"
              onChange={(event) => {
                const company = companies.find((item) => item.id === event.target.value) ?? null;
                setSelectedCompanyId(event.target.value);
                setSelectedConnectionId(company?.connectionId || "");
              }}
              value={selectedCompany?.id || selectedCompanyId}
            >
              {companies.length === 0 ? <option value="">No Tally company found</option> : null}
              {companies.map((company) => (
                <option key={company.id} value={company.id}>
                  {formatCompanyOptionLabel(company)}
                </option>
              ))}
            </select>
          </label>
          <span
            className={`inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium ${
              companyReady ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-amber-200 bg-amber-50 text-amber-800"
            }`}
            title={`Gajkesari: ${selectedCompany?.companyName || "Not selected"}. Tally: ${checkingLiveTallyCompany ? "Checking" : activeTallyCompanyName || "Not detected"}`}
          >
            {companyReady ? <CheckCircle2 className="h-3.5 w-3.5" /> : <TriangleAlert className="h-3.5 w-3.5" />}
            {checkingLiveTallyCompany ? "Checking Tally" : companyReady ? "Tally connected" : "Switch company in Tally"}
          </span>
          <button
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-[#e5ddd0] bg-white px-3 text-xs font-medium text-[#2f2924] hover:bg-[#faf8f4]"
            onClick={() => void refreshAll()}
            type="button"
          >
            {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            Refresh
          </button>
        </div>
      </div>

      {CASH_DISCOUNT_LIVE && (loading || scannedAt) ? (
        <p className="mb-3 mt-2 text-right text-[11px] text-slate-500">
          {loading
            ? (scanProgress || "Updating from Tally…")
            : scannedAt
              ? `Updated ${scannedAt.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}`
              : ""}
        </p>
      ) : <div className="mb-3" />}

      <SettlementReview customers={dashboard?.settlementReviews} />

      {message ? (
        <div
          className={`mb-6 rounded-xl border px-4 py-3 text-sm font-medium ${message.tone === "success"
              ? "border-emerald-200 bg-emerald-50 text-emerald-800"
              : message.tone === "info"
                ? "border-sky-200 bg-sky-50 text-sky-800"
                : "border-red-200 bg-red-50 text-red-800"
            }`}
        >
          {message.text}
        </div>
      ) : null}

      {selectedCompany && selectedConnectionId && !loading && (!dashboard || message?.tone === "error") && (
        <ConnectorSupport key={selectedCompany.id + selectedConnectionId}
          connectionId={selectedConnectionId} companyName={selectedCompany.companyName} onReconnect={() => void refreshAll()} />
      )}
      {!dashboard ? <p role="status" className="rounded-xl border bg-white p-4 text-sm">
        {loading ? "Reading customer dues..." : "Dues unavailable. Refresh after checking the connector and company."}
      </p> : <>
      {dashboard?.setupRequired ? (
        <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs font-semibold text-amber-800 shadow-sm">
          Cash Discounts tables are not ready. Run the database migration.
        </div>
      ) : null}

      <section className="mb-4">
        <div className="grid gap-3 md:grid-cols-3">
          <WorkflowButton
            active={activeView === "needsAction"}
            count={pendingProposals.length}
            detail={`${formatMoney(pendingRecoverableTotal)} recoverable`}
            label="To create"
            onClick={() => chooseView("needsAction")}
          />
          <WorkflowButton
            active={activeView === "done"}
            count={createdProposals.length}
            detail={`${formatMoney(createdRecoverableTotal)} created in Tally`}
            label="Created"
            onClick={() => chooseView("done")}
          />
          <WorkflowButton
            active={activeView === "rules"}
            count={rules.length || "Built-in"}
            detail={activeRule ? `${activeRule.discountValue}% within ${activeRule.eligibilityDays} days` : "RTGS advance 1.5%, same day 1%"}
            label={rules.length === 1 ? "Rule" : "Rules"}
            onClick={() => chooseView("rules")}
          />
        </div>
      </section>

      {activeView === "needsAction" ? (
        <Section
          action={
            selectedPendingProposals.length > 0 ? (
              <button
                className="inline-flex h-8.5 items-center justify-center gap-1.5 rounded-xl bg-[#2d2d2d] px-4 text-xs font-bold text-white shadow-sm transition-all hover:bg-[#1a1a1a] disabled:cursor-not-allowed disabled:opacity-50"
                disabled={bulkCreating}
                onClick={() => { setReviewChecked(false); setBulkStatus({}); setBulkBatch(selectedPendingProposals); setReviewTarget({ kind: "bulk" }); }}
                type="button"
              >
                {bulkCreating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                Review {selectedPendingProposals.length} debit notes
              </button>
            ) : null
          }
          description={`${formatMoney(pendingRecoverableTotal)} can be recovered from open Tally bills.`}
          title="To create"
        >
          {pendingProposals.length === 0 ? (
            <EmptyState>
              Nothing needs action right now.
            </EmptyState>
          ) : (
            <div>
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <input
                  aria-label="Search customer or invoice"
                  className="h-9 w-full rounded-xl border border-[#e5ddd0] bg-white px-3 text-xs font-medium text-[#1a1a1a] outline-none focus:border-[#2d2d2d] sm:w-64"
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Search customer or invoice"
                  type="search"
                  value={search}
                />
                <select
                  aria-label="Payment type"
                  className="h-9 rounded-xl border border-[#e5ddd0] bg-white px-3 text-xs font-medium text-[#3d3530]"
                  onChange={(event) => setTypeFilter(event.target.value as typeof typeFilter)}
                  value={typeFilter}
                >
                  <option value="all">All types</option>
                  <option value="advance">Advance RTGS</option>
                  <option value="same_day">Same-day RTGS</option>
                  <option value="other">Other terms</option>
                </select>
                <select
                  aria-label="Status"
                  className="h-9 rounded-xl border border-[#e5ddd0] bg-white px-3 text-xs font-medium text-[#3d3530]"
                  onChange={(event) => setStatusFilter(event.target.value as typeof statusFilter)}
                  value={statusFilter}
                >
                  <option value="all">All statuses</option>
                  <option value="ready">Ready</option>
                  <option value="retry">Needs retry</option>
                  <option value="queued">Queued</option>
                </select>
                <select
                  aria-label="Sort"
                  className="h-9 rounded-xl border border-[#e5ddd0] bg-white px-3 text-xs font-medium text-[#3d3530]"
                  onChange={(event) => setSortKey(event.target.value as typeof sortKey)}
                  value={sortKey}
                >
                  <option value="recovery">Highest recovery</option>
                  <option value="newest">Newest invoice</option>
                  <option value="customer">Customer name</option>
                </select>
                <span className="ml-auto text-[11px] font-semibold text-slate-400">
                  Showing {visiblePending.length} of {pendingProposals.length}
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[860px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-[#e5ddd0] bg-[#fcfbfa] text-xs font-semibold text-slate-500">
                      <th className="w-10 px-4 py-3.5">
                        <input
                          aria-label="Select all debit notes to create"
                          checked={allPendingSelected}
                          className="h-4 w-4 rounded border-[#d6cabb] text-[#2d2d2d] focus:ring-[#2d2d2d]"
                          disabled={selectableVisiblePending.length === 0 || bulkCreating}
                          onChange={(event) => toggleAllPending(event.target.checked)}
                          type="checkbox"
                        />
                      </th>
                      <th className="px-4 py-3.5">Customer</th>
                      <th className="w-48 px-4 py-3.5">Invoice</th>
                      <th className="w-44 px-4 py-3.5">Why now</th>
                      <th className="w-36 px-4 py-3.5 text-right">Debit note</th>
                      <th className="w-32 px-4 py-3.5">Status</th>
                      <th className="w-44 px-4 py-3.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#e5ddd0] text-xs font-semibold text-slate-600">
                    {visiblePending.length === 0 ? (
                      <tr>
                        <td className="px-4 py-10 text-center text-xs font-semibold text-slate-400" colSpan={7}>
                          No debit notes match these filters.
                        </td>
                      </tr>
                    ) : null}
                    {visiblePending.map((proposal) => {
                      const shortfall = calculateShortfall(proposal);
                      const createEnabled = tallyCompanyVerified && canCreateInTally(proposal);
                      const displayAmount = proposal.recoverableAmount;
                      const lateByDays = daysPast(proposal.discountDeadline);

                      return (
                        <tr className="align-top hover:bg-[#fcfbfa]/60 transition-colors" key={proposal.id}>
                          <td className="px-4 py-4">
                            <input
                              aria-label={`Select debit note for ${proposal.partyLedgerName}`}
                              checked={selectedPendingIds.has(proposal.id)}
                              className="h-4 w-4 rounded border-[#d6cabb] text-[#2d2d2d] focus:ring-[#2d2d2d] disabled:opacity-40"
                              disabled={!createEnabled || bulkCreating}
                              onChange={(event) => togglePendingSelection(proposal.id, event.target.checked)}
                              type="checkbox"
                            />
                          </td>
                          <td className="px-4 py-4">
                            <div className="flex items-start gap-3">
                              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#2d2d2d] text-[11px] font-bold text-white">
                                {customerInitials(proposal.partyLedgerName)}
                              </span>
                              <div className="min-w-0">
                                <div className="max-w-[260px] truncate text-sm font-semibold text-[#1a1a1a]" title={proposal.partyLedgerName}>
                                  {proposal.partyLedgerName}
                                </div>
                                <div className="mt-0.5 text-[11px] font-medium text-slate-500">{DISCOUNT_TYPE_LABEL[discountType(proposal)]}</div>
                                <div className="mt-1 inline-flex rounded-full border border-[#e5ddd0] bg-[#fcfbfa] px-2 py-0.5 text-[10px] font-semibold text-slate-500">
                                  {contactStatus(proposal)}
                                </div>
                                {proposal.lastError ? (
                                  <div className="mt-1 max-w-[260px] truncate text-[11px] text-red-600 font-semibold">
                                    {proposal.lastError}
                                  </div>
                                ) : null}
                              </div>
                            </div>
                          </td>
                          <td className="px-4 py-4">
                            <button className="block max-w-full truncate text-left text-sm font-semibold text-[#1a1a1a] hover:underline" title="Show invoice details" onClick={() => setPanelId(proposal.id)} type="button">
                              {shortText(proposal.linkedInvoiceNumber, "No invoice")}
                            </button>
                            <div className="mt-1 text-[11px] text-slate-500">{formatDate(proposal.linkedInvoiceDate)}</div>
                            <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px]">
                              <span className="rounded-full bg-[#f7f4ee] px-2 py-0.5 text-slate-600">
                                Invoice {formatMoney(proposal.originalInvoiceAmount)}
                              </span>
                              {typeof proposal.pendingAmount === "number" && Math.abs(proposal.pendingAmount - (proposal.originalInvoiceAmount ?? 0)) > 0.5 ? (
                                <span className="rounded-full bg-[#fff7ed] px-2 py-0.5 text-amber-800">
                                  Pending {formatMoney(proposal.pendingAmount)}
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td className="px-4 py-4">
                            <div className="text-sm font-semibold text-[#1a1a1a]">{issueLabel(proposal)}</div>
                            <div className="mt-1 text-[11px] text-slate-500">
                              Discount expired {formatDate(proposal.discountDeadline)}
                              {lateByDays !== null ? ` - ${lateByDays} day${lateByDays === 1 ? "" : "s"} late` : ""}
                            </div>
                            {proposal.issueType === "discount_shortfall" && typeof shortfall === "number" && shortfall > 0 ? (
                              <div className="mt-1 text-[11px] text-slate-400">
                                Received {formatMoney(proposal.amountReceived)} of {formatMoney(proposal.originalInvoiceAmount)}
                              </div>
                            ) : null}
                          </td>
                          <td className="px-4 py-4 text-right">
                            <div className="tabular-nums text-sm font-bold text-emerald-700">{formatMoney(displayAmount)}</div>
                            <div className="mt-1 text-[11px] font-medium text-slate-400">
                              <span title={proposal.cashDiscountRuleName || "Cash discount"}>{(proposal.cashDiscountRuleName || "Cash discount").split(" — ")[0]}</span>
                            </div>
                          </td>
                          <td className="px-4 py-4">
                            <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${statusClass(proposal.status)}`}>
                              {actionStatusLabel(proposal)}
                            </span>
                          </td>
                          <td className="px-4 py-4 text-right">
                            <button
                              className="inline-flex min-h-8.5 min-w-[130px] items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-[#2d2d2d] px-4 py-2 text-xs font-bold leading-none text-white shadow-sm transition-all hover:bg-[#1a1a1a] disabled:cursor-not-allowed disabled:opacity-50"
                              disabled={!createEnabled || approvingId === proposal.id}
                              onClick={() => {
                                if (!createEnabled) return;
                                setReviewChecked(false);
                                setReviewTarget({ kind: "one", id: proposal.id });
                              }}
                              type="button"
                            >
                              {approvingId === proposal.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Send className="h-3.5 w-3.5" />
                              )}
                              {createButtonLabel(proposal)}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </Section>
      ) : null}

      {activeView === "done" ? (
        <Section
          action={
            selectedCreatedProposals.length > 0 ? (
              <button
                className="inline-flex h-8.5 items-center justify-center gap-1.5 rounded-xl border border-[#e5ddd0] bg-white px-4 text-xs font-bold text-[#5a5046] shadow-sm transition-all hover:bg-[#faf8f4] hover:text-[#1a1a1a] disabled:cursor-not-allowed disabled:opacity-50"
                disabled={bulkSendingWhatsapp}
                onClick={() => void sendSelectedWhatsappMessages()}
                type="button"
              >
                {bulkSendingWhatsapp ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <MessageCircle className="h-3.5 w-3.5" />}
                Send WhatsApp ({selectedCreatedProposals.length})
              </button>
            ) : null
          }
          description={`${formatMoney(createdRecoverableTotal)} posted as debit notes · ${formatMoney(createdRecoveredTotal)} recovered so far${createdUnchecked ? ` · ${createdUnchecked} not checked yet` : ""}.`}
          title="Created"
        >
          {createdProposals.length === 0 ? (
            <EmptyState>Nothing completed yet.</EmptyState>
          ) : (
            <div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[860px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-[#e5ddd0] bg-[#fcfbfa] text-xs font-semibold text-slate-500">
                      <th className="w-10 px-4 py-3.5">
                        <input
                          aria-label="Select all debit notes for WhatsApp"
                          checked={allCreatedSelected}
                          className="h-4 w-4 rounded border-[#d6cabb] text-[#2d2d2d] focus:ring-[#2d2d2d]"
                          disabled={selectableCreatedProposals.length === 0 || bulkSendingWhatsapp}
                          onChange={(event) => toggleAllCreated(event.target.checked)}
                          type="checkbox"
                        />
                      </th>
                      <th className="px-4 py-3.5">Customer</th>
                      <th className="w-52 px-4 py-3.5">Debit note</th>
                      <th className="w-52 px-4 py-3.5">Linked invoice</th>
                      <th className="w-32 px-4 py-3.5 text-right">Amount</th>
                      <th className="w-40 px-4 py-3.5">Result</th>
                      <th className="w-40 px-4 py-3.5 text-right">Message</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#e5ddd0] text-xs font-semibold text-slate-600">
                    {createdProposals.map((proposal) => {
                      const canMessage = proposal.communicationStatus !== "sent";
                      const sending = sendingWhatsappId === proposal.id;

                      return (
                        <tr className="align-top hover:bg-[#fcfbfa]/60 transition-colors" key={proposal.id}>
                          <td className="px-4 py-4">
                            <input
                              aria-label={`Select WhatsApp for ${proposal.partyLedgerName}`}
                              checked={selectedCreatedIds.has(proposal.id)}
                              className="h-4 w-4 rounded border-[#d6cabb] text-[#2d2d2d] focus:ring-[#2d2d2d] disabled:opacity-40"
                              disabled={proposal.communicationStatus === "sent" || bulkSendingWhatsapp}
                              onChange={(event) => toggleCreatedSelection(proposal.id, event.target.checked)}
                              type="checkbox"
                            />
                          </td>
                          <td className="px-4 py-4">
                            <div className="max-w-[260px] truncate text-sm font-semibold text-[#1a1a1a]" title={proposal.partyLedgerName}>
                              {proposal.partyLedgerName}
                            </div>
                            <ContactMeta proposal={proposal} />
                          </td>
                          <td className="px-4 py-4">
                            <div className="truncate text-sm font-semibold text-[#1a1a1a]" title={proposal.tallyVoucherNumber ?? ""}>
                              {shortText(proposal.tallyVoucherNumber, "Debit note created")}
                            </div>
                            <div className="mt-1 text-[11px] text-slate-500">
                              {formatDate(proposal.createdInTallyAt ?? proposal.tallyVoucherDate)}
                            </div>
                          </td>
                          <td className="px-4 py-4">
                            <button className="block max-w-full truncate text-left text-sm font-semibold text-[#1a1a1a] hover:underline" title="Show invoice details" onClick={() => setPanelId(proposal.id)} type="button">{shortText(proposal.linkedInvoiceNumber, "No invoice")}</button>
                            <div className="mt-1 text-[11px] text-slate-500">{formatDate(proposal.linkedInvoiceDate)}</div>
                            <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px]">
                              <span className="rounded-full bg-[#f7f4ee] px-2 py-0.5 text-slate-600">
                                Invoice {formatMoney(proposal.originalInvoiceAmount)}
                              </span>
                              {typeof proposal.amountReceived === "number" ? (
                                <span className="rounded-full bg-[#eefcf5] px-2 py-0.5 text-emerald-800">
                                  Received {formatMoney(proposal.amountReceived)}
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td className="px-4 py-4 text-right">
                            <div className="tabular-nums text-sm font-semibold text-[#1a1a1a]">{formatMoney(proposal.recoverableAmount)}</div>
                            {(() => {
                              const recovery = recoveryState(proposal);
                              return (
                                <div className={`mt-1 text-[11px] font-semibold ${recovery.tone === "ok" ? "text-emerald-700" : recovery.tone === "warn" ? "text-amber-700" : "text-slate-400"}`}>
                                  {recovery.label}
                                </div>
                              );
                            })()}
                          </td>
                          <td className="px-4 py-4">
                            <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${statusClass(proposal.status)}`}>
                              Created in Tally
                            </span>
                          </td>
                          <td className="px-4 py-4 text-right">
                            <div className="flex items-center justify-end gap-2.5">
                              <span
                                className={`hidden rounded-full border px-2.5 py-0.5 text-[11px] font-semibold lg:inline-flex ${messageStatusClass(proposal.communicationStatus)}`}
                              >
                                {proposal.communicationStatus === "sent" ? "Sent" : proposal.communicationStatus === "failed" ? "Failed" : "Not sent"}
                              </span>
                              <button
                                className="inline-flex h-8.5 items-center justify-center gap-1.5 rounded-xl border border-[#e5ddd0] bg-white px-3 text-xs font-bold text-[#5a5046] hover:bg-[#faf8f4] hover:text-[#1a1a1a] shadow-sm disabled:cursor-not-allowed disabled:opacity-50 transition-all"
                                disabled={!canMessage || sending}
                                onClick={() => openWhatsappDialog([proposal])}
                                type="button"
                              >
                                {sending ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <MessageCircle className="h-3.5 w-3.5" />
                                )}
                                {messageLabel(proposal)}
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </Section>
      ) : null}

      {activeView === "rules" ? (
        <Section
          action={
            <button
              className="inline-flex h-8.5 items-center gap-1.5 rounded-xl border border-[#e5ddd0] bg-white px-3 text-xs font-bold text-[#5a5046] hover:bg-[#faf8f4] hover:text-[#1a1a1a] shadow-sm disabled:cursor-not-allowed disabled:opacity-50 transition-all"
              disabled={!selectedConnectionId || savingRule}
              onClick={() => void createDefaultRule()}
              type="button"
            >
              {savingRule ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Settings2 className="h-3.5 w-3.5" />}
              Add default rule
            </button>
          }
          description="Keep the active recovery rule simple and visible."
          title="Rules"
        >
          <div className="grid gap-4 sm:grid-cols-2 md:grid-cols-3">
            {rules.length === 0 ? (
              <div className="col-span-full">
                <EmptyState>No rule configured.</EmptyState>
              </div>
            ) : (
              rules.map((rule) => (
                <div className="rounded-2xl border border-[#e5ddd0] bg-white p-5 shadow-sm" key={rule.id}>
                  <div className="text-sm font-extrabold text-[#1a1a1a]">{rule.ruleName}</div>
                  <div className="mt-2 text-xs font-semibold text-slate-400">
                    {rule.discountValue}% within {rule.eligibilityDays} days - {rule.missedCdTreatment.replace(/_/g, " ")}
                  </div>
                </div>
              ))
            )}
          </div>
        </Section>
      ) : null}

      </>}

      {whatsappDialogProposals.length > 0 ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 px-4">
          <div className="w-full max-w-2xl rounded-2xl border border-[#e5ddd0] bg-white p-5 shadow-2xl">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 className="text-base font-semibold text-[#1a1a1a]">Send WhatsApp</h3>
                <p className="mt-1 text-xs font-medium text-slate-500">
                  {whatsappDialogProposals.length} debit note{whatsappDialogProposals.length === 1 ? "" : "s"} selected.
                  {whatsappDialogMissingCount > 0
                    ? ` Add ${whatsappDialogMissingCount} missing number${whatsappDialogMissingCount === 1 ? "" : "s"} before sending.`
                    : " Ready to send."}
                </p>
              </div>
              <button
                className="rounded-lg px-2 py-1 text-sm text-slate-500 hover:bg-[#faf8f4]"
                disabled={whatsappDialogSending}
                onClick={() => setWhatsappDialogProposals([])}
                type="button"
              >
                Close
              </button>
            </div>
            <div className="mt-5 max-h-[360px] overflow-auto rounded-2xl border border-[#e5ddd0]">
              <table className="w-full min-w-[620px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-[#e5ddd0] bg-[#fcfbfa] text-xs font-semibold text-slate-500">
                    <th className="px-3 py-3">Customer</th>
                    <th className="w-44 px-3 py-3">Debit note</th>
                    <th className="w-28 px-3 py-3 text-right">Amount</th>
                    <th className="w-52 px-3 py-3">WhatsApp number</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#e5ddd0] text-xs font-semibold text-slate-600">
                  {whatsappDialogProposals.map((proposal) => {
                    const inputValue = whatsappPhoneInputs[proposal.id] ?? "";
                    const inputInvalid = Boolean(inputValue) && !getTenDigitPhone(inputValue);

                    return (
                      <tr className="align-top" key={proposal.id}>
                        <td className="px-3 py-3">
                          <div className="max-w-[220px] truncate text-sm font-semibold text-[#1a1a1a]" title={proposal.partyLedgerName}>
                            {proposal.partyLedgerName}
                          </div>
                        </td>
                        <td className="px-3 py-3">
                          <div className="max-w-[170px] truncate text-xs font-semibold text-slate-600" title={proposal.tallyVoucherNumber ?? ""}>
                            {shortText(proposal.tallyVoucherNumber, "Debit note")}
                          </div>
                        </td>
                        <td className="px-3 py-3 text-right tabular-nums text-sm font-semibold text-[#1a1a1a]">
                          {formatMoney(proposal.recoverableAmount)}
                        </td>
                        <td className="px-3 py-2.5">
                          {proposal.partyPhone ? (
                            <span className="inline-flex rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-800">
                              {proposal.partyPhone}
                            </span>
                          ) : (
                            <div>
                              <input
                                className="h-9 w-full rounded-xl border border-[#e5ddd0] bg-white px-3 text-sm font-semibold text-[#1a1a1a] outline-none transition focus:border-amber-500 focus:ring-2 focus:ring-amber-100"
                                inputMode="tel"
                                maxLength={20}
                                onChange={(event) =>
                                  setWhatsappPhoneInputs((current) => ({
                                    ...current,
                                    [proposal.id]: event.target.value,
                                  }))
                                }
                                placeholder="9765723830"
                                value={inputValue}
                              />
                              {inputInvalid ? (
                                <span className="mt-1 block text-[11px] font-semibold text-red-600">
                                  Enter a valid 10-digit number.
                                </span>
                              ) : null}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {whatsappDialogMissingCount > 0 ? (
              <label className="mt-4 flex items-start gap-3 rounded-xl border border-[#e5ddd0] bg-[#fcfbfa] p-3 text-xs font-semibold text-[#5a5046]">
                <input
                  checked={whatsappSaveToTally}
                  className="mt-0.5 h-4 w-4 rounded border-[#d6cabb] text-[#2d2d2d] focus:ring-[#2d2d2d]"
                  onChange={(event) => setWhatsappSaveToTally(event.target.checked)}
                  type="checkbox"
                />
                <span>Also save entered numbers to the matching customer ledgers in Tally. We will verify each save before confirming it.</span>
              </label>
            ) : null}

            <div className="mt-5 flex justify-end gap-3">
              <button
                className="inline-flex h-9 items-center justify-center rounded-xl border border-[#e5ddd0] bg-white px-4 text-xs font-bold text-[#5a5046] hover:bg-[#faf8f4]"
                disabled={whatsappDialogSending}
                onClick={() => setWhatsappDialogProposals([])}
                type="button"
              >
                Cancel
              </button>
              <button
                className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-[#2d2d2d] px-4 text-xs font-bold text-white hover:bg-[#1a1a1a] disabled:cursor-not-allowed disabled:opacity-50"
                disabled={whatsappDialogSending}
                onClick={() => void sendWhatsappFromDialog()}
                type="button"
              >
                {whatsappDialogSending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <MessageCircle className="h-3.5 w-3.5" />}
                Send WhatsApp
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {reviewTarget && (reviewProposal || reviewTarget.kind === "bulk") ? (
        <ReviewDrawer
          busy={reviewTarget.kind === "bulk" ? bulkCreating : approvingId === reviewProposal?.id}
          checked={reviewChecked}
          checkLabel={reviewTarget.kind === "bulk" ? `I’ve verified these ${bulkBatch.length} debit notes` : "I’ve verified this debit note"}
          confirmDisabled={!tallyCompanyVerified}
          confirmLabel={reviewTarget.kind === "bulk" ? `Create ${bulkBatch.length} debit notes in Tally` : "Create debit note in Tally"}
          onCheck={setReviewChecked}
          onClose={() => { setReviewTarget(null); setBulkStatus({}); }}
          onConfirm={() => {
            const target = reviewTarget;
            if (target.kind === "bulk") { void approveSelectedProposals(); return; }
            setReviewTarget(null);
            if (reviewProposal) void approveProposal(reviewProposal);
          }}
          subtitle={reviewTarget.kind === "bulk"
            ? `${bulkBatch.length} invoices selected`
            : `${shortText(reviewProposal?.linkedInvoiceNumber, "No invoice")} · ${formatDate(reviewProposal?.linkedInvoiceDate)}`}
          title={reviewTarget.kind === "bulk" ? "Create selected debit notes" : reviewProposal?.partyLedgerName ?? ""}
        >
          {reviewTarget.kind === "bulk" ? (
            <>
              <div className="rounded-[14px] border border-[#ece9e2] bg-[#faf9f6] p-5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-[30px] font-bold leading-none tracking-[-0.03em] tabular-nums text-[#1c1917]">
                    +{formatExactMoney(sumRecoverable(bulkBatch))}
                  </span>
                  <span className="rounded-full bg-[#efede7] px-2.5 py-1 text-[11.5px] font-medium text-[#57534e]">
                    {bulkBatch.length} debit notes
                  </span>
                </div>
                <p className="mt-2.5 text-[12.5px] text-[#57534e]">{bulkBusyTitle(bulkStatus, bulkBatch.length)}</p>
              </div>
              <div className="mt-4 max-h-[52vh] divide-y divide-[#efede7] overflow-y-auto">
                {bulkBatch.map((proposal) => {
                  const state = bulkStatus[proposal.id];
                  return (
                    <div className="flex items-start justify-between gap-3 py-3 text-xs" key={proposal.id}>
                      <div className="flex min-w-0 items-start gap-2.5">
                        <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                          {state === "done" ? <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                            : state === "creating" ? <Loader2 className="h-4 w-4 animate-spin text-slate-500" />
                            : state === "failed" ? <TriangleAlert className="h-4 w-4 text-red-600" />
                            : <span className="h-2 w-2 rounded-full bg-[#d6cabb]" />}
                        </span>
                        <div className="min-w-0">
                          <div className="truncate font-medium text-[#1c1917]">{proposal.partyLedgerName}</div>
                          <div className="truncate text-[11.5px] text-[#78716c]">
                            {shortText(proposal.linkedInvoiceNumber, "No invoice")} · {issueLabel(proposal)}
                            {state === "failed" ? " · Not created" : ""}
                          </div>
                        </div>
                      </div>
                      <span className="shrink-0 font-semibold tabular-nums text-[#1c1917]">{formatExactMoney(proposal.recoverableAmount)}</span>
                    </div>
                  );
                })}
              </div>
            </>
          ) : reviewProposal ? (
            <div className="flex flex-col gap-4">
              <div className="rounded-[14px] border border-[#ece9e2] bg-[#faf9f6] p-5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-[32px] font-bold leading-none tracking-[-0.035em] tabular-nums text-[#1c1917]">
                    +{formatExactMoney(reviewProposal.recoverableAmount)}
                  </span>
                  <span className="rounded-full bg-[#efede7] px-2.5 py-1 text-[11.5px] font-medium text-[#57534e]">
                    {cdRateBadge(reviewProposal)}
                  </span>
                </div>
                <p className="mt-3 text-[13px] leading-5 text-[#44403c]">{cdWhySentence(reviewProposal)}</p>
                {reviewProposal.pendingAmount != null ? (
                  <div className="mt-4 flex items-center justify-between gap-3 border-t border-[#e7e4dc] pt-3.5 text-[12.5px]">
                    <span className="text-[#78716c]">Invoice balance</span>
                    <span className="inline-flex items-center gap-1.5 tabular-nums text-[#57534e]">
                      {formatExactMoney(reviewProposal.pendingAmount)}
                      <span className="text-[#a8a29e]">→</span>
                      <strong className="font-semibold text-[#1c1917]">
                        {formatExactMoney(reviewProposal.pendingAmount + Number(reviewProposal.recoverableAmount))}
                      </strong>
                    </span>
                  </div>
                ) : null}
              </div>

              <div className="flex items-center justify-between px-0.5 text-[12.5px]">
                <span className="text-[#78716c]">Debit note date in Tally</span>
                <span className="font-medium tabular-nums text-[#292524]">{formatDate(reviewProposal.debitNoteDate)}</span>
              </div>

              <details className="group border-t border-[#efede7] pt-3">
                <summary className="flex cursor-pointer list-none items-center justify-between text-[12.5px] font-medium text-[#57534e] hover:text-[#1c1917] [&::-webkit-details-marker]:hidden">
                  <span>Calculation &amp; Tally narration</span>
                  <span className="text-xs text-[#a8a29e] transition-transform group-open:rotate-180">▾</span>
                </summary>
                <div className="mt-3 flex flex-col gap-3 text-xs">
                  <div className="flex flex-col gap-1.5 text-[#57534e]">
                    <div className="flex justify-between gap-4">
                      <span>Invoice value</span>
                      <b className="font-medium tabular-nums text-[#1c1917]">{formatExactMoney(reviewProposal.originalInvoiceAmount)}</b>
                    </div>
                    <div className="flex justify-between gap-4">
                      <span>Received so far</span>
                      <b className="font-medium tabular-nums text-[#1c1917]">{formatExactMoney(reviewProposal.amountReceived)}</b>
                    </div>
                    {typeof reviewProposal.expectedDiscount === "number" &&
                      Math.abs(reviewProposal.expectedDiscount - Number(reviewProposal.recoverableAmount)) > 0.01 ? (
                      <div className="flex justify-between gap-4">
                        <span>Total category discount</span>
                        <b className="font-medium tabular-nums text-[#1c1917]">{formatExactMoney(reviewProposal.expectedDiscount)}</b>
                      </div>
                    ) : null}
                  </div>
                  {reviewProposal.narration ? (
                    <p className="rounded-[10px] bg-[#faf9f6] px-3 py-2.5 text-[11.5px] leading-5 text-[#57534e]">
                      {reviewProposal.narration}
                    </p>
                  ) : null}
                </div>
              </details>
            </div>
          ) : null}
        </ReviewDrawer>
      ) : null}

      {panelProposal ? (
        <InvoicePanel
          invoice={panelProposal.linkedInvoiceNumber ?? "Invoice"}
          customer={panelProposal.partyLedgerName}
          status={panelStatus(panelProposal)}
          hero={{
            label: cdRateBadge(panelProposal),
            amount: panelProposal.recoverableAmount,
            note: cdWhySentence(panelProposal),
          }}
          invoiceAmount={panelProposal.originalInvoiceAmount}
          received={panelProposal.amountReceived}
          outstanding={panelProposal.pendingAmount ?? (typeof panelProposal.originalInvoiceAmount === "number" && typeof panelProposal.amountReceived === "number" ? Math.max(panelProposal.originalInvoiceAmount - panelProposal.amountReceived, 0) : null)}
          dates={panelDates(panelProposal)}
          facts={[
            ...(panelProposal.tallyVoucherNumber ? [{ label: "Debit note in Tally", value: panelProposal.tallyVoucherNumber }] : []),
            ...(panelProposal.status === "created_in_tally" ? [{ label: "WhatsApp", value: panelProposal.partyPhone || "No number on file" }] : []),
          ]}
          narration={panelProposal.narration}
          onClose={() => setPanelId("")}
        >
          {canCreateInTally(panelProposal) && tallyCompanyVerified ? (
            <button
              className="h-10 flex-1 rounded-[10px] bg-[#1c1917] px-4 text-[13px] font-semibold text-white hover:bg-[#292524]"
              onClick={() => {
                const id = panelProposal.id;
                setPanelId("");
                setReviewChecked(false);
                setReviewTarget({ kind: "one", id });
              }}
              type="button"
            >
              Review &amp; create debit note
            </button>
          ) : null}
        </InvoicePanel>
      ) : null}
    </div>
  );
}

function cdRateBadge(proposal: DebitNoteProposal) {
  const kind = discountType(proposal);
  return kind === "advance" ? "1.5% Advance RTGS" : kind === "same_day" ? "1% Same-day RTGS" : "Cash discount";
}

function cdWhySentence(proposal: DebitNoteProposal) {
  const kindWord = discountType(proposal) === "advance" ? "advance" : discountType(proposal) === "same_day" ? "same-day" : "discount";
  const deadline = proposal.discountDeadline ? formatDate(proposal.discountDeadline) : "the agreed";
  const pending = proposal.pendingAmount ?? 0;
  if (proposal.receiptDate) {
    if (pending <= 0.005) {
      return `Paid in full on ${formatDate(proposal.receiptDate)} — missed the ${deadline} ${kindWord} deadline.`;
    }
    const receivedText = typeof proposal.amountReceived === "number" && proposal.amountReceived > 0
      ? `Paid ${formatExactMoney(proposal.amountReceived)} on ${formatDate(proposal.receiptDate)}`
      : `Partial payment on ${formatDate(proposal.receiptDate)}`;
    return `${receivedText} — missed the ${deadline} ${kindWord} deadline.`;
  }
  return `Unpaid past the ${deadline} ${kindWord} deadline.`;
}

// The last look before something is written to Tally: the working, then a tick box.
function bulkBusyTitle(status: Record<string, "waiting" | "creating" | "done" | "failed">, total: number) {
  const values = Object.values(status);
  if (values.length === 0) return "Verify the customers below before posting to Tally.";
  const done = values.filter((value) => value === "done").length;
  if (values.includes("failed")) return `${done} of ${total} created. Stopped at the first failure.`;
  return done === total ? "All created in Tally." : `Creating in Tally: ${done} of ${total} done`;
}

function ReviewDrawer({
  title, subtitle, checkLabel, children, checked, onCheck, onClose, onConfirm, confirmLabel, confirmDisabled, busy,
}: {
  title: string; subtitle: string; checkLabel: string; children: ReactNode; checked: boolean;
  onCheck: (value: boolean) => void; onClose: () => void; onConfirm: () => void;
  confirmLabel: string; confirmDisabled: boolean; busy: boolean;
}) {
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/25 backdrop-blur-[1px]" onClick={busy ? undefined : onClose} role="presentation">
      <aside
        aria-label="Review debit note"
        className="flex h-full w-full max-w-[430px] flex-col bg-white shadow-[-18px_0_48px_rgba(24,20,16,0.12)]"
        onClick={(event) => event.stopPropagation()}
      >
        <header className="flex items-start justify-between gap-3 px-6 pb-4 pt-5">
          <div className="min-w-0">
            <h3 className="break-words text-[16.5px] font-semibold leading-snug tracking-[-0.015em] text-[#1c1917]">{title}</h3>
            <p className="mt-0.5 text-[12.5px] text-[#78716c]">{subtitle}</p>
          </div>
          <button
            aria-label="Close"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[#f5f4f0] text-lg leading-none text-[#57534e] hover:bg-[#eae8e1] disabled:opacity-30"
            disabled={busy}
            onClick={onClose}
            type="button"
          >
            ×
          </button>
        </header>
        <div className="flex-1 overflow-y-auto px-6 pb-6 pt-1">
          {children}
        </div>
        <footer className="border-t border-[#efede7] bg-white px-6 py-4">
          <label className="flex cursor-pointer items-center gap-2.5 text-[12.5px] text-[#44403c]">
            <input checked={checked} className="h-4 w-4 rounded border-[#d6d3cd] accent-[#1c1917]" disabled={busy} onChange={(event) => onCheck(event.target.checked)} type="checkbox" />
            {checkLabel}
          </label>
          {confirmDisabled ? <p className="mt-2 text-[11.5px] font-medium text-amber-700">Open the selected company in Tally first.</p> : null}
          <div className="mt-3.5 flex items-center gap-3">
            <button className="px-1 py-2 text-[13px] font-medium text-[#78716c] hover:text-[#1c1917] disabled:opacity-40" disabled={busy} onClick={onClose} type="button">Cancel</button>
            <button
              className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-[10px] bg-[#1c1917] px-4 text-[13px] font-semibold text-white hover:bg-[#292524] disabled:cursor-not-allowed disabled:opacity-35"
              disabled={!checked || confirmDisabled || busy}
              onClick={onConfirm}
              type="button"
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              {confirmLabel}
            </button>
          </div>
        </footer>
      </aside>
    </div>
  );
}

function panelStatus(proposal: DebitNoteProposal): { label: string; tone: "bad" | "warn" | "ok" | "quiet" } {
  if (proposal.lastError) return { label: "Tally action failed", tone: "bad" };
  if (isCreatedDebitNote(proposal)) return { label: "Debit note created", tone: "ok" };
  if (proposal.issueType === "invoice_unpaid") return { label: "Unpaid after the discount date", tone: "bad" };
  if (proposal.issueType === "partial_unpaid") return { label: "Part paid", tone: "warn" };
  return { label: "Late short payment", tone: "warn" };
}

// Dates in the order they happened. A payment after the discount deadline is flagged.
function panelDates(proposal: DebitNoteProposal): PanelDate[] {
  const received = proposal.receiptDate;
  const deadline = proposal.discountDeadline;
  const paidLate = Boolean(received && deadline && received.slice(0, 10) > deadline.slice(0, 10));
  const list: PanelDate[] = [
    { label: "Invoice date", date: proposal.linkedInvoiceDate },
    { label: "Discount allowed until", date: deadline, tone: proposal.issueType === "partial_unpaid" ? "warn" : received ? (paidLate ? "bad" : "ok") : "warn", note: proposal.issueType === "partial_unpaid" ? "Part paid" : received ? (paidLate ? "Paid late" : "Paid in time") : "Full payment missing" },
  ];
  if (received) list.push({ label: "Payment received", date: received, tone: paidLate ? "bad" : "ok" });
  if (proposal.tallyVoucherDate) list.push({ label: "Debit note dated", date: proposal.tallyVoucherDate });
  return list.filter((d) => d.date).sort((x, y) => String(x.date).localeCompare(String(y.date)));
}

