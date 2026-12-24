import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

const PORT = Number(process.env.CASH_DISCOUNT_GATEWAY_PORT || 3002);
const HOST = process.env.CASH_DISCOUNT_GATEWAY_HOST || "0.0.0.0";
let apiBaseUrl = (process.env.CASH_DISCOUNT_API_BASE_URL || "http://localhost:3001").replace(/\/+$/, "");
const AUTH_TIMEOUT_MS = 10_000;
const API_OPERATION_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 4 * 60_000;
const MAX_MESSAGE_BYTES = 30 * 1024 * 1024;
const CONNECTOR_RECONNECT_WAIT_MS = 25_000;

const metadata = new WeakMap();
const connectors = new Map();
const pending = new Map();

function send(socket, payload) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

function closeWithError(socket, message, code = 1008) {
  send(socket, { type: "error", error: message });
  socket.close(code, message.slice(0, 120));
}

async function apiRequest(path, { accessToken, bridgeToken, browserBinding, body, timeoutMs = AUTH_TIMEOUT_MS }) {
  const headers = { "Content-Type": "application/json" };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (bridgeToken) headers["X-Bridge-Token"] = bridgeToken;
  if (browserBinding) headers["X-Tally-Browser-Binding"] = browserBinding;
  const response = await fetch(`${apiBaseUrl}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || `Cash Discount API failed with HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function clearPending(requestId) {
  const item = pending.get(requestId);
  if (!item) return null;
  clearTimeout(item.timeout);
  pending.delete(requestId);
  return item;
}

function failPending(requestId, error) {
  const item = clearPending(requestId);
  if (!item) return;
  send(item.connector, { type: "cancel", requestId });
  console.error(
    `[cash-discount-live] request failed operation=${item.operation} connection=${item.connectionId} request=${requestId} durationMs=${Date.now() - item.startedAt} error=${error instanceof Error ? error.message : String(error)}`
  );
  send(item.browser, {
    type: "result",
    requestId,
    success: false,
    error: error instanceof Error ? error.message : String(error ?? "The live request failed."),
  });
}

const connectorWaiters = new Map();

function notifyConnectorReady(connectionId) {
  const waiters = connectorWaiters.get(connectionId);
  if (!waiters) return;
  connectorWaiters.delete(connectionId);
  for (const wake of waiters) wake();
}

function waitForConnectorReady(connectionId, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const waiters = connectorWaiters.get(connectionId);
      if (waiters) {
        waiters.delete(onWake);
        if (waiters.size === 0) connectorWaiters.delete(connectionId);
      }
      resolve();
    }, Math.max(1, timeoutMs));
    function onWake() {
      clearTimeout(timer);
      resolve();
    }
    let waiters = connectorWaiters.get(connectionId);
    if (!waiters) {
      waiters = new Set();
      connectorWaiters.set(connectionId, waiters);
    }
    waiters.add(onWake);
  });
}

function startPending({ requestId, browser, connector, connectionId, ownerUserId, accessToken, browserBinding, operation, proposal, payload, deadlineAt }) {
  const timeout = setTimeout(() => failPending(requestId, new Error("The live Tally request timed out.")), Math.max(1, deadlineAt - Date.now()));
  const item = {
    requestId,
    browser,
    connector,
    connectionId,
    ownerUserId,
    accessToken,
    browserBinding,
    operation,
    proposal,
    payload,
    phase: operation === "company_check"
    ? "company_check"
    : operation === "bank_ledgers" || operation === "ledger_masters" || operation === "local_ledger_catalogue" || operation === "verify_bank_transaction" || operation === "match_bank_statement" || operation === "fetch_customer_open_bills"
      ? operation
      : operation === "scan"
        ? "scanning"
        : "revalidating",
    commandPayload: null,
    startedAt: Date.now(),
    debitNoteKey: operation === "create_debit_note"
      ? `${connectionId}|${String(proposal?.partyLedgerName ?? "").trim().toLowerCase()}|${String(proposal?.linkedInvoiceNumber ?? "").trim().toLowerCase()}`
      : null,
    timeout,
    deadlineAt,
  };
  pending.set(requestId, item);
  console.log(
    `[cash-discount-live] request started operation=${operation} connection=${connectionId} request=${requestId}`
  );
  return item;
}

async function authenticate(socket, message) {
  const role = String(message.role ?? "");
  const connectionId = String(message.connectionId ?? "").trim();
  const token = String(message.token ?? "");
  if (!connectionId || !token || !["browser", "connector"].includes(role)) {
    throw new Error("Live-session credentials are incomplete.");
  }
  const session = await apiRequest("/api/tally/live/session", {
    accessToken: role === "browser" ? token : null,
    bridgeToken: role === "connector" ? token : null,
    browserBinding: role === "browser" ? String(message.browserBinding || "") : null,
    body: {
      role,
      connectionId,
      companyName: role === "browser" ? String(message.companyName ?? "").trim() : null,
    },
  });
  if (socket.readyState !== WebSocket.OPEN) return;
  const authCompanyName = role === "browser" ? String(message.companyName ?? "").trim() : "";
  const meta = {
    authenticated: true,
    authenticatedAt: Date.now(),
    authenticatedCompanyName: authCompanyName,
    authenticatedTarget: session.target ?? null,
    browserBinding: role === "browser" ? String(message.browserBinding || "") : null,
    installationId: session.installationId,
    sessionGeneration: session.sessionGeneration,
    bridgeVersion: session.bridgeVersion,
    role,
    connectionId,
    ownerUserId: session.ownerUserId,
    accessToken: role === "browser" ? token : null,
    bridgeToken: role === "connector" ? token : null,
    alive: true,
    customerScope: session.customerScope ?? null,
    customerScopes: session.customerScopes && typeof session.customerScopes === "object"
      ? session.customerScopes
      : null,
    defaultCustomerScope: session.defaultCustomerScope ?? null,
  };
  metadata.set(socket, meta);

  if (role === "connector") {
    const previous = connectors.get(connectionId);
    if (previous && previous !== socket) closeWithError(previous, "A newer connector live session replaced this one.", 1000);
    connectors.set(connectionId, socket);
    notifyConnectorReady(connectionId);
  }
  send(socket, { type: "authenticated", role, connectionId });
}

export function bankMatchingNeedsConnectorUpdate(operation, payload, bridgeVersion) {
  const requiresLocalCatalogue = operation === "local_ledger_catalogue";
  const scopedRead = operation === "match_bank_statement" ||
    (operation === "fetch_customer_open_bills" && payload?.queryPurpose === "bank_statement_match");
  if (!scopedRead && !requiresLocalCatalogue) return false;
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(bridgeVersion || ""));
  if (!parts) return true;
  const [major, minor, patch] = parts.slice(1).map(Number);
  const minimumPatch = requiresLocalCatalogue ? 70 : 59;
  return major === 0 && (minor < 1 || (minor === 1 && patch < minimumPatch));
}

async function handleBrowserRequest(socket, message, meta) {
  const requestId = String(message.requestId || randomUUID());
  const operation = String(message.operation ?? "");
  if (operation === "create_debit_note") {
    send(socket, { type: "result", requestId, success: false, error: "Use the durable approval queue for financial writes." });
    return;
  }
  if (!['company_check', 'bank_ledgers', 'ledger_masters', 'local_ledger_catalogue', 'verify_bank_transaction', 'match_bank_statement', 'fetch_customer_open_bills', 'scan'].includes(operation)) {
    send(socket, { type: "result", requestId, success: false, error: "Unsupported Cash Discount operation." });
    return;
  }
  if (pending.has(requestId)) {
    send(socket, { type: "result", requestId, success: false, error: "This live request is already running." });
    return;
  }
  // A deploy or restart of this server drops the connector's live link for a few
  // seconds; it reconnects by itself every 3 s. Wait for that instead of failing.
  const connectorReady = () => {
    const candidate = connectors.get(meta.connectionId);
    const candidateMeta = candidate ? metadata.get(candidate) : null;
    return candidate && candidate.readyState === WebSocket.OPEN && candidateMeta?.ownerUserId === meta.ownerUserId ? candidate : null;
  };
  let connector = connectorReady();
  if (!connector) {
    const giveUpAt = Date.now() + CONNECTOR_RECONNECT_WAIT_MS;
    send(socket, { type: "progress", requestId, message: "Waiting for the Tally connector to reconnect..." });
    while (!connector && Date.now() < giveUpAt && socket.readyState === WebSocket.OPEN) {
      await waitForConnectorReady(meta.connectionId, Math.min(2000, giveUpAt - Date.now()));
      connector = connectorReady();
    }
    if (socket.readyState !== WebSocket.OPEN) return;
  }
  const connectorMeta = connector ? metadata.get(connector) : null;
  if (!connector || connector.readyState !== WebSocket.OPEN || connectorMeta?.ownerUserId !== meta.ownerUserId) {
    send(socket, {
      type: "result",
      requestId,
      success: false,
      error: "The Tally connector is not on the live Cash Discount channel. Update or restart the connector and try again.",
    });
    return;
  }

  const proposal = message.proposal && typeof message.proposal === "object" ? message.proposal : null;
  const authCompanyName = operation === "company_check" ? "" : String(message.companyName || "").trim();

  meta.authorizingRequests ??= new Set();
  meta.cancelledRequests ??= new Set();
  meta.authorizingRequests.add(requestId);
  let authorized;
  try {
    authorized = await apiRequest("/api/tally/live/session", {
      accessToken: meta.accessToken,
      browserBinding: meta.browserBinding,
      body: {
        role: "browser",
        connectionId: meta.connectionId,
        companyName: authCompanyName,
        skipCustomerScope: operation === "fetch_customer_open_bills" || operation === "ledger_masters" || operation === "company_check",
      },
    });
  } finally {
    meta.authorizingRequests.delete(requestId);
  }
  if (meta.cancelledRequests.delete(requestId) || socket.readyState !== WebSocket.OPEN) return;
  const liveConnector = connectorReady();
  const liveConnectorMeta = liveConnector ? metadata.get(liveConnector) : null;
  if (!liveConnector || !liveConnectorMeta) {
    send(socket, {
      type: "result",
      requestId,
      success: false,
      error: "The Tally connector disconnected while authorizing the live request. Try again.",
    });
    return;
  }
  connector = liveConnector;
  if (authorized.sessionGeneration !== liveConnectorMeta.sessionGeneration || authorized.installationId !== liveConnectorMeta.installationId) {
    send(socket, { type: "result", requestId, success: false, error: "The connector session changed. Reconnect and refresh companies." });
    return;
  }
  // Re-read version during authorization: a newly installed connector can
  // authenticate its socket before its first version heartbeat reaches the DB.
  if (bankMatchingNeedsConnectorUpdate(operation, message.payload, authorized.bridgeVersion)) {
    send(socket, { type: "result", requestId, success: false,
      error: operation === "local_ledger_catalogue"
        ? "Install Gajkesari Tally Connector 0.1.70 or later to use the local ledger catalogue."
        : "Install Gajkesari Tally Connector 0.1.59 or later on the Tally PC before checking matches. Older connectors use a heavy bill scan that can freeze Tally." });
    return;
  }
  if (pending.has(requestId)) {
    send(socket, { type: "result", requestId, success: false, error: "This request is already running." });
    return;
  }
  if (message.companyDatasetId && authorized.target?.companyDatasetId !== message.companyDatasetId && operation !== "company_check") {
    send(socket, { type: "result", requestId, success: false, error: "The selected company identity changed. Refresh and select it again." });
    return;
  }

  const item = startPending({
    requestId,
    browser: socket,
    connector,
    connectionId: meta.connectionId,
    ownerUserId: meta.ownerUserId,
    accessToken: meta.accessToken,
    browserBinding: meta.browserBinding,
    operation,
    proposal,
    payload: message.payload && typeof message.payload === "object" ? { ...message.payload, companyName: authorized.target?.companyName || message.companyName, tallyUrl: undefined } : undefined,
    deadlineAt: Math.min(Date.now() + (operation === "company_check" ? 15_000 : REQUEST_TIMEOUT_MS), Number(message.deadlineAt) || Infinity),
  });
  send(socket, { type: "accepted", requestId, message: "Connected. Waiting for Tally..." });
  const requestedCompanyName = String(message.companyName ?? "").trim();
  const companyKey = requestedCompanyName.toLowerCase().replace(/\s+/g, " ");
  send(connector, {
    type: "operation",
    requestId,
    deadlineAt: item.deadlineAt,
    target: authorized.target,
      operation: operation === "company_check"
        ? "company_check"
        : operation === "bank_ledgers"
          ? "bank_ledgers"
          : operation === "ledger_masters"
            ? "ledger_masters"
            : operation === "local_ledger_catalogue"
              ? "local_ledger_catalogue"
            : operation === "verify_bank_transaction" || operation === "match_bank_statement"
              ? operation
              : operation === "fetch_customer_open_bills"
                ? "fetch_customer_open_bills"
        : operation === "scan"
        ? "cash_discount_scan"
        : "cash_discount_revalidate",
    companyName: requestedCompanyName,
    companyNames: Array.isArray(message.companyNames)
      ? message.companyNames.map((value) => String(value || "").trim()).filter(Boolean)
      : undefined,
    financialYear: String(message.financialYear ?? "").trim() || null,
    proposal,
    payload: item.payload,
    customerScope: message.customerScope && typeof message.customerScope === "object"
      ? message.customerScope
      : meta.customerScope ?? meta.customerScopes?.[companyKey] ?? meta.defaultCustomerScope,
  });
}

async function handleConnectorResult(socket, message, meta) {
  const requestId = String(message.requestId ?? "");
  const item = pending.get(requestId);
  if (!item || item.connector !== socket || item.connectionId !== meta.connectionId) return;
  if (message.success !== true) {
    failPending(requestId, new Error(String(message.error ?? "Tally could not complete the live request.")));
    return;
  }

  console.log(
    `[cash-discount-live] connector phase completed operation=${item.operation} phase=${item.phase} connection=${item.connectionId} request=${requestId} durationMs=${Date.now() - item.startedAt}`
  );

  if (item.phase === "company_check") {
    clearPending(requestId);
    send(item.browser, { type: "result", requestId, success: true, data: message.data });
    return;
  }

  if (["bank_ledgers", "ledger_masters", "local_ledger_catalogue", "verify_bank_transaction", "match_bank_statement", "fetch_customer_open_bills"].includes(item.phase)) {
    clearPending(requestId);
    send(item.browser, { type: "result", requestId, success: true, data: message.data });
    return;
  }

  if (item.phase === "scanning") {
    try {
      const dashboard = await apiRequest("/api/collections/live/analyse", {
        accessToken: item.accessToken,
        browserBinding: item.browserBinding,
        timeoutMs: API_OPERATION_TIMEOUT_MS,
        body: {
          connectionId: item.connectionId,
          companyName: message.companyName,
          scan: message.data,
        },
      });
      if (!clearPending(requestId)) return;
      send(item.browser, { type: "result", requestId, success: true, data: dashboard });
    } catch (error) {
      failPending(requestId, error);
    }
    return;
  }

  if (item.phase === "revalidating") {
    try {
      const prepared = await apiRequest("/api/collections/live/prepare-debit-note", {
        accessToken: item.accessToken,
        browserBinding: item.browserBinding,
        timeoutMs: API_OPERATION_TIMEOUT_MS,
        body: {
          connectionId: item.connectionId,
          companyName: message.companyName,
          proposal: item.proposal,
          scan: message.data,
        },
      });
      if (!pending.has(requestId)) return;
      item.commandPayload = prepared.commandPayload;
      item.phase = "creating";
      send(item.connector, {
        type: "operation",
        requestId,
        operation: "cash_discount_execute_debit_note",
        commandPayload: prepared.commandPayload,
      });
    } catch (error) {
      failPending(requestId, error);
    }
    return;
  }

  if (item.phase === "creating") {
    try {
      const connectorMeta = metadata.get(item.connector);
      const confirmed = await apiRequest("/api/collections/live/confirm-debit-note", {
        accessToken: item.accessToken,
        bridgeToken: connectorMeta?.bridgeToken,
        browserBinding: item.browserBinding,
        timeoutMs: API_OPERATION_TIMEOUT_MS,
        body: {
          connectionId: item.connectionId,
          commandPayload: item.commandPayload,
          tallyOutcome: message.data,
        },
      });
      if (!clearPending(requestId)) return;
      send(item.browser, { type: "result", requestId, success: true, data: confirmed });
    } catch (error) {
      failPending(requestId, error);
    }
  }
}

export function startCashDiscountGateway(options = {}) {
  const attachedServer = options.server;
  const gatewayPath = options.path ?? (attachedServer ? "/cash-discount-live" : "/");
  apiBaseUrl = String(options.apiBaseUrl || process.env.CASH_DISCOUNT_API_BASE_URL || "http://localhost:3001")
    .replace(/\/+$/, "");

  const deflateOptions = {
    threshold: 16 * 1024,
    serverNoContextTakeover: true,
    clientNoContextTakeover: true,
  };
  const server = attachedServer
    ? new WebSocketServer({ server: attachedServer, path: gatewayPath, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: deflateOptions })
    : new WebSocketServer({
        host: options.host || HOST,
        port: Number(options.port ?? PORT),
        path: gatewayPath,
        maxPayload: MAX_MESSAGE_BYTES,
        perMessageDeflate: deflateOptions,
      });

  server.on("connection", (socket) => {
  metadata.set(socket, { authenticated: false, alive: true });
  const authTimer = setTimeout(() => {
    if (!metadata.get(socket)?.authenticated) closeWithError(socket, "Live-session authentication timed out.");
  }, AUTH_TIMEOUT_MS);

  socket.on("pong", () => {
    const meta = metadata.get(socket);
    if (meta) meta.alive = true;
  });

  socket.on("message", async (buffer) => {
    try {
      const message = JSON.parse(buffer.toString());
      const meta = metadata.get(socket);
      if (!meta?.authenticated) {
        if (message.type !== "authenticate") throw new Error("Authenticate before using the live channel.");
        if (meta?.authenticating) throw new Error("Authentication already in progress.");
        meta.authenticating = true;
        await authenticate(socket, message);
        clearTimeout(authTimer);
        return;
      }
      if (message.type === "request" && meta.role === "browser") {
        try { await handleBrowserRequest(socket, message, meta); }
        catch (error) { send(socket, { type: "result", requestId: message.requestId, success: false, error: error.message || "Could not authorize this request." }); }
      } else if (message.type === "cancel" && meta.role === "browser") {
        if (meta.authorizingRequests?.has(String(message.requestId ?? ""))) {
          meta.cancelledRequests.add(String(message.requestId));
        }
        const item = pending.get(String(message.requestId ?? ""));
        // Financial writes remain tracked even when the browser stops waiting.
        if (item?.browser === socket && item.operation !== "create_debit_note") {
          failPending(item.requestId, new Error("The live Tally request was cancelled."));
        }
      } else if (message.type === "operation_result" && meta.role === "connector") {
        await handleConnectorResult(socket, message, meta);
      } else if (["progress", "partial_result"].includes(message.type) && meta.role === "connector") {
        const item = pending.get(String(message.requestId ?? ""));
        if (item?.connector === socket) send(item.browser, message);
      }
    } catch (error) {
      const meta = metadata.get(socket);
      if (!meta?.authenticated) closeWithError(socket, error instanceof Error ? error.message : "Authentication failed.");
      else send(socket, { type: "error", error: error instanceof Error ? error.message : "Invalid live-channel message." });
    }
  });

  socket.on("close", () => {
    clearTimeout(authTimer);
    const meta = metadata.get(socket);
    if (meta?.role === "connector" && connectors.get(meta.connectionId) === socket) connectors.delete(meta.connectionId);
    for (const [requestId, item] of pending) {
      if (item.browser === socket && item.operation !== "create_debit_note") failPending(requestId, new Error("Browser disconnected."));
      else if (item.connector === socket) failPending(requestId, new Error("The Tally connector disconnected during the live request."));
    }
  });
  });

  const heartbeat = setInterval(() => {
    for (const socket of server.clients) {
      const meta = metadata.get(socket);
      if (meta?.alive === false) {
        socket.terminate();
        continue;
      }
      if (meta) meta.alive = false;
      socket.ping();
    }
  }, 30_000);

  server.on("close", () => {
    clearInterval(heartbeat);
    for (const [requestId] of pending) clearPending(requestId);
    for (const [connectionId] of connectorWaiters) notifyConnectorReady(connectionId);
  });
  const location = attachedServer
    ? gatewayPath
    : `ws://${options.host || HOST}:${Number(options.port ?? PORT)}${gatewayPath}`;
  console.log(`Cash Discount live gateway listening on ${location}`);
  return server;
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) startCashDiscountGateway();
