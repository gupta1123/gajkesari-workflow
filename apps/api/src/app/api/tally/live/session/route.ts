import { jsonWithCors, optionsWithCors } from "@/lib/api/cors";
import { requireRequestUser } from "@/lib/api/request-auth";
import {
  DEFAULT_CASH_DISCOUNT_CUSTOMER_SCOPE,
  getCashDiscountCustomerScopeOrDefault,
  getCashDiscountCustomerScopesByCompany,
} from "@/lib/cash-discount-customer-scope";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { hashSecret, connectorSupportsReliableActiveCompany, TALLY_CONNECTION_SELECT, type TallyConnectionRow } from "@/lib/tally/connections";
import { resolveCollectionsTallyTarget } from "@/lib/tally/browser-scope";

function bearerToken(request: Request) {
  return request.headers.get("x-bridge-token") ??
    request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ??
    "";
}

export function OPTIONS(request: Request) {
  return optionsWithCors(request);
}

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const role = String(body.role ?? "");
    const connectionId = String(body.connectionId ?? "").trim();
    if (!connectionId || !["browser", "connector"].includes(role)) {
      return jsonWithCors(request, { error: "A valid live-session role and connection are required." }, { status: 400 });
    }

    const supabase = createSupabaseAdminClient();
    if (role === "browser") {
      const user = await requireRequestUser(request);
      if (!user) return jsonWithCors(request, { error: "Unauthorized" }, { status: 401 });
      const companyName = String(body.companyName ?? "").trim();
      const skipCustomerScope = body.skipCustomerScope === true;
      const [resolved, customerScope] = await Promise.all([
        resolveCollectionsTallyTarget(request, user.id, connectionId, companyName || null, {
          requireOnline: Boolean(companyName),
        }).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : "";
          if (/pair this browser/i.test(msg)) return { authError: 403 as const, message: "Pair this browser with its own Tally connector." };
          if (/offline|guid is missing|ambiguous|identity changed|could not be resolved/i.test(msg)) {
            return { authError: 409 as const, message: msg };
          }
          throw err;
        }),
        skipCustomerScope
          ? Promise.resolve(null)
          : companyName
            ? getCashDiscountCustomerScopeOrDefault({ ownerUserId: user.id, connectionId, companyName })
            : getCashDiscountCustomerScopesByCompany({ ownerUserId: user.id, connectionId }),
      ]);
      if ("authError" in resolved) {
        return jsonWithCors(request, { error: resolved.message }, { status: resolved.authError });
      }
      if (!connectorSupportsReliableActiveCompany(resolved.bridgeVersion)) {
        return jsonWithCors(request, { error: "Connector update required: install version 0.1.58 or later and re-pair this PC." }, { status: 426 });
      }
      const target = companyName && resolved.companyDatasetId && resolved.companyGuid
        ? {
            installationId: resolved.installationId,
            companyDatasetId: resolved.companyDatasetId,
            connectionId: resolved.connectionId,
            sessionGeneration: resolved.sessionGeneration,
            companyGuid: resolved.companyGuid,
            companyName,
          }
        : null;
      return jsonWithCors(request, {
        authenticated: true,
        ownerUserId: user.id,
        connectionId,
        installationId: resolved.installationId,
        sessionGeneration: resolved.sessionGeneration,
        bridgeVersion: resolved.bridgeVersion,
        target,
        customerScope: companyName ? customerScope : null,
        customerScopes: companyName ? null : customerScope,
        defaultCustomerScope: DEFAULT_CASH_DISCOUNT_CUSTOMER_SCOPE,
      });
    }

    const token = bearerToken(request);
    if (!token) return jsonWithCors(request, { error: "Bridge token is required." }, { status: 401 });
    const { data, error } = await supabase
      .from("tally_connections")
      .select(TALLY_CONNECTION_SELECT)
      .eq("id", connectionId)
      .maybeSingle();
    if (error) throw error;
    const connection = data as unknown as TallyConnectionRow | null;
    if (!connection || connection.revoked_at) {
      return jsonWithCors(request, { error: "This connector session is no longer active." }, { status: 409 });
    }
    if (!connection.bridge_token_hash || hashSecret(token) !== connection.bridge_token_hash) {
      return jsonWithCors(request, { error: "Invalid bridge token." }, { status: 401 });
    }
    if (!connectorSupportsReliableActiveCompany(connection.bridge_version)) return jsonWithCors(request, { error: "Connector update required: version 0.1.58 or later." }, { status: 426 });
    return jsonWithCors(request, {
      authenticated: true,
      ownerUserId: connection.owner_user_id,
      connectionId: connection.id,
      installationId: connection.installation_ref,
      sessionGeneration: connection.session_generation,
      bridgeVersion: connection.bridge_version,
    });
  } catch (error) {
    console.error("Error in POST /api/tally/live/session:", error);
    return jsonWithCors(request, { error: "Could not authenticate the live Tally session." }, { status: 500 });
  }
}
