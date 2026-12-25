import { jsonWithCors, optionsWithCors } from "@/lib/api/cors";
import { requireRequestUser } from "@/lib/api/request-auth";
import { followupsEnabledFor } from "@/lib/followups/access";
import {
  FOLLOWUP_TERMS_MIGRATION_FILE,
  getFollowupPaymentTermSettings,
  normalizeFollowupPaymentTermSettings,
  saveFollowupPaymentTermSettings,
} from "@/lib/followups/term-settings";

export function OPTIONS(request: Request) {
  return optionsWithCors(request);
}

async function authorize(request: Request) {
  const user = await requireRequestUser(request);
  if (!user) return { response: jsonWithCors(request, { error: "Unauthorized" }, { status: 401 }) };
  if (!followupsEnabledFor(user.id)) return { response: jsonWithCors(request, { error: "Not found." }, { status: 404 }) };
  return { user };
}

export async function GET(request: Request) {
  try {
    const auth = await authorize(request);
    if (!auth.user) return auth.response;
    const companyName = String(new URL(request.url).searchParams.get("companyName") ?? "").trim();
    if (!companyName) {
      return jsonWithCors(request, { error: "Company name is required." }, { status: 400 });
    }
    const loaded = await getFollowupPaymentTermSettings({
      ownerUserId: auth.user.id,
      companyName,
    });
    return jsonWithCors(request, {
      settings: loaded.settings,
      storage: loaded.storage,
    });
  } catch (error) {
    console.error("GET /api/settings/followup-payment-terms", error);
    return jsonWithCors(request, { error: "Could not load payment follow-up term settings." }, { status: 500 });
  }
}

export async function PUT(request: Request) {
  try {
    const auth = await authorize(request);
    if (!auth.user) return auth.response;
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const companyName = String(body.companyName ?? "").trim();
    if (!companyName) {
      return jsonWithCors(request, { error: "Company name is required." }, { status: 400 });
    }
    const saved = await saveFollowupPaymentTermSettings({
      ownerUserId: auth.user.id,
      companyName,
      settings: normalizeFollowupPaymentTermSettings(body.settings),
    });
    return jsonWithCors(request, {
      success: true,
      settings: saved.settings,
      storage: saved.storage,
      ...(saved.migrationRequired ? { migrationFile: FOLLOWUP_TERMS_MIGRATION_FILE } : {}),
    });
  } catch (error) {
    const status = (error as { status?: number } | null)?.status;
    if (status === 409) {
      return jsonWithCors(request, {
        error: error instanceof Error ? error.message : "Migration required.",
        migrationRequired: true,
        migrationFile: FOLLOWUP_TERMS_MIGRATION_FILE,
      }, { status: 409 });
    }
    console.error("PUT /api/settings/followup-payment-terms", error);
    return jsonWithCors(request, { error: "Could not save payment follow-up term settings." }, { status: 500 });
  }
}
