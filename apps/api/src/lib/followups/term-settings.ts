import fs from "node:fs";
import path from "node:path";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

export type RegularCreditDueDateSource =
  | "tally_or_default"
  | "always_default"
  | "always_tally";

export type FollowupCategoryRule = {
  /** Days relative to invoice date (-1 = day before, 0 = invoice date, 30 = 30 days after). */
  dueDaysOffset: number;
  /** Extra days after the due date before follow-up starts (0 = starts the day after due date). */
  graceDays: number;
  /** Optional saved reminder plan UUID to pre-select when starting reminders for this type. */
  defaultPlanId: string | null;
};

export type FollowupPaymentTermSettings = {
  regularCreditDueDateSource: RegularCreditDueDateSource;
  advance_rtgs: FollowupCategoryRule;
  same_day_rtgs: FollowupCategoryRule;
  regular_credit: FollowupCategoryRule;
};

export const FOLLOWUP_TERMS_MIGRATION_FILE =
  "supabase/migrations/20261225163000_followup_payment_term_settings.sql";

export const DEFAULT_FOLLOWUP_PAYMENT_TERM_SETTINGS: FollowupPaymentTermSettings = {
  regularCreditDueDateSource: "tally_or_default",
  advance_rtgs: { dueDaysOffset: -1, graceDays: 0, defaultPlanId: null },
  same_day_rtgs: { dueDaysOffset: 0, graceDays: 0, defaultPlanId: null },
  regular_credit: { dueDaysOffset: 30, graceDays: 0, defaultPlanId: null },
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function clampInt(value: unknown, fallback: number, min: number, max: number) {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function normalizeRule(
  input: unknown,
  fallback: FollowupCategoryRule,
  minOffset: number,
  maxOffset: number
): FollowupCategoryRule {
  const rec = input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
  const rawPlan = typeof rec.defaultPlanId === "string" ? rec.defaultPlanId.trim() : "";
  return {
    dueDaysOffset: clampInt(rec.dueDaysOffset, fallback.dueDaysOffset, minOffset, maxOffset),
    graceDays: clampInt(rec.graceDays, fallback.graceDays, 0, 90),
    defaultPlanId: rawPlan && UUID_RE.test(rawPlan) ? rawPlan : null,
  };
}

export function normalizeFollowupPaymentTermSettings(input: unknown): FollowupPaymentTermSettings {
  const rec = input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
  const source: RegularCreditDueDateSource =
    rec.regularCreditDueDateSource === "always_default" ||
    rec.regularCreditDueDateSource === "always_tally" ||
    rec.regularCreditDueDateSource === "tally_or_default"
      ? rec.regularCreditDueDateSource
      : DEFAULT_FOLLOWUP_PAYMENT_TERM_SETTINGS.regularCreditDueDateSource;

  return {
    regularCreditDueDateSource: source,
    advance_rtgs: normalizeRule(rec.advance_rtgs, DEFAULT_FOLLOWUP_PAYMENT_TERM_SETTINGS.advance_rtgs, -30, 90),
    same_day_rtgs: normalizeRule(rec.same_day_rtgs, DEFAULT_FOLLOWUP_PAYMENT_TERM_SETTINGS.same_day_rtgs, -30, 90),
    regular_credit: normalizeRule(rec.regular_credit, DEFAULT_FOLLOWUP_PAYMENT_TERM_SETTINGS.regular_credit, 0, 365),
  };
}

function companyNameKey(companyName: string) {
  return companyName.trim().toLowerCase().replace(/\s+/g, " ");
}

function isSchemaMissingError(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const rec = error as Record<string, unknown>;
  const text = [rec.message, rec.details, rec.hint, rec.code]
    .filter((value): value is string => typeof value === "string")
    .join(" ");
  return /followup_payment_term_settings|42P01|PGRST205|does not exist|schema cache/i.test(text);
}

// Local development fallback so settings work immediately before the Supabase
// migration is applied; production always persists to Supabase.
function localFallbackPath() {
  return path.join(process.cwd(), ".local-followup-payment-terms.json");
}

function readLocalFallback(ownerUserId: string, companyKey: string): FollowupPaymentTermSettings | null {
  if (process.env.NODE_ENV === "production") return null;
  try {
    const raw = JSON.parse(fs.readFileSync(localFallbackPath(), "utf8")) as Record<string, unknown>;
    const key = `${ownerUserId}::${companyKey}`;
    return key in raw ? normalizeFollowupPaymentTermSettings(raw[key]) : null;
  } catch {
    return null;
  }
}

function writeLocalFallback(ownerUserId: string, companyKey: string, settings: FollowupPaymentTermSettings) {
  if (process.env.NODE_ENV === "production") return false;
  let store: Record<string, unknown> = {};
  try {
    store = JSON.parse(fs.readFileSync(localFallbackPath(), "utf8")) as Record<string, unknown>;
  } catch {
    store = {};
  }
  store[`${ownerUserId}::${companyKey}`] = settings;
  fs.writeFileSync(localFallbackPath(), JSON.stringify(store, null, 2));
  return true;
}

export async function getFollowupPaymentTermSettings(params: {
  ownerUserId: string;
  companyName: string;
}): Promise<{ settings: FollowupPaymentTermSettings; storage: "supabase" | "local_fallback" | "default" }> {
  const key = companyNameKey(params.companyName);
  if (!key) return { settings: { ...DEFAULT_FOLLOWUP_PAYMENT_TERM_SETTINGS }, storage: "default" };
  try {
    const supabase = createSupabaseAdminClient();
    const { data, error } = await supabase
      .from("followup_payment_term_settings")
      .select("settings")
      .eq("owner_user_id", params.ownerUserId)
      .eq("company_name_key", key)
      .maybeSingle();
    if (error) throw error;
    if (!data?.settings) {
      return { settings: { ...DEFAULT_FOLLOWUP_PAYMENT_TERM_SETTINGS }, storage: "supabase" };
    }
    return {
      settings: normalizeFollowupPaymentTermSettings(data.settings),
      storage: "supabase",
    };
  } catch (error) {
    if (isSchemaMissingError(error)) {
      const local = readLocalFallback(params.ownerUserId, key);
      return {
        settings: local ?? { ...DEFAULT_FOLLOWUP_PAYMENT_TERM_SETTINGS },
        storage: local ? "local_fallback" : "default",
      };
    }
    throw error;
  }
}

export async function saveFollowupPaymentTermSettings(params: {
  ownerUserId: string;
  companyName: string;
  settings: FollowupPaymentTermSettings;
}): Promise<{ settings: FollowupPaymentTermSettings; storage: "supabase" | "local_fallback"; migrationRequired?: boolean }> {
  const normalized = normalizeFollowupPaymentTermSettings(params.settings);
  const key = companyNameKey(params.companyName);
  try {
    const supabase = createSupabaseAdminClient();
    const { error } = await supabase
      .from("followup_payment_term_settings")
      .upsert(
        {
          owner_user_id: params.ownerUserId,
          company_name_key: key,
          company_name: params.companyName.trim(),
          settings: normalized,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "owner_user_id,company_name_key" }
      );
    if (error) throw error;
    return { settings: normalized, storage: "supabase" };
  } catch (error) {
    if (isSchemaMissingError(error)) {
      if (writeLocalFallback(params.ownerUserId, key, normalized)) {
        return { settings: normalized, storage: "local_fallback", migrationRequired: true };
      }
      const err = new Error(`Follow-up payment term settings table is not installed. Apply ${FOLLOWUP_TERMS_MIGRATION_FILE}.`);
      (err as Error & { status?: number }).status = 409;
      throw err;
    }
    throw error;
  }
}
