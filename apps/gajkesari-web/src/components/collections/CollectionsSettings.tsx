"use client";

import { useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";
import { apiFetch } from "@/lib/api-client";
import { runCashDiscountLiveRequest } from "@/lib/cash-discount-live";
import { clearLiveDashboardCache } from "@/lib/cash-discount-live-dashboard";
import { resolveScopedLedgers, type ScopeMaster } from "@/lib/cash-discount-scope-ledgers";
import { resolveTallyConnectionId } from "@/lib/resolve-tally-connection";
import { FollowupPaymentTermSettingsPanel } from "./FollowupPaymentTermSettings";
import { PaymentReminderSettings } from "./PaymentReminderSettings";
import "./followups.css";

type Company = { id: string; connectionId: string; companyName: string; financialYear: string };
type Scope = {
  mode: "automatic" | "custom" | "strict";
  selectedGroupNames: string[];
  includeNestedGroups: boolean;
  detectSalesLinkedExceptions: boolean;
  excludedGroupNames: string[];
  excludedLedgerNames: string[];
};
export type Section = "customers" | "reminders" | "rules";
type State = "in" | "out" | "none";

const DEFAULT_SCOPE: Scope = {
  mode: "automatic", selectedGroupNames: ["Sundry Debtors"], includeNestedGroups: true,
  detectSalesLinkedExceptions: true, excludedGroupNames: [], excludedLedgerNames: [],
};

const key = (value: string | null | undefined) => String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const sameSet = (a: string[], b: string[]) => {
  if (a.length !== b.length) return false;
  const setB = new Set(b.map(key));
  return a.every((name) => setB.has(key(name)));
};
const LEDGER_CAP = 100;
const LEDGER_PAGE_STEP = 200;

function push<T>(map: Map<string, T[]>, k: string, value: T) {
  const list = map.get(k);
  if (list) list.push(value); else map.set(k, [value]);
}

function CustomerScope({ company }: { company: Company }) {
  const [saved, setSaved] = useState<Scope>(DEFAULT_SCOPE);
  const [scope, setScope] = useState<Scope>(DEFAULT_SCOPE);
  const [groups, setGroups] = useState<ScopeMaster[]>([]);
  const [ledgers, setLedgers] = useState<ScopeMaster[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [showLedgers, setShowLedgers] = useState<Set<string>>(new Set());
  const [shownCaps, setShownCaps] = useState<Record<string, number>>({});
  const [notice, setNotice] = useState<{ tone: "ok" | "warn" | "err"; text: string } | null>(null);

  const query = useMemo(() => new URLSearchParams({ connectionId: company.connectionId, companyName: company.companyName }).toString(), [company]);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      setLoading(true);
      setNotice(null);
      const scopeTask = apiFetch(`/api/settings/cash-discount-customer-scope?${query}`, { cache: "no-store", signal: controller.signal })
        .then(async (response) => {
          // 409: the scope table is not installed yet, so the default applies.
          if (!response.ok && response.status !== 409) throw new Error("Could not load the saved customer choices.");
          const loaded: Scope = response.status === 409 ? DEFAULT_SCOPE : { ...DEFAULT_SCOPE, ...((await response.json()).settings ?? {}) };
          if (!controller.signal.aborted) { setSaved(loaded); setScope(loaded); }
        })
        .catch((error) => {
          if (!controller.signal.aborted) {
            setNotice({ tone: "err", text: error instanceof Error ? error.message : "Could not load the saved customer choices." });
          }
        });
      const mastersTask = runCashDiscountLiveRequest<{ ledgers?: ScopeMaster[]; groups?: ScopeMaster[] }>({
        connectionId: company.connectionId, companyName: company.companyName, financialYear: company.financialYear,
        signal: controller.signal,
        operation: "ledger_masters", payload: { requestedMasterTypes: ["ledger", "group"], fieldProfile: "collections" },
      })
        .then((masters) => {
          if (!controller.signal.aborted) { setGroups(masters.groups ?? []); setLedgers(masters.ledgers ?? []); }
        })
        .catch((error) => {
          if (!controller.signal.aborted) {
            setNotice({ tone: "warn", text: `Tally's groups could not be read (${error instanceof Error ? error.message : "unknown error"}). Your saved choices still apply.` });
          }
        });
      await Promise.all([scopeTask, mastersTask]);
      if (!controller.signal.aborted) setLoading(false);
    })();
    return () => { controller.abort(); };
  }, [query, company]);

  // The group tree: parents, children, the ledgers directly inside each group, and ledger totals.
  const tree = useMemo(() => {
    const byKey = new Map<string, ScopeMaster>();
    for (const g of groups) byKey.set(key(g.name), g);
    const children = new Map<string, string[]>();
    const ledgersIn = new Map<string, ScopeMaster[]>();
    const roots: string[] = [];
    for (const g of groups) {
      const k = key(g.name);
      const p = key(g.parent);
      if (p && p !== k && byKey.has(p)) push(children, p, k); else roots.push(k);
    }
    for (const l of ledgers) push(ledgersIn, key(l.parent), l);
    const totals = new Map<string, number>();
    const total = (k: string, seen = new Set<string>()): number => {
      if (totals.has(k)) return totals.get(k)!;
      if (seen.has(k)) return 0;
      seen.add(k);
      const sum = (ledgersIn.get(k)?.length ?? 0) + (children.get(k) ?? []).reduce((n, c) => n + total(c, seen), 0);
      totals.set(k, sum);
      return sum;
    };
    for (const g of groups) total(key(g.name));
    return { byKey, children, ledgersIn, roots, totals };
  }, [groups, ledgers]);

  const descend = useCallback((names: string[], nested: boolean) => {
    const result = new Set(names.map(key));
    if (!nested) return result;
    const queue = [...result];
    while (queue.length) for (const child of tree.children.get(queue.pop()!) ?? []) if (!result.has(child)) { result.add(child); queue.push(child); }
    return result;
  }, [tree]);

  const outLedgers = useMemo(() => new Set(scope.excludedLedgerNames.map(key)), [scope.excludedLedgerNames]);
  const inSet = useMemo(() => descend(scope.selectedGroupNames, scope.includeNestedGroups), [descend, scope.selectedGroupNames, scope.includeNestedGroups]);
  const outSet = useMemo(() => descend(scope.excludedGroupNames, scope.includeNestedGroups), [descend, scope.excludedGroupNames, scope.includeNestedGroups]);
  const pickedKeys = useMemo(() => new Set(scope.selectedGroupNames.map(key)), [scope.selectedGroupNames]);
  const leftKeys = useMemo(() => new Set(scope.excludedGroupNames.map(key)), [scope.excludedGroupNames]);

  const groupState = (k: string): State => (outSet.has(k) ? "out" : inSet.has(k) ? "in" : "none");
  const ledgerState = (l: ScopeMaster): State => {
    const parent = key(l.parent);
    if (outLedgers.has(key(l.name)) || outSet.has(parent)) return "out";
    return inSet.has(parent) ? "in" : "none";
  };

  // Open the chosen groups once the tree is known, so the page starts on the customers.
  useEffect(() => {
    if (groups.length) setOpen(new Set(groups.filter((g) => tree.children.has(key(g.name))).map((g) => key(g.name))));
  }, [groups, tree]);

  const matched = useMemo(
    () => (ledgers.length ? resolveScopedLedgers({ groups, ledgers }, scope) : null),
    [groups, ledgers, scope]
  );

  const deferredSearch = useDeferredValue(search);
  const needle = deferredSearch.trim().toLowerCase();
  // With a search: which groups to show, and the ledgers / groups that match it.
  const found = useMemo(() => {
    if (!needle) return null;
    const show = new Set<string>();
    const below = new Set<string>();
    const walk = (k: string, seen: Set<string>): boolean => {
      if (seen.has(k)) return false;
      seen.add(k);
      const own = (tree.byKey.get(k)?.name ?? "").toLowerCase().includes(needle);
      const ledgerHit = (tree.ledgersIn.get(k) ?? []).some((l) => l.name.toLowerCase().includes(needle));
      let childHit = false;
      for (const c of tree.children.get(k) ?? []) if (walk(c, seen)) childHit = true;
      if (own || ledgerHit || childHit) show.add(k);
      if (ledgerHit || childHit) below.add(k);
      return own || ledgerHit || childHit;
    };
    for (const root of tree.roots) walk(root, new Set());
    const groupHits = groups.filter((g) => g.name.toLowerCase().includes(needle)).map((g) => g.name);
    const ledgerHits = (matched ?? []).filter((l) => l.name.toLowerCase().includes(needle)).map((l) => l.name);
    return { show, below, groupHits, ledgerHits };
  }, [needle, tree, groups, matched]);

  // Every Tally group is shown, so the whole tree is visible before anything is picked.
  const rootKeys = tree.roots;

  // Groups that hold a chosen group somewhere below them.
  const holdsPick = useMemo(() => {
    const result = new Set<string>();
    for (const name of scope.selectedGroupNames) {
      let cur = key(tree.byKey.get(key(name))?.parent);
      for (let i = 0; cur && tree.byKey.has(cur) && i < 16 && !result.has(cur); i++) { result.add(cur); cur = key(tree.byKey.get(cur)!.parent); }
    }
    return result;
  }, [tree, scope.selectedGroupNames]);

  const pathOf = (k: string) => {
    const trail: string[] = [];
    let cur = key(tree.byKey.get(k)?.parent);
    for (let i = 0; cur && tree.byKey.has(cur) && i < 12; i++) { trail.unshift(tree.byKey.get(cur)!.name); cur = key(tree.byKey.get(cur)!.parent); }
    return trail.join(" › ");
  };

  const dirty = !sameSet(scope.selectedGroupNames, saved.selectedGroupNames) || !sameSet(scope.excludedGroupNames, saved.excludedGroupNames)
    || !sameSet(scope.excludedLedgerNames, saved.excludedLedgerNames) || scope.mode !== saved.mode || scope.includeNestedGroups !== saved.includeNestedGroups;

  const chooseGroup = (name: string, choice: "count" | "leave") => setScope((cur) => {
    const k = key(name);
    const without = (list: string[]) => list.filter((n) => key(n) !== k);
    const wasCount = cur.selectedGroupNames.some((n) => key(n) === k);
    const wasLeave = cur.excludedGroupNames.some((n) => key(n) === k);
    return {
      ...cur,
      selectedGroupNames: choice === "count" && !wasCount ? [...without(cur.selectedGroupNames), name] : without(cur.selectedGroupNames),
      excludedGroupNames: choice === "leave" && !wasLeave ? [...without(cur.excludedGroupNames), name] : without(cur.excludedGroupNames),
    };
  });
  const toggleGroup = (name: string) => setScope((cur) => {
    const k = key(name);
    const without = (list: string[]) => list.filter((n) => key(n) !== k);
    const picked = cur.selectedGroupNames.some((n) => key(n) === k);
    const left = cur.excludedGroupNames.some((n) => key(n) === k);
    if (outSet.has(k) ? !left : inSet.has(k)) {
      // Checked now: untick it. If an ancestor is also included, removing only
      // from selectedGroupNames leaves it inherited, so explicitly exclude it.
      const remainingSelected = without(cur.selectedGroupNames);
      const stillInherited = cur.includeNestedGroups && descend(remainingSelected, true).has(k);
      if (picked && !stillInherited) {
        return { ...cur, selectedGroupNames: remainingSelected };
      }
      return {
        ...cur,
        selectedGroupNames: remainingSelected,
        excludedGroupNames: [...without(cur.excludedGroupNames), name],
      };
    }
    return { ...cur, excludedGroupNames: without(cur.excludedGroupNames), selectedGroupNames: inSet.has(k) ? cur.selectedGroupNames : [...cur.selectedGroupNames, name] };
  });
  const setGroups_ = (names: string[], choice: "count" | "leave") => setScope((cur) => {
    const ks = new Set(names.map(key));
    const without = (list: string[]) => list.filter((n) => !ks.has(key(n)));
    return {
      ...cur,
      selectedGroupNames: choice === "count" ? [...without(cur.selectedGroupNames), ...names] : without(cur.selectedGroupNames),
      excludedGroupNames: choice === "leave" ? [...without(cur.excludedGroupNames), ...names] : without(cur.excludedGroupNames),
    };
  });
  const leaveLedgers = (names: string[]) => setScope((cur) => ({ ...cur, excludedLedgerNames: [...new Set([...cur.excludedLedgerNames, ...names])] }));
  const countLedger = (name: string) => setScope((cur) => ({ ...cur, excludedLedgerNames: cur.excludedLedgerNames.filter((n) => key(n) !== key(name)) }));

  const toggleOpen = (k: string) => setOpen((cur) => { const next = new Set(cur); if (!next.delete(k)) next.add(k); return next; });

  const save = async () => {
    if (!scope.selectedGroupNames.length) return setNotice({ tone: "err", text: "Choose at least one group to count as customers." });
    setSaving(true);
    setNotice(null);
    try {
      const response = await apiFetch("/api/settings/cash-discount-customer-scope", {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ connectionId: company.connectionId, companyName: company.companyName, settings: scope }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || "Could not save.");
      setSaved(scope);
      clearLiveDashboardCache(company.connectionId, company.companyName);
      setNotice({ tone: "ok", text: "Saved. Cash Discounts and Payment Follow-ups use this on their next scan." });
    } catch (error) {
      setNotice({ tone: "err", text: error instanceof Error ? error.message : "Could not save." });
    } finally {
      setSaving(false);
    }
  };

  const renderGroup = (k: string, depth: number, inherited: State): React.ReactNode => {
    const group = tree.byKey.get(k);
    if (!group || (found && !found.show.has(k))) return null;
    const state = groupState(k);
    const explicitIn = pickedKeys.has(k);
    const explicitOut = leftKeys.has(k);
    const partial = state === "in" && outSet.size > 0 && [...descend([group.name], true)].some((d) => d !== k && outSet.has(d));
    const kids = tree.children.get(k) ?? [];
    const direct = tree.ledgersIn.get(k) ?? [];
    const expandable = kids.length > 0 || direct.length > 0;
    const isOpen = found ? found.show.has(k) && (found.below.has(k) || open.has(k)) : open.has(k);
    const leaf = kids.length === 0;
    const via = state === "out" && !explicitOut ? ", left out with its parent" : "";
    const shownLedgers = found ? direct.filter((l) => l.name.toLowerCase().includes(needle)) : direct;
    const limit = shownCaps[k] ?? LEDGER_CAP;
    const indent = 4 + depth * 24;
    const ownKey = `${k}::own`;
    const ownOpen = found ? found.below.has(k) : open.has(ownKey);
    const ledgerRows = (pad: number) => (
      <>
        {shownLedgers.slice(0, limit).map((l) => {
          const ls = ledgerState(l);
          return (
            <li key={`l-${l.name}`} className="trow ledger" style={{ paddingLeft: pad }}>
              <span className="chev" />
              <label className="rowtick">
                <input type="checkbox" checked={ls === "in"} disabled={ls === "none" || (ls === "out" && outSet.has(key(l.parent)))}
                  onChange={() => (ls === "in" ? leaveLedgers([l.name]) : countLedger(l.name))} />
                <span className={ls === "out" ? "struck" : ""}>{l.name}</span>
              </label>
            </li>
          );
        })}
        {shownLedgers.length > limit && (
          <li className="trow ledger" style={{ paddingLeft: pad }}>
            <span className="chev" />
            <button className="lnk" onClick={() => setShownCaps((cur) => ({ ...cur, [k]: (cur[k] ?? LEDGER_CAP) + LEDGER_PAGE_STEP }))}>
              Show {Math.min(LEDGER_PAGE_STEP, shownLedgers.length - limit).toLocaleString("en-IN")} more ({(shownLedgers.length - limit).toLocaleString("en-IN")} remaining)
            </button>
          </li>
        )}
      </>
    );
    return (
      <li key={k} className="tnode">
        <div className={`trow ${state}${state === "none" && holdsPick.has(k) ? " holds" : ""}`} style={{ paddingLeft: indent }} onClick={() => expandable && toggleOpen(k)}>
          <span className="chev" aria-hidden>{expandable ? (isOpen ? "▾" : "▸") : ""}</span>
          <input type="checkbox" aria-label={`Count ${group.name} as customers`} checked={state === "in"} disabled={state === "out" && !leftKeys.has(k)}
            onClick={(e) => e.stopPropagation()}
            ref={(el) => { if (el) el.indeterminate = partial; }} onChange={() => toggleGroup(group.name)} />
          <span className="tname">{group.name} <span className="cnt">({(tree.totals.get(k) ?? 0).toLocaleString("en-IN")}{via})</span></span>
        </div>
        {isOpen && (
          <ul className="tlist">
            {kids.map((c) => renderGroup(c, depth + 1, state))}
            {leaf && ledgerRows(indent + 24 + 22)}
            {!leaf && shownLedgers.length > 0 && (
              <li className="tnode">
                <div className="trow own" style={{ paddingLeft: indent + 24 }} onClick={() => setOpen((cur) => { const next = new Set(cur); if (!next.delete(ownKey)) next.add(ownKey); return next; })}>
                  <span className="chev" aria-hidden>{ownOpen ? "▾" : "▸"}</span>
                  <span className="tname own">Ledgers directly in {group.name} <span className="cnt">({direct.length.toLocaleString("en-IN")})</span></span>
                </div>
                {ownOpen && <ul className="tlist">{ledgerRows(indent + 48 + 22)}</ul>}
              </li>
            )}
          </ul>
        )}
      </li>
    );
  };

  return (
    <div className="set-body">
      {notice && <div className={`alert ${notice.tone}`}>{notice.text}</div>}

      <section className="set-block">
        <div className="matchnote">
          <b>{matched == null ? (loading ? "…" : "–") : matched.length.toLocaleString("en-IN")}</b>
          <span>{matched == null ? "ledgers once Tally has been read" : "ledgers are counted as customers"}</span>
        </div>
      </section>

      <section className="set-block">
        <div className="tree">
          <input type="search" aria-label="Search groups and ledgers" placeholder="Search a group or a customer" value={search} onChange={(e) => setSearch(e.target.value)} />
          {found && (found.groupHits.length > 0 || found.ledgerHits.length > 0) && (
            <div className="selbar">
              <span>{found.groupHits.length} group{found.groupHits.length === 1 ? "" : "s"} and {found.ledgerHits.length.toLocaleString("en-IN")} counted ledger{found.ledgerHits.length === 1 ? "" : "s"} match</span>
              <span className="bulk">
                {found.groupHits.length > 0 && <button className="btn" onClick={() => setGroups_(found.groupHits, "count")}>Count the groups</button>}
                {found.groupHits.length > 0 && <button className="btn" onClick={() => setGroups_(found.groupHits, "leave")}>Leave the groups out</button>}
                {found.ledgerHits.length > 0 && <button className="btn primary" onClick={() => leaveLedgers(found.ledgerHits)}>Leave out {found.ledgerHits.length.toLocaleString("en-IN")} ledgers</button>}
              </span>
            </div>
          )}
          {!needle && (
            <div className="treetools">
              <button className="lnk" onClick={() => setOpen(new Set(groups.map((g) => key(g.name))))}>Expand all groups</button>
              <button className="lnk" onClick={() => setOpen(new Set())}>Collapse all</button>
            </div>
          )}
          <ul className="tlist root">
            {rootKeys.map((k) => renderGroup(k, 0, "none"))}
            {loading && <li className="muted" style={{ fontSize: 12, padding: 8 }}>Reading groups from Tally…</li>}
            {!loading && found && found.show.size === 0 && <li className="muted" style={{ fontSize: 12, padding: 8 }}>Nothing matches “{search}”.</li>}
          </ul>
        </div>
      </section>

      <section className="set-block">
        <label className="tick">
          <input type="checkbox" checked={scope.mode === "automatic"}
            onChange={(e) => setScope({ ...scope, mode: e.target.checked ? "automatic" : saved.mode === "strict" ? "strict" : "custom", detectSalesLinkedExceptions: e.target.checked })} />
          <span>Also add ledgers that Tally sales show are customers</span>
        </label>
      </section>

      <div className="stickybar" role="region" aria-label="Save changes">
        <span className="status">{dirty ? "You have changes that are not saved." : "All changes saved."}</span>
        <span style={{ flex: 1 }} />
        {dirty && <button className="btn lg" disabled={saving} onClick={() => { setScope(saved); setNotice(null); }}>Discard</button>}
        <button className="btn lg primary" disabled={saving || loading || !dirty} onClick={() => void save()}>{saving ? "Saving…" : "Save customers"}</button>
      </div>
    </div>
  );
}

function CashDiscountRules() {
  const rows = [
    ["RTGS advance", "1.5%", "The narration says the customer paid by RTGS in advance."],
    ["RTGS same day", "1%", "The narration says the customer pays by RTGS on the invoice day."],
  ];
  return (
    <div className="set-body">
      <section className="set-block">
        <table className="ratetable">
          <thead><tr><th>Payment type</th><th>Discount</th><th>When it applies</th></tr></thead>
          <tbody>{rows.map(([type, rate, when]) => <tr key={type}><td><b>{type}</b></td><td className="rate">{rate}</td><td>{when}</td></tr>)}</tbody>
        </table>
      </section>
      <section className="set-block">
      </section>
    </div>
  );
}

export function CollectionsSettings({ initial = "customers" }: { initial?: Section }) {
  const [section, setSection] = useState<Section>(initial);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [companyId, setCompanyId] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const connectorId = await resolveTallyConnectionId();
      const response = await apiFetch(`/api/tally/companies?connectionId=${encodeURIComponent(connectorId)}`, { cache: "no-store" });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Could not load companies.");
      setCompanies(payload.companies ?? []);
      setCompanyId(payload.selectedCompanyId || payload.companies?.[0]?.id || "");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load companies.");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const company = companies.find((c) => c.id === companyId) ?? companies[0] ?? null;
  const sections: Array<[Section, string]> = [["customers", "Customers"], ["reminders", "Payment reminders"], ["rules", "Payment terms & rules"]];

  return (
    <div className="fu">
      <div className="page">
        <header className="ph">
          <div className="ph-top">
            <div className="ph-title"><h1>Settings</h1></div>
            {(section === "customers" || section === "rules") && companies.length > 1 && (
              <div className="ph-actions">
                <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "#6f655a" }}>
                  Company
                  <select className="cs" aria-label="Company" value={company?.id ?? ""} onChange={(e) => setCompanyId(e.target.value)}>
                    {companies.map((c) => <option key={c.id} value={c.id}>{c.companyName} · {c.financialYear}</option>)}
                  </select>
                </label>
              </div>
            )}
          </div>
        </header>
        {error && <div className="alert err">{error}</div>}
        <div className="set">
          <nav className="set-nav" aria-label="Settings sections">
            {sections.map(([k, label]) => <button key={k} aria-current={section === k ? "page" : undefined} onClick={() => setSection(k)}>{label}</button>)}
          </nav>
          <div>
            {section === "customers" && (company ? <CustomerScope key={company.id} company={company} /> : <p className="empty">Connect a Tally company to choose customers.</p>)}
            {section === "reminders" && <PaymentReminderSettings />}
            {section === "rules" && (company ? <FollowupPaymentTermSettingsPanel key={company.id} company={company} /> : <CashDiscountRules />)}
          </div>
        </div>
      </div>
    </div>
  );
}
