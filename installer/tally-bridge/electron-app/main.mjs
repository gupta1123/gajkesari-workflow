import { app, BrowserWindow, dialog, Menu, nativeImage, net, ipcMain, safeStorage, Tray } from "electron";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { createConnectorUpdater } from "./updates.mjs";
import { createElectronConnectorUpdater } from "./electron-updates.mjs";
import { stageRelease } from "./signed-release.mjs";
import { pairBridge, createBridgeRunner, disconnectBridge } from "./src/bridge.mjs";
import { loadLocalDb, saveLocalDb, getLocalDbPaths, upsertLedgers, upsertGroups, getStatusForCompany, getAllCompaniesStatus, normalizeCompanyKey } from "./src/local-matching/store.mjs";
import { vectoriseCompany, getVectorStatus, getVectorEngine, isZvecAvailable, closeZvecCollections } from "./src/local-matching/vector.mjs";
import { syncLedgersReadOnly } from "./src/local-matching/sync.mjs";
import { suggestLedgers, suggestLedgersBatch } from "./src/local-matching/suggest.mjs";
import { parseDocumentLocal } from "./src/document-parsing/parser.mjs";
import { parseDocumentAndSuggestLedgers } from "./src/document-parsing/parse-and-suggest.mjs";
import { loadOperationalCache, operationalStatus } from "./src/local-matching/operational-cache.mjs";
import { exportTallyCollection, fetchAvailableCompanies, testTally } from "./src/bridge.mjs";

const BRAND_NAME = "Gajkesari";
const CONNECTOR_NAME = "Gajkesari Tally Connector";
const PROTOCOL_NAME = "gajkesari-tally";
const APP_USER_MODEL_ID = "com.gajkesari.tally-connector";

// The connector UI is lightweight and does not need GPU acceleration. Some
// Windows machines cannot start Electron's GPU subprocess, which otherwise
// terminates the whole connector before its window appears.
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-gpu");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONNECTOR_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version;
const brandLogoPath = path.join(__dirname, "assets", "gajkesari-logo.png");
const brandLogoDataUrl = `data:image/png;base64,${fs.readFileSync(brandLogoPath).toString("base64")}`;
const installDir = path.resolve(__dirname, "..", "..");
const logPath = path.join(installDir, "bridge.log");
const errPath = path.join(installDir, "bridge.err.log");
const nodeFetch = globalThis.fetch.bind(globalThis);
const ELECTRON_NETWORK_RETRY_MS = 5 * 60 * 1000;
let preferNodeFetchUntil = 0;
let directEmbeddingConfig = null;
let localSyncInFlight = null;
let updater = null;
let updateInstalling = false;
let vectorising = false;
let updateAcknowledgement = null;
let stagedOperatorRelease = null;
const operatorEvents = [];
// Use the location written by the per-user installer for this app ID.
function isRegisteredNsisInstall() {
  if (process.platform !== "win32" || path.resolve(process.execPath).toLowerCase() !==
      path.join(installDir,"Gajkesari Tally Connector.exe").toLowerCase()) return false;
  const metadata = JSON.parse(fs.readFileSync(path.join(__dirname,"package.json"),"utf8"));
  if (metadata.connectorUpdater !== "electron-updater") return false;
  const reg = path.join(process.env.SystemRoot, "System32", "reg.exe");
  const lookup = spawnSync(reg,["query","HKCU\\Software\\67f5b924-e8ce-5789-b7eb-192cc1f2e003","/v","InstallLocation","/reg:64"],
    {windowsHide:true,encoding:"utf8",timeout:4000});
  const location = lookup.stdout?.match(/^\s*InstallLocation\s+REG_SZ\s+(.+)$/im)?.[1]?.trim();
  return lookup.status===0 && !!location && path.resolve(location).toLowerCase()===installDir.toLowerCase() &&
    fs.existsSync(path.join(installDir,"Uninstall Gajkesari Tally Connector.exe"));
}

function sendUpdateState(state) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("updates:state", state);
}

async function installConnectorUpdate(update) {
  const directory = path.join(app.getPath("userData"), "updates");
  if (process.platform !== "win32" || (path.resolve(installDir).toLowerCase() !== "c:\\gajkesari\\tally-bridge" && !isRegisteredNsisInstall()) ||
      path.basename(process.execPath) !== "Gajkesari Tally Connector.exe") {
    updateInstalling = false;
    throw new Error("Install this connector normally before using automatic updates.");
  }
  const helper = path.join(directory, "update-helper.ps1");
  const jobPath = path.join(directory, "update-job.json");
  const job = { ...update, parentPid: process.pid, installDir,
    backup: path.join(directory, `backup-${Date.now()}`), receipt: path.join(directory, "update-result.json"),
    ack: path.join(directory, "update-ack.json"), ready: path.join(directory, "helper-ready") };
  fs.copyFileSync(path.join(__dirname, "update-helper.ps1"), helper);
  for (const target of [job.receipt, job.ack, job.ready]) fs.rmSync(target, {force:true});
  fs.writeFileSync(jobPath, JSON.stringify(job), {mode:0o600});
  let spawnError;
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", helper, "-JobPath", jobPath],
    {detached:true,windowsHide:true,stdio:"ignore"});
  child.once("error", error => { spawnError = error; });
  child.unref();
  const until = Date.now() + 10000;
  while (!fs.existsSync(job.ready)) {
    if (spawnError || Date.now() > until || fs.existsSync(job.receipt)) {
      updateInstalling = false;
      if (runner?.stopped) void startRunner().catch(error => appendLog(errPath, error.message));
      throw spawnError || new Error("The background updater could not start. Please try again.");
    }
    await new Promise(resolve => setTimeout(resolve,100));
  }
  await closeZvecCollections();
  app.quit();
}

async function startConnectorUpdater() {
  const directory = path.join(app.getPath("userData"), "updates");
  const metadata = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
  if (metadata.connectorUpdater === "electron-updater") {
    const {default: electronUpdater} = await import("electron-updater");
    const writeUpdateLog = (...values) => appendLog(path.join(app.getPath("userData"), "connector-update.log"), values.map(String).join(" "));
    updater = createElectronConnectorUpdater({
      engine: electronUpdater.autoUpdater, version: CONNECTOR_VERSION, directory, onState: sendUpdateState,
      logger: {info: writeUpdateLog, warn: writeUpdateLog, error: writeUpdateLog, debug: writeUpdateLog},
      prepareForInstall: async () => {
        if (localSyncInFlight || vectorising || updateInstalling) return false;
        if (runner && !runner.stopped && !runner.prepareForUpdate()) return false;
        updateInstalling = true;
        return true;
      },
      beforeQuit: () => closeZvecCollections(),
      resumeAfterFailure: () => {
        updateInstalling = false;
        if (runner?.stopped) void startRunner().catch(error => appendLog(errPath, error.message));
      },
    });
    ipcMain.handle("updates:state", () => updater.getState());
    ipcMain.handle("updates:check", () => updater.check());
    ipcMain.handle("updates:download", () => updater.download());
    ipcMain.handle("updates:install", () => updater.apply());
    setTimeout(() => { if (!['installed', 'error'].includes(updater.getState().phase)) void updater.check(); }, 15000).unref();
    setInterval(() => { if (!['downloading', 'ready', 'waiting', 'restarting'].includes(updater.getState().phase)) void updater.check(); }, 4 * 60 * 60 * 1000).unref();
    return;
  }
  updater = createConnectorUpdater({version:CONNECTOR_VERSION,directory,fetch:(url,options)=>net.fetch(url,options),onState:sendUpdateState,
    prepareForInstall:async()=>{
      if (localSyncInFlight || vectorising || updateInstalling) return false;
      if (runner && !runner.stopped && !runner.prepareForUpdate()) return false;
      updateInstalling = true;
      return true;
    },install:async update=>{
      try { await installConnectorUpdate(update); }
      catch(error){updateInstalling=false;if(runner?.stopped)void startRunner().catch(e=>appendLog(errPath,e.message));throw error;}
    }});
  try {
    const result = JSON.parse(fs.readFileSync(path.join(directory,"update-result.json"),"utf8").replace(/^\uFEFF/,""));
    updater.restoreResult(result);
    if (result.status === "installed" && result.version === CONNECTOR_VERSION) {
      updateAcknowledgement = path.join(directory,"update-ack.json");
    }
  } catch {}
  ipcMain.handle("updates:state",()=>updater.getState());
  ipcMain.handle("updates:check",()=>updater.check());
  ipcMain.handle("updates:download",()=>updater.download());
  ipcMain.handle("updates:install",()=>updater.apply());
  // Never apply automatically: the user chooses when to restart.
  setTimeout(()=>{if (!['installed','error'].includes(updater.getState().phase))void updater.check();},15000).unref();
  setInterval(()=>{if (!['downloading','verifying','ready','waiting','restarting'].includes(updater.getState().phase))void updater.check();},4*60*60*1000).unref();
}

function directEmbeddingConfigPath() {
  return path.join(app.getPath("userData"), "direct-embedding.json");
}

function forgetDirectEmbeddingConfig() {
  directEmbeddingConfig = null;
  try { fs.rmSync(directEmbeddingConfigPath(), { force: true }); } catch {}
}

async function loadDirectEmbeddingConfig({ refresh = false } = {}) {
  if (!refresh && directEmbeddingConfig) return directEmbeddingConfig;
  if (!refresh && safeStorage.isEncryptionAvailable()) {
    try {
      const saved = JSON.parse(fs.readFileSync(directEmbeddingConfigPath(), "utf8"));
      const apiKey = safeStorage.decryptString(Buffer.from(saved.encryptedApiKey, "base64"));
      if (apiKey && saved.endpoint && saved.model === "openai/text-embedding-3-small" && saved.dimensions === 512) {
        directEmbeddingConfig = { ...saved, apiKey };
        return directEmbeddingConfig;
      }
    } catch {}
  }
  const config = runner?.config;
  if (!config?.apiBase || !config?.connectionId || !config?.bridgeToken) throw new Error("Reconnect this connector to enable direct AI vector search.");
  const response = await fetch(`${config.apiBase}/api/tally/bridge/direct-embedding-config?connectionId=${encodeURIComponent(config.connectionId)}`, {
    headers: { Authorization: `Bearer ${config.bridgeToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error || "Direct AI configuration is unavailable.");
  if (payload?.endpoint !== "https://openrouter.ai/api/v1/embeddings" || payload?.model !== "openai/text-embedding-3-small" || payload?.dimensions !== 512 || !payload?.apiKey) {
    throw new Error("Direct AI configuration is incompatible.");
  }
  directEmbeddingConfig = payload;
  if (safeStorage.isEncryptionAvailable()) {
    const saved = { ...payload, apiKey: undefined, encryptedApiKey: safeStorage.encryptString(payload.apiKey).toString("base64") };
    const target = directEmbeddingConfigPath();
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(saved), { mode: 0o600 });
    fs.renameSync(temporary, target);
  }
  return directEmbeddingConfig;
}

let mainWindow = null;
let tray = null;
let runner = null;
let pendingProtocolUrl = null;
let quitting = false;
let lastStatus = {
  title: "Checking connection",
  detail: `Checking TallyPrime and ${BRAND_NAME}.`,
  state: "idle",
  companyName: null,
  financialYear: null,
};

function electronRequestFetch(input, init = {}) {
  const url = input instanceof URL ? input.toString() : String(input);
  return new Promise((resolve, reject) => {
    const request = net.request({
      method: String(init.method || "GET").toUpperCase(),
      url,
      redirect: "follow",
    });
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      init.signal?.removeEventListener?.("abort", abort);
      callback(value);
    };
    const abort = () => {
      request.abort();
      finish(reject, init.signal?.reason || new DOMException("The operation was aborted.", "AbortError"));
    };

    for (const [name, value] of new Headers(init.headers || {}).entries()) {
      request.setHeader(name, value);
    }
    request.on("response", (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("error", (error) => finish(reject, error));
      response.on("end", () => {
        const headers = new Headers();
        for (const [name, values] of Object.entries(response.headers || {})) {
          for (const value of Array.isArray(values) ? values : [values]) {
            if (value != null) headers.append(name, String(value));
          }
        }
        finish(
          resolve,
          new Response(Buffer.concat(chunks), {
            status: response.statusCode,
            statusText: response.statusMessage,
            headers,
          })
        );
      });
    });
    request.on("error", (error) => finish(reject, error));
    if (init.signal?.aborted) return abort();
    init.signal?.addEventListener?.("abort", abort, { once: true });

    if (init.body == null) {
      request.end();
    } else if (typeof init.body === "string" || Buffer.isBuffer(init.body) || init.body instanceof Uint8Array) {
      request.end(init.body);
    } else {
      request.abort();
      finish(reject, new TypeError("Unsupported connector request body."));
    }
  });
}

function installSystemNetworkFetch() {
  // Use Windows' proxy and certificate store, matching the user's browser.
  // This avoids TLS failures on machines with corporate/antivirus inspection.
  globalThis.fetch = async (input, init) => {
    const requestUrl = new URL(input instanceof URL ? input.toString() : String(input));
    if (["localhost", "127.0.0.1", "::1"].includes(requestUrl.hostname)) {
      // Tally's local HTTP server can keep the response connection open in a
      // way Electron ClientRequest interprets as an unfinished stream. Node's
      // fetch handles that protocol correctly and needs no Windows TLS store.
      return nodeFetch(input, init);
    }
    if (Date.now() < preferNodeFetchUntil) {
      try {
        return await nodeFetch(input, init);
      } catch {
        // Re-probe Chromium immediately if the previously-working Node path
        // becomes unavailable.
        preferNodeFetchUntil = 0;
      }
    }
    try {
      return await electronRequestFetch(input, init);
    } catch (error) {
      // Chromium networking can return the opaque net::ERR_FAILED before a
      // request reaches Heroku. Node's fetch uses a separate HTTPS stack and
      // is a safe fallback for the same standards-based RequestInit payload.
      const response = await nodeFetch(input, init);
      preferNodeFetchUntil = Date.now() + ELECTRON_NETWORK_RETRY_MS;
      appendLog(
        errPath,
        `Electron networking failed (${formatConnectorError(error)}); Node HTTPS succeeded and will be preferred for five minutes.`
      );
      return response;
    }
  };
}

function formatConnectorError(error) {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  if (cause instanceof Error) {
    const code = typeof cause.code === "string" ? ` (${cause.code})` : "";
    return `${error.message}: ${cause.message}${code}`;
  }
  return error.message;
}

function appendLog(filePath, message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  fs.appendFile(filePath, line, () => {});
}

// --- Local Matching (connector-scoped, read-only, persistent) ---
function getLocalMatchingPaths() {
  try {
    const userData = app.getPath("userData");
    return getLocalDbPaths({ appUserDataPath: userData });
  } catch {
    return getLocalDbPaths({});
  }
}

function getLocalMatchingStatus() {
  const paths = getLocalMatchingPaths();
  let db;
  try {
    db = loadLocalDb({ appUserDataPath: app.getPath("userData") });
  } catch {
    db = loadLocalDb({});
  }
  const dbExists = fs.existsSync(paths.dbPath);
  // Tally company identity from runner/config
  let tallyCompany = null;
  let tallyUrl = "http://localhost:9000";
  try {
    const status = lastStatus;
    // lastStatus.title may contain "Connected to <Company>"
    if (status && status.title && status.title.startsWith("Connected to ")) {
      tallyCompany = status.title.replace("Connected to ", "").trim();
    }
  } catch {}
  try {
    if (runner && runner.config && runner.config.companyName) tallyCompany = runner.config.companyName;
    if (runner && runner.config && runner.config.tallyUrl) tallyUrl = runner.config.tallyUrl;
  } catch {}
  // Prefer db company entry if available
  let companies = [];
  try { companies = getAllCompaniesStatus(db); } catch {}
  const activeEntry = tallyCompany ? companies.find((c) => c.companyName && c.companyName.toLowerCase() === tallyCompany.toLowerCase()) : null;
  const activeKey = activeEntry ? activeEntry.companyKey : null;
  let activeStatus = null;
  if (activeEntry) {
    try { activeStatus = getStatusForCompany(db, { companyName: activeEntry.companyName, companyGuid: activeEntry.companyGuid }); } catch {}
  }
  // If no active, pick most recent
  if (!activeStatus && companies.length) {
    const recent = companies.slice().sort((a,b)=> new Date(b.lastSyncAt||0) - new Date(a.lastSyncAt||0))[0];
    try { activeStatus = getStatusForCompany(db, { companyName: recent.companyName, companyGuid: recent.companyGuid }); } catch {}
  }
  const vectorEngine = getVectorEngine();
  let voucherStatus = { status: "not_indexed", voucherCount: 0, partitionCount: 0, lastUpdatedAt: null, partitions: [] };
  try {
    const operationalDb = loadOperationalCache({ appUserDataPath: app.getPath("userData") });
    voucherStatus = operationalStatus(operationalDb, {
      companyGuid: activeEntry?.companyGuid || activeStatus?.companyGuid || null,
      companyName: tallyCompany || activeStatus?.companyName || null,
    });
  } catch {}
  return {
    db: { exists: dbExists, path: paths.dbPath, dir: paths.dir, version: db.version || 1 },
    tally: { companyName: tallyCompany, companyGuid: activeEntry?.companyGuid || activeStatus?.companyGuid || null, tallyUrl },
    ledgers: activeStatus ? { count: activeStatus.ledgerCount, lastSyncAt: activeStatus.lastSyncAt, counts: activeStatus.syncCounts, cursor: activeStatus.syncCursor } : { count: 0, lastSyncAt: null, counts: null, cursor: null },
    vector: activeStatus ? { ...activeStatus.vector, engineDetail: vectorEngine } : { status: "idle", lastVectorisedAt: null, vectorCount: 0, engine: vectorEngine.engine, engineDetail: vectorEngine },
    vouchers: voucherStatus,
    companies,
    isZvecAvailable: isZvecAvailable(),
    // For UI
    activeCompanyKey: activeKey || activeStatus?.companyKey || null,
  };
}

async function handleLocalSync({ forceFull = false } = {}) {
  const paths = getLocalMatchingPaths();
  let db;
  try { db = loadLocalDb({ appUserDataPath: app.getPath("userData") }); } catch { db = loadLocalDb({}); }
  // Read-only: fetch ledgers via Export only
  let tallyUrl = "http://localhost:9000";
  let companyName = null;
  let companyGuid = null;
  try {
    if (runner && runner.config && runner.config.tallyUrl) tallyUrl = runner.config.tallyUrl;
    // Probe active company read-only
    const readiness = await testTally(tallyUrl);
    if (readiness.tallyReachable && readiness.companyLoaded && readiness.companyName) {
      companyName = readiness.companyName;
    } else if (lastStatus && lastStatus.title && lastStatus.title.startsWith("Connected to ")) {
      companyName = lastStatus.title.replace("Connected to ", "").trim();
    }
    // Fetch GUID if possible
    try {
      const companies = await fetchAvailableCompanies(tallyUrl, companyName);
      const active = companies.find((c) => c.isActive) || companies.find((c) => c.companyName && companyName && c.companyName.toLowerCase() === companyName.toLowerCase());
      if (active) {
        companyGuid = active.guid || null;
        companyName = active.companyName || companyName;
      }
    } catch {}
  } catch (e) {
    throw new Error(`Tally not reachable for read-only sync: ${formatConnectorError(e)}`);
  }
  if (!companyName) throw new Error("No active Tally company detected. Open a company in Tally Prime and try again.");

  // Use stub helpers that are read-only: exportTallyCollection with Ledger Export
  // Build helpers for sync.mjs parse
  const helpers = {
    extractBlocks: (xml, tag) => {
      const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi");
      const blocks = []; let m; while ((m = re.exec(xml))) blocks.push(m[0]); return blocks;
    },
    getTagText: (block, tag) => {
      const m = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
      if (!m) return null;
      return m[1].replace(/&#x([0-9a-f]+);/gi, (_,c)=> String.fromCodePoint(parseInt(c,16))).replace(/&#(\d+);/g, (_,c)=> String.fromCodePoint(parseInt(c,10))).replaceAll("&amp;","&").replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&quot;",'"').replaceAll("&apos;","'").replace(/[\u0000-\u001f\u007f-\u009f]/g," ").replace(/\s+/g," ").trim() || null;
    },
    getAttribute: (block, attr) => {
      const m = block.match(new RegExp(`\\b${attr}\\s*=\\s*"([^"]*)"`, "i"));
      return m ? m[1].replace(/\s+/g," ").trim() : null;
    },
  };

  const companyKey = normalizeCompanyKey({ companyName, companyGuid });
  const existing = db.companies?.[companyKey] || null;
  const lastFullSyncAt = Date.parse(existing?.lastFullSyncAt || "");
  const fullReconciliationDue = !Number.isFinite(lastFullSyncAt) || Date.now() - lastFullSyncAt >= 7 * 24 * 60 * 60 * 1000;
  const requestedMode = !forceFull && existing?.syncCursor?.lastLedgerAlterID && existing?.syncCursor?.lastGroupAlterID && !fullReconciliationDue
    ? "delta"
    : "full_snapshot";
  const result = await syncLedgersReadOnly({
    tallyUrl,
    companyName,
    companyGuid,
    exportTallyCollection,
    helpers,
    getActiveCompany: async () => ({ companyName, companyGuid }),
    mode: requestedMode,
    cursor: existing?.syncCursor || null,
  });

  // Upsert into persistent store
  const upsert = upsertLedgers({ db, companyName: result.companyName || companyName, companyGuid: result.companyGuid || companyGuid, ledgers: result.ledgers, cursor: result.cursor, mode: result.mode });
  const groupUpsert = upsertGroups({ db, companyName: result.companyName || companyName, companyGuid: result.companyGuid || companyGuid, groups: result.groups, cursor: result.cursor, mode: result.mode });
  saveLocalDb(db, { appUserDataPath: app.getPath("userData") });
  return { companyName: result.companyName || companyName, companyGuid: result.companyGuid || companyGuid, mode: result.mode, counts: upsert.counts, groupCounts: groupUpsert.counts, totalFetched: result.ledgers.length, groupsFetched: result.groups.length, isReadOnly: true, internalDb: db };
}

function scheduleLocalSync(options = {}) {
  if (updateInstalling) return Promise.reject(new Error("The connector is restarting for an update."));
  if (localSyncInFlight) return localSyncInFlight;
  const startedAt = Date.now();
  const execute = () => handleLocalSync(options);
  localSyncInFlight = (runner && !runner.stopped && typeof runner.runTallyTask === "function"
    ? runner.runTallyTask(execute, "background")
    : execute()
  ).then(async (result) => {
    const { internalDb, ...publicResult } = result || {};
    const syncMs = Date.now() - startedAt;
    const changedLedgerCount = Number(result?.counts?.added || 0) + Number(result?.counts?.updated || 0) + Number(result?.counts?.deleted || 0);
    if (changedLedgerCount <= 0) {
      appendLog(logPath, `Local master sync completed mode=${result?.mode || "unknown"} changed=0 fetched=${result?.totalFetched || 0} groupsFetched=${result?.groupsFetched || 0} syncMs=${syncMs} totalMs=${Date.now() - startedAt}`);
      return { ...publicResult, vectorisation: null, timings: { syncMs, vectorMs: 0, totalMs: Date.now() - startedAt } };
    }
    const vectorStartedAt = Date.now();
    const vectorisation = await handleLocalVectorise({
      companyName: result?.companyName,
      companyGuid: result?.companyGuid,
      db: internalDb,
    });
    const vectorMs = Date.now() - vectorStartedAt;
    const totalMs = Date.now() - startedAt;
    appendLog(logPath, `Local master sync completed mode=${result?.mode || "unknown"} changed=${changedLedgerCount} fetched=${result?.totalFetched || 0} groupsFetched=${result?.groupsFetched || 0} syncMs=${syncMs} vectorMs=${vectorMs} totalMs=${totalMs} vectorBreakdown=${JSON.stringify(vectorisation?.result?.timings || {})}`);
    return { ...publicResult, vectorisation, timings: { syncMs, vectorMs, totalMs } };
  }).finally(() => { localSyncInFlight = null; });
  return localSyncInFlight;
}

async function handleLocalVectorise({ companyName: requestedCompanyName, companyGuid: requestedCompanyGuid, db: providedDb } = {}) {
  let db = providedDb;
  if (!db) {
    try { db = loadLocalDb({ appUserDataPath: app.getPath("userData") }); } catch { db = loadLocalDb({}); }
  }
  const entries = Object.values(db.companies || {});
  const requestedKey = requestedCompanyName || requestedCompanyGuid
    ? normalizeCompanyKey({ companyName: requestedCompanyName, companyGuid: requestedCompanyGuid })
    : null;
  const selectedEntry = (requestedKey && db.companies?.[requestedKey])
    || entries.find((entry) => requestedCompanyGuid && entry.companyGuid === requestedCompanyGuid)
    || entries.find((entry) => requestedCompanyName && entry.companyName === requestedCompanyName)
    || entries[0];
  const companyName = requestedCompanyName || selectedEntry?.companyName || null;
  const companyGuid = requestedCompanyGuid || selectedEntry?.companyGuid || null;
  if (!companyName) throw new Error("No company with local ledgers. Sync first.");
  const res = await vectoriseCompany({
    db,
    companyName,
    companyGuid,
    appUserDataPath: app.getPath("userData"),
    embedTexts: requestSemanticEmbeddings,
    onProgress(progress) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("local-matching:vector-progress", progress);
      }
    },
  });
  return res;
}

async function requestSemanticEmbeddings(inputs) {
  if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > 256) throw new Error("AI embedding batch requires 1-256 inputs.");
  try {
    return await requestDirectSemanticEmbeddings(inputs);
  } catch (error) {
    appendLog(errPath, `Direct AI embedding unavailable; using secure proxy: ${formatConnectorError(error)}`);
    return await requestProxySemanticEmbeddings(inputs);
  }
}

async function requestDirectSemanticEmbeddings(inputs, refresh = false) {
  const direct = await loadDirectEmbeddingConfig({ refresh });
  const response = await nodeFetch(direct.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${direct.apiKey}`,
      "HTTP-Referer": "https://gajkesari.com",
      "X-Title": "Gajkesari Tally Connector",
    },
    body: JSON.stringify({ model: direct.model, input: inputs, dimensions: direct.dimensions }),
    signal: AbortSignal.timeout(60_000),
  });
  const payload = await response.json().catch(() => ({}));
  if ((response.status === 401 || response.status === 403) && !refresh) {
    forgetDirectEmbeddingConfig();
    return await requestDirectSemanticEmbeddings(inputs, true);
  }
  if (!response.ok) throw new Error(`OpenRouter embedding request failed (${response.status}).`);
  const ordered = Array.isArray(payload?.data) ? [...payload.data].sort((a, b) => Number(a.index) - Number(b.index)) : [];
  const embeddings = ordered.map((item) => item?.embedding);
  if (embeddings.length !== inputs.length || embeddings.some((vector) => !Array.isArray(vector) || vector.length !== direct.dimensions || vector.some((value) => !Number.isFinite(value)))) {
    throw new Error("OpenRouter returned an incompatible embedding batch.");
  }
  return embeddings;
}

async function requestProxySemanticEmbeddings(inputs) {
  const config = runner?.config;
  if (!config?.apiBase || !config?.connectionId || !config?.bridgeToken) {
    throw new Error("Reconnect this connector to enable secure AI vector search.");
  }
  const response = await fetch(`${config.apiBase}/api/tally/bridge/embeddings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.bridgeToken}` },
    body: JSON.stringify({ connectionId: config.connectionId, inputs }),
    signal: AbortSignal.timeout(60_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error || "The AI embedding service is unavailable.");
  if (payload?.model !== "openai/text-embedding-3-small" || payload?.dimensions !== 512 || !Array.isArray(payload?.embeddings)) {
    throw new Error("The embedding service returned an incompatible response.");
  }
  return payload.embeddings;
}

function parseConnectUrl(value) {
  const url = new URL(value);
  return {
    "api-base": url.searchParams.get("apiBase") || url.searchParams.get("api-base") || "",
    "connection-id": url.searchParams.get("connectionId") || url.searchParams.get("connection-id") || "",
    "pairing-code": url.searchParams.get("pairingCode") || url.searchParams.get("pairing-code") || "",
    "control-token": url.searchParams.get("controlToken") || url.searchParams.get("control-token") || "",
    "tally-url": url.searchParams.get("tallyUrl") || url.searchParams.get("tally-url") || "http://localhost:9000",
    "bridge-name": CONNECTOR_NAME,
  };
}

function refreshTray() {
  if (!tray || tray.isDestroyed()) return;
  const statusLine = lastStatus.state === "connected" && lastStatus.companyName
    ? `Connected: ${lastStatus.companyName}${lastStatus.financialYear ? ` (${lastStatus.financialYear})` : ""}`
    : lastStatus.title || "Waiting for connection";
  tray.setToolTip(`${CONNECTOR_NAME} · ${statusLine}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `${CONNECTOR_NAME} v${CONNECTOR_VERSION}`, enabled: false },
    { label: statusLine, enabled: false },
    { type: "separator" },
    { label: "Open Connector", click: () => showWindow() },
    {
      label: "Check for updates",
      click: () => {
        showWindow();
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("navigate:updates");
      },
    },
    { type: "separator" },
    { label: "Quit Connector", click: () => { quitting = true; app.quit(); } },
  ]));
}

function createTray() {
  if (tray && !tray.isDestroyed()) return;
  try {
    const icon = nativeImage.createFromPath(brandLogoPath).resize({ width: 16, height: 16 });
    tray = new Tray(icon);
    tray.on("click", () => showWindow());
    tray.on("double-click", () => showWindow());
    refreshTray();
  } catch (error) {
    appendLog(errPath, `Tray icon unavailable: ${formatConnectorError(error)}`);
  }
}

function sendStatus(status) {
  const nextStatus = { ...lastStatus, ...status };
  const companyFromTitle = String(nextStatus.title || "").match(/^Connected to\s+(.+)$/i)?.[1]?.trim();
  if (companyFromTitle) nextStatus.companyName = companyFromTitle;
  if (["idle", "stopped", "expired", "error"].includes(nextStatus.state)) {
    nextStatus.companyName = null;
    nextStatus.financialYear = null;
  }
  lastStatus = nextStatus;
  refreshTray();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("status", lastStatus);
  }
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function printableTallyHtml(html) {
  const withoutReportCaption = String(html ?? "").replace(
    /<TABLE[^>]*bgcolor="#2a67b1"[^>]*>[\s\S]*?<\/TABLE>/i,
    ""
  );
  const printStyles = `
    <meta charset="utf-8">
    <style>
      @page { size: A4; margin: 12mm; }
      html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }
      body { color: #000; font-family: Arial, sans-serif; }
      table { max-width: 100%; }
    </style>`;
  if (/<head[^>]*>/i.test(withoutReportCaption)) {
    return `<!doctype html>${withoutReportCaption.replace(/<head[^>]*>/i, (head) => `${head}${printStyles}`)}`;
  }
  return `<!doctype html><html><head>${printStyles}</head><body>${withoutReportCaption}</body></html>`;
}

async function renderTallyPrintToPdf({ html, fileName }) {
  const printWindow = new BrowserWindow({
    show: false,
    width: 1240,
    height: 1754,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  try {
    await printWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(printableTallyHtml(html))}`);
    const pdf = await printWindow.webContents.printToPDF({
      pageSize: "A4",
      printBackground: true,
      landscape: false,
      displayHeaderFooter: false,
      preferCSSPageSize: true,
      margins: { marginType: "default" },
    });
    if (!pdf?.length) throw new Error(`Could not render ${fileName || "the Tally Debit Note"}.`);
    return pdf;
  } finally {
    if (!printWindow.isDestroyed()) printWindow.destroy();
  }
}

async function startRunner() {
  if (updateInstalling) return;
  if (runner && !runner.stopped) runner.stop("restarting");

  runner = createBridgeRunner({
    operatorSupportEnabled: true,
    operatorUpdateAvailable: isRegisteredNsisInstall,
    operatorEvents: () => operatorEvents.slice(-60),
    async stageOperatorUpdate(version, signal) {
      if (!isRegisteredNsisInstall()) throw Error("This running executable does not match the registered per-user Gajkesari installation.");
      stagedOperatorRelease = await stageRelease(version,CONNECTOR_VERSION,path.join(app.getPath("userData"),"updates"),
        fs.readFileSync(path.join(__dirname,"operator-release-key.pem")),signal);
      return {version, verified:true};
    },
    async applyOperatorUpdate(version, authorize) {
      if (stagedOperatorRelease?.version !== version) throw Error("Selected release is not staged.");
      const current=runner;
      const until=Date.now()+8*60_000;
      while(Date.now()<until && runner===current && !current.stopped){
        if(!vectorising && !localSyncInFlight && !updateInstalling){
          await authorize();
          if(runner!==current || current.stopped)throw Error("Connector session changed.");
          if(vectorising || localSyncInFlight || updateInstalling || !current.prepareForUpdate()){
            await new Promise(resolve=>setTimeout(resolve,2000));
            continue;
          }
          updateInstalling=true;
          try {await installConnectorUpdate(stagedOperatorRelease);}
          catch(e){updateInstalling=false;if(current.stopped)await startRunner();throw e;}
          return;
        }
        await new Promise(resolve=>setTimeout(resolve,2000));
      }
      throw Error("Restart deferred; this PC did not become idle.");
    },
    appUserDataPath: app.getPath("userData"),
    embedTexts: requestSemanticEmbeddings,
    renderTallyPrintToPdf,
    onCustomerDuesStatus(status) {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("customer-dues:status", status);
    },
    onLog(entry) {
      const text=String(entry.message||"");
      const event=/Live Tally channel connected/i.test(text)?"Live channel authenticated":
        /Live Tally channel (closed|is unavailable)/i.test(text)?"Live channel disconnected":
        /heartbeat failed/i.test(text)?"Heartbeat failed":/support service returned/i.test(text)?"Support service unavailable":
        /Live operation (started|failed|completed)/.exec(text)?.[0];
      if(event){operatorEvents.push({time:new Date().toISOString(),level:entry.level,event});if(operatorEvents.length>100)operatorEvents.shift();}
      appendLog(entry.level === "error" ? errPath : logPath, entry.message);
      if (entry.level === "error") {
        const expired = /invalid bridge token|401|403/i.test(entry.message);
        sendStatus({
          title: expired ? "Reconnect required" : "Connector warning",
          detail: expired ? `Open ${BRAND_NAME} and click Connect again.` : entry.message,
          state: expired ? "expired" : "warning",
        });
        return;
      }
      sendStatus({ title: "Connector running", detail: entry.message, state: "running" });
    },
    onStatus(cycle) {
      const result = cycle?.result || {};
      const activeCompany = Array.isArray(result.companies)
        ? result.companies.find((c) => c?.isActive) || result.companies[0]
        : null;
      if (result.companyName) {
        sendStatus({
          title: `Connected to ${result.companyName}`,
          detail: "Keep this app open in the background while using Tally.",
          state: "connected",
          companyName: result.companyName,
          financialYear: activeCompany?.financialYear || lastStatus.financialYear || null,
        });
      } else if (result.tallyReachable) {
        sendStatus({
          title: "Open a company in Tally",
          detail: "TallyPrime is running. Load your company to start syncing.",
          state: "warning",
          companyName: null,
          financialYear: null,
        });
      }
    },
    onStop(event) {
      sendStatus({ title: "Connector stopped", detail: event.reason || "Stopped", state: "stopped" });
    },
  });

  await runner.start();
}

async function handleConnectUrl(value) {
  try {
    const args = parseConnectUrl(value);
    if (!args["api-base"] || !args["connection-id"] || !args["pairing-code"] || !args["control-token"]) {
      throw new Error("Connect link is missing pairing details.");
    }
    showWindow();
    sendStatus({
      title: "Pairing connector",
      detail: `Checking Tally and connecting to ${BRAND_NAME}.`,
      state: "running",
    });
    await pairBridge(args);
    const readiness = await testTally(args["tally-url"]);
    if (readiness.companyName) {
      sendStatus({
        title: `Connected to ${readiness.companyName}`,
        detail: "Starting live sync.",
        state: "connected",
        companyName: readiness.companyName,
      });
    } else {
      sendStatus({ title: "Connector paired", detail: "Starting live sync.", state: "running" });
    }
    await startRunner();
  } catch (error) {
    const message = formatConnectorError(error);
    appendLog(errPath, message);
    sendStatus({ title: "Connection failed", detail: message, state: "error" });
    showWindow();
    dialog.showErrorBox(CONNECTOR_NAME, message);
  }
}

async function handleDisconnectUrl(value) {
  try {
    const url = new URL(value);
    if (runner && !runner.stopped) runner.stop("disconnect");
    await disconnectBridge({ "connection-id": url.searchParams.get("connectionId") || "" });
    sendStatus({ title: "Disconnected", detail: "Connector stopped.", state: "stopped" });
  } catch (error) {
    const message = formatConnectorError(error);
    appendLog(errPath, message);
  }
}

async function handleConnectionRecheck() {
  const tallyUrl = runner?.config?.tallyUrl || "http://localhost:9000";
  sendStatus({ title: "Checking connection", detail: "Checking Tally Prime now.", state: "running" });
  const result = await testTally(tallyUrl);
  if (result.companyName) {
    if (!runner || runner.stopped) await startRunner();
    const status = {
      title: `Connected to ${result.companyName}`,
      detail: "Keep this app open while using Tally.",
      state: "connected",
      companyName: result.companyName,
    };
    sendStatus(status);
    return status;
  }
  const status = result.tallyReachable
    ? { title: "Tally reachable", detail: "Open a company in Tally Prime.", state: "warning" }
    : { title: "Tally not connected", detail: result.error || "Open Tally Prime and try again.", state: "error" };
  sendStatus(status);
  return status;
}

function handleProtocolUrl(value) {
  if (!value || !value.startsWith(`${PROTOCOL_NAME}://`)) return;
  if (value.startsWith(`${PROTOCOL_NAME}://connect`)) {
    void handleConnectUrl(value);
    return;
  }
  if (value.startsWith(`${PROTOCOL_NAME}://disconnect`)) {
    void handleDisconnectUrl(value);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    title: CONNECTOR_NAME,
    width: 492,
    height: 452,
    minWidth: 440,
    minHeight: 400,
    show: false,
    resizable: true,
    frame: false,
    transparent: true,
    hasShadow: false,
    roundedCorners: true,
    icon: brandLogoPath,
    backgroundColor: "#00000000",
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });

  const connectorPage = `data:text/html;charset=utf-8,${encodeURIComponent(`
    <html>
      <head>
        <style>
          :root{--ink:#221d18;--muted:#5e554b;--body-soft:#857b6d;--line:#e2d8c9;--pill-line:#dfd5c6;--pill:#eae2d6;--surface:#fff;--surface-sunk:#fbf8f3;--canvas:#f4f0e9;--brand:#4ca154;--brand-deep:#221d18;--accent:#2e7d3b;--accent-soft:#e4f3e6;--amber:#b97318;--amber-soft:#fbeeda;--danger:#c14734;--danger-soft:#fae6e2;--shadow-pop:0 10px 28px rgba(34,29,24,.14);--text-xs:11px;--text-sm:12px;--text-md:12.5px;--text-lg:16px}
          *{box-sizing:border-box}
          html,body{width:100%;height:100%;min-width:0;background:transparent;overflow:hidden}
          body{position:relative;font-family:"Segoe UI Variable Text","Segoe UI",sans-serif;margin:0;color:var(--ink);font-size:var(--text-md);line-height:1.38;letter-spacing:0}
          .windowShell{position:absolute;inset:2px;display:flex;flex-direction:column;border:1px solid rgba(34,29,24,.12);border-radius:16px;background:var(--canvas);overflow:hidden}
          button,input,textarea{font:inherit}
          button{cursor:pointer;font-size:var(--text-sm)}
          button:focus-visible,input:focus-visible,textarea:focus-visible,summary:focus-visible{outline:2px solid rgba(46,125,59,.35);outline-offset:2px}
          .titleBar{height:40px;flex:0 0 auto;display:flex;align-items:center;padding:0 8px 0 14px;border-radius:16px 16px 0 0;background:#fbf8f3;border-bottom:1px solid var(--line);color:var(--ink);-webkit-app-region:drag;user-select:none}
          .titleBrand{display:flex;align-items:center;gap:8px;min-width:0;font-size:12.5px;font-weight:650;color:var(--ink)}
          .titleMark{width:22px;height:22px;display:grid;place-items:center;flex:0 0 auto;border-radius:7px;background:linear-gradient(150deg,#f1c889 0%,#e3a64a 45%,#4ca154 100%);color:#fff}
          .titleMark svg{width:13px;height:13px}
          .windowControls{display:flex;align-items:center;margin-left:auto;-webkit-app-region:no-drag}
          .windowControl{width:32px;height:28px;border:0;border-radius:7px;background:transparent;color:var(--muted);display:grid;place-items:center;font-size:13px}
          .windowControl:hover{background:#e6ddd1;color:var(--ink)}.windowControl.close:hover{background:#f0d8d2;color:var(--danger)}
          #appContent{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;background:var(--canvas);position:relative;display:flex;flex-direction:column}
          .globalbar{display:flex;align-items:center;gap:8px;min-height:44px;padding:10px 16px 6px;background:var(--canvas);flex:0 0 auto}
          .health{display:flex;align-items:center;gap:7px;min-width:0;flex:1}
          .health strong{font-size:13px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
          .fyTag{flex:0 0 auto;padding:2px 7px;border-radius:999px;background:var(--pill);color:var(--muted);font-size:10.5px;font-weight:650}
          .statusPill{flex:0 0 auto;display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border-radius:999px;font-size:11px;font-weight:650;background:var(--accent-soft);color:var(--accent)}
          .statusPill i{width:6px;height:6px;border-radius:50%;background:currentColor}
          .statusPill.warning{background:var(--amber-soft);color:var(--amber)}
          .statusPill.error{background:var(--danger-soft);color:var(--danger)}
          .statusPill.offline{background:var(--pill);color:var(--muted)}
          .moreWrap{position:relative;flex:0 0 auto}
          .moreButton{width:30px;height:30px;border:0;border-radius:8px;background:transparent;color:var(--ink);font-size:17px;display:grid;place-items:center}
          .moreButton:hover{background:var(--pill)}
          .menu{display:none;position:absolute;right:0;top:34px;z-index:30;width:190px;padding:6px;background:#fff;border:1px solid var(--pill-line);border-radius:12px;box-shadow:var(--shadow-pop)}
          .menu.open{display:block}
          .menu button{display:block;width:100%;padding:8px 10px;border:0;border-radius:8px;background:transparent;text-align:left;font-size:12.5px;color:var(--ink)}
          .menu button:hover{background:var(--surface-sunk)}
          .menu .menuDivider{height:1px;background:var(--line);margin:5px 4px}
          .menu .menuDanger{color:var(--danger)}
          .homeView{flex:1;display:flex;flex-direction:column;padding:4px 16px 12px}
          .homeHero{margin-bottom:12px}
          .homeHero h1{font-size:16.5px;font-weight:700;line-height:1.25;margin:0}
          .homeHero p{margin:3px 0 0;color:var(--muted);font-size:12px;line-height:1.4}
          .homeTask{margin-bottom:12px;padding:10px 12px;border:1px solid var(--pill-line);border-radius:12px;background:var(--surface-sunk)}
          .homeTaskHead{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12px}
          .homeTaskHead b{font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
          .homeTaskHead span{color:var(--muted);font-size:11px;flex:0 0 auto}
          .homeProgress{height:5px;margin-top:7px;border-radius:99px;background:var(--pill);overflow:hidden}
          .homeProgress i{display:block;width:0;height:100%;border-radius:inherit;background:linear-gradient(90deg,#e3a64a,#4ca154);transition:width .25s ease}
          .homeProgress.indeterminate i{width:38%;animation:slideBar 1.2s ease-in-out infinite}
          @keyframes slideBar{0%{transform:translateX(-110%)}100%{transform:translateX(280%)}}
          .sectionLabel{font-size:10.5px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--body-soft);margin:10px 0 6px}
          .sectionLabel:first-of-type{margin-top:2px}
          .homeStatusGrid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
          .homeStatusCard{min-width:0;display:flex;align-items:center;gap:10px;padding:11px 12px;border:1px solid var(--pill-line);border-radius:12px;background:#fff;text-align:left;transition:border-color .12s ease,background .12s ease}
          .homeStatusCard:hover{border-color:#c7b9a3;background:var(--surface-sunk)}
          .homeStatusCard.wide{width:100%}
          .homeStatusIcon{width:32px;height:32px;display:grid;place-items:center;flex:0 0 auto;border-radius:9px;background:var(--pill);color:var(--muted);font-size:15px;font-weight:700}
          .homeStatusIcon.ready{background:linear-gradient(150deg,#f1c889 0%,#e3a64a 45%,#4ca154 100%);color:#fff}
          .homeStatusIcon.warn{background:var(--amber-soft);color:var(--amber)}
          .homeStatusIcon.err{background:var(--danger-soft);color:var(--danger)}
          .cardBody{min-width:0;flex:1}
          .cardBody b{display:block;font-size:12.5px;font-weight:680;color:var(--ink)}
          .cardBody .cardState{display:block;margin-top:2px;color:var(--amber);font-size:11.5px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
          .cardBody .cardState.ready{color:var(--accent)}
          .cardBody .cardState.err{color:var(--danger)}
          .cardBody .cardSub{display:block;margin-top:1px;color:var(--body-soft);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
          .cardChevron{flex:0 0 auto;color:var(--body-soft);font-size:15px;line-height:1}
          .homeActions{margin-top:12px;display:flex;flex-direction:column;gap:7px}
          .homeAction{width:100%;min-height:36px;padding:8px 14px;border:0;border-radius:10px;background:var(--ink);color:#fff;font-size:12.5px;font-weight:650}
          .homeAction:hover{background:#12100d}
          .homeAction:disabled{opacity:.6;cursor:wait}
          .homeUpdateBanner{width:100%;margin-top:8px;padding:8px 12px;border:1px solid #d5e6d7;border-radius:10px;background:var(--accent-soft);color:var(--accent);font-size:12px;font-weight:650;text-align:center}
          .homeUpdateBanner:hover{background:#d7ecd9}
          .homeFooter{margin-top:auto;padding-top:10px;display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--body-soft)}
          .srOnly{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
          #localPanel,#updatesPanel,#duesPanel{display:none;position:absolute;inset:0;background:var(--canvas);z-index:15;overflow-y:auto;overflow-x:hidden;padding:0 16px 16px}
          #localPanel.open,#updatesPanel.open,#duesPanel.open{display:block}
          .stickyHeader{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:8px;padding:10px 0 8px;background:linear-gradient(var(--canvas) 85%,rgba(244,240,233,0))}
          .pageTitle{font-size:15.5px;font-weight:700;line-height:1.2;margin:0}
          .iconBtn{width:30px;height:30px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--ink);font-size:16px;display:grid;place-items:center}
          .iconBtn:hover{background:var(--pill)}
          .step{min-width:0;background:var(--surface);border:1px solid var(--pill-line);border-radius:13px;padding:12px 13px;margin-bottom:8px}
          .stepReady{border-color:#b9dfca;background:linear-gradient(135deg,#fff 45%,#f1faf5)}
          .stepHeader{display:flex;align-items:center;gap:8px;margin-bottom:6px}
          .stepNumber{flex:0 0 21px;height:21px;border-radius:7px;display:grid;place-items:center;background:#eee8e3;color:#685c52;font-size:var(--text-xs);font-weight:750}
          .stepReady .stepNumber{background:var(--accent);color:#fff}
          .stepTitle{font-size:var(--text-md);font-weight:700;margin:0}
          .meta,.statusLine{font-size:var(--text-sm);color:var(--muted);line-height:1.35}
          .row{display:flex;align-items:center;gap:10px;min-width:0}
          .rowBetween{justify-content:space-between}
          .btn{min-height:33px;padding:6px 13px;border-radius:9px;border:1px solid var(--brand-deep);background:var(--brand-deep);color:#fff;font-weight:650}
          .btn:hover{background:#12100d}
          .btn:disabled{opacity:.5;cursor:not-allowed}
          .btnSecondary{min-height:33px;padding:6px 12px;border-radius:9px;border:1px solid var(--line);background:#fff;color:var(--ink);font-weight:600}
          .btnSecondary:hover{background:var(--surface-sunk)}
          .btnSecondary:disabled{opacity:.5;cursor:not-allowed}
          .resultNote{display:none;margin-top:9px;padding:9px 10px;border-radius:9px;background:#fff;border:1px solid var(--line);color:var(--muted);font-size:11.5px;line-height:1.4}
          .steadyHero{display:flex;align-items:center;gap:12px;padding:13px;border:1px solid var(--pill-line);border-radius:12px;background:#fff;margin-bottom:10px}
          .steadyHeroIcon{width:40px;height:40px;display:grid;place-items:center;flex:0 0 auto;border-radius:11px;background:linear-gradient(150deg,#f1c889 0%,#e3a64a 45%,#4ca154 100%);color:#fff;font-size:18px;font-weight:700}
          .steadyHeroIcon.warn{background:var(--amber-soft);color:var(--amber)}
          .steadyHeroIcon.err{background:var(--danger-soft);color:var(--danger)}
          .steadyHeroHead{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
          .steadyHero h2{margin:0;font-size:14px;font-weight:700}
          .steadyHero p{margin:2px 0 0;color:var(--muted);font-size:11.5px;line-height:1.35}
          .freshnessPill{padding:2px 8px;border-radius:999px;background:var(--accent-soft);color:var(--accent);font-size:10.5px;font-weight:700}
          .freshnessPill.stale{background:var(--amber-soft);color:var(--amber)}
          .freshnessPill.err{background:var(--danger-soft);color:var(--danger)}
          .freshnessPill.checking{background:var(--pill);color:var(--muted)}
          .steadyActions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px}
          .steadyMeta{display:flex;justify-content:space-between;gap:10px;padding:10px 2px 0;border-top:1px solid var(--line);color:var(--muted);font-size:11.5px}
          .steadyMeta strong{color:var(--ink);font-weight:650;text-align:right}
          .updateContext{margin:0 0 10px;color:var(--body-soft);font-size:11.5px}
          .updateAction{width:100%;min-height:35px;margin-top:10px;padding:7px 12px;border:0;border-radius:9px;background:var(--ink);color:#fff;font-size:12.5px;font-weight:650}
          .updateAction:hover{background:#12100d}
          .updateAction:disabled{opacity:.6;cursor:wait}
        </style>
      </head>
      <body>
        <div class="windowShell">
          <header class="titleBar">
            <div class="titleBrand">
              <span class="titleMark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4 12a8 8 0 0 1 13.66-5.66M20 12a8 8 0 0 1-13.66 5.66" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/><path d="M17.5 3.5V7H14M6.5 20.5V17H10" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
              <span>${CONNECTOR_NAME}</span>
            </div>
            <div class="windowControls">
              <button id="minimizeBtn" class="windowControl" aria-label="Minimize">−</button>
              <button id="maximizeBtn" class="windowControl" aria-label="Maximize">□</button>
              <button id="closeBtn" class="windowControl close" aria-label="Hide to tray">×</button>
            </div>
          </header>

          <main id="appContent">
            <div class="globalbar">
              <div class="health">
                <strong id="homeCompany">Checking Tally…</strong>
                <span id="homeFy" class="fyTag" hidden></span>
                <span id="homeStatusPill" class="statusPill offline" role="status"><i></i><span id="homeStatusText">Checking</span></span>
              </div>
              <div class="moreWrap">
                <button id="menuBtn" class="moreButton" title="More options" aria-label="More options">⋮</button>
                <div id="menu" class="menu">
                  <button id="menuCustomerDues">Customer dues</button>
                  <button id="menuLocalMatching">Ledger matching</button>
                  <button id="menuReconcile">Check deleted ledgers</button>
                  <button id="menuUpdates">Connector updates</button>
                  <div class="menuDivider"></div>
                  <button id="menuQuit" class="menuDanger">Quit connector</button>
                </div>
              </div>
            </div>

            <section id="homeView" class="homeView">
              <div class="homeHero">
                <h1 id="homeTitle">Checking TallyPrime…</h1>
                <p id="homeCopy">Make sure TallyPrime is open with your company loaded.</p>
              </div>

              <div id="homeTask" class="homeTask" hidden>
                <div class="homeTaskHead"><b id="homeTaskText">Working…</b><span id="homeTaskPercent"></span></div>
                <div id="homeTaskBar" class="homeProgress"><i id="homeTaskProgress"></i></div>
              </div>

              <button id="homeUpdateNotice" class="homeUpdateBanner" hidden>Connector update available · View update</button>

              <div class="sectionLabel">Cash Discounts &amp; Follow-ups</div>
              <button class="homeStatusCard wide" id="homeDuesCard">
                <div class="homeStatusIcon" id="homeDuesIcon" aria-hidden="true">&#8377;</div>
                <div class="cardBody">
                  <b>Customer dues</b>
                  <span class="cardState" id="homeDuesState">Not checked</span>
                  <span class="cardSub" id="homeDuesSub" hidden></span>
                </div>
                <span class="cardChevron" aria-hidden="true">›</span>
              </button>

              <div class="sectionLabel">Bank Reconciliation</div>
              <div class="homeStatusGrid">
                <button class="homeStatusCard" id="homeLedgerCard">
                  <div class="homeStatusIcon" id="homeLedgerIcon" aria-hidden="true">▦</div>
                  <div class="cardBody">
                    <b>Ledger data</b>
                    <span class="cardState" id="homeLedgerState">Not synced</span>
                  </div>
                  <span class="cardChevron" aria-hidden="true">›</span>
                </button>
                <button class="homeStatusCard" id="homeVectorCard">
                  <div class="homeStatusIcon" id="homeVectorIcon" aria-hidden="true">◇</div>
                  <div class="cardBody">
                    <b>Match index</b>
                    <span class="cardState" id="homeVectorState">Not ready</span>
                  </div>
                  <span class="cardChevron" aria-hidden="true">›</span>
                </button>
              </div>

              <div class="homeActions">
                <button class="homeAction" id="connectionCheckBtn" hidden>Recheck connection</button>
                <button class="homeAction" id="homeSetupBtn" hidden>Set up ledger matching</button>
              </div>

              <div class="homeFooter">
                <span>Version ${CONNECTOR_VERSION}</span>
                <span>Closing minimizes to system tray</span>
              </div>
              <div id="statusAnnounce" class="srOnly" aria-live="polite">Checking connection</div>
            </section>

            <div id="localPanel">
              <div class="stickyHeader">
                <button id="backBtn" class="iconBtn" aria-label="Back to connector home">←</button>
                <h2 class="pageTitle">Ledger matching</h2>
              </div>
              <div id="companyIdentity" style="display:none"></div>
              <div id="ledgerCount" style="display:none"></div>
              <div id="companyGuid" style="display:none"></div>
              <div id="localDbStatus" style="display:none"></div>
              <div id="localDbPath" style="display:none"></div>
              <span id="dbStatusPill" style="display:none"></span>

              <section id="ledgerStep" class="step stepReady">
                <div class="stepHeader"><div class="stepNumber">1</div><div class="stepTitle">Ledgers</div></div>
                <div class="row rowBetween"><div><div id="syncState" class="statusLine">Ready</div><div id="lastSync" class="meta">Not updated yet</div></div><button id="syncBtn" class="btn">Refresh</button></div>
                <div id="syncCounts" class="resultNote"></div>
              </section>

              <section id="vectorStep" class="step">
                <div class="stepHeader"><div class="stepNumber">2</div><div class="stepTitle">Search index</div></div>
                <div class="row rowBetween"><div><div id="vectorState" class="statusLine">Waiting for ledgers</div><div id="lastVector" class="meta">Not indexed yet</div></div><button id="vectorBtn" class="btnSecondary">Update index</button></div>
                <div id="vectorCount" style="display:none"></div><div id="vectorProgress" class="resultNote"></div>
              </section>

              <div id="ledgerSteady" hidden>
                <div class="steadyHero">
                  <div class="steadyHeroIcon" id="steadyHeroIcon" aria-hidden="true">✓</div>
                  <div style="min-width:0;flex:1">
                    <div class="steadyHeroHead">
                      <h2 id="steadyHeroTitle">Ledgers ready</h2>
                      <span class="freshnessPill" id="steadyFreshness">Up to date</span>
                    </div>
                    <p id="steadyHeroSub">Synced recently</p>
                  </div>
                </div>
                <div class="steadyActions">
                  <button id="steadySyncBtn" class="btn" hidden>Sync now</button>
                  <button id="steadyCheckBtn" class="btnSecondary">Check for changes</button>
                </div>
                <div id="steadyProgress" class="resultNote"></div>
                <div class="steadyMeta"><span>Bank Reconciliation index</span><strong id="steadyVectorMeta">Ready</strong></div>
              </div>
            </div>

            <div id="duesPanel">
              <div class="stickyHeader">
                <button id="duesBackBtn" class="iconBtn" aria-label="Back to connector home">←</button>
                <h2 class="pageTitle">Customer dues</h2>
              </div>
              <p class="updateContext">Keeps Tally vouchers, open bills, and balances warm locally so Cash Discounts and Payment Follow-ups open in seconds.</p>
              <div class="steadyHero">
                <div class="steadyHeroIcon" id="duesHeroIcon" aria-hidden="true">&#8377;</div>
                <div style="min-width:0;flex:1">
                  <div class="steadyHeroHead">
                    <h2 id="duesHeroTitle">Customer dues</h2>
                    <span class="freshnessPill stale" id="duesPill">Not checked</span>
                  </div>
                  <p id="duesStatus" role="status" aria-live="polite">Prepare Tally data once; changes sync automatically in the background.</p>
                </div>
              </div>
              <div id="duesProgressWrap" class="homeTask" hidden>
                <div class="homeTaskHead"><b id="duesProgressText">Checking Tally…</b><span>Live</span></div>
                <div class="homeProgress indeterminate"><i></i></div>
              </div>
              <div class="steadyActions">
                <button class="btn" id="checkDuesBtn">Check customer dues</button>
                <button class="btnSecondary" id="rebuildDuesBtn" hidden>Full recheck</button>
              </div>
              <div class="steadyMeta"><span>Active company</span><strong id="duesCompany">—</strong></div>
              <div class="steadyMeta" id="duesSummaryRow" hidden><span>Cached data</span><strong id="duesSummaryText">—</strong></div>
            </div>

            <div id="updatesPanel">
              <div class="stickyHeader">
                <button id="updatesBackBtn" class="iconBtn" aria-label="Back to connector home">←</button>
                <h2 class="pageTitle">Connector updates</h2>
              </div>
              <p class="updateContext">Keep the connector fast, secure, and up to date.</p>
              <div class="steadyHero">
                <div class="steadyHeroIcon" aria-hidden="true">✓</div>
                <div style="min-width:0;flex:1">
                  <p class="meta" id="updateVersion" style="margin:0 0 2px;font-size:11px">Current version ${CONNECTOR_VERSION}</p>
                  <h2 id="updateTitle">Connector updates</h2>
                  <p id="updateCopy">Check for the latest improvements.</p>
                </div>
              </div>
              <button id="checkUpdatesBtn" class="updateAction">Check for updates</button>
              <p id="updateLastUpdated" class="meta" hidden style="margin-top:8px"></p>
              <progress id="updateProgress" max="100" value="0" hidden style="width:100%;margin-top:10px;accent-color:#2e7d3b" aria-label="Update download progress"></progress>
              <p id="updateNotice" class="meta" role="status" aria-live="polite" style="margin-top:8px"></p>
            </div>
          </main>
        </div>

        <script>
          const { ipcRenderer } = require('electron');
          document.getElementById('minimizeBtn').addEventListener('click', () => ipcRenderer.send('window:minimize'));
          document.getElementById('maximizeBtn').addEventListener('click', () => ipcRenderer.send('window:toggle-maximize'));
          document.getElementById('closeBtn').addEventListener('click', () => ipcRenderer.send('window:close'));
          const menuBtn = document.getElementById('menuBtn');
          const menu = document.getElementById('menu');
          const menuCustomerDues = document.getElementById('menuCustomerDues');
          const menuLocalMatching = document.getElementById('menuLocalMatching');
          const menuReconcile = document.getElementById('menuReconcile');
          const menuUpdates = document.getElementById('menuUpdates');
          const menuQuit = document.getElementById('menuQuit');
          const localPanel = document.getElementById('localPanel');
          const updatesPanel = document.getElementById('updatesPanel');
          const duesPanel = document.getElementById('duesPanel');
          const checkDuesBtn = document.getElementById('checkDuesBtn');
          const rebuildDuesBtn = document.getElementById('rebuildDuesBtn');
          const backBtn = document.getElementById('backBtn');
          const updatesBackBtn = document.getElementById('updatesBackBtn');
          const checkUpdatesBtn = document.getElementById('checkUpdatesBtn');
          const syncBtn = document.getElementById('syncBtn');
          const vectorBtn = document.getElementById('vectorBtn');
          const steadySyncBtn = document.getElementById('steadySyncBtn');
          const steadyCheckBtn = document.getElementById('steadyCheckBtn');
          const steadyProgress = document.getElementById('steadyProgress');
          const homeSetupBtn = document.getElementById('homeSetupBtn');
          const connectionCheckBtn = document.getElementById('connectionCheckBtn');
          const homeLedgerCard = document.getElementById('homeLedgerCard');
          const homeVectorCard = document.getElementById('homeVectorCard');
          const homeStatusPill = document.getElementById('homeStatusPill');
          const homeStatusText = document.getElementById('homeStatusText');
          const homeFy = document.getElementById('homeFy');
          const homeTask = document.getElementById('homeTask');
          const homeTaskText = document.getElementById('homeTaskText');
          const homeTaskPercent = document.getElementById('homeTaskPercent');
          const homeTaskBar = document.getElementById('homeTaskBar');
          const homeTaskProgress = document.getElementById('homeTaskProgress');
          const homeUpdateNotice = document.getElementById('homeUpdateNotice');
          let currentConnectionState = 'idle';
          let currentCompanyName = '';
          let currentFinancialYear = '';
          let matchingReady = false;
          let activeVectorTask = null;

          function fmtTime(iso){ if(!iso) return '—'; try{ return new Date(iso).toLocaleString([], {dateStyle:'medium',timeStyle:'short'}); }catch{ return iso; } }
          function fmtShortTime(iso){ if(!iso) return ''; try{ return new Date(iso).toLocaleTimeString([], {hour:'numeric',minute:'2-digit'}); }catch{ return ''; } }
          function formatCount(value){ return Number(value||0).toLocaleString('en-IN'); }

          function renderHomeHero(){
            const titleEl = document.getElementById('homeTitle');
            const copyEl = document.getElementById('homeCopy');
            if (currentConnectionState === 'connected') {
              titleEl.textContent = 'Connected to Tally';
              copyEl.textContent = 'Keep this app open in the background while using Gajkesari.';
            } else if (currentConnectionState === 'warning') {
              titleEl.textContent = 'Open a company in Tally';
              copyEl.textContent = 'TallyPrime is running. Load your company to start syncing.';
            } else if (currentConnectionState === 'expired') {
              titleEl.textContent = 'Reconnect required';
              copyEl.textContent = 'Open Gajkesari in your browser and click Connect again.';
            } else if (currentConnectionState === 'error') {
              titleEl.textContent = 'Tally not connected';
              copyEl.textContent = 'Open TallyPrime on this PC, then click Recheck connection.';
            } else if (currentConnectionState === 'running') {
              titleEl.textContent = 'Connecting to Tally…';
              copyEl.textContent = 'Checking TallyPrime and your saved connection.';
            } else {
              titleEl.textContent = 'Waiting to connect';
              copyEl.textContent = 'Open Gajkesari in your browser and click Connect.';
            }
          }

          function renderHomeTask(){
            const duesChecking = duesRequestPending || duesStatus.status === 'checking';
            if (duesChecking) {
              homeTask.hidden = false;
              homeTaskText.textContent = duesStatus.progress || 'Updating customer dues from Tally…';
              homeTaskPercent.textContent = 'Syncing';
              homeTaskBar.classList.add('indeterminate');
              homeTaskProgress.style.width = '';
              return;
            }
            if (activeVectorTask) {
              const pct = activeVectorTask.total > 0 ? Math.min(100, Math.round((activeVectorTask.done / activeVectorTask.total) * 100)) : 0;
              homeTask.hidden = false;
              homeTaskText.textContent = 'Preparing ledger match index…';
              homeTaskPercent.textContent = pct + '%';
              homeTaskBar.classList.remove('indeterminate');
              homeTaskProgress.style.width = pct + '%';
              return;
            }
            homeTask.hidden = true;
          }

          function setStatus(data){
            const state = data.state || 'idle';
            currentConnectionState = state;
            const connectedCompany = String(data.companyName || '').trim() || String(data.title || '').match(/^Connected to\\s+(.+)$/i)?.[1]?.trim() || '';
            if (connectedCompany) currentCompanyName = connectedCompany;
            else if (['error','stopped','idle','expired','warning'].includes(state)) currentCompanyName = '';
            if (data.financialYear) currentFinancialYear = String(data.financialYear).trim();
            else if (!currentCompanyName) currentFinancialYear = '';

            document.getElementById('homeCompany').textContent = currentCompanyName || (state === 'error' ? 'Tally offline' : state === 'expired' ? 'Not connected' : 'TallyPrime');
            homeFy.hidden = !currentFinancialYear;
            homeFy.textContent = currentFinancialYear ? 'FY ' + currentFinancialYear : '';

            const pillMap = {
              connected: ['', 'Connected'],
              running: ['offline', 'Connecting'],
              warning: ['warning', 'No company'],
              expired: ['warning', 'Reconnect'],
              error: ['error', 'Offline'],
              stopped: ['offline', 'Stopped'],
              idle: ['offline', 'Not paired'],
            };
            const [cls, text] = pillMap[state] || ['offline', 'Checking'];
            homeStatusPill.className = 'statusPill' + (cls ? ' ' + cls : '');
            homeStatusText.textContent = text;
            homeStatusPill.title = data.detail || data.title || text;

            const needsCheck = ['error','stopped','idle','expired','warning'].includes(state);
            connectionCheckBtn.hidden = !needsCheck;
            connectionCheckBtn.textContent = 'Recheck connection';
            homeSetupBtn.hidden = matchingReady || state !== 'connected';
            renderHomeHero();
            document.getElementById('statusAnnounce').textContent = (data.title || 'Connector') + ' ' + (data.detail || '');
          }
          ipcRenderer.on('status', (_event, data) => {
            setStatus(data);
            if(localPanel.classList.contains('open')) refreshLocalStatus();
          });

          menuBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            menu.classList.toggle('open');
          });
          document.addEventListener('click', (e) => {
            if(!menu.contains(e.target) && e.target !== menuBtn) menu.classList.remove('open');
          });
          function showUpdates(){
            menu.classList.remove('open');
            localPanel.classList.remove('open');
            duesPanel.classList.remove('open');
            updatesPanel.classList.add('open');
          }
          function showLedgerMatching(){
            menu.classList.remove('open');
            updatesPanel.classList.remove('open');
            duesPanel.classList.remove('open');
            localPanel.classList.add('open');
            refreshLocalStatus();
          }

          let duesStatus = {};
          let duesRequestPending = false;
          let duesError = '';
          function renderDues(data = duesStatus){
            if (data.companyName !== duesStatus.companyName) duesError = '';
            duesStatus = data;
            if (data.financialYear && !currentFinancialYear) {
              currentFinancialYear = String(data.financialYear).trim();
              homeFy.hidden = false;
              homeFy.textContent = 'FY ' + currentFinancialYear;
            }
            const checking = duesRequestPending || data.status === 'checking';
            const prepared = Boolean(data.checkedAt);
            const hasErr = Boolean(duesError || data.lastError);
            const ready = !checking && !hasErr && prepared;

            document.getElementById('duesCompany').textContent = [data.companyName || currentCompanyName, data.financialYear || currentFinancialYear].filter(Boolean).join(' · ') || 'No company open';
            document.getElementById('duesHeroTitle').textContent = checking ? 'Updating from Tally' : ready ? 'Customer dues ready' : hasErr ? 'Check needs attention' : 'Not prepared yet';
            const duesPill = document.getElementById('duesPill');
            duesPill.textContent = checking ? 'Checking…' : ready ? 'Up to date' : hasErr ? 'Error' : 'Not checked';
            duesPill.className = 'freshnessPill ' + (checking ? 'checking' : ready ? '' : hasErr ? 'err' : 'stale');
            const duesHeroIcon = document.getElementById('duesHeroIcon');
            duesHeroIcon.className = 'steadyHeroIcon' + (hasErr ? ' err' : (!ready && !checking) ? ' warn' : '');

            document.getElementById('duesStatus').textContent = checking
              ? (data.progress || 'Reading vouchers, open bills, and balances from Tally…')
              : (duesError || data.lastError || (prepared
                ? 'Last checked ' + fmtTime(data.checkedAt) + '. Changes sync automatically when Tally is idle.'
                : data.status === 'no_company'
                  ? 'Open a company in TallyPrime, then click Check customer dues.'
                  : 'Run once to cache Tally data locally for instant Cash Discounts and Payment Follow-ups.'));

            const progressWrap = document.getElementById('duesProgressWrap');
            progressWrap.hidden = !checking;
            if (checking) document.getElementById('duesProgressText').textContent = data.progress || 'Reading Tally…';

            const summaryRow = document.getElementById('duesSummaryRow');
            const hasCounts = typeof data.customers === 'number' || typeof data.openBills === 'number';
            summaryRow.hidden = !hasCounts;
            if (hasCounts) {
              const parts = [];
              if (typeof data.customers === 'number') parts.push(formatCount(data.customers) + ' customers');
              if (typeof data.openBills === 'number') parts.push(formatCount(data.openBills) + ' open bills');
              document.getElementById('duesSummaryText').textContent = parts.join(' · ');
            }

            const homeState = document.getElementById('homeDuesState');
            const homeSub = document.getElementById('homeDuesSub');
            homeState.textContent = checking
              ? 'Updating from Tally…'
              : ready
                ? ('Ready' + (data.checkedAt ? ' · Updated ' + fmtShortTime(data.checkedAt) : ''))
                : hasErr ? 'Needs a check' : 'Not checked yet';
            homeState.className = 'cardState' + (ready ? ' ready' : hasErr ? ' err' : '');
            const homeDuesIcon = document.getElementById('homeDuesIcon');
            homeDuesIcon.className = 'homeStatusIcon' + (ready ? ' ready' : hasErr ? ' err' : '');
            if (hasCounts && ready) {
              homeSub.hidden = false;
              homeSub.textContent = formatCount(data.customers) + ' customers · ' + formatCount(data.openBills) + ' open bills';
            } else if (hasErr) {
              homeSub.hidden = false;
              homeSub.textContent = (duesError || data.lastError || '').slice(0, 72);
            } else {
              homeSub.hidden = true;
            }

            checkDuesBtn.textContent = prepared ? 'Check for changes' : 'Check customer dues';
            checkDuesBtn.disabled = checking;
            rebuildDuesBtn.hidden = !prepared;
            rebuildDuesBtn.disabled = checking;
            renderHomeTask();
          }

          async function showDues(){
            menu.classList.remove('open');
            localPanel.classList.remove('open');
            updatesPanel.classList.remove('open');
            duesPanel.classList.add('open');
            try { renderDues(await ipcRenderer.invoke('customer-dues:get-status')); }
            catch (error) { duesError = error.message; renderDues(); }
          }
          async function checkDues(full){
            duesRequestPending = true;
            duesError = '';
            renderDues();
            try { renderDues(await ipcRenderer.invoke('customer-dues:prepare', { full })); }
            catch (error) { duesError = error.message.replace(/^.*?Error: /, ''); }
            finally { duesRequestPending = false; renderDues(); }
          }
          ipcRenderer.on('customer-dues:status', (_event, status) => renderDues(status));
          document.getElementById('homeDuesCard').addEventListener('click', showDues);
          menuCustomerDues.addEventListener('click', showDues);
          document.getElementById('duesBackBtn').addEventListener('click', () => duesPanel.classList.remove('open'));
          checkDuesBtn.addEventListener('click', () => checkDues(false));
          rebuildDuesBtn.addEventListener('click', () => checkDues(true));
          menuLocalMatching.addEventListener('click', showLedgerMatching);
          menuReconcile.addEventListener('click', () => {
            showLedgerMatching();
            runSteadySync({forceFull:true});
          });
          menuUpdates.addEventListener('click', showUpdates);
          menuQuit.addEventListener('click', () => ipcRenderer.send('app:quit'));
          homeUpdateNotice.addEventListener('click', showUpdates);
          backBtn.addEventListener('click', () => localPanel.classList.remove('open'));
          updatesBackBtn.addEventListener('click', () => updatesPanel.classList.remove('open'));
          homeSetupBtn.addEventListener('click', showLedgerMatching);
          connectionCheckBtn.addEventListener('click', async () => {
            connectionCheckBtn.disabled = true;
            connectionCheckBtn.textContent = 'Checking…';
            try{
              const status = await ipcRenderer.invoke('connection:recheck');
              setStatus(status || {});
              await refreshLocalStatus();
            }catch(e){
              setStatus({ title:'Tally not connected', detail:e.message || String(e), state:'error' });
            } finally { connectionCheckBtn.disabled = false; }
          });
          homeLedgerCard.addEventListener('click', showLedgerMatching);
          homeVectorCard.addEventListener('click', showLedgerMatching);

          let updateState = {phase:'idle'};
          function renderUpdate(state){
            updateState = state;
            const phase = state.phase;
            document.getElementById('updateTitle').textContent = ({available:'Update available',current:"You're up to date",installed:'Updated successfully',error:'Update needs attention',ready:'Ready to update',waiting:'Finish Tally work first',restarting:'Restarting connector',checking:'Checking for updates',downloading:'Downloading update',verifying:'Verifying update'})[phase] || 'Connector updates';
            document.getElementById('updateCopy').textContent = state.message || '';
            document.getElementById('updateVersion').textContent = 'Current version ' + (state.currentVersion || '${CONNECTOR_VERSION}');
            const lastUpdated = document.getElementById('updateLastUpdated');
            lastUpdated.hidden = !state.lastUpdatedAt;
            lastUpdated.textContent = state.lastUpdatedAt ? 'Last updated: ' + fmtTime(state.lastUpdatedAt) : '';
            const busy = ['checking','downloading','verifying','restarting'].includes(phase);
            checkUpdatesBtn.disabled = busy;
            checkUpdatesBtn.textContent = busy ? (phase === 'downloading' ? 'Downloading… '+(state.progress || 0)+'%' : 'Please wait…')
              : phase === 'available' ? 'Update now' : ['ready','waiting'].includes(phase) ? 'Restart and update' : 'Check for updates';
            const progress = document.getElementById('updateProgress');
            progress.hidden = !['downloading','verifying','ready','waiting','restarting'].includes(phase);
            progress.value = state.progress || 0;
            document.getElementById('updateNotice').textContent = ['ready','waiting','restarting'].includes(phase) ? 'Your connection and saved settings will be kept. Only the connector restarts.' : '';
            const hasUpdate = ['available','ready','waiting'].includes(phase);
            menuUpdates.textContent = hasUpdate ? 'Connector updates · New' : 'Connector updates';
            homeUpdateNotice.hidden = !hasUpdate;
          }
          ipcRenderer.on('updates:state',(_event,state)=>renderUpdate(state));
          ipcRenderer.invoke('updates:state').then(renderUpdate).catch(()=>{});
          checkUpdatesBtn.addEventListener('click', async () => {
            checkUpdatesBtn.disabled = true;
            try {
              if(updateState.phase === 'available'){
                renderUpdate(await ipcRenderer.invoke('updates:download'));
                if(updateState.phase === 'ready')renderUpdate(await ipcRenderer.invoke('updates:install'));
              }else if(['ready','waiting'].includes(updateState.phase))renderUpdate(await ipcRenderer.invoke('updates:install'));
              else renderUpdate(await ipcRenderer.invoke('updates:check'));
            }catch{renderUpdate({...updateState,phase:'error',message:'Could not update. Please try again.'});}
          });
          ipcRenderer.on('navigate:updates', showUpdates);

          async function refreshLocalStatus(){
            try{
              const s = await ipcRenderer.invoke('local-matching:getStatus');
              document.getElementById('localDbStatus').textContent = s.db.exists ? 'Local data ready' : 'Local data not created';
              document.getElementById('localDbPath').textContent = s.db.path || '';
              document.getElementById('companyIdentity').textContent = s.tally.companyName || 'Open a company in Tally';
              if(s.tally.companyName) {
                currentCompanyName = s.tally.companyName;
                document.getElementById('homeCompany').textContent = s.tally.companyName;
              }
              document.getElementById('companyGuid').textContent = s.tally.companyGuid ? 'GUID: '+s.tally.companyGuid : '';
              document.getElementById('ledgerCount').textContent = formatCount(s.ledgers.count);
              document.getElementById('lastSync').textContent = s.ledgers.lastSyncAt ? 'Updated '+fmtTime(s.ledgers.lastSyncAt) : 'Not updated yet';
              document.getElementById('syncState').textContent = s.ledgers.count ? 'Ready' : 'Not synced';
              const sc = s.ledgers.counts;
              const syncCountsEl = document.getElementById('syncCounts');
              if(sc && (sc.added || sc.updated || sc.deleted)){
                syncCountsEl.style.display='block';
                syncCountsEl.textContent = sc.added+' added · '+sc.updated+' updated · '+sc.deleted+' removed';
              } else { syncCountsEl.style.display='none'; }

              const ledgersReady = Boolean(s.ledgers.count);
              const homeLedgerState = document.getElementById('homeLedgerState');
              const homeLedgerIcon = document.getElementById('homeLedgerIcon');
              homeLedgerState.textContent = ledgersReady ? formatCount(s.ledgers.count)+' ledgers' : 'Not synced';
              homeLedgerState.className = 'cardState' + (ledgersReady ? ' ready' : '');
              homeLedgerIcon.className = 'homeStatusIcon' + (ledgersReady ? ' ready' : '');
              homeLedgerIcon.textContent = ledgersReady ? '✓' : '▦';

              const v = s.vector;
              const searchReady = v.status==='ready' && (v.vectorCount||0)>0;
              matchingReady = searchReady;
              const syncChangeCount = sc ? Number(sc.added||0) + Number(sc.updated||0) + Number(sc.deleted||0) : 0;
              const vectorCoversLatestSync = Boolean(
                searchReady &&
                Number(v.vectorCount||0) >= Number(s.ledgers.count||0) &&
                Date.parse(v.lastVectorisedAt || '') >= Date.parse(s.ledgers.lastSyncAt || '')
              );
              const hasChanges = syncChangeCount > 0 && !vectorCoversLatestSync;
              const steadyReady = Boolean(s.ledgers.count && (searchReady || (hasChanges && Number(v.vectorCount||0) > 0)));
              document.getElementById('ledgerStep').hidden = steadyReady;
              document.getElementById('vectorStep').hidden = steadyReady;
              document.getElementById('ledgerSteady').hidden = !steadyReady;

              const vectorState = document.getElementById('vectorState');
              const indexed = Number(v.indexedCount || v.vectorCount || v.progress?.done || 0);
              const indexTotal = Number(v.progress?.total || s.ledgers.count || 0);
              vectorState.textContent = v.error
                ? 'AI vector search unavailable'
                : searchReady
                  ? formatCount(indexed)+' of '+formatCount(indexTotal)+' indexed'
                  : v.status==='indexing'
                    ? formatCount(indexed)+' of '+formatCount(indexTotal)+' indexed'
                    : s.ledgers.count ? 'Ready to index' : 'Waiting for ledgers';
              vectorState.style.color = v.error ? 'var(--danger)' : '';

              const homeVectorState = document.getElementById('homeVectorState');
              const homeVectorIcon = document.getElementById('homeVectorIcon');
              homeVectorState.textContent = searchReady ? formatCount(indexed)+' ready' : v.status==='indexing' ? formatCount(indexed)+' of '+formatCount(indexTotal) : s.ledgers.count ? 'Needs setup' : 'Not ready';
              homeVectorState.className = 'cardState' + (searchReady ? ' ready' : v.error ? ' err' : '');
              homeVectorIcon.className = 'homeStatusIcon' + (searchReady ? ' ready' : v.error ? ' err' : '');
              homeVectorIcon.textContent = searchReady ? '✓' : '◇';

              homeSetupBtn.hidden = Boolean(searchReady) || currentConnectionState !== 'connected';
              if (v.status !== 'indexing') { activeVectorTask = null; renderHomeTask(); }

              if(steadyReady){
                const steadyIcon = document.getElementById('steadyHeroIcon');
                const steadyPill = document.getElementById('steadyFreshness');
                steadyIcon.textContent = hasChanges ? '!' : '✓';
                steadyIcon.className = 'steadyHeroIcon' + (hasChanges ? ' warn' : '');
                document.getElementById('steadyHeroTitle').textContent = hasChanges ? (Number(sc.added||0) + Number(sc.updated||0)) + ' changed ledgers found' : formatCount(s.ledgers.count)+' ledgers synced';
                steadyPill.textContent = hasChanges ? 'Sync recommended' : 'Up to date';
                steadyPill.className = 'freshnessPill' + (hasChanges ? ' stale' : '');
                document.getElementById('steadyHeroSub').textContent = hasChanges ? 'Sync again to include new ledgers in matching.' : (s.ledgers.lastSyncAt ? 'Last synced '+fmtTime(s.ledgers.lastSyncAt) : 'Synced recently');
                document.getElementById('steadyVectorMeta').textContent = formatCount(indexed)+' of '+formatCount(indexTotal)+' ready';
                steadySyncBtn.hidden = !hasChanges; steadyCheckBtn.hidden = hasChanges; steadyCheckBtn.disabled = false;
              }
              document.getElementById('vectorCount').textContent = v.vectorCount||0;
              const progressEl = document.getElementById('vectorProgress');
              progressEl.style.display = v.error ? 'block' : 'none';
              progressEl.textContent = v.error ? v.error : '';
              document.getElementById('lastVector').textContent = v.lastVectorisedAt ? 'Updated '+fmtTime(v.lastVectorisedAt) : 'Not indexed yet';
            }catch(e){
              document.getElementById('localDbStatus').textContent = 'Error: '+(e.message||String(e));
            }
          }

          function setSyncState(state, isError){
            const el = document.getElementById('syncState');
            el.textContent = state;
            el.style.color = isError ? 'var(--danger)' : 'var(--ink)';
          }
          function setVectorState(state, isError){
            const el = document.getElementById('vectorState');
            el.textContent = state;
            el.style.color = isError ? 'var(--danger)' : 'var(--ink)';
          }

          ipcRenderer.on('local-matching:vector-progress', (_event, progress) => {
            const done = Number(progress?.done || 0);
            const total = Number(progress?.total || 0);
            activeVectorTask = total > 0 && done < total ? { done, total } : null;
            renderHomeTask();
            setVectorState(formatCount(done)+' of '+formatCount(total)+' indexed', false);
          });

          syncBtn.addEventListener('click', async () => {
            syncBtn.disabled=true; syncBtn.textContent='Updating…'; setSyncState('Reading ledgers from Tally…');
            try{
              await ipcRenderer.invoke('local-matching:sync');
              setSyncState('Ledger list updated successfully', false);
              await refreshLocalStatus();
            }catch(e){
              setSyncState(e.message||String(e), true);
            } finally { syncBtn.disabled=false; syncBtn.textContent='Refresh'; }
          });

          vectorBtn.addEventListener('click', async () => {
            vectorBtn.disabled=true; vectorBtn.textContent='Updating…'; setVectorState('Starting…');
            try{
              const r = await ipcRenderer.invoke('local-matching:vectorise');
              activeVectorTask = null; renderHomeTask();
              setVectorState(formatCount(r.vectorCount)+' of '+formatCount(r.vectorCount)+' indexed', false);
              await refreshLocalStatus();
            }catch(e){
              activeVectorTask = null; renderHomeTask();
              setVectorState(e.message||String(e), true);
            } finally { vectorBtn.disabled=false; vectorBtn.textContent='Update index'; }
          });

          async function runSteadySync({includeVectors=false, forceFull=false} = {}){
            const button = includeVectors ? steadySyncBtn : steadyCheckBtn;
            button.disabled = true; button.textContent = forceFull ? 'Reconciling…' : includeVectors ? 'Syncing…' : 'Checking…';
            steadyProgress.style.display = 'block'; steadyProgress.textContent = forceFull ? 'Checking Tally for deleted ledgers…' : includeVectors ? 'Updating ledger data and matching…' : 'Checking Tally for ledger changes…';
            try{
              await ipcRenderer.invoke('local-matching:sync', {forceFull});
              steadyProgress.style.display = 'none';
              await refreshLocalStatus();
            }catch(e){ steadyProgress.style.display = 'block'; steadyProgress.textContent = e.message || String(e); }
            finally { button.disabled=false; button.textContent = includeVectors ? 'Sync now' : 'Check for changes'; }
          }
          steadyCheckBtn.addEventListener('click', () => runSteadySync());
          steadySyncBtn.addEventListener('click', () => runSteadySync({includeVectors:true}));

          setTimeout(()=>refreshLocalStatus(), 600);
          if(${process.argv.includes("--show-updates") ? "true" : "false"}) setTimeout(showUpdates, 900);
        </script>
      </body>
    </html>
  `)}`;

  if(!process.argv.includes("--background"))mainWindow.once("ready-to-show", showWindow);
  mainWindow.webContents.on("did-finish-load", () => {
    sendStatus(lastStatus);
    mainWindow.webContents.send("customer-dues:status", runner?.customerDuesStatus() ?? { status: "no_company" });
    if(updateAcknowledgement){fs.writeFileSync(updateAcknowledgement,JSON.stringify({version:CONNECTOR_VERSION}));updateAcknowledgement=null;}
  });
  mainWindow.webContents.on("did-fail-load", (_event, code, description) => {
    appendLog(errPath, `Connector status page failed to load (${code}: ${description}).`);
  });
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    appendLog(errPath, `Connector renderer stopped (${details.reason || "unknown"}). Reloading status page.`);
    if (!mainWindow?.isDestroyed()) {
      void mainWindow.loadURL(connectorPage);
    }
  });
  void mainWindow.loadURL(connectorPage).catch((error) => {
    appendLog(errPath, `Connector status page could not be opened: ${formatConnectorError(error)}`);
    showWindow();
  });
  mainWindow.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    mainWindow.hide();
  });
}

app.setName(CONNECTOR_NAME);
app.setAppUserModelId(APP_USER_MODEL_ID);
app.on("before-quit", () => {
  quitting = true;
  if (tray && !tray.isDestroyed()) tray.destroy();
  void closeZvecCollections();
  if (runner && !runner.stopped) runner.stop("application quitting");
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.setAsDefaultProtocolClient(PROTOCOL_NAME);
  app.on("second-instance", (_event, argv) => {
    const protocolArg = argv.find((entry) => entry.startsWith(`${PROTOCOL_NAME}://`));
    if (protocolArg) handleProtocolUrl(protocolArg);
    if (argv.includes("--show-updates") && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("navigate:updates");
    }
    showWindow();
  });
  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (mainWindow) handleProtocolUrl(url);
    else pendingProtocolUrl = url;
  });
  app.whenReady().then(async () => {
    if (process.platform==="win32" && (app.isPackaged || isRegisteredNsisInstall())) {
      app.setLoginItemSettings({openAtLogin:true,path:process.execPath,args:["--background"]});
      const dir=path.join(app.getPath("userData"),"updates");
      try{
        const receipt=JSON.parse(fs.readFileSync(path.join(dir,"update-result.json"),"utf8").replace(/^\uFEFF/,""));
        if(receipt.status==="installed" && receipt.version===CONNECTOR_VERSION)updateAcknowledgement=path.join(dir,"update-ack.json");
      }catch{}
    }
    installSystemNetworkFetch();
    await startConnectorUpdater();
    ipcMain.on("window:minimize", () => mainWindow?.minimize());
    ipcMain.on("window:toggle-maximize", () => {
      if (!mainWindow) return;
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    });
    ipcMain.on("window:close", () => mainWindow?.close());
    ipcMain.on("app:quit", () => { quitting = true; app.quit(); });
    // Local Matching IPC (read-only, persistent)
    try {
      ipcMain.handle("connection:recheck", async () => handleConnectionRecheck());
      ipcMain.handle("customer-dues:get-status", () => runner?.customerDuesStatus() ?? { status: "no_company" });
      ipcMain.handle("customer-dues:prepare", (_event, payload) => {
        if (updateInstalling) throw new Error("The connector is restarting for an update.");
        if (!runner || runner.stopped) throw new Error("Connect this PC to Gajkesari first.");
        return runner.prepareCustomerDues({ full: payload?.full === true });
      });
      ipcMain.handle("local-matching:getStatus", async () => getLocalMatchingStatus());
      ipcMain.handle("local-matching:sync", async (_event, payload) => scheduleLocalSync({ forceFull: payload?.forceFull === true }));
      ipcMain.handle("local-matching:vectorise", async () => {
        if (updateInstalling) throw new Error("The connector is restarting for an update.");
        vectorising = true;
        try { return await handleLocalVectorise(); } finally { vectorising = false; }
      });
      ipcMain.handle("local-matching:suggest", async (_event, payload) => {
        const topK = payload?.topK || payload?.top_k || 10;
        return await suggestLedgers({
          narration: payload?.narration || payload?.query || payload?.ledger || "",
          query: payload?.query || payload?.narration || payload?.ledger || "",
          companyId: payload?.companyId || payload?.companyGuid || null,
          companyName: payload?.companyName || null,
          companyGuid: payload?.companyGuid || null,
          topK,
          appUserDataPath: app.getPath("userData"),
          embedTexts: requestSemanticEmbeddings,
        });
      });
      ipcMain.handle("local-matching:suggest-batch", async (_event, payload) => {
        const queries = payload?.queries || payload?.items;
        return await suggestLedgersBatch({
          queries,
          companyId: payload?.companyId || payload?.companyGuid || null,
          companyName: payload?.companyName || null,
          companyGuid: payload?.companyGuid || null,
          topK: payload?.topK || payload?.top_k || 5,
          appUserDataPath: app.getPath("userData"),
          embedTexts: requestSemanticEmbeddings,
        });
      });
      ipcMain.handle("document-parsing:parse", async (_event, payload) => parseDocumentLocal(payload || {}));
      ipcMain.handle("document-parsing:parse-and-suggest", async (_event, payload) =>
        parseDocumentAndSuggestLedgers(payload || {}, {
          appUserDataPath: app.getPath("userData"),
          embedTexts: requestSemanticEmbeddings,
        })
      );
    } catch (e) { appendLog(errPath, `Local Matching IPC failed: ${formatConnectorError(e)}`); }
    createWindow();
    createTray();
    const protocolArg =
      process.argv.find((entry) => entry.startsWith(`${PROTOCOL_NAME}://`)) || pendingProtocolUrl;
    if (protocolArg) {
      handleProtocolUrl(protocolArg);
    } else {
      startRunner().catch((error) => {
        const message = formatConnectorError(error);
        appendLog(errPath, message);
        sendStatus({
          title: "Waiting for connection",
          detail: `Open ${BRAND_NAME} and click Connect.`,
          state: "idle",
        });
      });
    }
  });
}
