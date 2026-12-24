import { jsonWithCors, optionsWithCors } from "@/lib/api/cors";
import { requireRequestUser } from "@/lib/api/request-auth";
import { followupsEnabledFor } from "@/lib/followups/access";
import {
  balanceHold,
  customerOutcome,
  findMatchingOpenBill,
  findReminderBucket,
  firstDueAt,
  validateReminderPlan,
  verificationOutcome,
  VERIFICATION_TTL_MS,
  type ReminderBucket,
} from "@/lib/followups/pipeline";
import { classifyPaymentNarration, collectionPaymentRequirement } from "@/lib/followups/payment-terms";
import { readReminderBills } from "@/lib/followups/live-read";
import { reminderMessages } from "@/lib/followups/messages";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { browserBindingToken, browserDatasetIds, resolveTallyTarget } from "@/lib/tally/browser-scope";
import { hashSecret } from "@/lib/tally/connections";

const MAX_INVOICES = 50;

export function OPTIONS(request: Request) {
  return optionsWithCors(request);
}

function tenDigitPhone(value: unknown) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 10) return digits;
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  return null;
}

/** Pipelines for the company datasets paired to this browser. */
export async function GET(request: Request) {
  try {
    const user = await requireRequestUser(request);
    if (!user) return jsonWithCors(request, { error: "Unauthorized" }, { status: 401 });
    if (!followupsEnabledFor(user.id)) return jsonWithCors(request, { error: "Not found." }, { status: 404 });

    const url = new URL(request.url);
    const status = url.searchParams.get("status");
    const companyName = url.searchParams.get("companyName")?.trim() || null;
    const messages = reminderMessages().map(({ key, name, text }) => ({ key, name, text }));

    // Fast path: 1-RPC query consolidating binding + datasets + pipelines + attempts
    // (gracefully falls back until migration 20261224163000 is applied).
    const binding = browserBindingToken(request);
    const db = createSupabaseAdminClient();
    if (binding) {
      const selectedDataset = request.headers.get("x-tally-dataset-id") || null;
      const { data: rpcData, error: rpcError } = await db.rpc("list_followup_pipelines", {
        p_owner: user.id,
        p_binding_hash: hashSecret(binding),
        p_selected_dataset: selectedDataset,
        p_status: status || null,
        p_company_name: companyName,
      });
      if (!rpcError && rpcData && typeof rpcData === "object" && !Array.isArray(rpcData)) {
        const result = rpcData as { pipelines?: unknown[]; attempts?: unknown[] };
        return jsonWithCors(request, {
          pipelines: Array.isArray(result.pipelines) ? result.pipelines : [],
          attempts: Array.isArray(result.attempts) ? result.attempts : [],
          messages,
        });
      }
      const missingRpc =
        rpcError &&
        (rpcError.code === "PGRST202" || rpcError.code === "42883" || /list_followup_pipelines/i.test(rpcError.message ?? ""));
      if (rpcError && !missingRpc) throw rpcError;
    }

    const datasetIds = await browserDatasetIds(request, user.id);
    if (!datasetIds.length) return jsonWithCors(request, { pipelines: [], attempts: [], messages: [] });

    let query = db
      .from("invoice_followup_pipelines")
      .select("*")
      .eq("owner_user_id", user.id)
      .in("company_dataset_id", datasetIds)
      .order("next_due_at", { ascending: true, nullsFirst: false })
      .limit(500);
    if (status) query = query.eq("status", status);
    if (companyName) query = query.eq("company_name", companyName);
    const { data, error } = await query;
    if (error) throw error;

    const pipelineIds = (data ?? []).map((row: { id: string }) => row.id);
    const attempts = pipelineIds.length
      ? (await db
          .from("invoice_followup_attempts")
          .select("id,pipeline_id,status,recipient,outstanding,stage_index,error,created_at,finished_at,delivery_status,delivery_reason,delivery_updated_at")
          .eq("owner_user_id", user.id)
          .in("pipeline_id", pipelineIds)
          .order("created_at", { ascending: false })
          .limit(300)).data ?? []
      : [];

    return jsonWithCors(request, {
      pipelines: data ?? [],
      attempts,
      messages,
    });
  } catch (error) {
    console.error("GET /api/collections/follow-ups/pipelines", error);
    return jsonWithCors(request, { error: error instanceof Error ? error.message : "Internal server error" }, { status: 500 });
  }
}

type InvoiceInput = { customer?: string; invoice?: string; invoiceDate?: string; recipient?: string; narration?: string };

/**
 * The first reminder is due after the stage delay, but never before the
 * agreed payment deadline (RTGS narrations) has passed.
 */
function firstReminderDue(stages: Parameters<typeof firstDueAt>[0], narration: string, invoiceDate: string | null, now: number) {
  const byPlan = firstDueAt(stages, now);
  if (!narration || !invoiceDate) return byPlan;
  const requirement = classifyPaymentNarration(narration).category
    ? collectionPaymentRequirement(narration, invoiceDate)
    : null;
  return requirement && requirement.followUpStartsAt > byPlan ? requirement.followUpStartsAt : byPlan;
}

/**
 * Starts reminders for operator-selected invoices. Each invoice is verified
 * against live Tally first; nothing is stored for a bill that is not open.
 */
export async function POST(request: Request) {
  try {
    const user = await requireRequestUser(request);
    if (!user) return jsonWithCors(request, { error: "Unauthorized" }, { status: 401 });
    if (!followupsEnabledFor(user.id)) return jsonWithCors(request, { error: "Not found." }, { status: 404 });

    const body = await request.json().catch(() => ({}));
    const connectionId = String(body.connectionId ?? "").trim();
    const companyName = String(body.companyName ?? "").trim();
    const financialYear = String(body.financialYear ?? "").trim();
    if (!connectionId || !companyName) {
      return jsonWithCors(request, { error: "Select a connected Tally company first." }, { status: 400 });
    }
    let plan: ReturnType<typeof validateReminderPlan>;
    try {
      plan = validateReminderPlan(body.plan);
    } catch (planErr) {
      return jsonWithCors(request, { error: planErr instanceof Error ? planErr.message : "Invalid reminder plan." }, { status: 400 });
    }
    const known = new Set(reminderMessages().map((m) => m.key));
    if (!plan.stages.every((s) => known.has(s.template))) {
      return jsonWithCors(request, { error: "Select a configured WhatsApp reminder template." }, { status: 400 });
    }
    const invoices: InvoiceInput[] = Array.isArray(body.invoices) ? body.invoices : [];
    if (!invoices.length || invoices.length > MAX_INVOICES) {
      return jsonWithCors(request, { error: `Select between 1 and ${MAX_INVOICES} invoices.` }, { status: 400 });
    }

    const target = await resolveTallyTarget(request, user.id, connectionId, companyName);
    const scope = { connectionId, companyName, financialYear, companyDatasetId: target.companyDatasetId };

    const customers = [...new Set(invoices.map((i) => String(i.customer ?? "").trim()).filter(Boolean))];
    const read = await readReminderBills(request, scope, customers);
    const byLedger = (read.byLedger ?? {}) as Record<string, ReminderBucket>;

    const db = createSupabaseAdminClient();
    const created: string[] = [];
    const skipped: Array<{ invoice: string; reason: string }> = [];
    const now = Date.now();

    if (body.mode === "customer") {
      // One reminder per customer, listing every selected invoice of theirs.
      const byCustomer = new Map<string, InvoiceInput[]>();
      for (const input of invoices) {
        const name = String(input.customer ?? "").trim();
        if (name) byCustomer.set(name, [...(byCustomer.get(name) ?? []), input]);
      }

      // Evaluate all customers in memory first so we can batch DB reads and inserts.
      const prepared: Array<{
        customer: string;
        phone: string;
        outcome: ReturnType<typeof customerOutcome>;
        openBills: NonNullable<ReminderBucket["openBills"]>;
      }> = [];
      for (const [customer, group] of byCustomer) {
        const bucket = findReminderBucket(byLedger, customer);
        const hold = balanceHold(bucket);
        if (hold) { skipped.push({ invoice: customer, reason: hold }); continue; }
        const phone = tenDigitPhone(group.find((i) => tenDigitPhone(i.recipient))?.recipient);
        if (!phone) { skipped.push({ invoice: customer, reason: "Enter a valid 10-digit WhatsApp number." }); continue; }
        const tracked = group
          .filter((i) => String(i.invoice ?? "").trim())
          .map((i) => ({
            invoice: String(i.invoice).trim(),
            invoice_date: /^\d{4}-\d{2}-\d{2}$/.test(String(i.invoiceDate ?? "")) ? String(i.invoiceDate) : null,
            outstanding: 0,
          }));
        const openBills = bucket?.openBills ?? [];
        const outcome = customerOutcome(openBills, tracked);
        if (outcome.status !== "active" || !outcome.outstanding) {
          skipped.push({ invoice: customer, reason: outcome.note ?? "Nothing outstanding in Tally." });
          continue;
        }
        prepared.push({ customer, phone, outcome, openBills });
      }

      if (prepared.length) {
        const allCandidateInvoices = [...new Set(prepared.flatMap((p) => p.outcome.invoices.map((i) => i.invoice)))];
        const allCustomerNames = prepared.map((p) => p.customer);
        const allCustomerKeys = prepared.map((p) => `customer|${p.customer.toLowerCase()}`);
        const [{ data: runningInvoices }, { data: runningCustomers }] = await Promise.all([
          allCandidateInvoices.length
            ? db.from("invoice_followup_pipelines").select("customer,invoice")
                .eq("owner_user_id", user.id).eq("company_dataset_id", target.companyDatasetId).eq("kind", "invoice")
                .in("customer", allCustomerNames)
                .in("invoice", allCandidateInvoices).not("status", "in", "(settled,finished,stopped)")
            : Promise.resolve({ data: [] }),
          db.from("invoice_followup_pipelines").select("invoice_key")
            .eq("owner_user_id", user.id).eq("company_dataset_id", target.companyDatasetId)
            .in("invoice_key", allCustomerKeys).not("status", "in", "(settled,finished,stopped)"),
        ]);
        const takenCustomerInvoices = new Set(
          (runningInvoices ?? []).map((r: { customer: string; invoice: string }) =>
            `${String(r.customer).trim().toLowerCase()}|${String(r.invoice).trim().toLowerCase()}`
          )
        );
        const takenCustomers = new Set((runningCustomers ?? []).map((r: { invoice_key: string }) => r.invoice_key));

        const rowsToInsert: Array<Record<string, unknown>> = [];
        for (const { customer, phone, outcome, openBills } of prepared) {
          const invoiceKey = `customer|${customer.toLowerCase()}`;
          if (takenCustomers.has(invoiceKey)) {
            skipped.push({ invoice: customer, reason: "Reminders are already running for this customer." });
            continue;
          }
          const customerLower = customer.trim().toLowerCase();
          const listed = outcome.invoices.filter((i) => !takenCustomerInvoices.has(`${customerLower}|${i.invoice.trim().toLowerCase()}`));
          if (!listed.length) { skipped.push({ invoice: customer, reason: "Every invoice already has its own reminder." }); continue; }
          const total = Math.round(listed.reduce((sum, i) => sum + i.outstanding, 0) * 100) / 100;
          // Respect live Tally RTGS payment deadlines for each listed invoice.
          let nextDueAt = firstDueAt(plan.stages, now);
          for (const item of listed) {
            const liveBill = findMatchingOpenBill(openBills, item.invoice, item.invoice_date);
            const billDue = firstReminderDue(
              plan.stages,
              String(liveBill?.narration ?? "").slice(0, 500),
              liveBill?.invoiceDate ? String(liveBill.invoiceDate).slice(0, 10) : item.invoice_date,
              now
            );
            if (billDue > nextDueAt) nextDueAt = billDue;
          }
          rowsToInsert.push({
            owner_user_id: user.id,
            company_dataset_id: target.companyDatasetId,
            installation_id: target.installationId,
            session_generation: target.sessionGeneration,
            company_guid: target.companyGuid,
            company_name: companyName,
            financial_year: financialYear,
            kind: "customer",
            invoice_key: invoiceKey,
            customer,
            invoice: `${listed.length} invoice${listed.length === 1 ? "" : "s"}`,
            invoices: listed,
            recipient: `91${phone}`,
            plan_name: plan.name, stages: plan.stages,
            outstanding: total,
            next_due_at: nextDueAt,
            verified_at: new Date(now).toISOString(),
            verification_expires_at: new Date(now + VERIFICATION_TTL_MS).toISOString(),
            note: outcome.note,
          });
        }

        if (rowsToInsert.length) {
          const { data: batchData, error: batchError } = await db
            .from("invoice_followup_pipelines")
            .insert(rowsToInsert)
            .select("id");
          if (!batchError && batchData) {
            for (const row of batchData) created.push(String(row.id));
          } else {
            // Fallback to individual inserts only if a concurrent race triggered 23505.
            for (const row of rowsToInsert) {
              const { data, error } = await db.from("invoice_followup_pipelines").insert(row).select("id").single();
              if (error) {
                skipped.push({ invoice: String(row.customer), reason: error.code === "23505" ? "Reminders are already running for this customer." : "Could not save this reminder." });
                continue;
              }
              created.push(String(data.id));
            }
          }
        }
      }
      return jsonWithCors(request, { created, skipped });
    }

    const invoiceRowsToInsert: Array<Record<string, unknown>> = [];
    const seenInvoiceKeys = new Set<string>();
    for (const input of invoices) {
      const customer = String(input.customer ?? "").trim();
      const invoice = String(input.invoice ?? "").trim();
      const invoiceDate = /^\d{4}-\d{2}-\d{2}$/.test(String(input.invoiceDate ?? "")) ? String(input.invoiceDate) : null;
      const bucket = findReminderBucket(byLedger, customer);
      const hold = balanceHold(bucket);
      if (hold) { skipped.push({ invoice: customer + " / " + invoice, reason: hold }); continue; }
      const phone = tenDigitPhone(input.recipient);
      if (!customer || !invoice) { skipped.push({ invoice: invoice || "(blank)", reason: "Customer and invoice are required." }); continue; }
      if (!phone) { skipped.push({ invoice, reason: "Enter a valid 10-digit WhatsApp number." }); continue; }

      const invoiceKey = `${customer.toLowerCase()}|${invoice.toLowerCase()}|${invoiceDate ?? ""}`;
      if (seenInvoiceKeys.has(invoiceKey)) continue;
      seenInvoiceKeys.add(invoiceKey);

      const openBills = bucket?.openBills ?? [];
      const outcome = verificationOutcome(openBills, invoice, invoiceDate);
      if (outcome.status !== "active" || !outcome.outstanding) {
        skipped.push({ invoice, reason: outcome.note ?? "Not outstanding in Tally." });
        continue;
      }
      const liveBill = findMatchingOpenBill(openBills, invoice, invoiceDate);
      const liveNarration = String(liveBill?.narration ?? input.narration ?? "").slice(0, 500);
      const liveInvoiceDate = liveBill?.invoiceDate ? String(liveBill.invoiceDate).slice(0, 10) : invoiceDate;

      invoiceRowsToInsert.push({
        owner_user_id: user.id,
        company_dataset_id: target.companyDatasetId,
        installation_id: target.installationId,
        session_generation: target.sessionGeneration,
        company_guid: target.companyGuid,
        company_name: companyName,
        financial_year: financialYear,
        invoice_key: invoiceKey,
        customer, invoice, invoice_date: liveInvoiceDate,
        recipient: `91${phone}`,
        plan_name: plan.name, stages: plan.stages,
        outstanding: outcome.outstanding,
        next_due_at: firstReminderDue(plan.stages, liveNarration, liveInvoiceDate, now),
        verified_at: new Date(now).toISOString(),
        verification_expires_at: new Date(now + VERIFICATION_TTL_MS).toISOString(),
        note: outcome.note,
      });
    }

    if (invoiceRowsToInsert.length) {
      const keys = invoiceRowsToInsert.map((r) => String(r.invoice_key));
      const customerKeys = [...new Set(invoiceRowsToInsert.map((r) => `customer|${String(r.customer).toLowerCase()}`))];
      const [{ data: existing }, { data: runningCustomerPipelines }] = await Promise.all([
        db.from("invoice_followup_pipelines").select("invoice_key")
          .eq("owner_user_id", user.id).eq("company_dataset_id", target.companyDatasetId)
          .in("invoice_key", keys).not("status", "in", "(settled,finished,stopped)"),
        db.from("invoice_followup_pipelines").select("invoice_key,invoices")
          .eq("owner_user_id", user.id).eq("company_dataset_id", target.companyDatasetId).eq("kind", "customer")
          .in("invoice_key", customerKeys).not("status", "in", "(settled,finished,stopped)"),
      ]);
      const taken = new Set((existing ?? []).map((r: { invoice_key: string }) => r.invoice_key));
      const coveredByCustomer = new Set<string>();
      for (const cp of runningCustomerPipelines ?? []) {
        const custLower = String(cp.invoice_key || "").replace(/^customer\|/, "");
        const list = Array.isArray(cp.invoices) ? (cp.invoices as Array<{ invoice?: string }>) : [];
        for (const item of list) {
          if (item?.invoice) coveredByCustomer.add(`${custLower}|${String(item.invoice).trim().toLowerCase()}`);
        }
      }
      const freshRows = invoiceRowsToInsert.filter((row) => {
        if (taken.has(String(row.invoice_key))) {
          skipped.push({ invoice: String(row.invoice), reason: "Reminders are already running for this invoice." });
          return false;
        }
        if (coveredByCustomer.has(`${String(row.customer).trim().toLowerCase()}|${String(row.invoice).trim().toLowerCase()}`)) {
          skipped.push({ invoice: String(row.invoice), reason: "This invoice is already covered by a running customer reminder." });
          return false;
        }
        return true;
      });
      if (freshRows.length) {
        const { data: batchData, error: batchError } = await db
          .from("invoice_followup_pipelines")
          .insert(freshRows)
          .select("id");
        if (!batchError && batchData) {
          for (const row of batchData) created.push(String(row.id));
        } else {
          for (const row of freshRows) {
            const { data, error } = await db.from("invoice_followup_pipelines").insert(row).select("id").single();
            if (error) {
              skipped.push({ invoice: String(row.invoice), reason: error.code === "23505" ? "Reminders are already running for this invoice." : "Could not save this reminder." });
              continue;
            }
            created.push(String(data.id));
          }
        }
      }
    }

    return jsonWithCors(request, { created, skipped });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Internal server error";
    if (/pair this browser/i.test(message)) {
      return jsonWithCors(request, { error: message }, { status: 403 });
    }
    if (/offline|guid is missing|ambiguous|identity changed|could not be resolved/i.test(message)) {
      return jsonWithCors(request, { error: message }, { status: 409 });
    }
    console.error("POST /api/collections/follow-ups/pipelines", error);
    return jsonWithCors(request, { error: message }, { status: 500 });
  }
}
