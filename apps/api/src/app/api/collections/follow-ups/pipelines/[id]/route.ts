import { jsonWithCors, optionsWithCors } from "@/lib/api/cors";
import { requireRequestUser } from "@/lib/api/request-auth";
import { followupsEnabledFor } from "@/lib/followups/access";
import {
  advanceReminder,
  balanceHold,
  customerOutcome,
  findReminderBucket,
  verificationOutcome,
  VERIFICATION_TTL_MS,
  type ReminderBucket,
  type ReminderStage,
} from "@/lib/followups/pipeline";
import { readReminderBills } from "@/lib/followups/live-read";
import { reminderPreview, submitReminder, templateForRow, WhatsappRejectedError, type SummaryInvoice } from "@/lib/followups/messages";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { browserDatasetIds, resolveTallyTarget } from "@/lib/tally/browser-scope";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STALE_SENDING_MS = 60_000;

export function OPTIONS(request: Request) {
  return optionsWithCors(request);
}

type Pipeline = {
  id: string; owner_user_id: string; company_dataset_id: string; company_name: string; financial_year: string;
  customer: string; invoice: string; invoice_date: string | null; recipient: string; outstanding: number | null;
  stages: ReminderStage[]; stage_index: number; stage_sent: number; status: string; revision: number;
  kind: "invoice" | "customer"; invoices: SummaryInvoice[] | null;
  updated_at?: string | null;
};

const OPERATOR_STATUS: Record<string, { from: string[]; to: string }> = {
  pause: { from: ["active"], to: "paused" },
  resume: { from: ["paused", "review"], to: "active" },
  stop: { from: ["active", "paused", "review", "uncertain"], to: "stopped" },
};

/**
 * Operator actions on one reminder: pause | resume | stop | check | send.
 * `send` re-reads Tally, then claims the send atomically; there is no
 * background sender, so a reminder only goes out when an operator asks.
 */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireRequestUser(request);
    if (!user) return jsonWithCors(request, { error: "Unauthorized" }, { status: 401 });
    if (!followupsEnabledFor(user.id)) return jsonWithCors(request, { error: "Not found." }, { status: 404 });
    const { id } = await context.params;
    if (!UUID_PATTERN.test(id)) return jsonWithCors(request, { error: "Invalid reminder ID." }, { status: 400 });
    const body = await request.json().catch(() => ({}));
    const action = String(body.action ?? "");
    const connectionId = String(body.connectionId ?? "").trim();

    const db = createSupabaseAdminClient();
    const { data, error } = await db.from("invoice_followup_pipelines").select("*")
      .eq("id", id).eq("owner_user_id", user.id)
      .in("company_dataset_id", await browserDatasetIds(request, user.id)).maybeSingle();
    if (error) throw error;
    if (!data) return jsonWithCors(request, { error: "Reminder not found." }, { status: 404 });
    const row = data as unknown as Pipeline;
    if (Number.isInteger(body.revision) && body.revision !== row.revision) {
      return jsonWithCors(request, { error: "This reminder changed. Refresh and try again." }, { status: 409 });
    }

    const isStaleSending =
      row.status === "sending" &&
      Boolean(row.updated_at) &&
      Date.now() - Date.parse(row.updated_at!) > STALE_SENDING_MS;

    const simple = OPERATOR_STATUS[action];
    if (simple) {
      const canTransition = simple.from.includes(row.status) || (action === "stop" && isStaleSending);
      if (!canTransition) {
        return jsonWithCors(request, { error: `A ${row.status} reminder cannot be ${action}d.` }, { status: 409 });
      }
      const { data: updatedRows, error: updateError } = await db.from("invoice_followup_pipelines")
        .update({
          status: simple.to,
          revision: row.revision + 1,
          updated_at: new Date().toISOString(),
          ...(isStaleSending ? { note: "Recovered from an interrupted send and stopped by operator." } : {}),
        })
        .eq("id", id).eq("owner_user_id", user.id).eq("revision", row.revision)
        .select("id");
      if (updateError) throw updateError;
      if (!updatedRows?.length) {
        return jsonWithCors(request, { error: "This reminder changed. Refresh and try again." }, { status: 409 });
      }
      return jsonWithCors(request, { ok: true, status: simple.to });
    }

    if (action !== "check" && action !== "send") {
      return jsonWithCors(request, { error: "Unknown action." }, { status: 400 });
    }
    if (!connectionId) return jsonWithCors(request, { error: "Select a connected Tally company first." }, { status: 400 });
    if (action === "check" && isStaleSending) {
      // Recover a pipeline wedged in "sending" (e.g. process crash mid-send) to "uncertain" so the operator can inspect before resending.
      const { data: recovered, error: recoverErr } = await db.from("invoice_followup_pipelines")
        .update({
          status: "uncertain",
          note: "Previous send did not finish recording. Check WhatsApp delivery before resending.",
          revision: row.revision + 1,
          updated_at: new Date().toISOString(),
        })
        .eq("id", id).eq("owner_user_id", user.id).eq("revision", row.revision)
        .select("id");
      if (recoverErr) throw recoverErr;
      if (!recovered?.length) {
        return jsonWithCors(request, { error: "This reminder changed. Refresh and try again." }, { status: 409 });
      }
      return jsonWithCors(request, {
        ok: true,
        status: "uncertain",
        outstanding: row.outstanding,
        note: "Previous send did not finish recording. Check WhatsApp delivery before resending.",
        sent: false,
      });
    }
    if (action === "check" ? !["active", "review", "uncertain"].includes(row.status) : row.status !== "active") {
      return jsonWithCors(request, { error: `A ${row.status} reminder cannot be ${action === "send" ? "sent" : "checked"}.` }, { status: 409 });
    }

    const stage = row.stages?.[row.stage_index];
    if (action === "send" && !stage) {
      return jsonWithCors(request, { error: "This reminder has no remaining stage to send." }, { status: 409 });
    }

    // Live read first. The target must be the very company dataset the row was created for.
    const target = await resolveTallyTarget(request, user.id, connectionId, row.company_name);
    if (target.companyDatasetId !== row.company_dataset_id) {
      return jsonWithCors(request, { error: "This reminder belongs to a different Tally company." }, { status: 409 });
    }
    const read = await readReminderBills(
      request,
      { connectionId, companyName: row.company_name, financialYear: row.financial_year, companyDatasetId: target.companyDatasetId },
      row.customer
    );
    const byLedger = (read.byLedger ?? {}) as Record<string, ReminderBucket>;
    const bucket = findReminderBucket(byLedger, row.customer);
    const openBills = bucket?.openBills ?? [];
    // A customer reminder re-reads every invoice it lists; paid ones drop out.
    const hold = balanceHold(bucket);
    const outcome = hold
      ? { status: "review", outstanding: null, note: hold, invoices: null }
      : row.kind === "customer"
      ? customerOutcome(openBills, row.invoices ?? [])
      : { ...verificationOutcome(openBills, row.invoice, row.invoice_date), invoices: null as SummaryInvoice[] | null };
    const now = Date.now();

    const { data: verifiedRows, error: verifyError } = await db.from("invoice_followup_pipelines").update({
      status: outcome.status,
      outstanding: outcome.outstanding,
      ...(row.kind === "customer" && outcome.invoices?.length
        ? { invoices: outcome.invoices, invoice: `${outcome.invoices.length} invoice${outcome.invoices.length === 1 ? "" : "s"}` }
        : {}),
      note: outcome.note,
      installation_id: target.installationId,
      session_generation: target.sessionGeneration,
      verified_at: new Date(now).toISOString(),
      verification_expires_at: outcome.status === "active" ? new Date(now + VERIFICATION_TTL_MS).toISOString() : null,
      revision: row.revision + 1,
      updated_at: new Date(now).toISOString(),
    }).eq("id", id).eq("owner_user_id", user.id).eq("revision", row.revision).select("id");
    if (verifyError) throw verifyError;
    if (!verifiedRows?.length) {
      return jsonWithCors(request, { error: "This reminder changed during verification. Refresh and try again." }, { status: 409 });
    }

    if (action === "check" || outcome.status !== "active" || !outcome.outstanding) {
      return jsonWithCors(request, { ok: true, status: outcome.status, outstanding: outcome.outstanding, note: outcome.note, sent: false });
    }

    const only = row.kind === "customer" && outcome.invoices?.length === 1 ? outcome.invoices[0] : null;
    const message = {
      customer: row.customer, company_name: row.company_name,
      invoice: only?.invoice ?? row.invoice, invoice_date: only?.invoice_date ?? row.invoice_date,
      outstanding: outcome.outstanding,
      invoices: row.kind === "customer" ? outcome.invoices : null,
    };
    const templateKey = templateForRow(message, stage!.template);
    reminderPreview(templateKey, message); // fails early if the template is no longer configured

    const { data: claim, error: claimError } = await db.rpc("followup_claim_send", {
      p_id: id, p_revision: row.revision + 1, p_owner: user.id,
      p_installation: target.installationId, p_generation: target.sessionGeneration,
    });
    if (claimError) {
      const stale = claimError.code === "40001";
      return jsonWithCors(request, { error: stale ? claimError.message : "Could not start this reminder." }, { status: stale ? 409 : 500 });
    }
    const attemptId = String((claim as { attempt_id?: string })?.attempt_id ?? "");

    let status: "accepted" | "rejected" | "uncertain" = "accepted";
    let provider: string | null = null;
    let failure = "";
    try {
      provider = await submitReminder(templateKey, message, row.recipient);
    } catch (sendError) {
      status = sendError instanceof WhatsappRejectedError ? "rejected" : "uncertain";
      failure = sendError instanceof Error ? sendError.message : "Reminder could not be sent.";
    }
    const next = status === "accepted" ? advanceReminder(row.stages, row.stage_index, row.stage_sent) : null;
    const { error: finishError } = await db.rpc("followup_finish_send", {
      p_id: id, p_attempt: attemptId, p_owner: user.id, p_status: status,
      p_provider: provider, p_error: failure || null, p_next: next,
    });
    if (finishError) {
      console.error("followup_finish_send failed after provider call", { id, attemptId, status }, finishError);
      return jsonWithCors(request, { error: "The reminder was sent but its record could not be saved. Check before resending.", sent: status === "accepted" }, { status: 500 });
    }
    return jsonWithCors(request, { ok: status === "accepted", sent: status === "accepted", status, error: failure || undefined }, { status: status === "accepted" ? 200 : 502 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Internal server error";
    if (/pair this browser/i.test(message)) {
      return jsonWithCors(request, { error: message }, { status: 403 });
    }
    if (/offline|guid is missing|ambiguous|identity changed|could not be resolved/i.test(message)) {
      return jsonWithCors(request, { error: message }, { status: 409 });
    }
    console.error("POST /api/collections/follow-ups/pipelines/[id]", error);
    return jsonWithCors(request, { error: message }, { status: 500 });
  }
}
