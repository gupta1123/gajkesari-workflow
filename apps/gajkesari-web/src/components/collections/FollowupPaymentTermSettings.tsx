"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api-client";
import { clearLiveDashboardCache } from "@/lib/cash-discount-live-dashboard";

export type RegularCreditDueDateSource =
  | "tally_or_default"
  | "always_default"
  | "always_tally";

export type FollowupCategoryRule = {
  dueDaysOffset: number;
  graceDays: number;
  defaultPlanId: string | null;
};

export type FollowupPaymentTermSettings = {
  regularCreditDueDateSource: RegularCreditDueDateSource;
  advance_rtgs: FollowupCategoryRule;
  same_day_rtgs: FollowupCategoryRule;
  regular_credit: FollowupCategoryRule;
};

type PlanOption = { id: string; name: string };

const DEFAULTS: FollowupPaymentTermSettings = {
  regularCreditDueDateSource: "tally_or_default",
  advance_rtgs: { dueDaysOffset: -1, graceDays: 0, defaultPlanId: null },
  same_day_rtgs: { dueDaysOffset: 0, graceDays: 0, defaultPlanId: null },
  regular_credit: { dueDaysOffset: 30, graceDays: 0, defaultPlanId: null },
};

const cardStyle: React.CSSProperties = {
  border: "1px solid #e5ddd0",
  borderRadius: 12,
  background: "#fff",
  padding: "16px 18px",
  marginBottom: 12,
};

const rowGridStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
  gap: 12,
  marginTop: 12,
};

const fieldLabelStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 5,
  fontSize: 12,
  color: "#5f564c",
};

const inputStyle: React.CSSProperties = {
  height: 36,
  borderRadius: 8,
  border: "1px solid #d9cfc0",
  padding: "0 10px",
  fontSize: 13,
  color: "#221d18",
  background: "#fff",
};

function clampNumber(value: string, fallback: number, min: number, max: number) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function FollowupPaymentTermSettingsPanel({
  company,
}: {
  company: { connectionId: string; companyName: string };
}) {
  const [saved, setSaved] = useState<FollowupPaymentTermSettings>(DEFAULTS);
  const [draft, setDraft] = useState<FollowupPaymentTermSettings>(DEFAULTS);
  const [plans, setPlans] = useState<PlanOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "warn" | "err"; text: string } | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setNotice(null);
    try {
      const [termsRes, plansRes] = await Promise.all([
        apiFetch(
          `/api/settings/followup-payment-terms?companyName=${encodeURIComponent(company.companyName)}`,
          { cache: "no-store", signal }
        ),
        apiFetch("/api/settings/payment-reminders", { cache: "no-store", signal }).catch(() => null),
      ]);
      if (signal?.aborted) return;
      if (termsRes.ok) {
        const data = (await termsRes.json()) as { settings?: FollowupPaymentTermSettings };
        const loaded = data.settings ?? DEFAULTS;
        setSaved(loaded);
        setDraft(loaded);
      } else if (termsRes.status !== 404) {
        const err = (await termsRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error || "Could not load payment follow-up term settings.");
      }
      if (plansRes && plansRes.ok) {
        const p = (await plansRes.json()) as { plans?: PlanOption[] };
        setPlans(Array.isArray(p.plans) ? p.plans : []);
      }
    } catch (error) {
      if (!signal?.aborted) {
        setNotice({
          tone: "err",
          text: error instanceof Error ? error.message : "Could not load payment term settings.",
        });
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [company.companyName]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);

  const patchRule = (
    key: "advance_rtgs" | "same_day_rtgs" | "regular_credit",
    change: Partial<FollowupCategoryRule>
  ) => {
    setDraft((prev) => ({
      ...prev,
      [key]: { ...prev[key], ...change },
    }));
  };

  const save = async () => {
    setSaving(true);
    setNotice(null);
    try {
      const res = await apiFetch("/api/settings/followup-payment-terms", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          companyName: company.companyName,
          settings: draft,
        }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        settings?: FollowupPaymentTermSettings;
        error?: string;
        storage?: string;
      };
      if (!res.ok) throw new Error(payload.error || "Could not save settings.");
      const next = payload.settings ?? draft;
      setSaved(next);
      setDraft(next);
      clearLiveDashboardCache(company.connectionId, company.companyName);
      setNotice({
        tone: "ok",
        text: "Saved. Payment Follow-ups will use these due date and reminder rules on next refresh.",
      });
    } catch (error) {
      setNotice({
        tone: "err",
        text: error instanceof Error ? error.message : "Could not save settings.",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="set-body">
      {notice && <div className={`alert ${notice.tone}`}>{notice.text}</div>}

      <section className="set-block">
        <h3 style={{ marginBottom: 4 }}>Payment Follow-ups — due dates &amp; reminder rules</h3>
        <p className="muted" style={{ fontSize: 12.5, margin: "0 0 14px" }}>
          Control when invoices become due for reminders and which reminder plan is pre-selected for each payment type.
          These settings only affect Payment Follow-ups (never Cash Discount debit notes).
        </p>

        {/* 1. Regular credit */}
        <div style={cardStyle}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
            <b style={{ fontSize: 14, color: "#221d18" }}>Regular credit</b>
            <span style={{ fontSize: 11.5, color: "#756b60" }}>Invoices without an RTGS phrase in narration</span>
          </div>
          <div style={{ marginTop: 12 }}>
            <label style={fieldLabelStyle}>
              <span>How to pick the due date</span>
              <select
                style={inputStyle}
                disabled={loading}
                value={draft.regularCreditDueDateSource}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    regularCreditDueDateSource: e.target.value as RegularCreditDueDateSource,
                  }))
                }
              >
                <option value="tally_or_default">
                  Use Tally credit days when set, otherwise use default days (Recommended)
                </option>
                <option value="always_default">Always use default credit days (ignore Tally due date)</option>
                <option value="always_tally">Always use Tally due date (even 0-day bills)</option>
              </select>
            </label>
          </div>
          <div style={rowGridStyle}>
            <label style={fieldLabelStyle}>
              <span>Default credit days</span>
              <input
                type="number"
                min={0}
                max={365}
                style={inputStyle}
                disabled={loading}
                value={draft.regular_credit.dueDaysOffset}
                onChange={(e) =>
                  patchRule("regular_credit", {
                    dueDaysOffset: clampNumber(e.target.value, 30, 0, 365),
                  })
                }
              />
            </label>
            <label style={fieldLabelStyle}>
              <span>Grace days before reminding</span>
              <input
                type="number"
                min={0}
                max={90}
                style={inputStyle}
                disabled={loading}
                value={draft.regular_credit.graceDays}
                onChange={(e) =>
                  patchRule("regular_credit", {
                    graceDays: clampNumber(e.target.value, 0, 0, 90),
                  })
                }
              />
            </label>
            <label style={fieldLabelStyle}>
              <span>Default reminder plan</span>
              <select
                style={inputStyle}
                disabled={loading}
                value={draft.regular_credit.defaultPlanId ?? ""}
                onChange={(e) =>
                  patchRule("regular_credit", { defaultPlanId: e.target.value || null })
                }
              >
                <option value="">Standard (built-in)</option>
                {plans.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
          </div>
        </div>

        {/* 2. Same day RTGS (1%) */}
        <div style={cardStyle}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
            <b style={{ fontSize: 14, color: "#221d18" }}>Same day RTGS (1%)</b>
            <span style={{ fontSize: 11.5, color: "#756b60" }}>Narration includes SAME DAY RTGS</span>
          </div>
          <div style={rowGridStyle}>
            <label style={fieldLabelStyle}>
              <span>Due days from invoice date</span>
              <input
                type="number"
                min={-30}
                max={90}
                style={inputStyle}
                disabled={loading}
                value={draft.same_day_rtgs.dueDaysOffset}
                onChange={(e) =>
                  patchRule("same_day_rtgs", {
                    dueDaysOffset: clampNumber(e.target.value, 0, -30, 90),
                  })
                }
              />
            </label>
            <label style={fieldLabelStyle}>
              <span>Grace days before reminding</span>
              <input
                type="number"
                min={0}
                max={90}
                style={inputStyle}
                disabled={loading}
                value={draft.same_day_rtgs.graceDays}
                onChange={(e) =>
                  patchRule("same_day_rtgs", {
                    graceDays: clampNumber(e.target.value, 0, 0, 90),
                  })
                }
              />
            </label>
            <label style={fieldLabelStyle}>
              <span>Default reminder plan</span>
              <select
                style={inputStyle}
                disabled={loading}
                value={draft.same_day_rtgs.defaultPlanId ?? ""}
                onChange={(e) =>
                  patchRule("same_day_rtgs", { defaultPlanId: e.target.value || null })
                }
              >
                <option value="">Standard (built-in)</option>
                {plans.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
          </div>
        </div>

        {/* 3. Advance RTGS (1.5%) */}
        <div style={cardStyle}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
            <b style={{ fontSize: 14, color: "#221d18" }}>Advance RTGS (1.5%)</b>
            <span style={{ fontSize: 11.5, color: "#756b60" }}>Narration includes ADVANCE RTGS</span>
          </div>
          <div style={rowGridStyle}>
            <label style={fieldLabelStyle}>
              <span>Due days from invoice date (-1 = day before)</span>
              <input
                type="number"
                min={-30}
                max={90}
                style={inputStyle}
                disabled={loading}
                value={draft.advance_rtgs.dueDaysOffset}
                onChange={(e) =>
                  patchRule("advance_rtgs", {
                    dueDaysOffset: clampNumber(e.target.value, -1, -30, 90),
                  })
                }
              />
            </label>
            <label style={fieldLabelStyle}>
              <span>Grace days before reminding</span>
              <input
                type="number"
                min={0}
                max={90}
                style={inputStyle}
                disabled={loading}
                value={draft.advance_rtgs.graceDays}
                onChange={(e) =>
                  patchRule("advance_rtgs", {
                    graceDays: clampNumber(e.target.value, 0, 0, 90),
                  })
                }
              />
            </label>
            <label style={fieldLabelStyle}>
              <span>Default reminder plan</span>
              <select
                style={inputStyle}
                disabled={loading}
                value={draft.advance_rtgs.defaultPlanId ?? ""}
                onChange={(e) =>
                  patchRule("advance_rtgs", { defaultPlanId: e.target.value || null })
                }
              >
                <option value="">Standard (built-in)</option>
                {plans.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
          </div>
        </div>
      </section>

      <section className="set-block">
        <h3 style={{ marginBottom: 4 }}>Cash Discount recovery rules (accounting)</h3>
        <p className="muted" style={{ fontSize: 12, margin: "0 0 10px" }}>
          Debit note calculations always follow these fixed accounting rules.
        </p>
        <table className="ratetable">
          <thead>
            <tr>
              <th>Payment type</th>
              <th>Discount</th>
              <th>When it applies</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><b>RTGS advance</b></td>
              <td className="rate">1.5%</td>
              <td>Narration says ADVANCE RTGS (payment required before invoice date).</td>
            </tr>
            <tr>
              <td><b>RTGS same day</b></td>
              <td className="rate">1%</td>
              <td>Narration says SAME DAY RTGS (payment required on invoice date).</td>
            </tr>
          </tbody>
        </table>
      </section>

      <div className="stickybar" role="region" aria-label="Save payment term settings">
        <span className="status">{dirty ? "You have unsaved changes." : "All changes saved."}</span>
        <span style={{ flex: 1 }} />
        {dirty && (
          <button
            className="btn lg"
            disabled={saving}
            onClick={() => {
              setDraft(saved);
              setNotice(null);
            }}
          >
            Discard
          </button>
        )}
        <button className="btn lg primary" disabled={saving || loading || !dirty} onClick={() => void save()}>
          {saving ? "Saving…" : "Save payment terms"}
        </button>
      </div>
    </div>
  );
}
