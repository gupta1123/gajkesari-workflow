// Everything a Cash Discount / Payment Follow-ups analysis needs from the
// database. Gajkesari scopes a company by the connector installation the
// browser is paired with, so the connection must belong to this owner AND be
// the one this browser is bound to.
import { readCompleteHistory } from "@/lib/collections-history";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { resolveCollectionsTallyTarget } from "@/lib/tally/browser-scope";

export function normalizeCompanyName(value: string | null | undefined) {
  return String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

export type LiveAnalysisContext =
  | { ok: true; proposalRows: unknown[]; connectionStatus: string | null; lastHeartbeatAt: string | null; databaseMs: number }
  | { ok: false; status: number; error: string };

export async function loadLiveAnalysisContext(request: Request, userId: string, params: {
  connectionId: string;
  companyName: string;
  financialYear: string | null;
  followUps: boolean;
}): Promise<LiveAnalysisContext> {
  const { connectionId, companyName, followUps } = params;
  const supabase = createSupabaseAdminClient();
  const databaseStartedAt = performance.now();

  let target;
  try {
    target = await resolveCollectionsTallyTarget(request, userId, connectionId, companyName, {
      requireOnline: true,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Could not verify the Tally connection.";
    if (/pair this browser/i.test(msg)) {
      return { ok: false, status: 403, error: "Pair this browser with its local connector first." };
    }
    if (/not found/i.test(msg)) {
      return { ok: false, status: 404, error: "Tally connection not found." };
    }
    return { ok: false, status: 409, error: msg };
  }

  let proposalRows: unknown[] = [];
  if (!followUps) {
    let proposals = supabase.from("debit_note_proposals").select("*")
      .eq("owner_user_id", userId)
      .eq("company_name", companyName)
      .eq("status", "created_in_tally");
    if (target.companyDatasetId) {
      proposals = proposals.eq("company_dataset_id", target.companyDatasetId);
    }
    if (params.financialYear && /^\d{4}-\d{2,4}$/.test(params.financialYear)) {
      proposals = proposals.or(`financial_year.is.null,financial_year.eq.${params.financialYear}`);
    }
    proposals = proposals.order("created_at", { ascending: false }).order("id", { ascending: false });
    proposalRows = await readCompleteHistory((from, to) => proposals.range(from, to));
  }
  const databaseMs = performance.now() - databaseStartedAt;
  return {
    ok: true,
    proposalRows,
    connectionStatus: target.status ?? "company_loaded",
    lastHeartbeatAt: target.lastHeartbeatAt ?? null,
    databaseMs,
  };
}
