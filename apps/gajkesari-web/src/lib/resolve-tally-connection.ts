import { apiFetch } from "@/lib/api-client";
import { tallyBrowserStorage } from "@/lib/tally-browser-storage";
import { readPreferredTallyConnectionId } from "@/lib/tally-company-selection";

const SELECTED_CONNECTION_STORAGE_KEY = "gajkesari:selected-tally-connection";

/**
 * The connector this browser is working with: verifies any remembered ID
 * against the server's active paired connections owned by this browser so
 * re-pairing never leaves a page stuck on a revoked/other-origin connectionId.
 */
export async function resolveTallyConnectionId() {
  const preferred = readPreferredTallyConnectionId();
  const response = await apiFetch("/api/tally/connections", { cache: "no-store" });
  if (!response.ok) return preferred ?? "";
  const payload = (await response.json()) as {
    connections?: Array<{ id: string; pairedAt: string | null; lastHeartbeatAt: string | null }>;
  };
  const paired = (payload.connections ?? []).filter((connection) => connection.pairedAt);
  if (preferred && paired.some((connection) => connection.id === preferred)) {
    return preferred;
  }
  paired.sort((left, right) => String(right.lastHeartbeatAt ?? "").localeCompare(String(left.lastHeartbeatAt ?? "")));
  const resolved = paired[0]?.id ?? "";
  if (resolved && resolved !== preferred) {
    try {
      tallyBrowserStorage.setItem(SELECTED_CONNECTION_STORAGE_KEY, resolved);
    } catch { /* storage blocked */ }
  }
  return resolved;
}
