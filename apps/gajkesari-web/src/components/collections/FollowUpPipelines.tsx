"use client";

import { Fragment, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch } from "@/lib/api-client";
import { loadLiveCashDiscountDashboard, peekLiveDashboard, type ScanInfo, type CustomerBalance } from "@/lib/cash-discount-live-dashboard";
import { resolveTallyConnectionId } from "@/lib/resolve-tally-connection";
import {
  createPipelines, listPipelines, runPipelineAction,
  type FollowupAttempt, type FollowupPipeline, type PipelineAction, type ReminderMessage, type ReminderStage,
} from "@/lib/followups-client";
import { FollowUpDrawer } from "./FollowUpDrawer";
import type { FollowupPaymentTermSettings } from "./FollowupPaymentTermSettings";
import { clearCompaniesCache, readCompaniesCache, writeCompaniesCache } from "@/lib/company-cache";
import { readPreferredTallyConnectionId } from "@/lib/tally-company-selection";
import "./followups.css";

type Company = { id: string; connectionId: string; companyName: string; financialYear: string };

// One unpaid invoice as the live analysis reports it (the Cash Discount page's data).
type DueInvoice = {
  id: string;
  followUpStatus: "needs_follow_up" | "escalate" | "needs_review";
  paymentCategory: "advance_rtgs" | "same_day_rtgs" | null;
  ageDays: number | null;
  ageLabel: string;
  partyLedgerName: string;
  partyPhone: string | null;
  linkedInvoiceNumber: string | null;
  linkedInvoiceDate: string | null;
  originalInvoiceAmount: number;
  outstandingAmount: number;
  narration: string | null;
  dueDate?: string | null;
  dueDateSource?: string | null;
  dueDateReason?: string | null;
  amountReceived?: number | null;
  lastReceiptDate?: string | null;
  receipts?: Array<{ date: string | null; amount: number; voucherNumber: string | null; voucherType: string | null }>;
  partyEmail?: string | null;
};
const FOLLOWUPS_ANALYSE = "/api/collections/follow-ups/analyse";
type FollowUpPayload = {
  balances: Record<string, CustomerBalance>;
  tabs?: { paymentFollowUps?: DueInvoice[] };
  followupTermSettings?: FollowupPaymentTermSettings | null;
};

type Tab = "due" | "dues" | "pipelines" | "history";
type Sort = "priority" | "most_overdue" | "highest" | "oldest" | "customer";
type Kind = "all" | "regular" | "same_day" | "advance" | "unclear";

const MAX_SELECTED = 50;

// Same schedule as Kalika's standard payment reminders.
const STANDARD_STAGES = [
  { name: "First reminder", delay: 0, every: 1, unit: "days" as const, limit: 1 },
  { name: "Regular follow-up", delay: 2, every: 2, unit: "days" as const, limit: 3 },
  { name: "Final reminders", delay: 1, every: 1, unit: "days" as const, limit: 3 },
];
const LIVE = ["active", "paused", "review"];

const STATUS_LABEL: Record<FollowupPipeline["status"], string> = {
  active: "Active", paused: "Paused", review: "Needs review", settled: "Settled",
  finished: "Limit reached", stopped: "Stopped", sending: "Sending", uncertain: "Delivery uncertain",
};
const STATUS_HELP: Record<FollowupPipeline["status"], string> = {
  active: "Reminders are running. The next one goes out when it is due.",
  paused: "You paused this. Nothing is sent until you resume it.",
  review: "Tally shows something changed (the amount, or an invoice is no longer open). Check it before sending.",
  settled: "Tally shows this is paid. No more reminders will be sent.",
  finished: "All planned reminders were sent. Nothing more will go out.",
  stopped: "You stopped this. No more reminders will be sent.",
  sending: "A reminder is being sent right now.",
  uncertain: "WhatsApp did not confirm the last send. Check Sent messages before sending again.",
};
const KIND_LABEL: Record<Exclude<Kind, "all">, string> = {
  regular: "Regular credit", same_day: "Same-day RTGS", advance: "Advance RTGS", unclear: "Unclear terms",
};
const ATTEMPT_LABEL: Record<FollowupAttempt["status"], { label: string; cls: string }> = {
  submitting: { label: "Queued", cls: "pill-stone" },
  accepted: { label: "Submitted", cls: "pill-amber" },
  rejected: { label: "Rejected", cls: "pill-red" },
  uncertain: { label: "Uncertain", cls: "pill-sky" },
};

// An accepted message shows what MSG91 reported afterwards, once it has.
const DELIVERY_LABEL: Record<NonNullable<FollowupAttempt["delivery_status"]>, { label: string; cls: string }> = {
  sent: { label: "Sent", cls: "pill-amber" },
  delivered: { label: "Delivered", cls: "pill-green" },
  read: { label: "Read", cls: "pill-green" },
  failed: { label: "Failed", cls: "pill-red" },
};
const attemptLabel = (attempt: FollowupAttempt) =>
  attempt.status === "accepted" && attempt.delivery_status ? DELIVERY_LABEL[attempt.delivery_status] : ATTEMPT_LABEL[attempt.status];

const INR_FMT_2 = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 });
const NUM_FMT_FIXED_2 = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const DATE_FMT = new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", year: "numeric" });
const SHORT_DATE_FMT = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short" });
const DATETIME_FMT = new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" });

const money = (value: number | null | undefined) =>
  value == null ? "Not checked" : INR_FMT_2.format(value);
const fmtDate = (value: string | null | undefined) =>
  value ? DATE_FMT.format(new Date(`${value.slice(0, 10)}T00:00:00`)) : "—";
const fmtDateTime = (value: string | null | undefined) =>
  value ? DATETIME_FMT.format(new Date(value)) : "—";
// Large balances read better as lakh or crore.
const shortMoney = (value: number) =>
  value >= 1e7 ? `₹${(value / 1e7).toFixed(2)} crore` : value >= 1e5 ? `₹${(value / 1e5).toFixed(2)} lakh` : money(value);
// Plain CSV download of the invoices the user selected, for sharing or a spreadsheet.
function downloadCsv(filename: string, header: string[], lines: Array<Array<string | number>>) {
  const cell = (value: string | number) => `"${String(value).replace(/"/g, '""')}"`;
  const body = [header, ...lines].map((line) => line.map(cell).join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob(["\ufeff" + body], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

const maskPhone = (value: string | null | undefined) => (value ? `+91 ${value.slice(-10, -5)} ${value.slice(-5)}` : "—");

function tenDigits(value: string | null | undefined) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length === 12 && digits.startsWith("91") ? digits.slice(2) : digits.length === 10 ? digits : "";
}

function kindOf(row: DueInvoice): Exclude<Kind, "all"> {
  if (row.followUpStatus === "needs_review") return "unclear";
  if (row.paymentCategory === "advance_rtgs") return "advance";
  if (row.paymentCategory === "same_day_rtgs") return "same_day";
  return "regular";
}

const isDue = (row: FollowupPipeline) =>
  (row.status === "active" && !!row.next_due_at && Date.parse(row.next_due_at) <= Date.now()) || row.status === "review";
const isOpen = (row: FollowupPipeline) => !["settled", "finished", "stopped"].includes(row.status);

function ageCell(row: DueInvoice) {
  if (kindOf(row) === "unclear") return <span className="muted" title="The invoice narration does not say how this customer pays (advance, same-day or regular credit), so it cannot be judged late. Check it before sending a reminder.">Terms unclear</span>;
  const days = row.ageDays ?? 0;
  if (days > 0) return <span className={days > 30 ? "age-bad" : "age-warn"}>{row.ageLabel || `Overdue ${days} days`}</span>;
  return <span>{row.ageLabel || "Due today"}</span>;
}

type ListedInvoice = { invoice: string; invoice_date: string | null; outstanding: number };

// Same one-line list the server sends: oldest first, up to 20 within a character budget, then "and N more".
function invoiceListLine(invoices: ListedInvoice[]) {
  const sorted = [...invoices].sort((a, b) => String(a.invoice_date ?? "9999").localeCompare(String(b.invoice_date ?? "9999")));
  const entries = sorted.slice(0, 20).map((item) => {
    const date = item.invoice_date ? SHORT_DATE_FMT.format(new Date(`${item.invoice_date}T00:00:00`)) : "";
    return `${item.invoice} ₹${NUM_FMT_FIXED_2.format(item.outstanding)}${date ? ` (${date})` : ""}`;
  });
  const parts: string[] = [];
  let used = 0;
  for (const entry of entries) {
    if (used + entry.length + 2 > 640) break;
    parts.push(entry);
    used += entry.length + 2;
  }
  const rest = sorted.length - parts.length;
  return `${parts.join("; ")}${rest > 0 ? `; and ${rest} more` : ""}`;
}

const SUMMARY_KEY = "payment_reminder_summary";
// Two or more invoices go out as the summary message; one uses the stage's own message.
const templateKeyFor = (row: { invoices?: ListedInvoice[] | null }, stageTemplate: string | undefined) =>
  row.invoices && row.invoices.length > 1 ? SUMMARY_KEY : stageTemplate;

function messageText(template: string | undefined, row: { customer: string; invoice: string; invoice_date: string | null; outstanding: number | null; invoices?: ListedInvoice[] | null }, company: string) {
  const values: Record<string, string> = {
    customer: row.customer, company, invoice: row.invoice, invoice_date: fmtDate(row.invoice_date),
    outstanding: NUM_FMT_FIXED_2.format(row.outstanding ?? 0),
    invoice_count: String(row.invoices?.length ?? 1),
    invoice_list: row.invoices?.length ? invoiceListLine(row.invoices) : row.invoice,
  };
  return (template ?? "").replace(/\{\{(customer|company|invoice|invoice_date|outstanding|invoice_count|invoice_list)\}\}/g, (_, key: string) => values[key]);
}

type CustomerGroup = { name: string; phone: string; invoices: DueInvoice[]; total: number; maxAge: number; oldest: string };

function WhatsappBubble({ name, phone, text }: { name: string; phone: string; text: string }) {
  const initials = name.split(" ").map((word) => word[0]).join("").slice(0, 2).toUpperCase();
  return (
    <div className="wa">
      <div className="wa-bar">
        <span className="wa-av">{initials}</span>
        <div className="wa-who">
          <b>{name}</b>
          <small>{phone ? maskPhone(phone) : "Enter WhatsApp number"}</small>
        </div>
      </div>
      <div className="wa-body">
        <div className="wa-day">Today</div>
        <div className="wa-msg">{text.split("\n").map((line, index) => <span key={index}>{line}<br /></span>)}</div>
      </div>
    </div>
  );
}

export function FollowUpPipelines() {
  const [companies, setCompanies] = useState<Company[]>([]);
  const [companyId, setCompanyId] = useState("");
  const [rows, setRows] = useState<FollowupPipeline[]>([]);
  const [attempts, setAttempts] = useState<FollowupAttempt[]>([]);
  const [messages, setMessages] = useState<ReminderMessage[]>([]);
  const [notice, setNotice] = useState<{ tone: "ok" | "warn" | "err"; text: string } | null>(null);

  const [balances, setBalances] = useState<Record<string, CustomerBalance>>({});
  const [balanceName, setBalanceName] = useState("");
  const [balanceFilter, setBalanceFilter] = useState("");
  const [balanceSearch, setBalanceSearch] = useState("");
  const scanId = useRef(0);
  const [due, setDue] = useState<DueInvoice[]>([]);
  const [scanning, setScanning] = useState(false);
  const [scanLine, setScanLine] = useState("");
  const [scanInfo, setScanInfo] = useState<ScanInfo | null>(null);
  const [scanError, setScanError] = useState("");
  const [scannedAt, setScannedAt] = useState<Date | null>(null);

  const [tab, setTab] = useState<Tab>("dues");
  const [kind, setKind] = useState<Kind>("all");
  const [sort, setSort] = useState<Sort>("priority");
  const [pageSize, setPageSize] = useState(25);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmStop, setConfirmStop] = useState(false);
  const [menuId, setMenuId] = useState("");

  // Start-reminders card (replaces the list, like the demo).
  const [enrolling, setEnrolling] = useState<{ ids: string[]; once: boolean; customers?: boolean } | null>(null);
  const [view, setView] = useState<"invoice" | "customer">("customer");
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const [expandedAll, setExpandedAll] = useState<Set<string>>(new Set());
  const [billId, setBillId] = useState("");
  const [phones, setPhones] = useState<Record<string, string>>({});
  const [template, setTemplate] = useState("");
  const [savedPlans, setSavedPlans] = useState<Array<{ id: string; name: string; stages: ReminderStage[] }>>([]);
  const [termSettings, setTermSettings] = useState<FollowupPaymentTermSettings | null>(null);
  const [planId, setPlanId] = useState("");
  const [enrollBusy, setEnrollBusy] = useState(false);
  const [enrollError, setEnrollError] = useState("");

  // Review & send drawer.
  const [heldReasons, setHeldReasons] = useState<string[]>([]);
  const [review, setReview] = useState<{ ids: string[]; focus: string; off: Set<string> } | null>(null);
  const [sending, setSending] = useState(false);
  const [busy, setBusy] = useState("");
  const [detailId, setDetailId] = useState("");
  const [detailAttemptId, setDetailAttemptId] = useState("");
  const closeDetail = () => { setDetailId(""); setDetailAttemptId(""); };

  const company = companies.find((c) => c.id === companyId) ?? companies[0] ?? null;
  const companyNameRef = useRef<string | undefined>(undefined);
  companyNameRef.current = company?.companyName;

  const refresh = useCallback(async (overrideCompany?: string) => {
    const targetCompany = overrideCompany ?? companyNameRef.current;
    const data = await listPipelines(targetCompany);
    setRows(data.pipelines);
    setAttempts(data.attempts ?? []);
    setMessages(data.messages);
    return data.pipelines;
  }, []);

  useEffect(() => {
    if (!template && messages.length > 0) {
      setTemplate(messages[0].key);
    }
  }, [template, messages]);

  useEffect(() => {
    // Start from the last known company so the scan can begin straight away,
    // then confirm the list. Reminders and plans load alongside, not after.
    const rawCached = readCompaniesCache<Company>();
    const preferredConn = readPreferredTallyConnectionId();
    const cached = rawCached && (!preferredConn || rawCached.companies[0]?.connectionId === preferredConn) ? rawCached : null;
    if (rawCached && !cached) clearCompaniesCache();
    if (cached) { setCompanies(cached.companies); setCompanyId(cached.selectedCompanyId); }
    const plansLoaded = apiFetch("/api/settings/payment-reminders", { cache: "no-store" })
      .then(async (response) => { if (response.ok) setSavedPlans((await response.json()).plans ?? []); })
      .catch(() => undefined);
    const remindersLoaded = refresh().catch((error) => {
      setNotice({ tone: "err", text: error instanceof Error ? error.message : "Could not load reminders." });
    });
    (async () => {
      try {
        // A remembered connector skips the lookup; if it no longer answers, look it up again.
        const fetchCompanies = async (id: string) => {
          const reply = await apiFetch(`/api/tally/companies?connectionId=${encodeURIComponent(id)}`, { cache: "no-store" });
          return { response: reply, payload: await reply.json() };
        };
        const remembered = cached?.companies[0]?.connectionId;
        let { response, payload } = remembered ? await fetchCompanies(remembered) : await fetchCompanies(await resolveTallyConnectionId());
        if (remembered && (!response.ok || !(payload.companies ?? []).length)) ({ response, payload } = await fetchCompanies(await resolveTallyConnectionId()));
        if (response.ok) {
          const list: Company[] = payload.companies ?? [];
          const chosen: string = payload.selectedCompanyId || list[0]?.id || "";
          setCompanies(list);
          setCompanyId((current) => (current && list.some((c) => c.id === current) ? current : chosen));
          writeCompaniesCache(list, chosen);
        }
      } catch (error) {
        setNotice({ tone: "err", text: error instanceof Error ? error.message : "Could not load companies." });
      }
      await Promise.all([plansLoaded, remindersLoaded]);
    })();
  }, [refresh]);

  // Only poll while a send or WhatsApp delivery status is actively in flight,
  // avoiding unnecessary 20s background traffic when pipelines are idle.
  const hasPollableActivity = useMemo(
    () =>
      rows.some((r) => r.status === "sending") ||
      attempts.some(
        (a) =>
          a.status === "submitting" ||
          (a.status === "accepted" && (!a.delivery_status || a.delivery_status === "sent"))
      ),
    [rows, attempts]
  );
  const pollInFlightRef = useRef(false);
  useEffect(() => {
    if (!hasPollableActivity) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible" || pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      refresh().catch(() => undefined).finally(() => { pollInFlightRef.current = false; });
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [refresh, hasPollableActivity]);

  const scanAbortRef = useRef<AbortController | null>(null);
  const scan = useCallback(async () => {
    if (!company) return;
    scanAbortRef.current?.abort();
    const controller = new AbortController();
    scanAbortRef.current = controller;
    const current = ++scanId.current;
    setScanning(true);
    setScanError("");
    setScanLine("Starting...");
    const previous = peekLiveDashboard<FollowUpPayload>({ analysePath: FOLLOWUPS_ANALYSE, connectionId: company.connectionId, companyName: company.companyName, financialYear: company.financialYear });
    setBalances(previous?.payload.balances ?? {});
    if (!previous) { setDue([]); setScannedAt(null); }
    if (previous) {
      // Show the last result straight away; Tally is re-read behind it.
      setDue(previous.payload.tabs?.paymentFollowUps ?? []);
      setScannedAt(new Date(previous.at));
    }
    try {
      const payload = await loadLiveCashDiscountDashboard<FollowUpPayload>({
        connectionId: company.connectionId,
        companyName: company.companyName,
        financialYear: company.financialYear,
        analysePath: FOLLOWUPS_ANALYSE,
        signal: controller.signal,
        onProgress: setScanLine,
        onScanInfo: setScanInfo,
      });
      if (current !== scanId.current || controller.signal.aborted) return;
      setBalances(payload.balances);
      setDue(payload.tabs?.paymentFollowUps ?? []);
      setTermSettings(payload.followupTermSettings ?? null);
      setScannedAt(new Date());
      setSelected(new Set());
      setPage(1);
    } catch (error) {
      if (current !== scanId.current || controller.signal.aborted) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      setScanError(error instanceof Error ? error.message : "Could not read Tally.");
    } finally {
      if (current === scanId.current) { setScanning(false); setScanLine(""); }
    }
  }, [company?.connectionId, company?.companyName, company?.financialYear]); // eslint-disable-line react-hooks/exhaustive-deps

  // Opening the page scans once; the connector keeps a saved copy of Tally's vouchers.
  useEffect(() => {
    setBalanceName("");
    setSelected(new Set());
    setEnrolling(null);
    setReview(null);
    setBillId("");
    setDetailId("");
    setDetailAttemptId("");
    setMenuId("");
    setOpened(new Set());
    setExpandedAll(new Set());
    setConfirmStop(false);
    setHeldReasons([]);
    setScanInfo(null);
    if (company?.companyName) {
      void refresh(company.companyName).catch(() => undefined);
    }
    void scan();
    return () => { scanId.current++; scanAbortRef.current?.abort(); };
  }, [scan, refresh, company?.companyName]);

  // Pre-indexed lookup maps turn O(N*M) table render scans into O(1) lookups.
  const openPipelineByCustomerInvoice = useMemo(() => {
    const map = new Map<string, FollowupPipeline>();
    for (const p of rows) {
      if (!isOpen(p)) continue;
      if (p.kind === "customer") {
        for (const inv of p.invoices ?? []) {
          const k = `${p.customer}\0${inv.invoice}`;
          if (!map.has(k)) map.set(k, p);
        }
      } else {
        const k = `${p.customer}\0${p.invoice}`;
        if (!map.has(k)) map.set(k, p);
      }
    }
    return map;
  }, [rows]);

  const openCustomerPipelineByName = useMemo(() => {
    const map = new Map<string, FollowupPipeline>();
    for (const p of rows) {
      if (p.kind === "customer" && isOpen(p) && !map.has(p.customer)) map.set(p.customer, p);
    }
    return map;
  }, [rows]);

  const lastAttemptByPipelineId = useMemo(() => {
    const map = new Map<string, FollowupAttempt>();
    for (const a of attempts) {
      if (!map.has(a.pipeline_id)) map.set(a.pipeline_id, a);
    }
    return map;
  }, [attempts]);

  const dueAgeByCustomerInvoice = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of due) {
      if (!r.linkedInvoiceNumber) continue;
      const k = `${r.partyLedgerName}\0${r.linkedInvoiceNumber}`;
      const age = r.ageDays ?? 0;
      const prev = map.get(k);
      if (prev === undefined || age > prev) map.set(k, age);
    }
    return map;
  }, [due]);

  const pipelineFor = useCallback(
    (row: DueInvoice) => openPipelineByCustomerInvoice.get(`${row.partyLedgerName}\0${row.linkedInvoiceNumber ?? ""}`),
    [openPipelineByCustomerInvoice]
  );
  // Newest first, so the first match is the latest reminder for that journey.
  const lastAttempt = useCallback((pipelineId: string) => lastAttemptByPipelineId.get(pipelineId), [lastAttemptByPipelineId]);
  const overdueDays = useCallback((pipe: FollowupPipeline) => {
    const invoices = pipe.kind === "customer" ? (pipe.invoices ?? []).map((i) => i.invoice) : [pipe.invoice];
    let maxAge: number | null = null;
    for (const inv of invoices) {
      const age = dueAgeByCustomerInvoice.get(`${pipe.customer}\0${inv}`);
      if (age !== undefined && (maxAge === null || age > maxAge)) maxAge = age;
    }
    return maxAge;
  }, [dueAgeByCustomerInvoice]);
  const customerPipeline = useCallback(
    (name: string) => openCustomerPipelineByName.get(name),
    [openCustomerPipelineByName]
  );

  const deferredBalanceSearch = useDeferredValue(balanceSearch);
  const balanceSearchIndex = useMemo(() => {
    const index = new Map<string, string>();
    for (const [name, balance] of Object.entries(balances)) {
      const refs = balance.entries
        .map((item) => [item.reference, item.number].filter(Boolean).join(" "))
        .filter(Boolean)
        .join(" ");
      index.set(name, `${name} ${refs}`.toLowerCase());
    }
    return index;
  }, [balances]);

  const matchingCustomers = useMemo(() => {
    const query = deferredBalanceSearch.trim().toLowerCase();
    const matched = new Set<string>();
    for (const [name, balance] of Object.entries(balances)) {
      if (balanceFilter === "Review" && !balance.hold) continue;
      if (balanceFilter === "Credits" && !balance.credits) continue;
      if (
        balanceFilter &&
        !["Review", "Credits"].includes(balanceFilter) &&
        !balance.entries.some((item) => item.kind === balanceFilter)
      ) {
        continue;
      }
      if (query && !(balanceSearchIndex.get(name) ?? "").includes(query)) continue;
      matched.add(name);
    }
    return matched;
  }, [balances, balanceFilter, deferredBalanceSearch, balanceSearchIndex]);

  const visibleDues = useMemo(() => {
    const filtered = due.filter(row => matchingCustomers.has(row.partyLedgerName) && (kind === "all" || kindOf(row) === kind));
    const sorted = [...filtered];
    if (sort === "priority") sorted.sort((a, b) => Math.floor((b.ageDays ?? -1) / 30) - Math.floor((a.ageDays ?? -1) / 30) || b.outstandingAmount - a.outstandingAmount);
    else if (sort === "most_overdue") sorted.sort((a, b) => (b.ageDays ?? -1) - (a.ageDays ?? -1));
    else if (sort === "highest") sorted.sort((a, b) => b.outstandingAmount - a.outstandingAmount);
    else if (sort === "oldest") sorted.sort((a, b) => String(a.linkedInvoiceDate ?? "9999").localeCompare(String(b.linkedInvoiceDate ?? "9999")));
    else sorted.sort((a, b) => a.partyLedgerName.localeCompare(b.partyLedgerName));
    return sorted;
  }, [due, kind, sort, matchingCustomers]);

  // Invoices with unclear payment terms stay out of customer messages; they need a person's eye first.
  const groups = useMemo(() => {
    const byName = new Map<string, CustomerGroup>();
    for (const row of visibleDues) {
      if (!row.linkedInvoiceNumber || kindOf(row) === "unclear") continue;
      const group = byName.get(row.partyLedgerName) ?? { name: row.partyLedgerName, phone: "", invoices: [], total: 0, maxAge: -1, oldest: "9999" };
      group.invoices.push(row);
      group.total += row.outstandingAmount;
      group.maxAge = Math.max(group.maxAge, row.ageDays ?? -1);
      const invDate = row.linkedInvoiceDate ?? "9999";
      if (invDate < group.oldest) group.oldest = invDate;
      group.phone ||= tenDigits(row.partyPhone);
      byName.set(row.partyLedgerName, group);
    }
    // Keep credit-only customers visible without inventing a collectible invoice.
    if (kind === "all") {
      for (const name of matchingCustomers) {
        if (byName.has(name)) continue;
        const balance = balances[name];
        if (!deferredBalanceSearch.trim() && balance?.verified && !balance.entries.some(e => e.kind !== "Invoice")) continue;
        byName.set(name, { name, phone: "", invoices: [], total: 0, maxAge: -1, oldest: "9999" });
      }
    }
    const list = [...byName.values()];
    if (sort === "highest") list.sort((a, b) => b.total - a.total);
    else if (sort === "oldest") list.sort((a, b) => a.oldest.localeCompare(b.oldest));
    else if (sort === "customer") list.sort((a, b) => a.name.localeCompare(b.name));
    else list.sort((a, b) => Math.floor(b.maxAge / 30) - Math.floor(a.maxAge / 30) || b.total - a.total);
    return list;
  }, [visibleDues, sort, kind, matchingCustomers, balances, deferredBalanceSearch]);
  const byCustomer = tab === "dues" && view === "customer";

  const dueReminders = useMemo(() => rows.filter(isDue), [rows]);
  const tabRows: Array<DueInvoice | FollowupPipeline | CustomerGroup> =
    tab === "dues" ? (byCustomer ? groups : visibleDues) : tab === "due" ? dueReminders : tab === "pipelines" ? rows : [];
  const total = tab === "history" ? attempts.length : tabRows.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, pageCount);
  const slice = <T,>(list: T[]) => list.slice((safePage - 1) * pageSize, safePage * pageSize);
  const pageDues = tab === "dues" && !byCustomer ? slice(visibleDues) : [];
  const pageGroups = byCustomer ? slice(groups) : [];
  const pagePipes = tab === "due" ? slice(dueReminders) : tab === "pipelines" ? slice(rows) : [];
  const pageIds = byCustomer
    ? pageGroups
        .filter((group) => group.invoices.length && !balances[group.name]?.hold && !customerPipeline(group.name))
        .map((group) => `c:${group.name}`)
    : tab === "dues"
      ? pageDues
          .filter((row) => row.linkedInvoiceNumber && !balances[row.partyLedgerName]?.hold && !pipelineFor(row))
          .map((row) => row.id)
      : pagePipes.map((row) => row.id);

  const kpis = useMemo(() => {
    const confirmed = due.filter((row) => kindOf(row) !== "unclear");
    const unclear = due.filter((row) => kindOf(row) === "unclear");
    return {
      early: confirmed.filter((row) => (row.ageDays ?? 0) >= 1 && (row.ageDays ?? 0) <= 30).length,
      late: confirmed.filter((row) => (row.ageDays ?? 0) > 30).length,
      amount: confirmed.reduce((sum, row) => sum + row.outstandingAmount, 0),
      unclear: unclear.length,
      unclearAmount: unclear.reduce((sum, row) => sum + row.outstandingAmount, 0),
    };
  }, [due]);

  const changeTab = (next: Tab) => { setTab(next); setPage(1); setSelected(new Set()); setEnrolling(null); setConfirmStop(false); };
  const toggle = (id: string, on: boolean) => setSelected((current) => {
    const next = new Set(current);
    if (!on) next.delete(id);
    else if (next.size < MAX_SELECTED) next.add(id);
    return next;
  });
  const togglePage = (on: boolean) => setSelected((current) => {
    const next = new Set(current);
    for (const id of pageIds) {
      if (!on) next.delete(id);
      else if (next.size < MAX_SELECTED) next.add(id);
    }
    return next;
  });

  const say = (tone: "ok" | "warn" | "err", text: string) => setNotice({ tone, text });

  const defaultPlanForInvoices = (invoices: DueInvoice[]) => {
    if (!termSettings || !invoices.length) return "";
    const categories = new Set(
      invoices.map((row) => row.paymentCategory ?? "regular_credit")
    );
    if (categories.size !== 1) return "";
    const [only] = [...categories];
    const configured = termSettings[only]?.defaultPlanId ?? "";
    return configured && savedPlans.some((p) => p.id === configured) ? configured : "";
  };

  const openEnroll = (ids: string[], once: boolean) => {
    const chosen = due.filter((row) => ids.includes(row.id) && !pipelineFor(row) && !balances[row.partyLedgerName]?.hold);
    if (!chosen.length) return say("warn", "No ready invoices selected — held or active invoices are skipped.");
    setPhones(Object.fromEntries(chosen.map((row) => [row.id, tenDigits(row.partyPhone)])));
    setTemplate((current) => current || messages[0]?.key || "");
    const suggestedPlan = defaultPlanForInvoices(chosen);
    if (suggestedPlan) setPlanId(suggestedPlan);
    setEnrolling({ ids: chosen.map((row) => row.id), once });
    setEnrollError("");
  };

  // One message per customer: ids are customer names, phones are keyed by name.
  const openEnrollCustomers = (names: string[], once: boolean) => {
    const chosen = groups.filter((group) => names.includes(group.name) && !customerPipeline(group.name) && !balances[group.name]?.hold);
    if (!chosen.length) return say("warn", "No ready customers selected — held or active customers are skipped.");
    setPhones(Object.fromEntries(chosen.map((group) => [group.name, group.phone])));
    setTemplate((current) => current || messages[0]?.key || "");
    const suggestedPlan = defaultPlanForInvoices(chosen.flatMap((group) => group.invoices));
    if (suggestedPlan) setPlanId(suggestedPlan);
    setEnrolling({ ids: chosen.map((group) => group.name), once, customers: true });
    setEnrollError("");
  };

  const chosenPlan = savedPlans.find((plan) => plan.id === planId);

  const submitEnroll = async () => {
    if (!company || !enrolling) return;
    const chosen = enrolling.customers
      ? groups.filter((group) => enrolling.ids.includes(group.name)).flatMap((group) => group.invoices.map((row) => ({ ...row, partyPhone: phones[group.name] ?? "" })))
      : due.filter((row) => enrolling.ids.includes(row.id));
    if (!template) return setEnrollError("No WhatsApp reminder message is configured yet. Ask your administrator to register an approved template.");
    const phoneOf = (row: DueInvoice) => (enrolling.customers ? phones[row.partyLedgerName] : phones[row.id]) ?? "";
    const missing = [...new Set(chosen.filter((row) => !/^[6-9]\d{9}$/.test(phoneOf(row))).map((row) => row.partyLedgerName))];
    if (missing.length) return setEnrollError(`Enter a valid 10-digit mobile number for ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? "…" : ""}.`);
    setEnrollBusy(true);
    setEnrollError("");
    try {
      const result = await createPipelines({
        connectionId: company.connectionId,
        companyName: company.companyName,
        financialYear: company.financialYear,
        mode: enrolling.customers ? "customer" : "invoice",
        plan: {
          name: enrolling.once ? "Send once" : chosenPlan?.name ?? "Standard",
          stages: enrolling.once
            ? [{ name: "One-time message", template, delay: 0, every: 1, unit: "days", limit: 1 }]
            : chosenPlan
              ? chosenPlan.stages
              : STANDARD_STAGES.map((stage) => ({ ...stage, template })),
        },
        invoices: chosen.map((row) => ({
          customer: row.partyLedgerName,
          invoice: row.linkedInvoiceNumber ?? "",
          invoiceDate: row.linkedInvoiceDate ?? "",
          recipient: phoneOf(row),
          narration: row.narration ?? "",
        })),
      });
      const problems = result.skipped.map((entry) => `${entry.invoice}: ${entry.reason}`).join(" · ");
      const fresh = await refresh();
      const readyNow = fresh.filter((row) => result.created.includes(row.id) && row.status === "active" && isDue(row));
      if (result.created.length) {
        setEnrolling(null);
        setSelected(new Set());
        if (readyNow.length) {
          setHeldReasons([]);
          setReview({ ids: readyNow.map((row) => row.id), focus: readyNow[0].id, off: new Set() });
          if (problems) say("warn", `Skipped: ${problems}`);
        } else {
          changeTab("pipelines");
          say(result.skipped.length ? "warn" : "ok", `${result.created.length} reminder(s) scheduled.${problems ? ` Skipped: ${problems}` : ""}`);
        }
      } else if (problems) {
        say("warn", `Skipped: ${problems}`);
      }
    } catch (error) {
      setEnrollError(error instanceof Error ? error.message : "Could not start the reminders.");
    } finally {
      setEnrollBusy(false);
    }
  };

  const act = async (row: FollowupPipeline, action: PipelineAction) => {
    if (!company) throw new Error("Connect a Tally company first.");
    return runPipelineAction(row, action, company.connectionId);
  };

  const bulkAct = async (action: "pause" | "resume" | "stop" | "check") => {
    const targets = rows.filter((row) => selected.has(row.id) && (
      action === "pause" ? ["active", "review"].includes(row.status)
        : action === "resume" ? row.status === "paused"
          : action === "stop" ? LIVE.includes(row.status)
            : isDue(row) || row.status === "paused"));
    if (!targets.length) return;
    setBusy("bulk");
    let done = 0;
    let failed = "";
    for (const row of targets) {
      try { await act(row, action); done += 1; } catch (error) { failed = error instanceof Error ? error.message : "Action failed."; }
    }
    setBusy("");
    setSelected(new Set());
    setConfirmStop(false);
    say(failed ? "warn" : "ok", `${action === "check" ? "Checked" : action === "pause" ? "Paused" : action === "resume" ? "Resumed" : "Stopped"} ${done} reminder(s) in Tally.${failed ? ` ${failed}` : ""}`);
    await refresh().catch(() => undefined);
  };

  // Review & send: the server re-reads the outstanding amount from Tally first.
  const openReview = async (ids: string[]) => {
    const targets = rows.filter((row) => ids.includes(row.id) && (row.status === "active" || row.status === "review"));
    if (!targets.length) return;
    setBusy("review");
    say("ok", `Checking ${targets.length} invoice(s) in Tally before review…`);
    const held: string[] = [];
    const checked = new Set<string>();
    for (const row of targets) {
      try {
        const result = await act(row, "check");
        if (result.status === "active") checked.add(row.id);
        else held.push(row.customer + " · " + (result.note || "Check the balance in Tally."));
      } catch (error) {
        held.push(row.customer + " · " + (error instanceof Error ? error.message : "Check failed."));
      }
    }
    const fresh = await refresh().catch(() => []);
    setBusy("");
    const ready = fresh.filter(row => checked.has(row.id) && row.status === "active");
    const summary = held.join(" / ");
    if (!ready.length) return say("warn", summary || "Refresh and recheck reminders before sending.");
    say(summary ? "warn" : "ok", summary || "Checked in Tally.");
    setHeldReasons(held);
    setSelected(new Set());
    setReview({ ids: ready.map((row) => row.id), focus: ready[0].id, off: new Set() });
  };

  const sendReviewed = async () => {
    if (!review) return;
    const ids = review.ids.filter((id) => !review.off.has(id));
    const rowById = new Map(rows.map((p) => [p.id, p]));
    setSending(true);
    let sent = 0;
    const failed: string[] = [];
    for (const id of ids) {
      const row = rowById.get(id);
      if (!row) continue;
      try {
        const result = await act(row, "send");
        if (result.sent) sent += 1; else failed.push(row.customer + " · " + (result.note || "Nothing was sent."));
      } catch (error) { failed.push(row.customer + " · " + (error instanceof Error ? error.message : "Send failed.")); }
    }
    await refresh().catch(() => undefined);
    setSending(false);
    if (sent > 0) {
      setReview(null);
      say(failed.length ? "warn" : "ok", `${sent} message(s) submitted to WhatsApp.${failed.length ? " " + failed.join(" / ") : ""}`);
      changeTab("history");
    } else {
      say("err", `No messages were sent.${failed.length ? " " + failed.join(" / ") : ""}`);
    }
  };

  const rowAction = async (row: FollowupPipeline, action: PipelineAction) => {
    setMenuId("");
    setBusy(row.id);
    try {
      const result = await act(row, action);
      say("ok", result.note || `Reminder ${action === "check" ? "checked against Tally" : "updated"}.`);
    } catch (error) {
      say("err", error instanceof Error ? error.message : "Action failed.");
    } finally {
      setBusy("");
      await refresh().catch(() => undefined);
    }
  };

  const dueById = useMemo(() => new Map(due.map((row) => [row.id, row])), [due]);
  const groupByName = useMemo(() => new Map(groups.map((group) => [group.name, group])), [groups]);
  const rowById = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);

  const selectedCount = selected.size;
  const selPipes = useMemo(() => (selectedCount ? rows.filter((row) => selected.has(row.id)) : []), [rows, selected, selectedCount]);
  const selDues = useMemo(() => (selectedCount ? due.filter((row) => selected.has(row.id)) : []), [due, selected, selectedCount]);
  const startable = useMemo(() => selDues.filter((row) => !pipelineFor(row) && !balances[row.partyLedgerName]?.hold), [selDues, pipelineFor, balances]);
  const noPhone = useMemo(() => startable.filter((row) => !tenDigits(row.partyPhone)).length, [startable]);
  const tallyOk = !scanError;
  const messageFor = (key: string | undefined) => messages.find((m) => m.key === key)?.text;
  const detail = detailId ? rowById.get(detailId) : undefined;
  const reviewCount = review ? review.ids.length - review.off.size : 0;
  const focusRow = review ? rowById.get(review.focus) : undefined;
  const billRow = billId ? dueById.get(billId) : undefined;
  const lastDrawerCustomerRef = useRef("");
  if (billRow?.partyLedgerName) lastDrawerCustomerRef.current = billRow.partyLedgerName;
  else if (balanceName) lastDrawerCustomerRef.current = balanceName;
  else if (!billId) lastDrawerCustomerRef.current = "";
  const drawerName = billRow?.partyLedgerName || balanceName || (billId ? lastDrawerCustomerRef.current : "");
  const enrollIdSet = useMemo(() => new Set(enrolling?.ids ?? []), [enrolling]);
  const enrollRows = useMemo(
    () => (enrolling && !enrolling.customers ? due.filter((row) => enrollIdSet.has(row.id)) : []),
    [enrolling, due, enrollIdSet]
  );
  const enrollGroups = useMemo(
    () => (enrolling?.customers ? groups.filter((group) => enrollIdSet.has(group.name)) : []),
    [enrolling, groups, enrollIdSet]
  );
  const selGroups = useMemo(() => (selectedCount ? groups.filter((group) => selected.has(`c:${group.name}`)) : []), [groups, selected, selectedCount]);
  const startableGroups = useMemo(
    () => selGroups.filter((group) => group.invoices.length && !customerPipeline(group.name) && !balances[group.name]?.hold),
    [selGroups, customerPipeline, balances]
  );

  const heldSelection = byCustomer
    ? selGroups.filter(group => balances[group.name]?.hold).map(group => group.name)
    : selDues.filter(row => balances[row.partyLedgerName]?.hold).map(row => row.partyLedgerName);
  const bulkBar = selectedCount > 0 && !enrolling && (
    <div className="bulkbar">
      <span className="bb-count">{selectedCount} selected</span><span className="bb-sep" />
      {tab === "dues" && heldSelection.length > 0 && (
        <button className="bb warn" onClick={() => setBalanceName(heldSelection[0])}>
          {heldSelection.length} held · Review balance
        </button>
      )}
      {byCustomer ? (
        <>
          <button className="bb pri" disabled={!startableGroups.length} onClick={() => openEnrollCustomers(startableGroups.map((group) => group.name), false)}>Start reminders<small>{startableGroups.length}</small></button>
          <button className="bb" disabled={!startableGroups.length} onClick={() => openEnrollCustomers(startableGroups.map((group) => group.name), true)}>Send once<small>{startableGroups.length}</small></button>
          <button className="bb" disabled={!selGroups.length} onClick={() => downloadCsv("payment-follow-ups-customers.csv", ["Customer", "Unpaid invoices", "Outstanding", "Oldest invoice", "Days overdue", "WhatsApp"], selGroups.map((group) => [group.name, group.invoices.length, group.total.toFixed(2), group.oldest === "9999" ? "" : group.oldest, Math.max(group.maxAge, 0), group.phone]))}>Export CSV<small>{selGroups.length}</small></button>
          {startableGroups.some((group) => !group.phone) && <button className="bb warn" onClick={() => openEnrollCustomers(startableGroups.map((group) => group.name), false)}>⚠ {startableGroups.filter((group) => !group.phone).length} no contact</button>}
        </>
      ) : tab === "dues" ? (
        <>
          <button className="bb pri" disabled={!startable.length} onClick={() => openEnroll(startable.map((row) => row.id), false)}>Start reminders<small>{startable.length}</small></button>
          <button className="bb" disabled={!startable.length} onClick={() => openEnroll(startable.map((row) => row.id), true)}>Send once<small>{startable.length}</small></button>
          <button className="bb" disabled={!selDues.length} onClick={() => downloadCsv("payment-follow-ups-invoices.csv", ["Customer", "Invoice", "Invoice date", "Outstanding", "Days overdue", "WhatsApp"], selDues.map((row) => [row.partyLedgerName, row.linkedInvoiceNumber ?? "", row.linkedInvoiceDate ?? "", row.outstandingAmount.toFixed(2), row.ageDays ?? "", tenDigits(row.partyPhone)]))}>Export CSV<small>{selDues.length}</small></button>
          {noPhone > 0 && <button className="bb warn" onClick={() => openEnroll(startable.map((row) => row.id), false)}>⚠ {noPhone} no contact</button>}
        </>
      ) : (
        <>
          <button className="bb pri" disabled={Boolean(busy) || !selPipes.some(isDue)} onClick={() => void openReview(selPipes.filter(isDue).map((row) => row.id))}>Review &amp; send<small>{selPipes.filter(isDue).length}</small></button>
          <span className="bb-sep" />
          <button className="bb" disabled={Boolean(busy) || !selPipes.some((row) => isDue(row) || row.status === "paused")} onClick={() => void bulkAct("check")}>Check<small>{selPipes.filter((row) => isDue(row) || row.status === "paused").length}</small></button>
          <button className="bb" disabled={Boolean(busy) || !selPipes.some((row) => ["active", "review"].includes(row.status))} onClick={() => void bulkAct("pause")}>Pause<small>{selPipes.filter((row) => ["active", "review"].includes(row.status)).length}</small></button>
          <button className="bb" disabled={Boolean(busy) || !selPipes.some((row) => row.status === "paused")} onClick={() => void bulkAct("resume")}>Resume<small>{selPipes.filter((row) => row.status === "paused").length}</small></button>
          {confirmStop ? (
            <>
              <span className="bb-sep" /><span style={{ fontSize: 12.5 }}>Stop {selPipes.filter((row) => LIVE.includes(row.status)).length} reminder(s)?</span>
              <button className="bb dng" disabled={Boolean(busy)} onClick={() => void bulkAct("stop")}>Confirm</button>
              <button className="bb" disabled={Boolean(busy)} onClick={() => setConfirmStop(false)}>Cancel</button>
            </>
          ) : (
            <button className="bb dng" disabled={Boolean(busy) || !selPipes.some((row) => LIVE.includes(row.status))} onClick={() => setConfirmStop(true)}>Stop reminders<small>{selPipes.filter((row) => LIVE.includes(row.status)).length}</small></button>
          )}
        </>
      )}
      <button className="bb-x" aria-label="Clear selection" onClick={() => { setSelected(new Set()); setConfirmStop(false); }}>×</button>
    </div>
  );

  return (
    <div className="fu">
      <div className="page">
        <header className="ph">
          <div className="ph-top">
            <div className="ph-title">
              <h1>Payment Follow-ups</h1>
            </div>
            <div className="ph-actions">
              {companies.length > 1 && (
                <select className="cs" aria-label="Company" value={company?.id ?? ""} onChange={(e) => setCompanyId(e.target.value)}>
                  {companies.map((c) => <option key={c.id} value={c.id}>{c.companyName} · {c.financialYear}</option>)}
                </select>
              )}
              <span className={`hchip${tallyOk ? "" : " bad"}`}>{tallyOk ? "Tally connected" : "Tally not ready"}</span>
              <button className="btn hd" disabled={scanning || !company} onClick={() => void scan()}>
                {scanning ? <><span className="spin" />Refreshing…</> : "Refresh"}
              </button>
            </div>
          </div>
        </header>

        <div className="metaline">
          <span>
            {scanning
              ? (scanLine || "Updating from Tally…")
              : scannedAt
                ? `Updated ${scannedAt.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}`
                : ""}
          </span>
        </div>

        {notice && <div className={`alert ${notice.tone}`} onClick={() => setNotice(null)}>{notice.text}</div>}
        {scanError && <div className="alert err">{scanError}</div>}

        <div className="kpis">
          <div className="kpi"><div className="l">Overdue 1–30 days</div><div className="v">{kpis.early}</div><div className="n">Invoices</div></div>
          <div className="kpi"><div className="l">Invoice total before credits</div><div className="v" title={money(kpis.amount)}>{shortMoney(kpis.amount)}</div><div className="n">Confirmed invoices</div></div>
          <div className="kpi"><div className="l">Overdue 31+ days</div><div className="v">{kpis.late}</div><div className="n">Invoices</div></div>
          <div className="kpi"><div className="l">Unclear payment terms</div><div className="v">{kpis.unclear}</div><div className="n">{money(kpis.unclearAmount)} · unclear terms</div></div>
        </div>

        <div className="tabbar">
          <div className="tabs">
            <button className={`tab${tab === "due" ? " active" : ""}`} onClick={() => changeTab("due")}>Reminders due{dueReminders.length > 0 && <span className="tbadge">{dueReminders.length}</span>}</button>
            <button className={`tab${tab === "dues" ? " active" : ""}`} onClick={() => changeTab("dues")}>Unpaid invoices</button>
            <button className={`tab${tab === "pipelines" ? " active" : ""}`} onClick={() => changeTab("pipelines")}>Reminder tracking</button>
            <button className={`tab${tab === "history" ? " active" : ""}`} onClick={() => changeTab("history")}>Sent messages</button>
          </div>
          <div className="tb-right">
            {enrolling ? (
              <button className="btn" onClick={() => setEnrolling(null)}>← Back to unpaid invoices</button>
            ) : null}
          </div>
          {bulkBar}
        </div>

        {enrolling ? (
          <div className="enroll">
            <div className="eh">
              <small>{enrolling.once ? "Send once" : enrolling.customers ? "Customer reminders" : "Invoice reminders"}</small>
              {enrolling.customers ? (
                <>
                  <h3>{enrollGroups.length === 1 ? enrollGroups[0].name : `${enrollGroups.length} customers`}</h3>
                  <p>{enrollGroups.reduce((sum, group) => sum + group.invoices.length, 0)} invoices · Outstanding {money(enrollGroups.reduce((sum, group) => sum + group.total, 0))}</p>
                </>
              ) : (
                <>
                  <h3>{enrollRows.length === 1 ? enrollRows[0].partyLedgerName : `${enrollRows.length} invoices`}</h3>
                  <p>{enrollRows.length === 1 ? `${enrollRows[0].linkedInvoiceNumber} · ${fmtDate(enrollRows[0].linkedInvoiceDate)} · Outstanding ${money(enrollRows[0].outstandingAmount)}` : `Outstanding ${money(enrollRows.reduce((sum, row) => sum + row.outstandingAmount, 0))}`}</p>
                </>
              )}
            </div>
            <div className="eb eb-split">
              <div className="eb-form">
                <div className={enrollGroups.length > 3 || enrollRows.length > 3 ? "eb-inputs scroll" : "eb-inputs"}>
                  {enrollGroups.map((group) => (
                    <label className="f" key={group.name}>
                      <span>{enrollGroups.length > 1 ? `${group.name} · ${group.invoices.length} invoice${group.invoices.length === 1 ? "" : "s"}` : "Customer’s WhatsApp number"}{group.phone ? " (on file)" : ""}</span>
                      <input type="tel" inputMode="numeric" maxLength={20} placeholder="10-digit mobile number" value={phones[group.name] ?? ""}
                        onChange={(e) => setPhones((current) => ({ ...current, [group.name]: e.target.value.replace(/\D/g, "").slice(-10) }))} />
                    </label>
                  ))}
                  {enrollRows.map((row) => (
                    <label className="f" key={row.id}>
                      <span>{enrollRows.length > 1 ? `${row.partyLedgerName} · ${row.linkedInvoiceNumber}` : "Customer’s WhatsApp number"}{tenDigits(row.partyPhone) ? " (on file)" : ""}</span>
                      <input type="tel" inputMode="numeric" maxLength={20} placeholder="10-digit mobile number" value={phones[row.id] ?? ""}
                        onChange={(e) => setPhones((current) => ({ ...current, [row.id]: e.target.value.replace(/\D/g, "").slice(-10) }))} />
                    </label>
                  ))}
                </div>
                {!enrolling.customers && (
                  <label className="f">
                    <span>WhatsApp message</span>
                    <select value={template} onChange={(e) => setTemplate(e.target.value)}>
                      {messages.length === 0 && <option value="">No WhatsApp reminder message is configured yet</option>}
                      {messages.map((m) => <option key={m.key} value={m.key}>{m.name}</option>)}
                    </select>
                  </label>
                )}
                {!enrolling.once && savedPlans.length > 0 && (
                  <label className="f">
                    <span>Reminder plan</span>
                    <select value={planId} onChange={(e) => setPlanId(e.target.value)}>
                      <option value="">Standard schedule</option>
                      {savedPlans.map((plan) => <option key={plan.id} value={plan.id}>{plan.name}</option>)}
                    </select>
                  </label>
                )}
                {!enrolling.once && (
                  <div className="eb-plan">
                    <span className="eb-plan-title">Schedule</span>
                    <ol>
                      {(chosenPlan?.stages ?? STANDARD_STAGES).map((stage) => (
                        <li key={stage.name}>
                          <b>{stage.name}</b>{" "}
                          {stage.delay === 0 ? "starts right away" : `starts ${stage.delay} ${stage.unit} later`}
                          {stage.limit === 1 ? ", one message" : `, every ${stage.every} ${stage.unit}, up to ${stage.limit} messages`}
                        </li>
                      ))}
                    </ol>
                  </div>
                )}
                {enrollError && <div className="alert err" style={{ margin: 0 }}>{enrollError}</div>}
                <div className="eb-actions">
                  <button className="btn lg primary" style={{ width: "100%" }} disabled={enrollBusy} onClick={() => void submitEnroll()}>
                    {enrollBusy ? <><span className="spin" />Verifying…</> : enrolling.once ? "Queue one message" : "Start reminders"}
                  </button>
                  <p className="enote">The outstanding balance is checked in Tally before this is created. Nothing is sent until you review it and press Send.</p>
                </div>
              </div>

              <div className="eb-preview">
                <div className="eb-preview-head">
                  <span>WhatsApp preview</span>
                  {(enrollGroups.length > 1 || enrollRows.length > 1) && <small>Showing first {enrolling.customers ? "customer" : "invoice"}</small>}
                </div>
                {enrollGroups[0] ? (() => {
                  const first = enrollGroups[0];
                  const listed = first.invoices.map((row) => ({ invoice: row.linkedInvoiceNumber ?? "", invoice_date: row.linkedInvoiceDate, outstanding: row.outstandingAmount }));
                  const text = messageText(listed.length > 1 ? messageFor(SUMMARY_KEY) : messageFor(template), { customer: first.name, invoice: listed[0]?.invoice ?? "", invoice_date: listed[0]?.invoice_date ?? null, outstanding: first.total, invoices: listed }, company?.companyName ?? "");
                  return text ? <WhatsappBubble name={first.name} phone={phones[first.name] ?? ""} text={text} /> : null;
                })() : enrollRows[0] ? (() => {
                  const first = enrollRows[0];
                  const text = messageText(messageFor(template), { customer: first.partyLedgerName, invoice: first.linkedInvoiceNumber ?? "", invoice_date: first.linkedInvoiceDate, outstanding: first.outstandingAmount }, company?.companyName ?? "");
                  return text ? <WhatsappBubble name={first.partyLedgerName} phone={phones[first.id] ?? ""} text={text} /> : null;
                })() : null}
              </div>
            </div>
          </div>
        ) : (
          <>
            {tab !== "dues" && (
              <p className="footnote">
                {tab === "due" && "Reminders that are due now. Tally is checked before each one is sent."}
                {tab === "pipelines" && "Every reminder journey, running or finished. Needs review means Tally shows a change to check before sending; Delivery uncertain means WhatsApp did not confirm the last send."}
                {tab === "history" && "Every WhatsApp reminder, newest first."}
              </p>
            )}
            {tab === "dues" && (
              <div className="balance-tools">
                <input type="search" aria-label="Search customer or voucher" placeholder="Search customer or voucher" value={balanceSearch}
                  onChange={e => { setBalanceSearch(e.target.value); setSelected(new Set()); setPage(1); }} />
                <select aria-label="Group invoices" value={view} onChange={(e) => { setView(e.target.value as "invoice" | "customer"); setSelected(new Set()); setPage(1); }}>
                  <option value="customer">By customer</option>
                  <option value="invoice">By invoice</option>
                </select>
                <select aria-label="Balance type" value={balanceFilter} onChange={e => { setBalanceFilter(e.target.value); setSelected(new Set()); setPage(1); }}>
                  <option value="">All balances</option>
                  <option value="Credits">With available credits</option>
                  {["Advance", "Credit note", "On account", "Other credit", "Other debit", "Review"].map(kind =>
                    <option key={kind} value={kind}>{kind === "Review" ? "Needs review" : kind}</option>)}
                </select>
                <select aria-label="Payment type" value={kind} onChange={(e) => { setKind(e.target.value as Kind); setSelected(new Set()); setPage(1); }}>
                  <option value="all">All payment types</option>
                  {(Object.keys(KIND_LABEL) as Array<keyof typeof KIND_LABEL>).map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
                </select>
                <label className="sortlbl">Sort
                  <select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
                    <option value="priority">Priority</option><option value="most_overdue">Most overdue</option>
                    <option value="highest">Highest outstanding</option><option value="oldest">Oldest invoice</option><option value="customer">Customer name</option>
                  </select>
                </label>
              </div>
            )}
            <div className="flat">
              {scanning && tab === "dues" && !due.length ? <div className="skel" /> : byCustomer ? (
                <div className="cg" role="table" aria-label="Customers with unpaid invoices">
                  <div className="cg-row cg-head" role="row">
                    <input type="checkbox" aria-label="Select all on this page" checked={pageIds.length > 0 && pageIds.every((id) => selected.has(id))} onChange={(e) => togglePage(e.target.checked)} />
                    <span>Customer</span><span className="r">Invoices</span><span className="r">Overdue total</span><span>Oldest overdue</span><span>Reminders</span>
                  </div>
                  {pageGroups.map((group) => {
                    const balance = balances[group.name];
                    const pipe = customerPipeline(group.name);
                    const hasInvoices = group.invoices.length > 0;
                    const held = Boolean(balance?.hold);
                    const canSelect = hasInvoices && !held && !pipe;
                    const open = opened.has(group.name);
                    const showAll = expandedAll.has(group.name);
                    const SUB_LIMIT = 10;
                    const shownInvoices = showAll ? group.invoices : group.invoices.slice(0, SUB_LIMIT);
                    const toggleGroup = () => {
                      if (!hasInvoices) { setBalanceName(group.name); return; }
                      setOpened((current) => {
                        const next = new Set(current);
                        if (open) next.delete(group.name); else next.add(group.name);
                        return next;
                      });
                    };
                    const netDiffers = Boolean(
                      hasInvoices && balance.verified && balance.net !== null && Math.abs(balance.net - group.total) > 0.01,
                    );
                    return (
                      <div key={group.name} className={`cg-group${open ? " open" : ""}`}>
                        <div className="cg-row cg-clickable" role="row"
                          onClick={(e) => { if ((e.target as HTMLElement).closest("input, button, a")) return; toggleGroup(); }}>
                          <input type="checkbox" disabled={!canSelect}
                            title={held ? "Resolve balance hold before starting reminders" : pipe ? "Reminder already running" : undefined}
                            aria-label={`Select ${group.name}`} checked={selected.has(`c:${group.name}`)} onChange={(e) => toggle(`c:${group.name}`, e.target.checked)} />
                          {!hasInvoices ? (
                            <button className="cg-name" onClick={() => setBalanceName(group.name)}>
                              <span><b title={group.name}>{group.name}</b><small>{balance.entries.length ? "Balance only" : "No open items"}</small></span>
                            </button>
                          ) : <button className="cg-name" aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} invoices of ${group.name}`}
                            onClick={toggleGroup}>
                            <svg className="chev" width="10" height="10" viewBox="0 0 12 12" aria-hidden="true"><path d="M4 2l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                            <span><b title={group.name}>{group.name}</b>{group.phone && <small>{group.phone}</small>}</span>
                          </button>}
                          <span className="r num">{group.invoices.length}</span>
                          <span className="r num cg-amt-cell">
                            <span className="cg-amt">{hasInvoices ? money(group.total) : "—"}</span>
                            {!balance.verified ? (
                              <button className="balance-summary warn" onClick={() => setBalanceName(group.name)}>Balance unverified</button>
                            ) : balance.credits > 0 ? (
                              <button className="balance-summary warn" onClick={() => setBalanceName(group.name)}>− {money(balance.credits)} unallocated</button>
                            ) : held ? (
                              <button className="balance-summary warn" onClick={() => setBalanceName(group.name)}>
                                {balance.net !== null && balance.net <= 0 ? "Nothing due" : "Needs Tally check"}
                              </button>
                            ) : netDiffers ? (
                              <button className="balance-summary muted" onClick={() => setBalanceName(group.name)}>Net {signedMoney(balance.net)}</button>
                            ) : null}
                          </span>
                          <span>{!hasInvoices ? "—" : group.maxAge > 0 ? <span className={group.maxAge > 30 ? "age-bad" : "age-warn"}>{group.maxAge} days</span> : "Due today"}{group.oldest !== "9999" && <small className="csub">{fmtDate(group.oldest)}</small>}</span>
                          <span>{!hasInvoices || held
                            ? <button className="btn btn-hold" onClick={() => group.invoices.length === 1 ? setBillId(group.invoices[0].id) : setBalanceName(group.name)}>Review balance</button>
                            : pipe
                            ? <span className="pill pill-stone">{STATUS_LABEL[pipe.status]}</span>
                            : <button className="btn" onClick={() => openEnrollCustomers([group.name], false)}>Remind customer</button>}</span>
                        </div>
                        {open && (
                          <div className={`cg-sub${showAll ? " cg-sub-scroll" : ""}`}>
                            {shownInvoices.map((row) => {
                              const invKind = kindOf(row);
                              const invPipe = pipelineFor(row);
                              return (
                                <button key={row.id} className="cg-inv" onClick={() => setBillId(row.id)}>
                                  <span className="cg-invno">{row.linkedInvoiceNumber}<small>{fmtDate(row.linkedInvoiceDate)}</small></span>
                                  <span className="r num">{money(row.outstandingAmount)}</span>
                                  <span>{ageCell(row)}</span>
                                  <span className="cg-inv-tags">
                                    {invKind !== "regular" && (
                                      <span className={`pill ${invKind === "unclear" ? "pill-amber" : "pill-stone"}`}>{KIND_LABEL[invKind]}</span>
                                    )}
                                    {(row.amountReceived ?? 0) > 0.005 && <span className="pill pill-amber">Part settled</span>}
                                    {invPipe && <span className="pill pill-green">{STATUS_LABEL[invPipe.status]}</span>}
                                  </span>
                                </button>
                              );
                            })}
                            {group.invoices.length > SUB_LIMIT && (
                              <div className="cg-sub-more">
                                <span>Showing {shownInvoices.length} of {group.invoices.length} invoices</span>
                                <button type="button" className="lnk" onClick={() => setExpandedAll((current) => {
                                  const next = new Set(current);
                                  if (showAll) next.delete(group.name); else next.add(group.name);
                                  return next;
                                })}>
                                  {showAll ? "Show fewer" : `Show all ${group.invoices.length} invoices`}
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {!pageGroups.length && <div className="empty cg-empty">{scanError ? "Tally could not be read." : "No customers have unpaid invoices that need a follow-up."}</div>}
                </div>
              ) : tab === "dues" ? (
                <table className="gt">
                  <thead><tr>
                    <th style={{ width: 36 }}><input type="checkbox" aria-label="Select all on this page" checked={pageIds.length > 0 && pageIds.every((id) => selected.has(id))} onChange={(e) => togglePage(e.target.checked)} /></th>
                    <th>Customer</th><th style={{ width: "20%" }}>Invoice</th><th className="r" style={{ width: 155 }}>Outstanding</th>
                    <th style={{ width: 155 }}>Payment terms</th><th style={{ width: "14%" }}>Payment age</th><th style={{ width: 150 }}>Reminders</th>
                  </tr></thead>
                  <tbody>
                    {pageDues.map((row) => {
                      const bal = balances[row.partyLedgerName];
                      const held = Boolean(bal?.hold);
                      const pipe = pipelineFor(row);
                      const phone = tenDigits(row.partyPhone);
                      const canSelect = Boolean(row.linkedInvoiceNumber && !held && !pipe);
                      return (
                        <tr key={row.id} className="clickable-row"
                          onClick={(e) => { if ((e.target as HTMLElement).closest("input, button, a")) return; if (row.linkedInvoiceNumber) setBillId(row.id); else setBalanceName(row.partyLedgerName); }}>
                          <td><input type="checkbox" aria-label={`Select ${row.linkedInvoiceNumber}`} disabled={!canSelect}
                            title={held ? "Resolve balance hold before starting reminders" : pipe ? "Reminder already running" : undefined}
                            checked={selected.has(row.id)} onChange={(e) => toggle(row.id, e.target.checked)} /></td>
                          <td><span className="cname" title={row.partyLedgerName}>{row.partyLedgerName}</span>{phone && <span className="csub">{phone}</span>}</td>
                          <td>{row.linkedInvoiceNumber ? <button className="lnk" style={{ textDecoration: "none" }} onClick={() => setBillId(row.id)}>{row.linkedInvoiceNumber}</button> : "—"}<span className="csub">{fmtDate(row.linkedInvoiceDate)}</span></td>
                          <td className="r num">
                            <span>{money(row.outstandingAmount)}</span>
                            {bal && !bal.verified ? (
                              <span className="balance-summary warn">Balance unverified</span>
                            ) : bal && bal.credits > 0 ? (
                              <span className="balance-summary warn">− {money(bal.credits)} unallocated</span>
                            ) : held ? (
                              <span className="balance-summary warn">{bal?.net !== null && bal?.net !== undefined && bal.net <= 0 ? "Nothing due" : "Needs Tally check"}</span>
                            ) : null}
                          </td>
                          <td title={kindOf(row) === "unclear" ? "The invoice narration does not say the payment terms." : undefined}>{KIND_LABEL[kindOf(row)]}</td>
                          <td>{ageCell(row)}</td>
                          <td>{held
                            ? <button className="btn btn-hold" onClick={() => setBillId(row.id)}>Review balance</button>
                            : pipe
                            ? <span className="pill pill-stone">{STATUS_LABEL[pipe.status]}</span>
                            : <button className="btn" disabled={!row.linkedInvoiceNumber} onClick={() => openEnroll([row.id], false)}>Start reminders</button>}</td>
                        </tr>
                      );
                    })}
                    {!pageDues.length && <tr><td colSpan={7} className="empty">{scanError ? "Tally could not be read." : "No unpaid invoices need a follow-up."}</td></tr>}
                  </tbody>
                </table>
              ) : tab === "history" ? (
                <table className="gt p">
                  <thead><tr><th style={{ width: "26%" }}>Customer / invoice</th><th className="r" style={{ width: 150 }}>Amount</th><th style={{ width: "18%" }}>WhatsApp number</th><th style={{ width: "20%" }}>Sent at</th><th>Status</th><th style={{ width: 70 }} /></tr></thead>
                  <tbody>
                    {slice(attempts).map((attempt) => {
                      const pipe = rows.find((row) => row.id === attempt.pipeline_id);
                      const status = attemptLabel(attempt);
                      return (
                        <tr key={attempt.id}>
                          <td><span className="cname">{pipe?.customer ?? "—"}</span><span className="csub">{pipe?.invoice}</span></td>
                          <td className="r num">{money(attempt.outstanding)}</td>
                          <td>{maskPhone(attempt.recipient)}</td>
                          <td>{fmtDateTime(attempt.created_at)}</td>
                          <td><span className={`pill ${status.cls}`}>{status.label}</span>{(attempt.error || attempt.delivery_reason) && <span className="snote">{attempt.error || attempt.delivery_reason}</span>}</td>
                          <td>{pipe && <button className="btn" onClick={() => { setDetailId(pipe.id); setDetailAttemptId(attempt.id); }}>View</button>}</td>
                        </tr>
                      );
                    })}
                    {!attempts.length && <tr><td colSpan={6} className="empty">No messages submitted yet.</td></tr>}
                  </tbody>
                </table>
              ) : (
                <table className="gt p w">
                  <thead><tr>
                    <th style={{ width: 36 }}><input type="checkbox" aria-label="Select all on this page" checked={pageIds.length > 0 && pageIds.every((id) => selected.has(id))} onChange={(e) => togglePage(e.target.checked)} /></th>
                    <th style={{ width: "20%" }}>Customer / invoice</th><th className="r" style={{ width: 120 }}>Outstanding</th><th style={{ width: 120 }}>Overdue</th><th style={{ width: "14%" }}>Stage</th><th style={{ width: "14%" }}>Last reminder</th>
                    <th style={{ width: "13%" }}>Next reminder</th><th style={{ width: "12%" }}>Status</th><th style={{ width: 200 }} />
                  </tr></thead>
                  <tbody>
                    {pagePipes.map((row) => (
                      <tr key={row.id}>
                        <td><input type="checkbox" aria-label={`Select ${row.invoice}`} checked={selected.has(row.id)} onChange={(e) => toggle(row.id, e.target.checked)} /></td>
                        <td><button className="lnk" style={{ textDecoration: "none", textAlign: "left" }} onClick={() => setDetailId(row.id)}><span className="cname">{row.customer}</span></button><span className="csub">{row.invoice}</span></td>
                        <td className="r num">{money(row.outstanding)}</td>
                        <td>{(() => { const days = overdueDays(row); return days == null ? <span className="muted">—</span> : days > 0 ? <span className={days > 30 ? "age-bad" : "age-warn"}>{days} days</span> : <span>Not overdue</span>; })()}</td>
                        <td>{row.stages[row.stage_index]?.name ?? "—"}<span className="csub">{row.stage_sent} of {row.stages[row.stage_index]?.limit ?? 1} sent</span></td>
                        <td>{(() => { const last = lastAttempt(row.id); if (!last) return <span className="muted">Not sent yet</span>; const label = attemptLabel(last); return <><span className={`pill ${label.cls}`}>{label.label}</span><span className="csub">{fmtDateTime(last.created_at)}</span></>; })()}</td>
                        <td>{row.next_due_at ? fmtDateTime(row.next_due_at) : <span className="muted">None</span>}</td>
                        <td>
                          <span title={STATUS_HELP[row.status]} className={`pill ${row.status === "settled" || row.status === "active" ? "pill-green" : row.status === "review" || row.status === "uncertain" || row.status === "sending" ? "pill-amber" : row.status === "stopped" ? "pill-red" : "pill-stone"}`}>{STATUS_LABEL[row.status]}</span>{row.note && <span className="snote">{row.note}</span>}
                          {row.status === "review" && balances[row.customer] &&
                            <button className="lnk" onClick={() => setBalanceName(row.customer)}>Review balance</button>}
                        </td>
                        <td>
                          <div style={{ display: "flex", gap: 6, alignItems: "center", position: "relative" }}>
                            {(row.status === "active" || row.status === "review") && (
                              <button className="btn" disabled={!!busy || !isDue(row)} title={isDue(row) ? "" : "This reminder is not due yet."} onClick={() => void openReview([row.id])}>Review &amp; send</button>
                            )}
                            <button className="icon-btn" aria-label="More actions" onClick={() => setMenuId(menuId === row.id ? "" : row.id)}>⋯</button>
                            {menuId === row.id && (
                              <div style={{ position: "absolute", right: 0, top: 34, width: 190, background: "#fff", border: "1px solid #ded8d0", borderRadius: 8, boxShadow: "0 12px 28px rgba(0,0,0,.14)", padding: 6, zIndex: 20 }}>
                                {[
                                  { label: "View details", run: () => { setMenuId(""); setDetailAttemptId(""); setDetailId(row.id); }, show: true },
                                  { label: "Check outstanding in Tally", run: () => void rowAction(row, "check"), show: LIVE.includes(row.status) },
                                  { label: "Pause reminders", run: () => void rowAction(row, "pause"), show: row.status === "active" || row.status === "review" },
                                  { label: "Resume reminders", run: () => void rowAction(row, "resume"), show: row.status === "paused" },
                                  { label: "Stop reminders", run: () => void rowAction(row, "stop"), show: LIVE.includes(row.status) },
                                ].filter((item) => item.show).map((item) => (
                                  <button key={item.label} className="btn" style={{ width: "100%", justifyContent: "flex-start", border: 0, background: "none", fontSize: 12 }} onClick={item.run}>{item.label}</button>
                                ))}
                              </div>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                    {!pagePipes.length && <tr><td colSpan={9} className="empty">{tab === "due" ? "No reminders are due right now." : "No reminders started yet. Pick invoices under Unpaid invoices."}</td></tr>}
                  </tbody>
                </table>
              )}
            </div>
            <div className="pager">
              <span>Showing {total ? (safePage - 1) * pageSize + 1 : 0}–{Math.min(total, safePage * pageSize)} of {total}</span>
              <div className="pr">
                <label style={{ display: "flex", alignItems: "center", gap: 8 }}>Rows
                  <select aria-label="Rows per page" value={pageSize} onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }}>
                    {[25, 50, 100].map((n) => <option key={n}>{n}</option>)}
                  </select>
                </label>
                <span style={{ minWidth: 72, textAlign: "center" }}>Page {safePage} of {pageCount}</span>
                <button className="pb" aria-label="Previous page" disabled={safePage <= 1} onClick={() => setPage(safePage - 1)}>‹</button>
                <button className="pb" aria-label="Next page" disabled={safePage >= pageCount} onClick={() => setPage(safePage + 1)}>›</button>
              </div>
            </div>
          </>
        )}
      </div>

      {drawerName && balances[drawerName] && (() => {
        const drawerGroup = !billRow ? groupByName.get(drawerName) : undefined;
        return (
          <FollowUpDrawer key={billRow?.id ?? drawerName}
            name={drawerName} balance={balances[drawerName]} checked={scannedAt}
            busy={scanning} error={scanError} refresh={scan}
            close={() => { setBalanceName(""); setBillId(""); }}
            invoice={billRow ? {
              reference: billRow.linkedInvoiceNumber ?? "Invoice", date: billRow.linkedInvoiceDate,
              outstanding: billRow.outstandingAmount, dueDate: billRow.dueDate,
              dueDateSource: billRow.dueDateSource, dueDateReason: billRow.dueDateReason, age: billRow.ageDays,
              terms: KIND_LABEL[kindOf(billRow)], narration: billRow.narration,
              phone: tenDigits(billRow.partyPhone) ? maskPhone(`91${tenDigits(billRow.partyPhone)}`) : "No number on file",
              email: billRow.partyEmail, tracking: pipelineFor(billRow) ? STATUS_LABEL[pipelineFor(billRow)!.status] : "Not started",
            } : undefined}
            start={
              billRow
                ? (!pipelineFor(billRow) && billRow.linkedInvoiceNumber
                    ? () => { setBillId(""); openEnroll([billRow.id], false); }
                    : undefined)
                : (drawerGroup && drawerGroup.invoices.length > 0 && !customerPipeline(drawerName)
                    ? () => { setBalanceName(""); openEnrollCustomers([drawerName], false); }
                    : undefined)
            }
            startLabel={billRow ? "Start reminders" : "Remind customer"}
          />
        );
      })()}

      {review && focusRow && (
        <>
          <div className="scrim" onClick={() => !sending && setReview(null)} />
          <aside className="panel" role="dialog" aria-label="Review and send">
            <div className="panel-h">
              <div>
                <h2>Review WhatsApp reminders</h2>
                <p role="status">{reviewCount} of {review.ids.length} selected · Checked in Tally</p>
              </div>
              <button className="icon-btn" aria-label="Close" disabled={sending} onClick={() => setReview(null)}>×</button>
            </div>
            <div className="panel-b">
              {heldReasons.length > 0 && <details className="review-held">
                <summary>{heldReasons.length} on hold · Excluded from sending</summary>
                {heldReasons.map((reason, i) => <p key={i}>{reason}</p>)}
              </details>}
              {review.ids.length > 1 && <p className="review-caption">Select a checked name to preview. Untick to skip.</p>}
              {review.ids.length > 1 && (
                <div className="review-list">
                  {review.ids.map((id) => {
                    const row = rows.find((p) => p.id === id);
                    if (!row) return null;
                    return (
                      <div key={id} className={id === review.focus && !review.off.has(id) ? "previewing" : ""}>
                        <input type="checkbox" disabled={sending} aria-label={`Include ${row.customer} · ${row.invoice}`} checked={!review.off.has(id)} onChange={(e) => {
                          const include = e.currentTarget.checked;
                          setReview((current) => {
                            if (!current) return current;
                            const off = new Set(current.off);
                            if (include) off.delete(id); else off.add(id);
                            const focus = include ? id : off.has(current.focus)
                              ? current.ids.find(key => !off.has(key)) ?? id
                              : current.focus;
                            return { ...current, off, focus };
                          });
                        }} />
                        <button disabled={review.off.has(id) || sending} aria-pressed={id === review.focus && !review.off.has(id)}
                          onClick={() => setReview({ ...review, focus: id })}>
                          <b style={{ display: "block" }}>{row.customer}</b><span className="muted">{row.invoice} · {money(row.outstanding)}</span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
              {reviewCount > 0 ? <>
                <p className="review-caption">Message preview · {money(focusRow.outstanding)}</p>
                <WhatsappBubble name={focusRow.customer} phone={focusRow.recipient} text={messageText(messageFor(templateKeyFor(focusRow, focusRow.stages[focusRow.stage_index]?.template)), focusRow, focusRow.company_name) || "No message template is configured."} />
              </> : <p className="review-caption">Select a reminder to preview it.</p>}
            </div>
            <div className="panel-f">
              <button className="btn" disabled={sending} onClick={() => setReview(null)}>Cancel</button>
              <button className="btn primary" disabled={sending || !reviewCount} onClick={() => void sendReviewed()}>
                {sending ? <><span className="spin" />Sending…</> : `Send ${reviewCount} WhatsApp message${reviewCount === 1 ? "" : "s"}`}
              </button>
            </div>
          </aside>
        </>
      )}

      {detail && (
        <>
          <div className="scrim" onClick={closeDetail} />
          <aside className="panel" role="dialog" aria-label="Invoice reminders">
            <div className="panel-h">
              <div><h2>{detail.invoice}</h2><p>{detail.customer}</p></div>
              <button className="icon-btn" aria-label="Close" onClick={closeDetail}>×</button>
            </div>
            <div className="panel-b">
              <dl className="facts">
                <div><dt>Status</dt><dd>{STATUS_LABEL[detail.status]}</dd></div>
                <div><dt>Outstanding</dt><dd>{money(detail.outstanding)}</dd></div>
                {detail.kind === "customer"
                  ? <div><dt>Invoices</dt><dd>{(detail.invoices ?? []).map((i) => `${i.invoice} ${money(i.outstanding)}`).join(", ")}</dd></div>
                  : <div><dt>Invoice date</dt><dd>{fmtDate(detail.invoice_date)}</dd></div>}
                <div><dt>WhatsApp</dt><dd>{maskPhone(detail.recipient)}</dd></div>
                <div><dt>Stage</dt><dd>{detail.stages[detail.stage_index]?.name ?? "—"} · {detail.stage_sent} of {detail.stages[detail.stage_index]?.limit ?? 1} sent</dd></div>
                <div><dt>Next reminder</dt><dd>{detail.next_due_at ? fmtDateTime(detail.next_due_at) : "None"}</dd></div>
                <div><dt>Last checked in Tally</dt><dd>{fmtDateTime(detail.verified_at)}</dd></div>
                <div><dt>Plan</dt><dd>{detail.plan_name}</dd></div>
              </dl>
              {detail.note && <div className="alert">{detail.note}</div>}
              {balances[detail.customer] && <button className="lnk" onClick={() => setBalanceName(detail.customer)}>Review balance</button>}
              {(() => {
                const mine = attempts.filter((a) => a.pipeline_id === detail.id);
                const shown = mine.find((a) => a.id === detailAttemptId) ?? mine.find((a) => a.status === "accepted") ?? mine[0];
                if (!shown) return null;
                const text = messageText(messageFor(templateKeyFor(detail, detail.stages[shown.stage_index]?.template)), { ...detail, outstanding: shown.outstanding }, detail.company_name);
                const label = attemptLabel(shown);
                const why = shown.error || shown.delivery_reason;
                return (
                  <>
                    <h3 style={{ fontSize: 12, margin: "20px 0 8px" }}>Message sent</h3>
                    <p style={{ fontSize: 12, color: "#756b60", margin: "0 0 10px" }}>
                      To {maskPhone(shown.recipient)} · {fmtDateTime(shown.created_at)} · <span className={`pill ${label.cls}`}>{label.label}</span>
                    </p>
                    {why && <div className="alert err">{why}</div>}
                    {text
                      ? <WhatsappBubble name={detail.customer} phone={shown.recipient} text={text} />
                      : <p className="muted" style={{ fontSize: 12 }}>The message template is not available.</p>}
                    <p className="muted" style={{ fontSize: 11, margin: "8px 0 0" }}>
                      Shown from the saved template with the amount at the time of sending. A customer message lists the invoices as they are now.
                    </p>
                  </>
                );
              })()}
              <h3 style={{ fontSize: 12, margin: "20px 0 12px" }}>What happened</h3>
              <ul className="tl">
                {attempts.filter((a) => a.pipeline_id === detail.id).map((attempt) => (
                  <li key={attempt.id} className={attempt.status === "rejected" ? "t-warn" : "t-sent"}>
                    <span className="d" /><div><b>Reminder {attemptLabel(attempt).label.toLowerCase()}</b><time>{fmtDateTime(attempt.created_at)} · {money(attempt.outstanding)}</time></div>
                  </li>
                ))}
                <li><span className="d" /><div><b>Reminder journey created</b></div></li>
              </ul>
            </div>
          </aside>
        </>
      )}
    </div>
  );
}

function signedMoney(value: number | null) {
  if (value === null) return "Unverified";
  return money(Math.abs(value)) + (value < 0 ? " Cr" : value > 0 ? " Dr" : "");
}
