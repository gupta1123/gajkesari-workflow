#!/usr/bin/env node

import fs from "node:fs";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { rootCertificates } from "node:tls";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { AsyncLocalStorage } from "node:async_hooks";
import { parseDocumentLocal, warmDocumentParser } from "./document-parsing/parser.mjs";
import { parseDocumentAndSuggestLedgers } from "./document-parsing/parse-and-suggest.mjs";
import { getLocalMasterCatalogue, loadLocalDb } from "./local-matching/store.mjs";
import { warmZvecCollection } from "./local-matching/vector.mjs";
import { planChronologicalBillAllocations } from "./local-matching/bill-allocation.mjs";
import {
  evidenceCachePath, needsKeyReconcile, planEvidenceRefresh, RECONCILE_EVERY_MS,
} from "./company-evidence-cache.mjs";
import { closeEvidenceStores, evidenceDbPath, getEvidenceStore } from "./company-evidence-store.mjs";
import { normalizeBillRefKey, noteReferences, sale, settlementProof, suggestOnAccount, traceAdvances } from "./settlement-evidence.mjs";
import { startOperatorWorker, summarizeDashboard } from "./operator-worker.mjs";
import { analyseCashDiscountNarration, isCashDiscountRecoveryStatus, buildLiveCashDiscountDashboard, resolveScopedLedgers } from "./operator-analysis.generated.mjs";
import { createCustomerDues } from "./customer-dues.mjs";
import { applySeparatePaymentDecision } from "./local-matching/duplicate-resolution.mjs";
import {
  activeVouchers,
  ensureVoucherPartition,
  financialYearRange,
  getCachedBillBucket,
  loadOperationalCache,
  operationalStatus,
  putCachedBillBucket,
  saveOperationalCache,
  upsertVoucherPartition,
} from "./local-matching/operational-cache.mjs";

const liveReadContext = new AsyncLocalStorage();
const commandExecutionContext = new AsyncLocalStorage();
const liveMasterCache = new Map();

const BRIDGE_VERSION = "0.1.106";
const DEFAULT_TALLY_URL = "http://localhost:9000";
const DEFAULT_HEARTBEAT_INTERVAL_MS = 3_000;
const MAX_COMMANDS_PER_CYCLE = 50;
const TALLY_IMPORT_TIMEOUT_MS = 30_000;
const BACKEND_REQUEST_TIMEOUT_MS = 10_000;
const TALLY_HEARTBEAT_PROBE_INTERVAL_MS = 15_000;
// Exports can be larger than imports, but they must still release the bridge
// cycle if Tally is busy or has stopped responding.
const TALLY_EXPORT_TIMEOUT_MS = 60_000;
const BANK_MATCH_READ_TIMEOUT_MS = 20_000;
const BANK_MATCH_MAX_XML_BYTES = 8 * 1024 * 1024;
const BANK_MATCH_MAX_BILL_RESULT_BYTES = 4 * 1024 * 1024;
const BANK_MATCH_BILL_BUDGET_MS = 90_000;
const OPEN_BILL_LEDGER_BATCH_SIZE = 50;
const CONFIG_DIR = path.join(os.homedir(), ".gajkesari-tally-bridge");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");
const INSTALLATION_ID_PATH = path.join(CONFIG_DIR, "installation-id");
const MAX_NATIVE_DEBIT_NOTE_PDF_BYTES = 5 * 1024 * 1024;
const MAX_PURCHASE_SOURCE_PDF_BYTES = 25 * 1024 * 1024;
const PURCHASE_DOCUMENT_UDFS = {
  path: { name: "GajkesariSourceDocumentPath", index: 30001 },
  name: { name: "GajkesariSourceDocumentName", index: 30002 },
  sha256: { name: "GajkesariSourceDocumentSha256", index: 30003 },
  id: { name: "GajkesariSourceDocumentId", index: 30004 },
};
const DEFAULT_TALLY_DATA_ROOT = path.join(process.env.PUBLIC || "C:\\Users\\Public", "TallyPrime", "data");
const CURRENT_FILE = fileURLToPath(import.meta.url);
let cachedWindowsTlsCertificates;
let connectorPipelineWarmupPromise = null;
const CONNECTOR_PIPELINE_WARMUP_DELAY_MS = 2_000;

async function requestBridgeSemanticEmbeddings(config, inputs) {
  if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > 256) {
    throw new Error("AI embedding batch requires 1-256 inputs.");
  }
  const response = await fetch(`${config.apiBase}/api/tally/bridge/embeddings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.bridgeToken}`,
    },
    body: JSON.stringify({ connectionId: config.connectionId, inputs }),
    signal: AbortSignal.timeout(60_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(String(payload?.error || `Secure embedding request failed (${response.status}).`));
  }
  const embeddings = payload?.embeddings;
  if (!Array.isArray(embeddings) || embeddings.length !== inputs.length) {
    throw new Error("The secure embedding service returned an incomplete batch.");
  }
  return embeddings;
}

function warmConnectorPipeline(config, options = {}) {
  if (connectorPipelineWarmupPromise) return connectorPipelineWarmupPromise;
  // Let Electron finish painting the window before native PDF/Zvec startup
  // work begins. A document command arriving in this interval awaits the same
  // promise, so it can never race the warm-up.
  connectorPipelineWarmupPromise = new Promise((resolve) => {
    setTimeout(resolve, Number(options.pipelineWarmupDelayMs ?? CONNECTOR_PIPELINE_WARMUP_DELAY_MS));
  }).then(async () => {
    const startedAt = Date.now();
    const results = await Promise.allSettled([
      warmDocumentParser(),
      warmZvecCollection({
        companyName: config.companyName || null,
        companyGuid: config.companyGuid || null,
        appUserDataPath: options.appUserDataPath,
        baseDir: options.localMatchingBaseDir,
      }),
      requestBridgeSemanticEmbeddings(config, ["Connector startup warm-up"]),
    ]);
    const failures = results.filter((result) => result.status === "rejected");
    const elapsed = Date.now() - startedAt;
    if (failures.length) {
      const detail = failures.map((result) => result.reason?.message || String(result.reason)).join("; ");
      emitLog(options, "error", `Connector pipeline warm-up completed with ${failures.length} unavailable component(s) in ${elapsed} ms: ${detail}`);
    } else {
      emitLog(options, "info", `Connector document pipeline warmed in ${elapsed} ms.`);
    }
    return { ready: failures.length === 0, elapsed, results };
  });
  return connectorPipelineWarmupPromise;
}

function windowsTlsCertificates() {
  if (cachedWindowsTlsCertificates) return cachedWindowsTlsCertificates;
  cachedWindowsTlsCertificates = [...rootCertificates];
  if (process.platform !== "win32") return cachedWindowsTlsCertificates;

  try {
    const powershell = path.join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe"
    );
    const output = execFileSync(
      powershell,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$locations = [System.Security.Cryptography.X509Certificates.StoreLocation]::LocalMachine,[System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser; foreach ($location in $locations) { foreach ($name in 'Root','CA') { $store = [System.Security.Cryptography.X509Certificates.X509Store]::new($name,$location); try { $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly); foreach ($certificate in $store.Certificates) { [Convert]::ToBase64String($certificate.RawData) } } finally { $store.Close() } } }",
      ],
      { encoding: "utf8", windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }
    );
    const windowsRoots = output
      .split(/\r?\n/)
      .map((value) => value.trim())
      .filter(Boolean)
      .flatMap((value) => {
        try {
          return [new X509Certificate(Buffer.from(value, "base64")).toString()];
        } catch {
          return [];
        }
      });
    cachedWindowsTlsCertificates.push(...windowsRoots);
  } catch {
    // The standard Node root set remains available if Windows certificate
    // discovery is blocked by local policy.
  }
  return cachedWindowsTlsCertificates;
}

function parseArgs(argv) {
  const args = {};

  for (let index = 0; index < argv.length; index += 1) {
    const entry = argv[index];
    if (!entry.startsWith("--")) {
      continue;
    }

    const key = entry.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      args[key] = "true";
      continue;
    }

    args[key] = next;
    index += 1;
  }

  return args;
}

function required(value, name) {
  if (!value) {
    throw new Error(`Missing required argument: --${name}`);
  }

  return value;
}

function normalizeBaseUrl(value) {
  return required(value, "api-base").replace(/\/+$/, "");
}

function normalizeTallyUrl(value) {
  return (value || DEFAULT_TALLY_URL).replace(/\/+$/, "");
}

function formatTallyConnectivityError(tallyUrl, error) {
  const target = normalizeTallyUrl(tallyUrl);
  const baseMessage = error instanceof Error ? error.message : String(error ?? "Unable to reach Tally.");
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : null;
  const causeCode = cause && typeof cause.code === "string" ? cause.code : "";
  const causeMessage = cause?.message || "";
  const combined = `${baseMessage} ${causeMessage} ${causeCode}`.trim();

  if (/fetch failed|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|AbortError/i.test(combined)) {
    return `Unable to reach Tally at ${target}. Check the Tally server IP/hostname, port 9000, Windows firewall, and that this connector machine is on the same LAN or VPN.`;
  }

  return combined || `Unable to reach Tally at ${target}.`;
}

function readConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    return null;
  }

  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));

  // Older connector releases persisted the last detected Tally company here.
  // That value is session state, not configuration: on the next launch it can
  // incorrectly override the company that is actually active in TallyPrime.
  if (Object.prototype.hasOwnProperty.call(config, "companyName")) {
    delete config.companyName;
    writeConfig(config);
  }

  return config;
}

function formatCliError(error) {
  if (!(error instanceof Error)) {
    return String(error);
  }

  const cause = error.cause;
  if (cause instanceof Error) {
    const code = typeof cause.code === "string" ? ` (${cause.code})` : "";
    return `${error.message}: ${cause.message}${code}`;
  }

  return error.message;
}

function writeConfig(config) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

function deleteConfig() {
  if (fs.existsSync(CONFIG_PATH)) {
    fs.rmSync(CONFIG_PATH, { force: true });
  }
}

function createMachineId() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });

  let installationId = "";
  if (fs.existsSync(INSTALLATION_ID_PATH)) {
    installationId = fs.readFileSync(INSTALLATION_ID_PATH, "utf8").trim();
  }
  if (!installationId) {
    installationId = randomUUID();
    fs.writeFileSync(INSTALLATION_ID_PATH, `${installationId}\n`, { mode: 0o600 });
  }

  return `${os.hostname()}-${os.platform()}-${os.arch()}-${installationId}`;
}

async function readJsonResponse(response) {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { error: text || `HTTP ${response.status}` };
  }
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
    .replaceAll("\r", "&#13;")
    .replaceAll("\n", "&#10;")
    .replaceAll("\t", "&#9;");
}

// Tally reads UTF-8 request bodies as ANSI and answers non-Unicode, turning
// names such as "Party – Jalna" into "Party ? Jalna". A UTF-16LE request makes
// Tally both match and return the exact Unicode ledger names.
export function buildTallyXmlRequest(xml) {
  return {
    headers: { "Content-Type": "text/xml; charset=utf-16" },
    body: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(String(xml), "utf16le")]),
  };
}

// Tab, CR and LF are kept because Tally allows them in master names;
// cleanXmlText still folds them into spaces for display text.
function decodeCharacterReference(parsed) {
  return Number.isFinite(parsed) && (parsed >= 32 || parsed === 9 || parsed === 10 || parsed === 13)
    ? String.fromCodePoint(parsed)
    : " ";
}

function decodeXmlEntities(value) {
  let decoded = String(value ?? "");
  for (let index = 0; index < 3; index += 1) {
    const next = decoded
      .replace(/&#x([0-9a-f]+);/gi, (_, code) => decodeCharacterReference(Number.parseInt(code, 16)))
      .replace(/&#(\d+);/g, (_, code) => decodeCharacterReference(Number.parseInt(code, 10)))
      .replaceAll("&amp;", "&")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&apos;", "'");
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function cleanXmlText(value) {
  return decodeXmlEntities(value)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const TAG_TEXT_REGEX_CACHE = new Map();
const UDF_TAG_TEXT_REGEX_CACHE = new Map();
const TAG_TEXTS_REGEX_CACHE = new Map();
const ATTR_REGEX_CACHE = new Map();
const BLOCK_REGEX_CACHE = new Map();

function escapeRegexTag(tagName) {
  return String(tagName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getTagText(block, tagName) {
  let regex = TAG_TEXT_REGEX_CACHE.get(tagName);
  if (!regex) {
    const t = escapeRegexTag(tagName);
    regex = new RegExp(`<${t}(?:\\s[^>]*)?(?<!\\/)>([\\s\\S]*?)<\\/${t}>`, "i");
    TAG_TEXT_REGEX_CACHE.set(tagName, regex);
  }
  const match = regex.exec(block);
  return match ? cleanXmlText(match[1]) : null;
}

function getUdfTagText(block, tagName) {
  let regex = UDF_TAG_TEXT_REGEX_CACHE.get(tagName);
  if (!regex) {
    const t = escapeRegexTag(tagName);
    regex = new RegExp(`<(?:UDF:)?${t}(?:\\s[^>]*)?(?<!\\/)>([\\s\\S]*?)<\\/(?:UDF:)?${t}>`, "i");
    UDF_TAG_TEXT_REGEX_CACHE.set(tagName, regex);
  }
  const match = regex.exec(block);
  return match ? cleanXmlText(match[1]) : null;
}

function getTagTexts(block, tagName) {
  let regex = TAG_TEXTS_REGEX_CACHE.get(tagName);
  if (!regex) {
    const t = escapeRegexTag(tagName);
    regex = new RegExp(`<${t}(?:\\s[^>]*)?(?<!\\/)>([\\s\\S]*?)<\\/${t}>`, "gi");
    TAG_TEXTS_REGEX_CACHE.set(tagName, regex);
  }
  regex.lastIndex = 0;
  const results = [];
  let match = regex.exec(block);
  while (match) {
    const cleaned = cleanXmlText(match[1]);
    if (cleaned) results.push(cleaned);
    match = regex.exec(block);
  }
  return results;
}

function getAttribute(block, attributeName) {
  let regex = ATTR_REGEX_CACHE.get(attributeName);
  if (!regex) {
    const a = escapeRegexTag(attributeName);
    regex = new RegExp(`\\b${a}\\s*=\\s*"([^"]*)"`, "i");
    ATTR_REGEX_CACHE.set(attributeName, regex);
  }
  const match = regex.exec(block);
  return match ? cleanXmlText(match[1]) : null;
}

// Master names must round-trip to Tally byte-for-byte (Tally keeps trailing
// line breaks and repeated spaces in names), so only XML entities are decoded.
function getExactMasterName(block) {
  const match = block.match(/\bNAME\s*=\s*"([^"]*)"/i) || block.match(/<NAME(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/NAME>/i);
  const name = match ? decodeXmlEntities(match[1]) : "";
  return name.trim() ? name : null;
}

function extractBlocks(xml, tagName) {
  let regex = BLOCK_REGEX_CACHE.get(tagName);
  if (!regex) {
    const t = escapeRegexTag(tagName);
    regex = new RegExp(`<${t}(?:\\s[^>]*)?(?<!\\/)>[\\s\\S]*?<\\/${t}>`, "gi");
    BLOCK_REGEX_CACHE.set(tagName, regex);
  }
  regex.lastIndex = 0;
  const blocks = [];
  let match = regex.exec(xml);

  while (match) {
    blocks.push(match[0]);
    match = regex.exec(xml);
  }

  return blocks;
}

function buildTallyReadinessXml(companyName) {
  const companyVariable = companyName
    ? `<SVCURRENTCOMPANY>${escapeXml(companyName)}</SVCURRENTCOMPANY>`
    : "";

  return [
    "<ENVELOPE>",
    "<HEADER>",
    "<VERSION>1</VERSION>",
    "<TALLYREQUEST>Export</TALLYREQUEST>",
    "<TYPE>Collection</TYPE>",
    "<ID>Gajkesari Ledgers Probe</ID>",
    "</HEADER>",
    "<BODY>",
    "<DESC>",
    "<STATICVARIABLES>",
    companyVariable,
    "<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>",
    "</STATICVARIABLES>",
    "<TDL>",
    "<TDLMESSAGE>",
    '<COLLECTION NAME="Gajkesari Ledgers Probe" ISMODIFY="No">',
    "<TYPE>Ledger</TYPE>",
    "<FETCH>Name,Parent,GUID</FETCH>",
    "</COLLECTION>",
    "</TDLMESSAGE>",
    "</TDL>",
    "</DESC>",
    "</BODY>",
    "</ENVELOPE>",
  ].join("");
}

function buildCollectionExportXml({
  collectionName,
  tallyType,
  fetchFields,
  companyName,
  childOf,
  dateFrom,
  dateTo,
  formulae = [],
  filterNames = [],
}) {
  const companyVariable = companyName
    ? `<SVCURRENTCOMPANY>${escapeXml(companyName)}</SVCURRENTCOMPANY>`
    : "";
  const dateVariables = [
    dateFrom ? `<SVFROMDATE TYPE="Date">${escapeXml(String(dateFrom).replaceAll("-", ""))}</SVFROMDATE>` : "",
    dateTo ? `<SVTODATE TYPE="Date">${escapeXml(String(dateTo).replaceAll("-", ""))}</SVTODATE>` : "",
  ].filter(Boolean);
  const childOfFilter = childOf
    ? `<ADD>CHILD OF : ${escapeXml(childOf)}</ADD>`
    : "";
  const safeFormulae = formulae.filter(
    (formula) => formula && /^[A-Za-z][A-Za-z0-9_]*$/.test(String(formula.name || "")) && String(formula.formula || "").trim()
  );
  const availableFormulaNames = new Set(safeFormulae.map((formula) => formula.name));
  const appliedFilterNames = filterNames.filter((name) => availableFormulaNames.has(name));
  const collectionFilter = appliedFilterNames.length > 0
    ? `<FILTER>${escapeXml(appliedFilterNames.join(","))}</FILTER>`
    : "";
  const formulaDefinitions = safeFormulae.map(
    ({ name, formula }) =>
      `<SYSTEM TYPE="Formulae" NAME="${escapeXml(name)}" ISMODIFY="No">${escapeXml(String(formula).trim())}</SYSTEM>`
  );

  return [
    "<ENVELOPE>",
    "<HEADER>",
    "<VERSION>1</VERSION>",
    "<TALLYREQUEST>Export</TALLYREQUEST>",
    "<TYPE>Collection</TYPE>",
    `<ID>${escapeXml(collectionName)}</ID>`,
    "</HEADER>",
    "<BODY>",
    "<DESC>",
    "<STATICVARIABLES>",
    companyVariable,
    ...dateVariables,
    "<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>",
    "</STATICVARIABLES>",
    "<TDL>",
    "<TDLMESSAGE>",
    `<COLLECTION NAME="${escapeXml(collectionName)}" ISMODIFY="No">`,
    `<TYPE>${escapeXml(tallyType)}</TYPE>`,
    childOfFilter,
    collectionFilter,
    `<FETCH>${escapeXml(fetchFields)}</FETCH>`,
    "</COLLECTION>",
    ...formulaDefinitions,
    "</TDLMESSAGE>",
    "</TDL>",
    "</DESC>",
    "</BODY>",
    "</ENVELOPE>",
  ].join("");
}

function tallyFormulaString(value) {
  return `"${String(value ?? "").replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function buildRequestedLedgerFormula(ledgerNames, methodNames = ["$LedgerName"]) {
  const names = uniquePayloadLedgerNames({ ledgerNames });
  const methods = Array.from(new Set(methodNames.map((method) => String(method || "").trim()).filter(Boolean)));
  if (names.length === 0 || methods.length === 0) return "$$IsEmpty:$Name AND NOT $$IsEmpty:$Name";
  return names
    .flatMap((ledgerName) => methods.map((method) => `$$IsEqual:${method}:${tallyFormulaString(ledgerName)}`))
    .map((condition) => `(${condition})`)
    .join(" OR ");
}

function buildLedgerBalanceExportXml({ companyName, ledgerName, dateFrom, dateTo }) {
  const companyVariable = companyName
    ? `<SVCURRENTCOMPANY>${escapeXml(companyName)}</SVCURRENTCOMPANY>`
    : "";
  const fromDate = String(dateFrom || dateTo || "").replaceAll("-", "");
  const toDate = String(dateTo || dateFrom || "").replaceAll("-", "");

  return [
    "<ENVELOPE>",
    "<HEADER>",
    "<VERSION>1</VERSION>",
    "<TALLYREQUEST>EXPORT</TALLYREQUEST>",
    "<TYPE>OBJECT</TYPE>",
    "<SUBTYPE>Ledger</SUBTYPE>",
    `<ID TYPE="Name">${escapeXml(ledgerName)}</ID>`,
    "</HEADER>",
    "<BODY>",
    "<DESC>",
    "<STATICVARIABLES>",
    companyVariable,
    fromDate ? `<SVFROMDATE TYPE="Date">${escapeXml(fromDate)}</SVFROMDATE>` : "",
    toDate ? `<SVTODATE TYPE="Date">${escapeXml(toDate)}</SVTODATE>` : "",
    toDate ? `<SVCURRENTDATE TYPE="Date">${escapeXml(toDate)}</SVCURRENTDATE>` : "",
    "<SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>",
    "</STATICVARIABLES>",
    "<FETCHLIST>",
    "<FETCH>Name</FETCH>",
    "<FETCH>ClosingBalance</FETCH>",
    "</FETCHLIST>",
    "</DESC>",
    "</BODY>",
    "</ENVELOPE>",
  ].join("");
}

function buildAlterLedgerXml(payload, fallbackCompanyName) {
  const oldName = payload?.oldName;
  const newName = payload?.newName || oldName;
  const parentName = payload?.parentName;
  const phoneNumber = payload?.phoneNumber || payload?.ledgerMobile || payload?.ledgerPhone;
  const companyName = payload?.companyName || fallbackCompanyName;

  if (!oldName || !newName) {
    throw new Error("Ledger edit command is missing oldName or newName.");
  }

  const companyVariable = companyName
    ? `<SVCurrentCompany>${escapeXml(companyName)}</SVCurrentCompany>`
    : "";
  const parentBlock = parentName ? `<PARENT>${escapeXml(parentName)}</PARENT>` : "";
  const phoneBlock = phoneNumber
    ? [
        `<LEDGERMOBILE>${escapeXml(phoneNumber)}</LEDGERMOBILE>`,
        `<LEDGERPHONE>${escapeXml(phoneNumber)}</LEDGERPHONE>`,
        `<PHONENUMBER>${escapeXml(phoneNumber)}</PHONENUMBER>`,
      ].join("")
    : "";

  return [
    "<ENVELOPE>",
    "<HEADER>",
    "<TALLYREQUEST>Import Data</TALLYREQUEST>",
    "</HEADER>",
    "<BODY>",
    "<IMPORTDATA>",
    "<REQUESTDESC>",
    "<REPORTNAME>All Masters</REPORTNAME>",
    "<STATICVARIABLES>",
    companyVariable,
    "</STATICVARIABLES>",
    "</REQUESTDESC>",
    "<REQUESTDATA>",
    '<TALLYMESSAGE xmlns:UDF="TallyUDF">',
    `<LEDGER NAME="${escapeXml(oldName)}" ACTION="Alter">`,
    `<NAME>${escapeXml(newName)}</NAME>`,
    parentBlock,
    phoneBlock,
    "<LANGUAGENAME.LIST>",
    '<NAME.LIST TYPE="String">',
    `<NAME>${escapeXml(newName)}</NAME>`,
    "</NAME.LIST>",
    '<LANGUAGEID TYPE="Number">1033</LANGUAGEID>',
    "</LANGUAGENAME.LIST>",
    "</LEDGER>",
    "</TALLYMESSAGE>",
    "</REQUESTDATA>",
    "</IMPORTDATA>",
    "</BODY>",
    "</ENVELOPE>",
  ].join("");
}

function buildCreateLedgerXml(payload, fallbackCompanyName) {
  const name = String(payload?.name || "").trim();
  const parentName = String(payload?.parentName || "").trim();
  const companyName = payload?.companyName || fallbackCompanyName;

  if (!name || !parentName) {
    throw new Error("Ledger create command is missing name or parentName.");
  }

  const companyVariable = companyName
    ? `<SVCurrentCompany>${escapeXml(companyName)}</SVCurrentCompany>`
    : "";

  return [
    "<ENVELOPE>",
    "<HEADER>",
    "<TALLYREQUEST>Import Data</TALLYREQUEST>",
    "</HEADER>",
    "<BODY>",
    "<IMPORTDATA>",
    "<REQUESTDESC>",
    "<REPORTNAME>All Masters</REPORTNAME>",
    "<STATICVARIABLES>",
    companyVariable,
    "</STATICVARIABLES>",
    "</REQUESTDESC>",
    "<REQUESTDATA>",
    '<TALLYMESSAGE xmlns:UDF="TallyUDF">',
    `<LEDGER NAME="${escapeXml(name)}" ACTION="Create">`,
    `<NAME>${escapeXml(name)}</NAME>`,
    `<PARENT>${escapeXml(parentName)}</PARENT>`,
    "<ISBILLWISEON>No</ISBILLWISEON>",
    "<AFFECTSSTOCK>No</AFFECTSSTOCK>",
    "<LANGUAGENAME.LIST>",
    '<NAME.LIST TYPE="String">',
    `<NAME>${escapeXml(name)}</NAME>`,
    "</NAME.LIST>",
    '<LANGUAGEID TYPE="Number">1033</LANGUAGEID>',
    "</LANGUAGENAME.LIST>",
    "</LEDGER>",
    "</TALLYMESSAGE>",
    "</REQUESTDATA>",
    "</IMPORTDATA>",
    "</BODY>",
    "</ENVELOPE>",
  ].join("");
}

function buildDebitNoteXml(payload, fallbackCompanyName) {
  const companyName = payload?.companyName || fallbackCompanyName;
  const voucherDate = toIsoLikeDate(payload?.voucherDate);
  // Preserve exact ledger names (including any trailing spaces/newlines stored in Tally).
  const partyLedgerName = String(payload?.partyLedgerName ?? "");
  // A missed cash discount increases the value of the original sale.  The
  // debit note must therefore credit the Sales ledger used by that invoice,
  // not a generic "Cash Discount Reversal" ledger.
  const salesLedgerName = String(payload?.salesLedgerName ?? "");
  const amount = toMoney(payload?.amount);
  const referenceNumber = String(payload?.referenceNumber || "").trim();
  const linkedInvoiceNumber = String(payload?.linkedInvoiceNumber || "").trim();
  const debitNoteReferenceName = referenceNumber || `DN-CD-${linkedInvoiceNumber || Date.now()}`;
  const narration = String(
    payload?.narration ||
      `Cash discount reversal${linkedInvoiceNumber ? ` against Sales Invoice ${linkedInvoiceNumber}` : ""}.`
  ).trim();

  if (!partyLedgerName.trim()) {
    throw new Error("Debit note command requires partyLedgerName.");
  }
  if (!salesLedgerName.trim()) {
    throw new Error("Debit note command requires the Sales ledger from the original invoice.");
  }

  const debitNoteEntries = [
    buildLedgerEntryXml({
      ledgerName: partyLedgerName,
      amount,
      isDebit: true,
      isPartyLedger: true,
      billAllocations: buildBillAllocationsXml({
        allocations: [
          {
            referenceType: "New Ref",
            referenceName: debitNoteReferenceName,
            amount,
          },
        ],
        isDebit: true,
      }),
    }),
    buildLedgerEntryXml({
      ledgerName: salesLedgerName,
      amount,
      isDebit: false,
    }),
  ];

  return wrapVoucherMessagesXml({
    companyName,
    voucherDate,
    messages: [
      buildVoucherMessageXml({
        voucherDate,
        voucherType: "Debit Note",
        referenceNumber: debitNoteReferenceName,
        narration,
        entries: debitNoteEntries,
        partyLedgerName,
      }),
    ],
  });
}

function toIsoLikeDate(value) {
  const raw = String(value || "").trim();
  if (/^\d{8}$/.test(raw)) {
    return raw;
  }
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    return `${match[1]}${match[2]}${match[3]}`;
  }

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error("Bank voucher command is missing a valid voucher date.");
  }
  return parsed.toISOString().slice(0, 10).replaceAll("-", "");
}

function toDisplayDate(value) {
  const date = toIsoLikeDate(value);
  return `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
}

function isLikelyEducationalModeDateRestriction(voucherDate, error) {
  if (!/voucher date is missing/i.test(String(error || ""))) return false;
  const date = toIsoLikeDate(voucherDate);
  const day = date.slice(6, 8);
  return day !== "01" && day !== "02" && day !== "31";
}

function explainBankVoucherTallyError(outcome, payload) {
  if (!outcome?.success && isLikelyEducationalModeDateRestriction(payload?.voucherDate, outcome?.error)) {
    const displayDate = toDisplayDate(payload.voucherDate);
    return {
      ...outcome,
      error:
        `${outcome.error} This matches Tally Educational Mode date restrictions: imports are accepted only on allowed dates such as the 1st, 2nd, and 31st. ` +
        `The voucher date ${displayDate} is blocked by Tally, not missing from the XML. Activate licensed Tally or test with an allowed date.`,
      result: {
        ...(outcome.result || {}),
        diagnosedReason: "tally_educational_mode_date_restriction",
        voucherDate: displayDate,
      },
    };
  }

  return outcome;
}

function toMoney(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error("Bank voucher command is missing a positive amount.");
  }
  return parsed.toFixed(2);
}

function buildBankAllocationXml({ voucherDate, referenceNumber, amount, isDebit }) {
  const signedAmount = isDebit ? `-${amount}` : amount;
  const escapedReferenceNumber = escapeXml(referenceNumber);

  return [
    "<BANKALLOCATIONS.LIST>",
    `<DATE>${voucherDate}</DATE>`,
    `<INSTRUMENTDATE>${voucherDate}</INSTRUMENTDATE>`,
    escapedReferenceNumber ? `<NAME>${escapedReferenceNumber}</NAME>` : "",
    escapedReferenceNumber ? `<INSTRUMENTNUMBER>${escapedReferenceNumber}</INSTRUMENTNUMBER>` : "",
    "<TRANSACTIONTYPE>Others</TRANSACTIONTYPE>",
    `<AMOUNT>${signedAmount}</AMOUNT>`,
    "</BANKALLOCATIONS.LIST>",
  ].join("");
}

function normalizeBillAllocationType(value) {
  const normalized = String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (normalized === "advance") return "Advance";
  if (normalized === "new ref" || normalized === "newref") return "New Ref";
  return "Agst Ref";
}

function buildBillAllocationsXml({ allocations, isDebit }) {
  if (!Array.isArray(allocations) || allocations.length === 0) return "";
  return allocations
    .map((allocation) => {
      const referenceName = String(allocation?.referenceName || "").trim();
      const amount = Number(allocation?.amount);
      if (!referenceName || !Number.isFinite(amount) || amount <= 0) return "";
      const signedAmount = isDebit ? `-${amount.toFixed(2)}` : amount.toFixed(2);
      const billDate = allocation?.billDate
        ? toIsoLikeDate(allocation.billDate)
        : "";
      return [
        "<BILLALLOCATIONS.LIST>",
        `<NAME>${escapeXml(referenceName)}</NAME>`,
        `<BILLTYPE>${normalizeBillAllocationType(allocation?.referenceType)}</BILLTYPE>`,
        billDate ? `<BILLDATE>${billDate}</BILLDATE>` : "",
        `<AMOUNT>${signedAmount}</AMOUNT>`,
        "</BILLALLOCATIONS.LIST>",
      ].join("");
    })
    .join("");
}

function buildLedgerEntryXml({
  ledgerName,
  amount,
  isDebit,
  isPartyLedger = false,
  bankAllocation = null,
  billAllocations = null,
  listTag = "ALLLEDGERENTRIES.LIST",
}) {
  const signedAmount = isDebit ? `-${amount}` : amount;
  return [
    `<${listTag}>`,
    `<LEDGERNAME>${escapeXml(ledgerName)}</LEDGERNAME>`,
    `<ISPARTYLEDGER>${isPartyLedger ? "Yes" : "No"}</ISPARTYLEDGER>`,
    "<REMOVEZEROENTRIES>No</REMOVEZEROENTRIES>",
    `<ISDEEMEDPOSITIVE>${isDebit ? "Yes" : "No"}</ISDEEMEDPOSITIVE>`,
    `<AMOUNT>${signedAmount}</AMOUNT>`,
    billAllocations || "",
    bankAllocation || "",
    `</${listTag}>`,
  ].join("");
}

function buildVoucherMessageXml({
  voucherDate,
  voucherType,
  referenceNumber,
  narration,
  entries,
  partyLedgerName = null,
}) {
  const escapedReferenceNumber = escapeXml(referenceNumber);
  const voucherReferenceBlock = referenceNumber
    ? [
        `<VOUCHERNUMBER>${escapedReferenceNumber}</VOUCHERNUMBER>`,
        `<REFERENCE>${escapedReferenceNumber}</REFERENCE>`,
      ].join("")
    : "";
  const partyLedgerBlock = partyLedgerName
    ? `<PARTYLEDGERNAME>${escapeXml(partyLedgerName)}</PARTYLEDGERNAME>`
    : "";

  return [
    '<TALLYMESSAGE xmlns:UDF="TallyUDF">',
    `<VOUCHER VCHTYPE="${escapeXml(voucherType)}" ACTION="Create" OBJVIEW="Accounting Voucher View">`,
    `<DATE>${voucherDate}</DATE>`,
    `<EFFECTIVEDATE>${voucherDate}</EFFECTIVEDATE>`,
    `<VOUCHERTYPENAME>${escapeXml(voucherType)}</VOUCHERTYPENAME>`,
    voucherReferenceBlock,
    `<PERSISTEDVIEW>Accounting Voucher View</PERSISTEDVIEW>`,
    "<ISINVOICE>No</ISINVOICE>",
    "<ISOPTIONAL>No</ISOPTIONAL>",
    "<DIFFACTUALQTY>No</DIFFACTUALQTY>",
    "<FORJOBCOSTING>No</FORJOBCOSTING>",
    partyLedgerBlock,
    `<NARRATION>${escapeXml(narration)}</NARRATION>`,
    ...entries,
    "</VOUCHER>",
    "</TALLYMESSAGE>",
  ].join("");
}

function buildCustomerAdvanceAdjustmentXml(payload, fallbackCompanyName) {
  const companyName = payload?.companyName || fallbackCompanyName;
  const voucherDate = toIsoLikeDate(payload?.voucherDate);
  const ledgerName = String(payload?.ledgerName || "").trim();
  const referenceNumber = String(payload?.referenceNumber || "").trim();
  const narration = String(payload?.narration || `Adjust customer advance ${referenceNumber}`).trim();
  const adjustments = Array.isArray(payload?.adjustments) ? payload.adjustments : [];

  if (!ledgerName) {
    throw new Error("Customer advance adjustment requires ledgerName.");
  }

  const normalizedAdjustments = adjustments.flatMap((adjustment) => {
    const advanceReferenceName = String(adjustment?.advanceReferenceName || "").trim();
    const billReferenceName = String(adjustment?.billReferenceName || "").trim();
    const amount = Number(adjustment?.amount);
    if (!advanceReferenceName || !billReferenceName || !Number.isFinite(amount) || amount <= 0) return [];
    return [{ advanceReferenceName, billReferenceName, amount: amount.toFixed(2) }];
  });

  if (normalizedAdjustments.length === 0) {
    throw new Error("Customer advance adjustment requires at least one valid adjustment line.");
  }

  const totalAmount = normalizedAdjustments
    .reduce((sum, adjustment) => sum + Number(adjustment.amount), 0)
    .toFixed(2);
  const advanceBillAllocations = normalizedAdjustments
    .map((adjustment) =>
      buildBillAllocationsXml({
        allocations: [
          {
            referenceType: "Advance",
            referenceName: adjustment.advanceReferenceName,
            amount: adjustment.amount,
          },
        ],
        isDebit: true,
      })
    )
    .join("");
  const billAllocations = normalizedAdjustments
    .map((adjustment) =>
      buildBillAllocationsXml({
        allocations: [
          {
            referenceType: "Agst Ref",
            referenceName: adjustment.billReferenceName,
            amount: adjustment.amount,
          },
        ],
        isDebit: false,
      })
    )
    .join("");

  const message = buildVoucherMessageXml({
    voucherDate,
    voucherType: "Journal",
    referenceNumber,
    narration,
    partyLedgerName: ledgerName,
    entries: [
      buildLedgerEntryXml({
        ledgerName,
        amount: totalAmount,
        isDebit: true,
        isPartyLedger: true,
        billAllocations: advanceBillAllocations,
      }),
      buildLedgerEntryXml({
        ledgerName,
        amount: totalAmount,
        isDebit: false,
        isPartyLedger: true,
        billAllocations,
      }),
    ],
  });

  return wrapVoucherMessagesXml({
    companyName,
    voucherDate,
    messages: [message],
  });
}

function wrapVoucherMessagesXml({
  companyName,
  voucherDate,
  messages,
  legacyHeader = false,
  legacyEnvelope = false,
}) {
  const staticVariables = [
    companyName ? `<SVCURRENTCOMPANY>${escapeXml(companyName)}</SVCURRENTCOMPANY>` : "",
    `<SVFROMDATE>${voucherDate}</SVFROMDATE>`,
    `<SVTODATE>${voucherDate}</SVTODATE>`,
    `<SVCURRENTDATE>${voucherDate}</SVCURRENTDATE>`,
  ].filter(Boolean);
  if (legacyEnvelope) {
    return [
      "<ENVELOPE>",
      "<HEADER>",
      "<VERSION>1</VERSION>",
      "<TALLYREQUEST>Import</TALLYREQUEST>",
      "<TYPE>Data</TYPE>",
      "<ID>Vouchers</ID>",
      "</HEADER>",
      "<BODY>",
      "<DESC>",
      "<STATICVARIABLES>",
      ...staticVariables,
      "</STATICVARIABLES>",
      "</DESC>",
      "<DATA>",
      ...messages,
      "</DATA>",
      "</BODY>",
      "</ENVELOPE>",
    ].join("");
  }
  const header = legacyHeader
    ? [
        "<HEADER>",
        "<VERSION>1</VERSION>",
        "<TALLYREQUEST>Import Data</TALLYREQUEST>",
        "<TYPE>Data</TYPE>",
        "<ID>Vouchers</ID>",
        "</HEADER>",
      ]
    : [
        "<HEADER>",
        "<TALLYREQUEST>Import Data</TALLYREQUEST>",
        "</HEADER>",
      ];

  return [
    "<ENVELOPE>",
    ...header,
    "<BODY>",
    "<IMPORTDATA>",
    "<REQUESTDESC>",
    "<REPORTNAME>Vouchers</REPORTNAME>",
    "<STATICVARIABLES>",
    ...staticVariables,
    "</STATICVARIABLES>",
    "</REQUESTDESC>",
    "<REQUESTDATA>",
    ...messages,
    "</REQUESTDATA>",
    "</IMPORTDATA>",
    "</BODY>",
    "</ENVELOPE>",
  ].join("");
}

export function buildBankVoucherXml(payload, fallbackCompanyName, options = {}) {
  const companyName = payload?.companyName || fallbackCompanyName;
  const voucherType = payload?.voucherType || "Payment";
  const voucherDate = toIsoLikeDate(payload?.voucherDate);
  // Ledger names are sent exactly as resolved from live Tally masters.
  const bankLedgerName = String(payload?.bankLedgerName || "");
  const counterpartyLedgerName = String(payload?.counterpartyLedgerName || "");
  const counterpartyIsPartyLedger = payload?.counterpartyIsPartyLedger === true;
  const bankLedgerEntryIsDebit = payload?.bankLedgerEntryIsDebit === true;
  const amount = toMoney(payload?.amount);
  const narration = String(payload?.narration || payload?.description || "").trim();
  const referenceNumber = String(payload?.referenceNumber || payload?.transactionId || "").trim();
  const billAllocations = Array.isArray(payload?.billAllocations) ? payload.billAllocations : [];

  if (!bankLedgerName.trim() || !counterpartyLedgerName.trim()) {
    throw new Error("Bank voucher command requires bank and counterparty ledgers.");
  }

  const partyLedgerName = counterpartyIsPartyLedger ? counterpartyLedgerName : bankLedgerName;
  const bankAllocation =
    voucherType !== "Journal" && options.includeBankAllocation === true
      ? buildBankAllocationXml({
          voucherDate,
          referenceNumber,
          amount,
          isDebit: bankLedgerEntryIsDebit,
        })
      : null;

  const entries =
    voucherType === "Journal"
      ? bankLedgerEntryIsDebit
        ? [
            buildLedgerEntryXml({ ledgerName: bankLedgerName, amount, isDebit: true }),
            buildLedgerEntryXml({ ledgerName: counterpartyLedgerName, amount, isDebit: false }),
          ]
        : [
            buildLedgerEntryXml({ ledgerName: counterpartyLedgerName, amount, isDebit: true }),
            buildLedgerEntryXml({ ledgerName: bankLedgerName, amount, isDebit: false }),
          ]
      : voucherType === "Receipt"
      ? [
          buildLedgerEntryXml({
            ledgerName: counterpartyLedgerName,
            amount,
            isDebit: false,
            isPartyLedger: counterpartyIsPartyLedger,
            billAllocations: buildBillAllocationsXml({ allocations: billAllocations, isDebit: false }),
          }),
          buildLedgerEntryXml({
            ledgerName: bankLedgerName,
            amount,
            isDebit: true,
            bankAllocation,
          }),
        ]
      : voucherType === "Contra"
        ? bankLedgerEntryIsDebit
          ? [
              buildLedgerEntryXml({
                ledgerName: bankLedgerName,
                amount,
                isDebit: true,
                bankAllocation,
              }),
              buildLedgerEntryXml({ ledgerName: counterpartyLedgerName, amount, isDebit: false }),
            ]
          : [
              buildLedgerEntryXml({ ledgerName: counterpartyLedgerName, amount, isDebit: true }),
              buildLedgerEntryXml({
                ledgerName: bankLedgerName,
                amount,
                isDebit: false,
                bankAllocation,
              }),
            ]
        : [
            buildLedgerEntryXml({
              ledgerName: counterpartyLedgerName,
              amount,
              isDebit: true,
              isPartyLedger: counterpartyIsPartyLedger,
              billAllocations: buildBillAllocationsXml({ allocations: billAllocations, isDebit: true }),
            }),
            buildLedgerEntryXml({
              ledgerName: bankLedgerName,
              amount,
              isDebit: false,
              bankAllocation,
            }),
          ];

  return wrapVoucherMessagesXml({
    companyName,
    voucherDate,
    legacyHeader: options.legacyHeader === true,
    legacyEnvelope: options.legacyEnvelope === true,
    messages: [
      buildVoucherMessageXml({
        voucherDate,
        voucherType,
        referenceNumber,
        narration,
        entries,
        partyLedgerName: voucherType === "Journal" ? null : partyLedgerName,
      }),
    ],
  });
}

export function buildBankVoucherBatchXml(payloads, fallbackCompanyName) {
  if (!Array.isArray(payloads) || payloads.length === 0) {
    throw new Error("Bank voucher batch requires at least one voucher.");
  }

  const companyName = payloads[0]?.companyName || fallbackCompanyName;
  const voucherDate = toIsoLikeDate(payloads[0]?.voucherDate);
  const messages = payloads.map((payload) => {
    const voucherXml = buildBankVoucherXml(payload, companyName);
    const message = voucherXml.match(/<TALLYMESSAGE\b[\s\S]*?<\/TALLYMESSAGE>/i)?.[0];
    if (!message) {
      throw new Error("Could not build a Tally message for a bank voucher batch.");
    }
    return message;
  });

  // This is Tally's documented Data import protocol. It is intentionally
  // different from the Import Data / IMPORTDATA protocol used by other
  // request shapes; mixing the two makes Tally return `DESC not found`.
  return wrapVoucherMessagesXml({
    companyName,
    voucherDate,
    messages,
    legacyEnvelope: true,
  });
}

function toSignedMoney(value, label, options = {}) {
  const parsed = Number(String(value ?? "").replace(/,/g, ""));
  if (!Number.isFinite(parsed) || (!options.allowZero && parsed === 0)) {
    throw new Error(`Purchase voucher command requires ${label}.`);
  }
  if (!options.allowNegative && parsed < 0) {
    throw new Error(`Purchase voucher ${label} cannot be negative.`);
  }
  return parsed;
}

function buildPurchaseInventoryEntryXml(item) {
  const stockItemName = String(item?.stockItemName || "").trim();
  const purchaseLedgerName = String(item?.purchaseLedgerName || "").trim();
  const description = String(item?.description || "").trim();
  const hsn = String(item?.hsn || "").replace(/\D/g, "").slice(0, 8);
  const unit = String(item?.unit || "").trim();
  const quantity = toSignedMoney(item?.quantity, "a positive item quantity");
  const rate = toSignedMoney(item?.rate, "a positive item rate");
  const amount = toSignedMoney(item?.taxableAmount, "a positive item taxable amount");

  if (!stockItemName || !purchaseLedgerName || !unit || !hsn) {
    throw new Error("Purchase voucher items require stock item, purchase ledger, unit, and full HSN values.");
  }

  const formattedQuantity = `${quantity} ${unit}`;
  const formattedRate = `${rate.toFixed(2)}/${unit}`;
  const formattedAmount = amount.toFixed(2);
  const godownName = String(item?.godownName || "Main Location").trim();
  const batchName = String(item?.batchName || "Primary Batch").trim();

  return [
    "<ALLINVENTORYENTRIES.LIST>",
    `<STOCKITEMNAME>${escapeXml(stockItemName)}</STOCKITEMNAME>`,
    description ? `<DESCRIPTION>${escapeXml(description)}</DESCRIPTION>` : "",
    "<GSTHSNINFERAPPLICABILITY>Specify Details Here</GSTHSNINFERAPPLICABILITY>",
    `<GSTHSNNAME>${escapeXml(hsn)}</GSTHSNNAME>`,
    description ? `<GSTHSNDESCRIPTION>${escapeXml(description)}</GSTHSNDESCRIPTION>` : "",
    "<ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>",
    `<RATE>${formattedRate}</RATE>`,
    `<AMOUNT>-${formattedAmount}</AMOUNT>`,
    `<ACTUALQTY>${escapeXml(formattedQuantity)}</ACTUALQTY>`,
    `<BILLEDQTY>${escapeXml(formattedQuantity)}</BILLEDQTY>`,
    "<BATCHALLOCATIONS.LIST>",
    `<GODOWNNAME>${escapeXml(godownName)}</GODOWNNAME>`,
    `<BATCHNAME>${escapeXml(batchName)}</BATCHNAME>`,
    `<DESTINATIONGODOWNNAME>${escapeXml(godownName)}</DESTINATIONGODOWNNAME>`,
    `<AMOUNT>-${formattedAmount}</AMOUNT>`,
    `<ACTUALQTY>${escapeXml(formattedQuantity)}</ACTUALQTY>`,
    `<BILLEDQTY>${escapeXml(formattedQuantity)}</BILLEDQTY>`,
    "</BATCHALLOCATIONS.LIST>",
    "<ACCOUNTINGALLOCATIONS.LIST>",
    `<LEDGERNAME>${escapeXml(purchaseLedgerName)}</LEDGERNAME>`,
    "<ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE>",
    `<AMOUNT>-${formattedAmount}</AMOUNT>`,
    "</ACCOUNTINGALLOCATIONS.LIST>",
    "</ALLINVENTORYENTRIES.LIST>",
  ].join("");
}

function buildPurchaseDocumentUdfXml(payload) {
  const values = [
    [PURCHASE_DOCUMENT_UDFS.path, payload?.sourceDocumentPath],
    [PURCHASE_DOCUMENT_UDFS.name, payload?.sourceDocumentName],
    [PURCHASE_DOCUMENT_UDFS.sha256, payload?.sourceDocumentSha256],
    [PURCHASE_DOCUMENT_UDFS.id, payload?.sourceDocumentId],
  ];

  if (values.every(([, value]) => !String(value || "").trim())) {
    return "";
  }
  if (values.some(([, value]) => !String(value || "").trim())) {
    throw new Error("Purchase source document metadata is incomplete.");
  }

  return values.map(([definition, value]) => {
    const tag = definition.name.toUpperCase();
    return [
      `<UDF:${tag}.LIST DESC="'${definition.name}'" ISLIST="YES" TYPE="String" INDEX="${definition.index}">`,
      `<UDF:${tag} DESC="'${definition.name}'">${escapeXml(String(value).trim())}</UDF:${tag}>`,
      `</UDF:${tag}.LIST>`,
    ].join("");
  }).join("");
}

function buildPurchaseVoucherXml(payload, fallbackCompanyName) {
  const companyName = String(payload?.companyName || fallbackCompanyName || "").trim();
  const voucherDate = toIsoLikeDate(payload?.voucherDate || payload?.supplierInvoiceDate);
  const supplierInvoiceDate = toIsoLikeDate(payload?.supplierInvoiceDate);
  const supplierInvoiceNumber = String(payload?.supplierInvoiceNumber || "").trim();
  const supplierLedgerName = String(payload?.supplierLedgerName || "").trim();
  const narration = [
    String(payload?.narration || "").trim(),
    payload?.vehicleNumber ? `Vehicle: ${String(payload.vehicleNumber).trim()}` : "",
    payload?.sourceReferenceFallback && payload?.sourceDocumentReference
      ? `Source: ${String(payload.sourceDocumentReference).trim()}`
      : "",
  ].filter(Boolean).join(" | ");
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const charges = Array.isArray(payload?.charges) ? payload.charges : [];
  const withholdings = Array.isArray(payload?.withholdings) ? payload.withholdings : [];
  const ledgers = payload?.ledgers && typeof payload.ledgers === "object" ? payload.ledgers : {};
  const finalPayable = toSignedMoney(payload?.finalPayableAmount, "a positive final payable amount");

  if (!companyName || !supplierInvoiceNumber || !supplierLedgerName || items.length === 0) {
    throw new Error("Purchase voucher command requires company, supplier invoice, supplier ledger, and item lines.");
  }

  const inventoryEntries = items.map(buildPurchaseInventoryEntryXml);
  const ledgerEntries = [];
  const debitCharges = charges.length > 0
    ? charges
    : ["cgst", "sgst", "igst", "tcs"].map((key) => ledgers[key]).filter(Boolean);
  for (const ledger of debitCharges) {
    if (!ledger) continue;
    const name = String(ledger.name || "").trim();
    const amount = toSignedMoney(ledger.amount, "purchase charge amount", { allowZero: true });
    if (!name || amount === 0) continue;
    ledgerEntries.push(buildLedgerEntryXml({
      ledgerName: name,
      amount: Math.abs(amount).toFixed(2),
      isDebit: amount > 0,
      listTag: "LEDGERENTRIES.LIST",
    }));
  }

  const roundOff = ledgers.roundOff;
  if (roundOff) {
    const name = String(roundOff.name || "").trim();
    const amount = toSignedMoney(roundOff.amount, "round-off amount", {
      allowZero: true,
      allowNegative: true,
    });
    if (name && amount !== 0) {
      ledgerEntries.push(buildLedgerEntryXml({
        ledgerName: name,
        amount: Math.abs(amount).toFixed(2),
        isDebit: amount > 0,
        listTag: "LEDGERENTRIES.LIST",
      }));
    }
  }

  const deductionEntries = withholdings.length > 0
    ? withholdings
    : ledgers.tds ? [ledgers.tds] : [];
  for (const deduction of deductionEntries) {
    const name = String(deduction?.name || "").trim();
    const amount = toSignedMoney(deduction?.amount, "withholding amount", { allowZero: true });
    if (name && amount > 0) {
      ledgerEntries.push(buildLedgerEntryXml({
        ledgerName: name,
        amount: amount.toFixed(2),
        isDebit: false,
        listTag: "LEDGERENTRIES.LIST",
      }));
    }
  }

  ledgerEntries.push(buildLedgerEntryXml({
    ledgerName: supplierLedgerName,
    amount: finalPayable.toFixed(2),
    isDebit: false,
    isPartyLedger: true,
    listTag: "LEDGERENTRIES.LIST",
    billAllocations: buildBillAllocationsXml({
      allocations: [{
        referenceType: "New Ref",
        referenceName: supplierInvoiceNumber,
        // Tally tracks a New Ref from the voucher date. The supplier's own
        // invoice date remains independently preserved in REFERENCE DATE.
        billDate: voucherDate,
        amount: finalPayable,
      }],
      isDebit: false,
    }),
  }));

  const message = [
    '<TALLYMESSAGE xmlns:UDF="TallyUDF">',
    '<VOUCHER VCHTYPE="Purchase" ACTION="Create" OBJVIEW="Invoice Voucher View">',
    `<DATE>${voucherDate}</DATE>`,
    `<EFFECTIVEDATE>${voucherDate}</EFFECTIVEDATE>`,
    "<VOUCHERTYPENAME>Purchase</VOUCHERTYPENAME>",
    `<REFERENCE>${escapeXml(supplierInvoiceNumber)}</REFERENCE>`,
    `<REFERENCEDATE>${supplierInvoiceDate}</REFERENCEDATE>`,
    `<PARTYLEDGERNAME>${escapeXml(supplierLedgerName)}</PARTYLEDGERNAME>`,
    `<BASICBASEPARTYNAME>${escapeXml(supplierLedgerName)}</BASICBASEPARTYNAME>`,
    "<PERSISTEDVIEW>Invoice Voucher View</PERSISTEDVIEW>",
    "<VCHENTRYMODE>Item Invoice</VCHENTRYMODE>",
    "<ISINVOICE>Yes</ISINVOICE>",
    "<ISOPTIONAL>No</ISOPTIONAL>",
    "<DIFFACTUALQTY>No</DIFFACTUALQTY>",
    `<NARRATION>${escapeXml(narration)}</NARRATION>`,
    ...inventoryEntries,
    ...ledgerEntries,
    buildPurchaseDocumentUdfXml(payload),
    "</VOUCHER>",
    "</TALLYMESSAGE>",
  ].join("");

  return wrapVoucherMessagesXml({
    companyName,
    voucherDate,
    messages: [message],
    legacyEnvelope: true,
  });
}

function removeTags(xml, tagNames) {
  return tagNames.reduce(
    (nextXml, tagName) =>
      nextXml.replace(new RegExp(`<${tagName}\\b[^>]*>[\\s\\S]*?<\\/${tagName}>`, "gi"), ""),
    xml
  );
}

function setAllPartyLedgerFlagsNo(xml) {
  return xml.replace(/<ISPARTYLEDGER>Yes<\/ISPARTYLEDGER>/gi, "<ISPARTYLEDGER>No</ISPARTYLEDGER>");
}

function withoutVoucherPresentationHints(xml) {
  return removeTags(xml.replace(/\sOBJVIEW="[^"]*"/gi, ""), ["PERSISTEDVIEW"]);
}

function withoutAccountingBooleans(xml) {
  return removeTags(xml, ["ISINVOICE", "ISOPTIONAL", "DIFFACTUALQTY", "FORJOBCOSTING"]);
}

function withVoucherDateAttribute(xml, voucherDate) {
  return xml.replace(/<VOUCHER\b(?![^>]*\bDATE=)/i, `<VOUCHER DATE="${voucherDate}"`);
}

function withVoucherNameAttribute(xml, referenceNumber) {
  const escapedReferenceNumber = escapeXml(referenceNumber);
  if (!escapedReferenceNumber) return xml;
  return xml.replace(/<VOUCHER\b(?![^>]*\bNAME=)/i, `<VOUCHER NAME="${escapedReferenceNumber}"`);
}

function buildBankVoucherDiagnosticVariants(payload, fallbackCompanyName) {
  const voucherDate = toIsoLikeDate(payload?.voucherDate);
  const referenceNumber = String(payload?.referenceNumber || payload?.transactionId || "").trim();
  const current = buildBankVoucherXml(payload, fallbackCompanyName);
  const noPartyLedgerMarkers = setAllPartyLedgerFlagsNo(removeTags(current, ["PARTYLEDGERNAME"]));
  const noPresentationHints = withoutVoucherPresentationHints(current);
  const minimalAccounting = withoutAccountingBooleans(
    withoutVoucherPresentationHints(noPartyLedgerMarkers)
  );

  return [
    {
      name: "current",
      description: "Current bridge XML.",
      xml: current,
    },
    {
      name: "with-voucher-date-attribute",
      description: "Current XML plus DATE on the VOUCHER attribute, matching the previous bridge attempt.",
      xml: withVoucherDateAttribute(current, voucherDate),
    },
    {
      name: "no-party-ledger-markers",
      description: "Removes PARTYLEDGERNAME and forces ISPARTYLEDGER=No on ledger entries.",
      xml: noPartyLedgerMarkers,
    },
    {
      name: "no-presentation-hints",
      description: "Removes OBJVIEW and PERSISTEDVIEW while keeping accounting/date fields.",
      xml: noPresentationHints,
    },
    {
      name: "minimal-accounting",
      description: "Keeps voucher date/type/reference/narration and ledger entries; removes view, party, and accounting boolean hints.",
      xml: minimalAccounting,
    },
    {
      name: "minimal-with-date-attribute",
      description: "Minimal accounting XML plus DATE on the VOUCHER attribute.",
      xml: withVoucherDateAttribute(minimalAccounting, voucherDate),
    },
    {
      name: "minimal-with-name-and-date-attributes",
      description: "Minimal accounting XML plus NAME and DATE on the VOUCHER attribute.",
      xml: withVoucherNameAttribute(withVoucherDateAttribute(minimalAccounting, voucherDate), referenceNumber),
    },
  ];
}

function getBankVoucherDiagnosticVariantXml(payload, fallbackCompanyName, variantName) {
  const variants = buildBankVoucherDiagnosticVariants(payload, fallbackCompanyName);
  const variant = variants.find((entry) => entry.name === variantName);
  if (!variant) {
    throw new Error(`Unknown variant "${variantName}". Available: ${variants.map((entry) => entry.name).join(", ")}`);
  }
  return variant.xml;
}

function parseExportResult(text, httpStatus) {
  const lineError = getTagText(text, "LINEERROR");
  const statusText = getTagText(text, "STATUS");

  return {
    success: httpStatus >= 200 && httpStatus < 300 && !lineError && statusText === "1",
    error: lineError,
    status: statusText,
    response: text,
  };
}

function extractCompanyName(xml) {
  const currentCompany = xml.match(/<CURRENTCOMPANY[^>]*>([^<]+)<\/CURRENTCOMPANY>/i)?.[1];
  if (currentCompany) {
    return cleanXmlText(currentCompany);
  }

  for (const companyBlock of extractBlocks(xml, "COMPANY")) {
    const name = getTagText(companyBlock, "NAME") || getAttribute(companyBlock, "NAME");
    if (name) {
      return name;
    }
  }

  return null;
}

async function fetchActiveCompanyName(tallyUrl) {
  try {
    // `$$CurrentCompany` is the actual company active in the Tally UI. A
    // Company collection can instead return the first loaded company, which
    // makes multi-company verification incorrect.
    const xml = await exportTallyXml(
      tallyUrl,
      [
        "<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST>",
        "<TYPE>Function</TYPE><ID>$$CurrentCompany</ID></HEADER><BODY><DESC>",
        "<STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES>",
        "</DESC></BODY></ENVELOPE>",
      ].join(""),
      "Current company"
    );
    return getTagText(xml, "RESULT") || extractCompanyName(xml);
  } catch {
    return null;
  }
}

function normalizeTallyDate(value) {
  const normalized = cleanXmlText(value);
  if (!normalized) return null;

  const compactMatch = normalized.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compactMatch) {
    return `${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}`;
  }

  const isoMatch = normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) return normalized;

  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString().slice(0, 10);
}

function financialYearFromStartDate(value) {
  const startDate = normalizeTallyDate(value);
  if (!startDate) return null;
  const year = Number(startDate.slice(0, 4));
  if (!Number.isFinite(year)) return null;
  return `${year}-${String((year + 1) % 100).padStart(2, "0")}`;
}

async function fetchAvailableCompanies(tallyUrl, activeCompanyName = null) {
  const companies = [];

  try {
    const xml = await exportTallyCollection(tallyUrl, {
      collectionName: "Gajkesari Available Companies",
      tallyType: "Company",
      fetchFields: "Name,Guid,StartingFrom,BooksFrom,FinancialYearFrom,CurrentPeriod,AlterID,MasterID",
      companyName: null,
    });
    const seen = new Set();

    for (const companyBlock of extractBlocks(xml, "COMPANY")) {
      const name = getTagText(companyBlock, "NAME") || getAttribute(companyBlock, "NAME");
      const normalized = typeof name === "string" ? name.trim() : "";
      if (!normalized) continue;
      const guid = getTagText(companyBlock, "GUID") || getAttribute(companyBlock, "GUID");
      const key = guid ? String(guid).trim().toLowerCase() : normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const financialYearStart =
        normalizeTallyDate(
          getTagText(companyBlock, "FINANCIALYEARFROM") ||
            getTagText(companyBlock, "STARTINGFROM")
        );
      companies.push({
        companyName: normalized,
        guid,
        financialYear: financialYearFromStartDate(financialYearStart),
        financialYearStart,
        booksFrom: normalizeTallyDate(getTagText(companyBlock, "BOOKSFROM")),
        currentPeriod: getTagText(companyBlock, "CURRENTPERIOD"),
        isActive:
          Boolean(activeCompanyName) &&
          normalized.toLowerCase() === String(activeCompanyName).trim().toLowerCase(),
      });
    }
  } catch {
    // Tally's HTTP API returns an empty Company collection when no company is loaded.
  }

  return companies;
}

function mergeCompanyNames(values) {
  const seen = new Set();
  const names = [];

  for (const value of values) {
    const normalized = typeof value === "string" ? value.trim() : "";
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(normalized);
  }

  return names;
}

function tallyDataRoots() {
  return mergeCompanyNames([
    process.env.GAJKESARI_TALLY_DATA_ROOT,
    process.env.TALLY_DATA_ROOT,
    process.env.TALLY_DATA_PATH,
    DEFAULT_TALLY_DATA_ROOT,
  ]);
}

function readLocalTallyCompanyNames() {
  const names = [];

  for (const dataRoot of tallyDataRoots()) {
    try {
      if (!fs.existsSync(dataRoot)) continue;
      const entries = fs.readdirSync(dataRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
        const companyDir = path.join(dataRoot, entry.name);
        const companyName =
          readTallyCompanyNameFromFile(path.join(companyDir, "Company.1800")) ||
          readTallyCompanyNameFromFile(path.join(companyDir, "CmpSave.1800"));
        if (companyName) {
          names.push(companyName);
        }
      }
    } catch {
      // Local folder fallback is best-effort; heartbeat should still continue.
    }
  }

  return mergeCompanyNames(names);
}

function readTallyCompanyNameFromFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const buffer = fs.readFileSync(filePath);
    const candidates = [
      ...extractReadableTallyStrings(buffer.toString("utf16le")),
      ...extractReadableTallyStrings(buffer.toString("latin1")),
    ];
    return candidates.find(isLikelyTallyCompanyName) ?? null;
  } catch {
    return null;
  }
}

function extractReadableTallyStrings(text) {
  return [...String(text).matchAll(/[A-Za-z0-9][A-Za-z0-9 .&()/_-]{1,78}/g)]
    .map((match) => match[0].replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function isLikelyTallyCompanyName(value) {
  const normalized = String(value ?? "").trim();
  const lower = normalized.toLowerCase();

  if (!normalized || normalized.length < 2 || normalized.length > 80) return false;
  if (/^\d+$/.test(normalized)) return false;
  if (lower.includes("company features")) return false;
  if (lower === "company" || lower === "tally" || lower === "tally prime") return false;
  if (lower.startsWith("alter ") || lower.startsWith("create ")) return false;
  return /[a-z]/i.test(normalized);
}

function parseTallyImportResult(text, httpStatus) {
  const lineError = getTagText(text, "LINEERROR");
  const statusText = getTagText(text, "STATUS");
  const dataText = getTagText(text, "DATA");
  const errorsText = text.match(/<ERRORS[^>]*>([^<]+)<\/ERRORS>/i)?.[1]?.trim() ?? null;
  const alteredText = text.match(/<ALTERED[^>]*>([^<]+)<\/ALTERED>/i)?.[1]?.trim() ?? null;
  const createdText = text.match(/<CREATED[^>]*>([^<]+)<\/CREATED>/i)?.[1]?.trim() ?? null;
  const ignoredText = text.match(/<IGNORED[^>]*>([^<]+)<\/IGNORED>/i)?.[1]?.trim() ?? null;
  const cancelledText = text.match(/<CANCELLED[^>]*>([^<]+)<\/CANCELLED>/i)?.[1]?.trim() ?? null;
  const exceptionsText = text.match(/<EXCEPTIONS[^>]*>([^<]+)<\/EXCEPTIONS>/i)?.[1]?.trim() ?? null;
  const lastVchId = getTagText(text, "LASTVCHID") || getTagText(text, "LASTVCHID.LIST");
  const errors = errorsText ? Number(errorsText) : null;
  const exceptions = exceptionsText ? Number(exceptionsText) : null;
  const responseError =
    lineError ||
    (statusText === "0" && dataText ? dataText.replace(/\s+/g, " ").trim() : null) ||
    (Number(exceptions ?? 0) > 0
      ? `Tally reported ${exceptions} import exception${exceptions === 1 ? "" : "s"}.`
      : null);

  return {
    success:
      httpStatus >= 200 &&
      httpStatus < 300 &&
      !responseError &&
      (errors === null || errors === 0) &&
      (exceptions === null || exceptions === 0),
    error: responseError,
    result: {
      httpStatus,
      altered: alteredText ? Number(alteredText) : null,
      created: createdText ? Number(createdText) : null,
      lastVchId,
      errors,
      exceptions,
      ignored: ignoredText ? Number(ignoredText) : null,
      cancelled: cancelledText ? Number(cancelledText) : null,
      response: text.slice(0, 4000),
    },
  };
}

function requireCreatedVoucher(outcome) {
  const created = Number(outcome.result?.created ?? 0) || 0;
  const altered = Number(outcome.result?.altered ?? 0) || 0;

  if (!outcome.success || created > 0 || altered > 0) {
    return outcome;
  }

  return {
    ...outcome,
    success: false,
    error: `Tally accepted the voucher import request but did not report a created voucher. CREATED=${created}, ALTERED=${altered}.`,
  };
}

function purchaseVoucherReadbackComparison(voucher, payload) {
  const differences = [];
  const expectedItems = Array.isArray(payload?.items) ? payload.items : [];
  const actualItems = Array.isArray(voucher?.inventoryEntries) ? voucher.inventoryEntries : [];
  const expectedPayable = Number(payload?.finalPayableAmount);
  const partyEntry = (voucher?.ledgerEntries || []).find(
    (entry) => normalizeLooseName(entry.ledgerName) === normalizeLooseName(payload?.supplierLedgerName)
  );
  const expectedAllocations = [
    ...(Array.isArray(payload?.charges) ? payload.charges : []),
    ...(Array.isArray(payload?.withholdings) ? payload.withholdings : []),
  ].filter((entry) => entry?.name && Number(entry?.amount) !== 0);

  if (expectedItems.length !== actualItems.length) {
    differences.push(`Expected ${expectedItems.length} item line(s), Tally returned ${actualItems.length}.`);
  }

  expectedItems.forEach((expected, index) => {
    const actual = actualItems[index];
    if (!actual) return;
    if (normalizeLooseName(actual.stockItemName) !== normalizeLooseName(expected.stockItemName)) {
      differences.push(`Line ${index + 1} stock item differs.`);
    }
    if (String(actual.hsn || "").replace(/\D/g, "") !== String(expected.hsn || "").replace(/\D/g, "")) {
      differences.push(`Line ${index + 1} HSN differs.`);
    }
    const expectedAmount = Number(expected.taxableAmount);
    if (Number.isFinite(expectedAmount) && Math.abs(Number(actual.amount || 0) - expectedAmount) > 0.01) {
      differences.push(`Line ${index + 1} taxable amount differs.`);
    }
    if (normalizeLooseName(actual.purchaseLedgerName) !== normalizeLooseName(expected.purchaseLedgerName)) {
      differences.push(`Line ${index + 1} purchase ledger differs.`);
    }
  });

  if (!partyEntry) {
    differences.push("Supplier ledger allocation was not returned by Tally.");
  } else if (Number.isFinite(expectedPayable) && Math.abs(Math.abs(Number(partyEntry.amount || 0)) - expectedPayable) > 0.01) {
    differences.push("Final supplier payable differs.");
  }

  for (const expected of expectedAllocations) {
    const actual = (voucher?.ledgerEntries || []).find(
      (entry) => normalizeLooseName(entry.ledgerName) === normalizeLooseName(expected.name)
    );
    if (!actual) {
      differences.push(`${expected.name} allocation was not returned by Tally.`);
      continue;
    }
    if (Math.abs(Math.abs(Number(actual.amount || 0)) - Math.abs(Number(expected.amount || 0))) > 0.01) {
      differences.push(`${expected.name} amount differs.`);
    }
  }

  if (
    normalizeTallyDate(voucher?.date) !== normalizeTallyDate(payload?.voucherDate)
  ) {
    differences.push("Tally voucher date differs.");
  }
  if (
    normalizeTallyDate(voucher?.referenceDate) !==
    normalizeTallyDate(payload?.supplierInvoiceDate)
  ) {
    differences.push("Supplier invoice date differs.");
  }
  const supplierBillAllocation = (voucher?.billAllocations || []).find(
    (allocation) =>
      normalizeLooseName(allocation.referenceName) ===
      normalizeLooseName(payload?.supplierInvoiceNumber)
  );
  if (!supplierBillAllocation) {
    differences.push("Supplier invoice bill reference was not returned by Tally.");
  } else {
    if (
      supplierBillAllocation.billDate &&
      normalizeTallyDate(supplierBillAllocation.billDate) !==
      normalizeTallyDate(payload?.voucherDate)
    ) {
      differences.push("Supplier outstanding bill date differs from the Tally voucher date.");
    }
    if (
      Number.isFinite(expectedPayable) &&
      Math.abs(Number(supplierBillAllocation.amount || 0) - expectedPayable) > 0.01
    ) {
      differences.push("Supplier outstanding bill amount differs.");
    }
  }
  if (payload?.sourceDocumentPath) {
    const expectedDocument = {
      path: String(payload.sourceDocumentPath).trim(),
      name: String(payload.sourceDocumentName || "").trim(),
      sha256: String(payload.sourceDocumentSha256 || "").trim().toUpperCase(),
      id: String(payload.sourceDocumentId || "").trim(),
    };
    const actualDocument = {
      path: String(voucher?.sourceDocumentPath || "").trim(),
      name: String(voucher?.sourceDocumentName || "").trim(),
      sha256: String(voucher?.sourceDocumentSha256 || "").trim().toUpperCase(),
      id: String(voucher?.sourceDocumentId || "").trim(),
    };
    if (!actualDocument.path || actualDocument.path.toLowerCase() !== expectedDocument.path.toLowerCase()) {
      differences.push("Original invoice PDF path was not attached to the Tally voucher.");
    }
    if (!actualDocument.name || actualDocument.name !== expectedDocument.name) {
      differences.push("Original invoice PDF name differs.");
    }
    if (!actualDocument.sha256 || actualDocument.sha256 !== expectedDocument.sha256) {
      differences.push("Original invoice PDF checksum differs.");
    }
    if (!actualDocument.id || actualDocument.id !== expectedDocument.id) {
      differences.push("Original invoice document identity differs.");
    }
  }

  return differences;
}

async function verifyPurchaseVoucherInTally(config, payload = {}) {
  const companyName = payload?.companyName || config?.companyName || null;
  const tallyUrl = normalizeTallyUrl(payload?.tallyUrl || config?.tallyUrl);
  const voucherDate = payload?.voucherDate || payload?.supplierInvoiceDate;
  const supplierInvoiceNumber = String(payload?.supplierInvoiceNumber || "").trim();
  const supplierLedgerName = String(payload?.supplierLedgerName || "").trim();

  if (!companyName || !voucherDate || !supplierInvoiceNumber || !supplierLedgerName) {
    throw new Error("Purchase voucher verification requires company, date, invoice number, and supplier ledger.");
  }

  const xml = await exportTallyCollection(tallyUrl, {
    collectionName: "Gajkesari Purchase Voucher Verification",
    tallyType: "Voucher",
    fetchFields:
      "Date,EffectiveDate,ReferenceDate,VoucherTypeName,VoucherNumber,Reference,PartyLedgerName,MasterID,AlterID,GUID,Narration,GajkesariSourceDocumentPath,GajkesariSourceDocumentName,GajkesariSourceDocumentSha256,GajkesariSourceDocumentId,AllLedgerEntries.*,AllLedgerEntries.BillAllocations.Name,AllLedgerEntries.BillAllocations.BillType,AllLedgerEntries.BillAllocations.BillDate,AllLedgerEntries.BillAllocations.Amount,AllInventoryEntries.*",
    companyName,
    dateFrom: voucherDate,
    dateTo: voucherDate,
  });
  const candidates = parseVoucherCollection(xml).filter((voucher) =>
    /purchase/i.test(String(voucher.voucherType || "")) &&
    normalizeLooseName(voucher.reference) === normalizeLooseName(supplierInvoiceNumber) &&
    normalizeLooseName(voucher.partyLedgerName) === normalizeLooseName(supplierLedgerName)
  );

  if (candidates.length === 0) {
    return {
      success: true,
      result: {
        verificationStatus: "missing",
        supplierInvoiceNumber,
        supplierLedgerName,
        candidates: [],
      },
    };
  }

  if (candidates.length > 1) {
    return {
      success: true,
      result: {
        verificationStatus: "ambiguous",
        supplierInvoiceNumber,
        supplierLedgerName,
        candidates: candidates.slice(0, 10),
      },
    };
  }

  const voucher = candidates[0];
  const differences = purchaseVoucherReadbackComparison(voucher, payload);
  return {
    success: true,
    result: {
      verificationStatus: differences.length === 0 ? "verified" : "mismatch",
      differences,
      voucherId: voucher.masterId || voucher.voucherNumber || null,
      masterId: voucher.masterId || null,
      voucherNumber: voucher.voucherNumber || null,
      guid: voucher.guid || null,
      voucherDate: normalizeTallyDate(voucher.date),
      supplierInvoiceNumber,
      supplierLedgerName,
      voucher,
    },
  };
}

async function postPurchaseVoucher(tallyUrl, payload, companyName) {
  const preflight = await verifyPurchaseVoucherInTally({ tallyUrl, companyName }, payload);
  if (preflight.result?.verificationStatus === "verified") {
    return {
      outcome: {
        success: true,
        result: {
          ...preflight.result,
          alreadyInTally: true,
          created: 0,
          altered: 0,
        },
      },
      xml: null,
    };
  }
  if (["ambiguous", "mismatch"].includes(preflight.result?.verificationStatus)) {
    return {
      outcome: {
        success: false,
        error: "An existing purchase voucher with this supplier invoice needs review before posting.",
        result: {
          possibleDuplicateInTally: true,
          verification: preflight.result,
        },
      },
      xml: null,
    };
  }

  const xml = buildPurchaseVoucherXml(payload, companyName);
  const importOutcome = requireCreatedVoucher(await invokeTallyXml(tallyUrl, xml));
  if (!importOutcome.success) return { outcome: importOutcome, xml };

  const readback = await verifyPurchaseVoucherInTally({ tallyUrl, companyName }, payload);
  const verified = readback.result?.verificationStatus === "verified";
  return {
    outcome: verified
      ? {
          success: true,
          result: {
            ...(importOutcome.result || {}),
            ...readback.result,
            verification: readback.result,
          },
        }
      : {
          success: false,
          error: "Tally created the Purchase voucher, but read-back verification did not match the approved preview.",
          result: {
            ...(importOutcome.result || {}),
            voucherCreatedButVerificationFailed: true,
            verification: readback.result,
          },
        },
    xml,
  };
}

async function postBankVoucher(tallyUrl, payload, companyName) {
  const [resolvedPayload] = await resolveBankVoucherLedgerPayloads(tallyUrl, [payload], companyName);
  [payload] = await validateBankVoucherBillAllocationsLive(
    { tallyUrl },
    [resolvedPayload],
    companyName
  );
  const voucherType = String(payload?.voucherType || "");
  const expectedDirection = payload?.expectedDirection || (/receipt/i.test(voucherType) ? "incoming" : "outgoing");
  const shouldCheckExisting =
    payload?.preflightVerifyExisting !== false &&
    /receipt|payment|contra|journal/i.test(voucherType);

  if (shouldCheckExisting) {
    const existingCheck = await verifyBankTransactionInTally(
      { tallyUrl, companyName },
      {
        ...payload,
        expectedDirection,
      }
    );
    const existingResult = existingCheck.result || {};

    if (existingResult.verificationStatus === "found") {
      return {
        outcome: {
          success: true,
          result: {
            alreadyInTally: true,
            created: 0,
            altered: 0,
            voucherId: existingResult.voucherId,
            voucherNumber: existingResult.voucherNumber,
            voucherType: existingResult.voucherType,
            voucherDate: existingResult.voucherDate,
            duplicateCheck: existingResult,
          },
        },
        xml: null,
        retriedWithLegacyHeader: false,
      };
    }

    if (existingResult.verificationStatus === "ambiguous") {
      return {
        outcome: {
          success: false,
          error: existingResult.reason || "Possible existing bank transaction found in Tally. Review before posting to avoid a duplicate.",
          result: {
            possibleDuplicateInTally: true,
            duplicateCheck: existingResult,
          },
        },
        xml: null,
        retriedWithLegacyHeader: false,
      };
    }
    if (existingResult.verificationStatus !== "missing") {
      throw new Error("We couldn't check Tally for existing entries. Nothing was posted. Please try again.");
    }
  }

  const primaryXml = buildBankVoucherXml(payload, companyName, { legacyEnvelope: true });
  const primaryOutcome = explainBankVoucherTallyError(
    requireCreatedVoucher(await invokeTallyXml(tallyUrl, primaryXml)),
    payload
  );
  if (!primaryOutcome.success) {
    return { outcome: primaryOutcome, xml: primaryXml, retriedWithLegacyHeader: false };
  }

  try {
    const readback = await verifyBankTransactionInTally(
      { tallyUrl, companyName },
      { ...payload, expectedDirection }
    );
    const verification = readback.result || {};
    if (verification.verificationStatus === "found") {
      return {
        outcome: {
          success: true,
          result: {
            ...(primaryOutcome.result || {}),
            verificationStatus: "verified",
            duplicateCheck: verification,
            voucherId: verification.voucherId || primaryOutcome.result?.lastVchId || null,
            voucherNumber: verification.voucherNumber || payload.referenceNumber || null,
          },
        },
        xml: primaryXml,
        retriedWithLegacyHeader: false,
      };
    }
    return {
      outcome: {
        success: false,
        error: "Tally accepted the bank voucher import, but read-back could not verify the created voucher.",
        result: {
          ...(primaryOutcome.result || {}),
          reconciliationRequired: true,
          possibleDuplicateInTally: true,
          voucherCreatedButVerificationFailed: true,
          uncertaintyReason: verification.verificationStatus === "ambiguous"
            ? "ambiguous_readback"
            : "voucher_not_visible_after_import",
          duplicateCheck: verification,
        },
      },
      xml: primaryXml,
      retriedWithLegacyHeader: false,
    };
  } catch (error) {
    return {
      outcome: {
        success: false,
        error: "Tally accepted the bank voucher import, but read-back was interrupted.",
        result: {
          ...(primaryOutcome.result || {}),
          reconciliationRequired: true,
          possibleDuplicateInTally: true,
          voucherCreatedButVerificationFailed: true,
          uncertaintyReason: "readback_interrupted",
          readbackError: error instanceof Error ? error.message : String(error),
        },
      },
      xml: primaryXml,
      retriedWithLegacyHeader: false,
    };
  }
}

function normalizedGuid(value) {
  return String(value ?? "").trim().toLowerCase();
}

export function resolveBankVoucherLedgerIdentities(payloads, liveMasters) {
  const byGuid = new Map();
  const byName = new Map();
  for (const master of liveMasters || []) {
    const guid = normalizedGuid(master?.guid);
    const name = String(master?.name || "").trim();
    if (guid) byGuid.set(guid, master);
    if (name) byName.set(normalizeLooseName(name), master);
  }
  const resolve = (nameValue, guidValue, label) => {
    const name = String(nameValue || "").trim();
    const guid = normalizedGuid(guidValue);
    const master = guid ? byGuid.get(guid) : byName.get(normalizeLooseName(name));
    if (!master) {
      throw new Error(`${label} '${name || guid || "unknown"}' is not present in the active Tally company. Refresh masters and review this row before posting.`);
    }
    return { name: master.name, guid: master.guid || guidValue || null };
  };
  return (payloads || []).map((payload) => {
    const bank = resolve(payload?.bankLedgerName, payload?.bankLedgerGuid, "Bank ledger");
    const counterparty = resolve(payload?.counterpartyLedgerName, payload?.counterpartyLedgerGuid, "Counterparty ledger");
    return {
      ...payload,
      bankLedgerName: bank.name,
      bankLedgerGuid: bank.guid,
      counterpartyLedgerName: counterparty.name,
      counterpartyLedgerGuid: counterparty.guid,
      matchedLedgerName: counterparty.name,
      liveMasterValidation: {
        checkedAt: new Date().toISOString(),
        bankLedger: bank,
        counterpartyLedger: counterparty,
      },
    };
  });
}

export function partitionBankVoucherLedgerIdentities(payloads, liveMasters) {
  return (payloads || []).map((payload) => {
    try {
      return { payload: resolveBankVoucherLedgerIdentities([payload], liveMasters)[0], error: null };
    } catch (error) {
      return { payload, error: error instanceof Error ? error.message : String(error) };
    }
  });
}

async function resolveBankVoucherLedgerPayloads(tallyUrl, payloads, companyName, isolateRows = false) {
  const identities = (payloads || []).flatMap((payload) => [
    { name: payload?.bankLedgerName, guid: payload?.bankLedgerGuid },
    { name: payload?.counterpartyLedgerName, guid: payload?.counterpartyLedgerGuid },
  ]).filter((identity) => identity.name || identity.guid);
  const names = identities.map((identity) => identity.name).filter(Boolean);
  const guids = identities.map((identity) => String(identity.guid || "").trim()).filter(Boolean);
  const nameFormula = buildRequestedLedgerFormula(names, ["$Name"]);
  const guidFormula = guids
    .map((guid) => `($$IsEqual:$GUID:${tallyFormulaString(guid)})`)
    .join(" OR ");
  const formula = [nameFormula, guidFormula].filter(Boolean).map((part) => `(${part})`).join(" OR ");
  const filterName = "GajkesariBankVoucherLedgerIdentity";
  const xml = await exportTallyCollection(tallyUrl, {
    collectionName: "Gajkesari Bank Voucher Ledger Identity",
    tallyType: "Ledger",
    fetchFields: "Name,GUID,Parent,IsBillWiseOn",
    companyName,
    formulae: [{ name: filterName, formula }],
    filterNames: [filterName],
    timeoutMs: 20_000,
    maxResponseBytes: 1024 * 1024,
  });
  const masters = parseBankStatementMasterCollection(xml, "LEDGER");
  return isolateRows
    ? partitionBankVoucherLedgerIdentities(payloads, masters)
    : resolveBankVoucherLedgerIdentities(payloads, masters);
}

async function validateBankVoucherBillAllocationsLive(config, payloads, companyName) {
  const allocatedPayloads = (payloads || []).filter((payload) =>
    Array.isArray(payload?.billAllocations) && payload.billAllocations.length > 0
  );
  if (allocatedPayloads.length === 0) return payloads;
  const ledgerNames = Array.from(new Set(
    allocatedPayloads.map((payload) => String(payload.counterpartyLedgerName || "").trim()).filter(Boolean)
  ));
  const asOfDate = allocatedPayloads
    .map((payload) => normalizeDateForCompare(payload.voucherDate))
    .filter(Boolean)
    .sort()
    .at(-1) || null;
  const outcome = await fetchCustomerOpenBillsFromTally(
    config,
    {
      companyName,
      ledgerNames,
      asOfDate,
      queryPurpose: "bank_statement_match",
    }
  );
  const byLedger = outcome.result?.byLedger || {};
  const consumed = new Map();
  for (const payload of allocatedPayloads) {
    const ledgerName = String(payload.counterpartyLedgerName || "").trim();
    const bucket = byLedger[ledgerName];
    if (!bucket || !Array.isArray(bucket.openBills)) {
      throw new Error(`Open bills for '${ledgerName}' could not be verified immediately before posting.`);
    }
    const billByReference = new Map(
      bucket.openBills.map((bill) => [normalizeExactReference(bill.referenceName || bill.voucherNumber), bill])
    );
    for (const allocation of payload.billAllocations) {
      if (!/^agst\s+ref$/i.test(String(allocation?.referenceType || "").trim())) continue;
      const referenceKey = normalizeExactReference(allocation?.referenceName);
      const bill = billByReference.get(referenceKey);
      if (!referenceKey || !bill) {
        throw new Error(`Bill '${allocation?.referenceName || "unknown"}' is no longer open in '${ledgerName}'.`);
      }
      const amount = Math.abs(Number(allocation?.amount || 0));
      const consumedKey = `${normalizeLooseName(ledgerName)}|${referenceKey}`;
      const nextConsumed = Number(((consumed.get(consumedKey) || 0) + amount).toFixed(2));
      const pendingAmount = Math.abs(Number(bill.pendingAmount ?? bill.amount ?? 0));
      if (!(amount > 0) || nextConsumed - pendingAmount >= 0.005) {
        throw new Error(`Bill '${allocation.referenceName}' changed in Tally. Refresh matching before posting.`);
      }
      consumed.set(consumedKey, nextConsumed);
    }
  }
  const checkedAt = new Date().toISOString();
  return (payloads || []).map((payload) => ({
    ...payload,
    liveBillValidation: Array.isArray(payload?.billAllocations) && payload.billAllocations.length > 0
      ? { checkedAt, source: "live_tally_immediate_read" }
      : null,
  }));
}

export function getBankVoucherCommandBatchKey(payload = {}, fallbackCompanyName = null) {
  return [
    normalizeLooseName(payload.companyName || fallbackCompanyName),
    normalizeLooseName(payload.bankLedgerName),
  ].join("::");
}

async function runBankVoucherCommandBatch(config, commands, options = {}) {
  const groups = new Map();
  for (const command of commands) {
    const payload = command?.payload || {};
    // A Tally import envelope can contain different voucher types and each
    // TALLYMESSAGE carries its own bill allocations. Splitting on those fields
    // reduced a mixed bank statement to batches of one even though all commands
    // had been claimed together. Keep only the values shared by the duplicate
    // pre/post-flight lookup; this lets up to 50 statement vouchers use one
    // Tally request without weakening per-command result isolation.
    const key = getBankVoucherCommandBatchKey(payload, config.companyName);
    const group = groups.get(key) || [];
    group.push(command);
    groups.set(key, group);
  }

  for (const unresolvedGroup of groups.values()) {
    let group;
    let validationCommands = unresolvedGroup;
    try {
      const companyName = unresolvedGroup[0]?.payload?.companyName || config.companyName || null;
      const resolutions = await resolveBankVoucherLedgerPayloads(
        config.tallyUrl,
        unresolvedGroup.map((command) => command.payload || {}),
        companyName,
        true
      );
      const rejected = unresolvedGroup.filter((_, index) => resolutions[index].error);
      if (rejected.length) {
        await sendCommandResults(config, rejected.map((command) => ({
          command,
          outcome: {
            success: false,
            error: resolutions[unresolvedGroup.indexOf(command)].error,
            result: {
              transactionId: command.payload?.transactionId,
              sourceBankTransactionId: command.payload?.transactionId,
              beforeExecution: true,
              liveMasterValidationFailed: true,
            },
          },
        })));
      }
      const validCommands = unresolvedGroup.filter((_, index) => !resolutions[index].error);
      validationCommands = validCommands;
      const resolvedPayloads = resolutions.filter((resolution) => !resolution.error).map((resolution) => resolution.payload);
      if (!validCommands.length) continue;
      const validatedPayloads = await validateBankVoucherBillAllocationsLive(
        config,
        resolvedPayloads,
        companyName
      );
      group = validCommands.map((command, index) => ({ ...command, payload: validatedPayloads[index] }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await sendCommandResults(config, validationCommands.map((command) => ({
        command,
        outcome: {
          success: false,
          error: message,
          result: {
            transactionId: command.payload?.transactionId,
            sourceBankTransactionId: command.payload?.transactionId,
            beforeExecution: true,
            liveMasterValidationFailed: true,
          },
        },
      })));
      console.log(`Bank voucher batch blocked before import: ${message}`);
      continue;
    }
    let preflightByTransactionId = null;
    try {
      const targets = new Set(group.map((command) => JSON.stringify(command.payload?.target)));
      if (targets.size !== 1) throw new Error("A Tally batch cannot cross company or connector sessions.");
      await assertCommandTarget(config, group[0]);
      const firstPayload = group[0]?.payload || {};
      const batchPreflight = await reconcileBankTransactionsInTally(config, {
        companyName: firstPayload.companyName || config.companyName || null,
        bankLedgerName: firstPayload.bankLedgerName,
        // Duplicate detection only needs the voucher collection. Fetching the
        // bank closing balance here added another unrelated Tally request to
        // every post and could consume the full export timeout.
        includeBalanceProof: false,
        transactions: group.map((command) => ({
          ...command.payload,
          expectedDirection:
            command.payload?.expectedDirection ||
            (/receipt/i.test(String(command.payload?.voucherType || "")) ? "incoming" : "outgoing"),
        })),
      });
      preflightByTransactionId = new Map(
        (batchPreflight.result?.transactions || []).map((row) => [String(row.transactionId || ""), row])
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await sendCommandResults(config, group.map((command) => ({
        command,
        outcome: {
          success: false,
          error: `Duplicate check could not be completed. Nothing was posted. ${message}`,
          result: {
            transactionId: command.payload?.transactionId,
            sourceBankTransactionId: command.payload?.transactionId,
            beforeExecution: true,
            duplicateCheckIncomplete: true,
          },
        },
      })));
      console.warn(`Bank voucher batch blocked because duplicate preflight was unavailable: ${message}`);
      continue;
    }

    const pendingCommands = [];
    for (const command of group) {
      try {
        const transactionId = String(command.payload?.transactionId || "");
        const preflight = preflightByTransactionId?.get(transactionId) || null;
        if (preflight?.verificationStatus === "found") {
          await sendCommandResult(config, command, {
            success: true,
            result: {
              alreadyInTally: true,
              created: 0,
              altered: 0,
              voucherId: preflight.voucherId,
              voucherNumber: preflight.voucherNumber,
              voucherDate: preflight.voucherDate,
              duplicateCheck: preflight,
              transactionId,
            },
          });
          console.log(`Command ${command.id} completed: bank transaction already existed in Tally.`);
          continue;
        }
        if (preflight?.verificationStatus === "ambiguous") {
          await sendCommandResult(config, command, {
            success: false,
            error: preflight.reason || "Possible existing bank transaction found in Tally. Review before posting to avoid a duplicate.",
            result: {
              possibleDuplicateInTally: true,
              duplicateCheck: preflight,
              transactionId,
            },
          });
          console.log(`Command ${command.id} needs review: possible duplicate bank transaction.`);
          continue;
        }

        if (preflight?.verificationStatus !== "missing") {
          await sendCommandResult(config, command, {
            success: false,
            error: "Duplicate check returned an incomplete result. Nothing was posted.",
            result: { transactionId, beforeExecution: true, duplicateCheckIncomplete: true },
          });
          continue;
        }
        pendingCommands.push(command);
      } catch (error) {
        console.error(
          `Command ${command.id} failed without blocking the remaining vouchers: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    if (pendingCommands.length === 0) continue;

    const firstPayload = pendingCommands[0].payload || {};
    const companyName = firstPayload.companyName || config.companyName || null;
    let batchXml = null;
    let batchOutcome = null;
    const batchStartedAt = Date.now();
    try {
      batchXml = buildBankVoucherBatchXml(
        pendingCommands.map((command) => command.payload),
        companyName
      );
      await assertCommandTarget(config, pendingCommands[0]);
      batchOutcome = await invokeTallyXml(config.tallyUrl, batchXml);
    } catch (error) {
      batchOutcome = {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        result: {},
      };
    }

    const batchElapsedMs = Date.now() - batchStartedAt;
    // Tally import counters acknowledge the envelope, not each voucher. Always
    // read every target back, even when CREATED equals the requested batch size.
    let postflightByTransactionId = null;
    try {
      const postflight = await reconcileBankTransactionsInTally(config, {
        companyName,
        bankLedgerName: firstPayload.bankLedgerName,
        includeBalanceProof: false,
        transactions: pendingCommands.map((command) => ({
          ...command.payload,
          expectedDirection:
            command.payload?.expectedDirection ||
            (/receipt/i.test(String(command.payload?.voucherType || "")) ? "incoming" : "outgoing"),
        })),
      });
      postflightByTransactionId = new Map(
        (postflight.result?.transactions || []).map((row) => [String(row.transactionId || ""), row])
      );
    } catch (error) {
      console.warn(
        `Batch postflight verification was unavailable: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    const acknowledgementEntries = [];
    for (const command of pendingCommands) {
      const transactionId = String(command.payload?.transactionId || "");
      const postflight = postflightByTransactionId?.get(transactionId) || null;
      if (postflight?.verificationStatus === "found") {
        acknowledgementEntries.push({ command, outcome: {
          success: true,
          result: {
            created: 1,
            transactionId,
            sourceBankTransactionId: transactionId,
            voucherId: postflight.voucherId || command.payload?.referenceNumber || command.id,
            voucherNumber: postflight.voucherNumber || command.payload?.referenceNumber || null,
            duplicateCheck: postflight,
            verificationStatus: "verified",
            requestXml: batchXml ? previewXml(batchXml) : null,
            batchImport: true,
            batchSize: pendingCommands.length,
            batchElapsedMs,
          },
        }});
        continue;
      }

      // A successful import followed by a missing/failed read-back is uncertain,
      // never proof that it is safe to create the voucher again.
      if (batchOutcome.success || !postflight || postflight.verificationStatus !== "missing") {
        acknowledgementEntries.push({ command, outcome: {
          success: false,
          error: "The batch import outcome is uncertain. Read back Tally before retrying.",
          result: {
            transactionId,
            reconciliationRequired: true,
            possibleDuplicateInTally: true,
            uncertaintyReason: !postflight ? "readback_unavailable" : "readback_did_not_confirm_import",
            verification: postflight,
            batchSize: pendingCommands.length,
            importSummary: batchOutcome.result || {},
          },
        }});
        continue;
      }
      try {
        await runCommand(
          config,
          {
            ...command,
            payload: {
              ...command.payload,
              preflightVerifyExisting: postflightByTransactionId === null,
            },
          },
          options
        );
      } catch (error) {
        console.error(
          `Command ${command.id} failed after batch isolation: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    // The Tally import and postflight are already batch operations. Acknowledging
    // each command one by one made a 50-row post spend roughly two minutes on
    // avoidable API round trips. Keep per-command state, but report it in bounded
    // concurrent groups so Supabase and the bridge remain protected.
    if (acknowledgementEntries.length > 0) {
      await sendCommandResults(config, acknowledgementEntries, 10);
    }
  }
}

async function postCustomerAdvanceAdjustment(tallyUrl, payload, companyName) {
  const xml = buildCustomerAdvanceAdjustmentXml(payload, companyName);
  const outcome = requireCreatedVoucher(await invokeTallyXml(tallyUrl, xml));

  return { outcome, xml };
}

async function postDebitNote(tallyUrl, payload, companyName) {
  const xml = buildDebitNoteXml(payload, companyName);
  const outcome = requireCreatedVoucher(await invokeTallyXml(tallyUrl, xml));

  return { outcome, xml };
}

export function decodeTallyResponseBytes(bytes, contentType = "") {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(buffer.subarray(2));
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(buffer.subarray(2));
  }
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return new TextDecoder("utf-8").decode(buffer.subarray(3));
  }
  const declared = `${contentType} ${buffer.subarray(0, 256).toString("latin1")}`
    .match(/(?:charset\s*=\s*|encoding\s*=\s*["'])([A-Za-z0-9._-]+)/i)?.[1]
    ?.toLowerCase();
  const encoding = declared === "utf16" || declared === "utf-16" ? "utf-16le"
    : declared === "windows-1252" || declared === "cp1252" ? "windows-1252"
      : "utf-8";
  return new TextDecoder(encoding).decode(buffer);
}

async function readTallyResponse(response, maxResponseBytes = 0, label = "Tally response", controller = null) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let byteCount = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      byteCount += value.byteLength;
      if (maxResponseBytes > 0 && byteCount > maxResponseBytes) {
        controller?.abort();
        throw new Error(`${label} exceeded the safe response size. Narrow the statement period or review this ledger separately.`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return decodeTallyResponseBytes(Buffer.concat(chunks, byteCount), response.headers.get("content-type") || "");
}

async function invokeTallyXml(tallyUrl, xml) {
  const execution = commandExecutionContext.getStore();
  if (execution) await assertCommandTarget(execution.config, execution.command);
  const controller = new AbortController();
  let timeout;

  try {
    if (execution) execution.writeOutcomeUnknown = true;
    const response = await Promise.race([
      fetch(tallyUrl, {
        method: "POST",
        ...buildTallyXmlRequest(xml),
        signal: controller.signal,
      }),
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          const error = new Error("Tally import timed out.");
          error.name = "AbortError";
          reject(error);
        }, TALLY_IMPORT_TIMEOUT_MS);
      }),
    ]);

    const text = await readTallyResponse(response);
    const parsed = parseTallyImportResult(text, response.status);
    if (execution && /<IMPORTRESULT|<CREATED|<ERRORS|<LINEERROR/i.test(text)) execution.writeOutcomeUnknown = false;
    return parsed;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function previewXml(xml) {
  return xml.replace(/\s+/g, " ").trim().slice(0, 4000);
}

async function exportTallyCollection(tallyUrl, options) {
  return exportTallyXml(
    tallyUrl,
    buildCollectionExportXml(options),
    options.collectionName,
    options
  );
}

async function exportTallyXml(tallyUrl, xml, label = "Tally export", options = {}) {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs || TALLY_EXPORT_TIMEOUT_MS;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(tallyUrl, {
      method: "POST",
      ...buildTallyXmlRequest(xml),
      signal: liveReadContext.getStore()?.signal
        ? AbortSignal.any([controller.signal, liveReadContext.getStore().signal]) : controller.signal,
    });

    // Decode from bytes so Tally's UTF-8/UTF-16 declaration is respected and
    // ledger punctuation is never silently changed before identity checks.
    const text = await readTallyResponse(response, options.maxResponseBytes || 0, label, controller);
    const result = parseExportResult(text, response.status);
    if (!result.success) {
      throw new Error(
        result.error ||
          `Tally export failed for ${label} with HTTP ${response.status}.`
      );
    }

    return text;
  } catch (error) {
    if (error?.name === "AbortError") {
      if (liveReadContext.getStore()?.signal?.aborted) throw error;
      throw new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)} seconds.`, { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function toMaster(block, tagName) {
  const name = getExactMasterName(block);
  if (!name) return null;
  const optionalMasterValue = (value) => {
    const normalized = cleanXmlText(value);
    return !normalized || /^(?:not\s+found|not\s+available|n\/?a|none|null|undefined|-+)$/i.test(normalized)
      ? null
      : normalized;
  };

  const bankName =
    getTagText(block, "BANKNAME") ||
    getTagText(block, "BANK") ||
    getTagText(block, "BANKERNAME");
  const bankAccountNumber =
    getTagText(block, "BANKACCOUNTNUMBER") ||
    getTagText(block, "ACCOUNTNUMBER") ||
    getTagText(block, "BANKACCOUNTNO") ||
    getTagText(block, "BANKACNO") ||
    getTagText(block, "ACNUMBER");
  const ifscCode =
    getTagText(block, "IFSCCODE") ||
    getTagText(block, "IFSCODE") ||
    getTagText(block, "IFSC") ||
    getTagText(block, "BANKIFSCCODE");
  const branchName =
    getTagText(block, "BRANCHNAME") ||
    getTagText(block, "BANKBRANCHNAME") ||
    getTagText(block, "BRANCH");
  const accountHolderName =
    getTagText(block, "BANKACCHOLDERNAME") ||
    getTagText(block, "BANKACCOUNTNAME") ||
    getTagText(block, "BANKACCOUNTHOLDERNAME") ||
    getTagText(block, "ACCOUNTHOLDERNAME");
  const email =
    getTagText(block, "EMAIL") ||
    getTagText(block, "EMAILID") ||
    getTagText(block, "LEDGEREMAIL") ||
    getTagText(block, "LEDGEREMAILID");
  const phone =
    getTagText(block, "LEDGERMOBILE") ||
    getTagText(block, "MOBILE") ||
    getTagText(block, "MOBILENO") ||
    getTagText(block, "PHONENUMBER") ||
    getTagText(block, "PHONE") ||
    getTagText(block, "LEDGERPHONE");
  const contactPerson =
    getTagText(block, "CONTACTPERSON") ||
    getTagText(block, "CONTACT") ||
    getTagText(block, "ATTENTIONTO");
  const address = [
    ...getTagTexts(block, "ADDRESS"),
    getTagText(block, "ADDRESS1"),
    getTagText(block, "ADDRESS2"),
    getTagText(block, "ADDRESS3"),
    getTagText(block, "ADDRESS4"),
    getTagText(block, "PINCODE"),
  ].filter(Boolean).join(", ");
  const taxRate =
    getTagText(block, "RATEOFTAXCALCULATION") ||
    getTagText(block, "GSTTAXRATE") ||
    getTagText(block, "RATEOFVAT");
  const closingBalance = parseLedgerClosingBalance(getTagText(block, "CLOSINGBALANCE"));

  return {
    name,
    guid: getTagText(block, "GUID"),
    parent: getTagText(block, "PARENT"),
    gstin: optionalMasterValue(
      getTagText(block, "PARTYGSTIN") ||
      getTagText(block, "GSTIN") ||
      getTagText(block, "GSTREGISTRATIONNUMBER") ||
      getTagText(block, "GSTREGNUMBER")
    ),
    bankName,
    bankAccountNumber,
    ifscCode,
    branchName,
    accountHolderName,
    email,
    phone,
    contactPerson,
    address,
    hsnCode: optionalMasterValue(getTagText(block, "GSTHSNCODE") || getTagText(block, "HSNCODE")),
    unitName: optionalMasterValue(getTagText(block, "BASEUNITS") || getTagText(block, "ORIGINALBASEUNITS")),
    taxRate: optionalMasterValue(taxRate),
    closingBalance: closingBalance.amount,
    closingBalanceType: closingBalance.type,
    raw: {
      tallyTag: tagName,
      reservedName: getAttribute(block, "RESERVEDNAME"),
      bankName,
      bankAccountNumber,
      ifscCode,
      branchName,
      accountHolderName,
      taxType: getTagText(block, "TAXTYPE"),
      gstDutyHead: getTagText(block, "GSTDUTYHEAD"),
      billWiseEnabled: /^yes$/i.test(getTagText(block, "ISBILLWISEON")),
      closingBalance: closingBalance.amount,
      closingBalanceType: closingBalance.type,
      closingBalanceRaw: closingBalance.raw,
      email,
      phone,
      contactPerson,
      address,
      stateName: getTagText(block, "STATENAME") || getTagText(block, "STATE"),
      countryName: getTagText(block, "COUNTRYNAME") || getTagText(block, "COUNTRY"),
    },
  };
}

function dedupeMasters(masters) {
  const seen = new Set();
  const result = [];

  for (const master of masters) {
    const key = `${master.guid || ""}:${master.name}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(master);
  }

  return result;
}

function parseMasterCollection(xml, tagName) {
  return dedupeMasters(
    extractBlocks(xml, tagName)
      .map((block) => toMaster(block, tagName))
      .filter(Boolean)
  );
}

// Bank-statement analysis only needs identity, hierarchy and bill-wise state for
// the complete ledger list. Avoid the generic master parser here: it scans every
// ledger for dozens of GST, contact, address and inventory fields that are not
// used by this workflow.
function parseBankStatementMasterCollection(xml, tagName, { bankDetails = false } = {}) {
  return dedupeMasters(
    extractBlocks(xml, tagName)
      .map((block) => {
        const name = getExactMasterName(block);
        if (!name) return null;
        const closingBalance = bankDetails
          ? parseLedgerClosingBalance(getTagText(block, "CLOSINGBALANCE"))
          : { amount: null, type: null };
        const bankName = bankDetails
          ? getTagText(block, "BANKNAME") || getTagText(block, "BANK") || getTagText(block, "BANKERNAME")
          : null;
        const bankAccountNumber = bankDetails
          ? getTagText(block, "BANKACCOUNTNUMBER") || getTagText(block, "ACCOUNTNUMBER") ||
            getTagText(block, "BANKACCOUNTNO") || getTagText(block, "BANKACNO") || getTagText(block, "ACNUMBER")
          : null;
        const ifscCode = bankDetails
          ? getTagText(block, "IFSCCODE") || getTagText(block, "IFSCODE") ||
            getTagText(block, "IFSC") || getTagText(block, "BANKIFSCCODE")
          : null;
        const accountHolderName = bankDetails
          ? getTagText(block, "BANKACCHOLDERNAME") || getTagText(block, "BANKACCOUNTNAME") ||
            getTagText(block, "BANKACCOUNTHOLDERNAME") || getTagText(block, "ACCOUNTHOLDERNAME")
          : null;

        return {
          name,
          guid: getTagText(block, "GUID") || null,
          parent: getTagText(block, "PARENT") || null,
          bankName,
          bankAccountNumber,
          ifscCode,
          accountHolderName,
          closingBalance: closingBalance.amount,
          closingBalanceType: closingBalance.type,
          raw: {
            tallyTag: tagName,
            billWiseEnabled: /^yes$/i.test(getTagText(block, "ISBILLWISEON")),
          },
        };
      })
      .filter(Boolean)
  );
}

// Lean parser for Cash Discounts and Payment Follow-ups master reads.
// Avoids scanning every ledger for 35+ bank/address/inventory/tax tags that
// were not requested in the "collections" fieldProfile.
function parseCollectionsMasterCollection(xml, tagName) {
  const isLedger = tagName === "LEDGER";
  return dedupeMasters(
    extractBlocks(xml, tagName)
      .map((block) => {
        const name = getExactMasterName(block);
        if (!name) return null;
        const guid = getTagText(block, "GUID") || null;
        const parent = getTagText(block, "PARENT") || null;
        if (!isLedger) {
          return { name, guid, parent, raw: { tallyTag: tagName } };
        }
        const rawGstin = getTagText(block, "PARTYGSTIN");
        const gstin = rawGstin && !/^(?:not\s+found|not\s+available|n\/?a|none|null|undefined|-+)$/i.test(rawGstin)
          ? rawGstin
          : null;
        const email = getTagText(block, "EMAIL") || null;
        const phone =
          getTagText(block, "LEDGERMOBILE") ||
          getTagText(block, "MOBILE") ||
          getTagText(block, "PHONENUMBER") ||
          getTagText(block, "PHONE") ||
          getTagText(block, "LEDGERPHONE") ||
          null;
        const contactPerson = getTagText(block, "CONTACTPERSON") || null;
        return {
          name,
          guid,
          parent,
          gstin,
          raw: {
            tallyTag: tagName,
            billWiseEnabled: /^yes$/i.test(getTagText(block, "ISBILLWISEON")),
            ...(phone ? { phone } : {}),
            ...(email ? { email } : {}),
            ...(contactPerson ? { contactPerson } : {}),
          },
        };
      })
      .filter(Boolean)
  );
}

function toVoucher(block) {
  const ledgerEntries = extractBlocks(block, "ALLLEDGERENTRIES.LIST")
    .map((entry) => ({
      ledgerName: getTagText(entry, "LEDGERNAME"),
      amount: parseTallyAmount(getTagText(entry, "AMOUNT")),
      isDebit: /^yes$/i.test(getTagText(entry, "ISDEEMEDPOSITIVE") || ""),
    }))
    .filter((entry) => entry.ledgerName);
  const ledgerNames = ledgerEntries.map((entry) => entry.ledgerName).filter(Boolean);
  const bankReferences = extractBlocks(block, "BANKALLOCATIONS.LIST")
    .flatMap((entry) => [
      getTagText(entry, "INSTRUMENTNUMBER"),
      getTagText(entry, "TRANSACTIONNAME"),
      getTagText(entry, "NAME"),
    ])
    .filter(Boolean);
  const inventoryEntries = extractBlocks(block, "ALLINVENTORYENTRIES.LIST")
    .map((entry) => ({
      stockItemName: getTagText(entry, "STOCKITEMNAME"),
      description: getTagText(entry, "DESCRIPTION"),
      hsn:
        getTagText(entry, "HSNOVRDNCLASSIFICATION") ||
        getTagText(entry, "GSTHSNNAME") ||
        getTagText(entry, "GSTOVRDNHSNCODE") ||
        getTagText(entry, "GSTHSNCODE") ||
        getTagText(entry, "HSNCODE"),
      quantity: getTagText(entry, "BILLEDQTY") || getTagText(entry, "ACTUALQTY"),
      rate: getTagText(entry, "RATE"),
      amount: Math.abs(parseTallyAmount(getTagText(entry, "AMOUNT")) ?? 0),
      purchaseLedgerName:
        extractBlocks(entry, "ACCOUNTINGALLOCATIONS.LIST")
          .map((allocation) => getTagText(allocation, "LEDGERNAME"))
          .find(Boolean) || null,
    }))
    .filter((entry) => entry.stockItemName);
  const billAllocations = extractBlocks(block, "BILLALLOCATIONS.LIST")
    .map((allocation) => ({
      referenceName: getTagText(allocation, "NAME"),
      billType: getTagText(allocation, "BILLTYPE") || getTagText(allocation, "TYPEOFREF"),
      billDate: getTagText(allocation, "BILLDATE"),
      amount: Math.abs(parseTallyAmount(getTagText(allocation, "AMOUNT")) ?? 0),
    }))
    .filter((allocation) => allocation.referenceName && allocation.amount > 0);

  return {
    date: getTagText(block, "DATE"),
    effectiveDate: getTagText(block, "EFFECTIVEDATE"),
    voucherType: getTagText(block, "VOUCHERTYPENAME") || getAttribute(block, "VCHTYPE"),
    voucherNumber: getTagText(block, "VOUCHERNUMBER"),
    reference: getTagText(block, "REFERENCE"),
    referenceDate: getTagText(block, "REFERENCEDATE"),
    narration: getTagText(block, "NARRATION"),
    partyLedgerName: getTagText(block, "PARTYLEDGERNAME"),
    ledgerNames,
    ledgerEntries,
    bankReferences,
    billAllocations,
    inventoryEntries,
    masterId: getTagText(block, "MASTERID"),
    alterId: getTagText(block, "ALTERID"),
    guid: getTagText(block, "GUID"),
    isCancelled: getTagText(block, "ISCANCELLED"),
    sourceDocumentPath: getUdfTagText(block, "GAJKESARISOURCEDOCUMENTPATH"),
    sourceDocumentName: getUdfTagText(block, "GAJKESARISOURCEDOCUMENTNAME"),
    sourceDocumentSha256: getUdfTagText(block, "GAJKESARISOURCEDOCUMENTSHA256"),
    sourceDocumentId: getUdfTagText(block, "GAJKESARISOURCEDOCUMENTID"),
    rawPreview: previewXml(block),
  };
}

function parseVoucherCollection(xml) {
  return extractBlocks(xml, "VOUCHER").map(toVoucher);
}

function isSameTallyText(left, right) {
  const normalize = (value) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
  return Boolean(normalize(left) && normalize(left) === normalize(right));
}

function isNumericMasterId(value) {
  return /^\d+$/.test(String(value ?? "").trim());
}

export async function resolveDebitNoteVoucher(tallyUrl, payload, fallbackCompanyName) {
  const companyName = payload?.companyName || fallbackCompanyName;
  const requestedMasterId = String(payload?.tallyVoucherId || payload?.voucherId || "").trim();
  const requestedReference = String(payload?.referenceNumber || payload?.expectedReference || "").trim();
  const requestedParty = String(payload?.partyLedgerName || "").trim();
  const requestedAmount = Number(payload?.amount ?? 0);
  const day = normalizeDateForCompare(toIsoLikeDate(payload?.voucherDate));
  const filter = "GajkesariExactDebitNote";
  async function lookup(condition) {
    const xml = await exportTallyCollection(tallyUrl, {
      collectionName: "Gajkesari Debit Note Voucher Lookup",
      tallyType: "Voucher",
      fetchFields: "Date,EffectiveDate,VoucherTypeName,VoucherNumber,Reference,PartyLedgerName,MasterID,GUID,AlterID,IsCancelled,AllLedgerEntries.LedgerName,AllLedgerEntries.Amount",
      companyName, dateFrom: day, dateTo: day,
      filterNames: [filter],
      formulae: [{name: filter, formula: `($$IsEqual:$VoucherTypeName:"Debit Note") AND (${condition})`}],
      timeoutMs: 15000,
    });
    return parseVoucherCollection(xml).filter(voucher =>
      isSameTallyText(voucher.voucherType, "Debit Note") && !/^yes$/i.test(voucher.isCancelled || ""));
  }

  let matches = [];
  if (isNumericMasterId(requestedMasterId) && Number(requestedMasterId) > 0) {
    matches = (await lookup(`$MasterID = ${requestedMasterId}`))
      .filter(voucher => String(voucher.masterId) === requestedMasterId);
  }
  if (!matches.length && requestedReference) {
    matches = (await lookup(`$$IsEqual:$Reference:${tallyFormulaString(requestedReference)}`))
      .filter(voucher => isSameTallyText(voucher.reference, requestedReference));
  }
  if (requestedParty) {
    matches = matches.filter(
      (voucher) =>
        isSameTallyText(voucher.partyLedgerName, requestedParty) ||
        voucher.ledgerNames.some((ledgerName) => isSameTallyText(ledgerName, requestedParty))
    );
  }
  if (requestedAmount > 0) {
    matches = matches.filter((voucher) => voucherHasAnyAmount(voucher, requestedAmount));
  }

  if (matches.length !== 1) {
    throw new Error(
      matches.length === 0
        ? "Tally did not return the expected Debit Note for this reference and voucher date."
        : "More than one Tally Debit Note matched this reference."
    );
  }

  const voucher = matches[0];
  if (!voucher.masterId || !voucher.voucherNumber) {
    throw new Error("Tally returned a Debit Note without a MasterID or voucher number.");
  }
  if (requestedReference && !isSameTallyText(voucher.reference, requestedReference)) {
    throw new Error("Tally Debit Note reference does not match the Gajkesari request.");
  }
  if (requestedParty && !voucherHasLedger(voucher, requestedParty)) {
    throw new Error("Tally Debit Note customer does not match the Gajkesari request.");
  }
  if (requestedAmount > 0 && !voucherHasAnyAmount(voucher, requestedAmount)) {
    throw new Error("Tally Debit Note amount does not match the Gajkesari request.");
  }
  return voucher;
}

export async function postAndVerifyDebitNote(tallyUrl, payload, post = postDebitNote, lookup = resolveDebitNoteVoucher, options = {}) {
  const reference = payload.referenceNumber || payload.linkedInvoiceNumber || "(see invoice)";
  if (options.checkExisting && String(payload?.referenceNumber || "").trim()) {
    try {
      const existing = await lookup(tallyUrl, payload, payload.companyName);
      if (existing) {
        return {
          success: true,
          alreadyInTally: true,
          result: {
            proposalId: payload.proposalId,
            referenceNumber: reference,
            alreadyInTally: true,
            voucherId: existing.masterId,
            voucherGuid: existing.guid || null,
            voucherNumber: existing.voucherNumber,
            openReferenceName: existing.reference || null,
            voucherReference: existing.reference || null,
            voucherAlterId: existing.alterId || null,
            voucherType: existing.voucherType,
            partyLedgerName: existing.partyLedgerName || null,
            voucherDate: normalizeDateForCompare(existing.effectiveDate || existing.date),
          },
        };
      }
    } catch (error) {
      const msg = String(error?.message || error);
      if (/more than one tally debit note/i.test(msg)) {
        return {
          success: false,
          error: `Multiple Tally Debit Notes already match reference ${reference}. Review Tally before retrying.`,
          result: { proposalId: payload.proposalId, reconciliationRequired: true, referenceNumber: reference, detail: msg },
        };
      }
    }
  }
  let posted;
  try {
    posted = await post(tallyUrl, payload, payload.companyName);
  } catch (error) {
    const uncertain = Boolean(commandExecutionContext.getStore()?.writeOutcomeUnknown);
    return {success:false, error: uncertain
      ? `Tally did not confirm the posting request. Check reference ${reference} in Tally before retrying.`
      : String(error.message || error),
      result:{proposalId:payload.proposalId, reconciliationRequired:uncertain, referenceNumber:reference, detail:String(error.message || error)}};
  }
  const {outcome} = posted;
  const result = {...outcome.result, proposalId:payload.proposalId, referenceNumber:reference, requestXml:previewXml(posted.xml)};
  if (!outcome.success) return {...outcome, error:outcome.error || "Tally rejected the Debit Note import.", result};
  try {
    const voucher = await lookup(tallyUrl, {...payload, tallyVoucherId:result.lastVchId}, payload.companyName);
    return {...outcome, result:{...result, voucherId:voucher.masterId, voucherGuid:voucher.guid || null,
      voucherNumber:voucher.voucherNumber, openReferenceName:voucher.reference || null, voucherReference:voucher.reference || null,
      voucherAlterId:voucher.alterId || null, voucherType:voucher.voucherType, partyLedgerName:voucher.partyLedgerName || null,
      voucherDate:normalizeDateForCompare(voucher.effectiveDate || voucher.date)}};
  } catch (error) {
    return {success:false, error:`Tally accepted the Debit Note import, but the connector could not verify the voucher. Check reference ${reference} in Tally before retrying.`,
      result:{...result, reconciliationRequired:true, verificationError:String(error.message || error)}};
  }
}

function debitNoteVoucherAmount(voucher) {
  return voucher.ledgerEntries.reduce((largest, entry) => Math.max(largest, Math.abs(Number(entry.amount) || 0)), 0);
}

function debitNotePartyName(voucher, requestedParty) {
  return voucher.partyLedgerName || voucher.ledgerNames.find((ledgerName) => isSameTallyText(ledgerName, requestedParty)) || null;
}

function escapeHtml(value) {
  return escapeXml(value ?? "");
}

function formatDebitNoteDate(value) {
  const raw = String(value ?? "").trim();
  const compactDate = /^\d{8}$/.test(raw)
    ? raw
    : /^\d{4}-\d{2}-\d{2}$/.test(raw)
      ? raw.replaceAll("-", "")
      : "";
  if (compactDate) {
    const [, year, month, day] = compactDate.match(/^(\d{4})(\d{2})(\d{2})$/) || [];
    const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (!Number.isNaN(date.valueOf())) {
      return new Intl.DateTimeFormat("en-GB", {
        day: "2-digit",
        month: "short",
        year: "2-digit",
        timeZone: "UTC",
      }).format(date).replace(/ /g, "-");
    }
  }
  return raw || "—";
}

function formatIndianAmount(value) {
  const amount = Math.abs(Number(value) || 0);
  return new Intl.NumberFormat("en-IN", {
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

function amountInIndianWords(value) {
  const number = Math.round(Math.abs(Number(value) || 0) * 100);
  const rupees = Math.floor(number / 100);
  const paise = number % 100;
  const small = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
  const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
  const underThousand = (input) => {
    const valueToRead = Math.trunc(input);
    const parts = [];
    if (valueToRead >= 100) parts.push(`${small[Math.floor(valueToRead / 100)]} Hundred`);
    const remainder = valueToRead % 100;
    if (remainder >= 20) parts.push(`${tens[Math.floor(remainder / 10)]}${remainder % 10 ? ` ${small[remainder % 10]}` : ""}`);
    else if (remainder > 0) parts.push(small[remainder]);
    return parts.join(" ");
  };
  const whole = (input) => {
    if (input === 0) return "Zero";
    const parts = [];
    const crore = Math.floor(input / 10000000);
    const lakh = Math.floor((input % 10000000) / 100000);
    const thousand = Math.floor((input % 100000) / 1000);
    const rest = input % 1000;
    if (crore) parts.push(`${crore >= 1000 ? whole(crore) : underThousand(crore)} Crore`);
    if (lakh) parts.push(`${underThousand(lakh)} Lakh`);
    if (thousand) parts.push(`${underThousand(thousand)} Thousand`);
    if (rest) parts.push(underThousand(rest));
    return parts.join(" ");
  };
  return `INR ${whole(rupees)}${paise ? ` and ${whole(paise)} Paise` : ""} Only`;
}

function buildVerifiedDebitNoteHtml({ companyName, voucher, requestedParty }) {
  const partyName = debitNotePartyName(voucher, requestedParty);
  const amount = debitNoteVoucherAmount(voucher);
  const reference = voucher.reference || voucher.voucherNumber || "—";
  const particulars = voucher.narration || `Debit note against reference ${reference}.`;
  const visibleAmount = formatIndianAmount(amount);

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <style>
      @page { size: A4; margin: 15mm 17mm; }
      * { box-sizing: border-box; }
      body { margin: 0; color: #111; font: 12px Arial, sans-serif; }
      .document { min-height: 255mm; display: flex; flex-direction: column; }
      .company { font-size: 16px; font-weight: 700; text-align: center; margin: 2px 0 16px; }
      .title { font-size: 18px; font-weight: 700; text-align: center; margin: 0 0 18px; }
      .details { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 30px; margin-bottom: 18px; }
      .label { color: #333; display: inline-block; min-width: 68px; margin-right: 8px; }
      .party { margin: 0 0 18px; font-size: 13px; }
      .party strong { font-size: 14px; }
      table { border-collapse: collapse; width: 100%; }
      th { border-top: 1px solid #111; border-bottom: 1px solid #111; padding: 7px 6px; text-align: left; font-weight: 700; }
      th:last-child, td:last-child { width: 155px; text-align: right; border-left: 1px solid #111; }
      td { vertical-align: top; padding: 18px 7px 122px; line-height: 1.45; }
      .words { width: 72%; padding-top: 0; font-weight: 700; }
      .total-row td { border-top: 1px solid #111; padding: 8px 7px; font-weight: 700; }
      .narration { border-top: 1px solid #111; margin-top: 18px; padding: 8px 0; }
      .footer { margin-top: auto; padding-top: 32px; text-align: right; font-weight: 700; }
      .signatory { margin-top: 70px; text-align: right; }
    </style>
  </head>
  <body>
    <main class="document" data-gajkesari-voucher-id="${escapeHtml(voucher.masterId)}">
      <div class="company">${escapeHtml(companyName)}</div>
      <div class="title">Debit Note</div>
      <section class="details">
        <div><span class="label">No.</span><strong>${escapeHtml(voucher.voucherNumber)}</strong></div>
        <div><span class="label">Dated</span><strong>${escapeHtml(formatDebitNoteDate(voucher.date || voucher.effectiveDate))}</strong></div>
        <div><span class="label">Ref.</span><strong>${escapeHtml(reference)}</strong></div>
      </section>
      <p class="party"><span class="label">Party's Name</span><strong>${escapeHtml(partyName)}</strong></p>
      <table>
        <thead><tr><th>Particulars</th><th>Amount</th></tr></thead>
        <tbody>
          <tr><td>${escapeHtml(particulars)}</td><td><strong>₹ ${escapeHtml(visibleAmount)}</strong></td></tr>
          <tr><td class="words">Amount (in words):<br>${escapeHtml(amountInIndianWords(amount))}</td><td></td></tr>
          <tr class="total-row"><td>Total</td><td>₹ ${escapeHtml(visibleAmount)}</td></tr>
        </tbody>
      </table>
      <div class="narration"><strong>Narration:</strong><br>${escapeHtml(voucher.narration || particulars)}</div>
      <div class="footer">for ${escapeHtml(companyName)}</div>
      <div class="signatory">Authorised Signatory</div>
    </main>
  </body>
</html>`;
}

function assertVerifiedDebitNoteHtml(html, voucher, requestedParty) {
  const visibleText = decodeXmlEntities(String(html ?? "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const partyName = debitNotePartyName(voucher, requestedParty);
  const amount = formatIndianAmount(debitNoteVoucherAmount(voucher));
  const expected = ["debit note", voucher.voucherNumber, partyName, amount];
  const missing = expected.filter((value) => {
    const normalized = String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
    return normalized && !visibleText.includes(normalized);
  });
  if (missing.length > 0) {
    throw new Error("Tally Debit Note PDF verification failed: voucher number, customer, or amount is missing from the document.");
  }
}

function voucherFromConfirmedDebitNotePayload(payload) {
  const masterId = String(payload?.tallyVoucherId ?? payload?.voucherId ?? "").trim();
  const voucherNumber = String(payload?.tallyVoucherNumber ?? payload?.voucherNumber ?? "").trim();
  const partyLedgerName = String(payload?.partyLedgerName ?? "").trim();
  const reference = String(payload?.referenceNumber ?? payload?.expectedReference ?? "").trim();
  const amount = Math.abs(Number(payload?.amount ?? 0));
  if (!masterId || !voucherNumber || !partyLedgerName || !reference || !(amount > 0)) {
    throw new Error("The confirmed Tally Debit Note details are incomplete; PDF export was stopped.");
  }

  const linkedInvoiceNumber = String(payload?.linkedInvoiceNumber ?? "").trim();
  const narration = String(payload?.narration ?? "").trim() ||
    `Cash discount recovery against invoice ${linkedInvoiceNumber || reference}.`;
  return {
    date: String(payload?.voucherDate ?? "").trim(),
    effectiveDate: String(payload?.voucherDate ?? "").trim(),
    voucherType: "Debit Note",
    voucherNumber,
    reference,
    narration,
    partyLedgerName,
    ledgerNames: [partyLedgerName],
    ledgerEntries: [{ ledgerName: partyLedgerName, amount, isDebit: true }],
    masterId,
    alterId: null,
    guid: null,
    isCancelled: "No",
  };
}

async function exportNativeDebitNotePdf(companyName, voucher, requestedParty, renderTallyPrintToPdf) {
  if (typeof renderTallyPrintToPdf !== "function") {
    throw new Error("The desktop Gajkesari connector must be running to prepare the official Tally PDF.");
  }
  // Tally's VCH Print HTTP report returns an unbound, blank voucher shell
  // even when the requested MasterID is supplied. It cannot be used as a
  // customer document. The payload here was saved only after the Debit Note
  // creation command was confirmed by Tally; render those confirmed fields
  // and reject any document that omits its identity.
  const tallyHtml = buildVerifiedDebitNoteHtml({
    companyName,
    voucher,
    requestedParty,
  });
  assertVerifiedDebitNoteHtml(tallyHtml, voucher, requestedParty);
  const safeVoucherSegment = safeDocumentPathSegment(voucher.voucherNumber || voucher.masterId, "voucher");
  const safeFileName = `Tally-Debit-Note-${safeVoucherSegment}.pdf`;
  const pdf = await renderTallyPrintToPdf({
    html: tallyHtml,
    fileName: safeFileName,
  });
  if (!Buffer.isBuffer(pdf) || !pdf.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    throw new Error("The desktop connector could not render the verified Tally Debit Note into a PDF.");
  }
  if (pdf.length > MAX_NATIVE_DEBIT_NOTE_PDF_BYTES) {
    throw new Error("The verified Tally Debit Note PDF exceeds the 5 MB document limit.");
  }
  return {
    nativePdfBase64: pdf.toString("base64"),
    nativePdfSha256: createHash("sha256").update(pdf).digest("hex"),
    nativePdfByteSize: pdf.length,
    nativePdfFileName: safeFileName,
  };
}

function normalizeDateForCompare(value) {
  const raw = String(value ?? "").trim();
  if (/^\d{8}$/.test(raw)) return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  return parseTallyDate(raw);
}

function amountMatches(left, right) {
  return Math.abs(Math.abs(Number(left ?? 0)) - Math.abs(Number(right ?? 0))) < 0.01;
}

function voucherHasLedger(voucher, ledgerName) {
  const key = normalizeLooseName(ledgerName);
  if (!key) return false;
  return [
    voucher.partyLedgerName,
    ...voucher.ledgerNames,
  ].some((name) => normalizeLooseName(name) === key);
}

function voucherHasLedgerAmount(voucher, ledgerName, amount) {
  const key = normalizeLooseName(ledgerName);
  if (!key) return false;
  return voucher.ledgerEntries.some(
    (entry) => normalizeLooseName(entry.ledgerName) === key && amountMatches(entry.amount, amount)
  );
}

function voucherHasAnyAmount(voucher, amount) {
  return voucher.ledgerEntries.some((entry) => amountMatches(entry.amount, amount));
}

function normalizedNeedle(value) {
  return normalizeLooseName(value);
}

function voucherSearchText(voucher) {
  return [
    voucher.voucherNumber,
    voucher.reference,
    voucher.narration,
    voucher.partyLedgerName,
    ...(voucher.bankReferences || []),
    ...voucher.ledgerNames,
    voucher.rawPreview,
  ]
    .filter(Boolean)
    .join(" ");
}

function normalizeExactReference(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function voucherHasExactReference(voucher, referenceNumber) {
  const expected = normalizeExactReference(referenceNumber);
  if (!isStrongBankReference(expected)) return false;
  if ([voucher.reference, ...(voucher.bankReferences || [])]
    .some((value) => normalizeExactReference(value) === expected)) return true;
  // Match a complete token, including references split by PDF-style spacing.
  // A substring of another UTR must never identify a transaction.
  const token = expected.split("").join("[\\s./:_-]*");
  return new RegExp(`(?<![a-z0-9])${token}(?![a-z0-9])`, "i")
    .test(String(voucher.narration || ""));
}

function isGeneratedBankReference(value) {
  return /^(?:CHG|INT|UPI|RTGS|NEFT|IMPS|RCT|PMT|BNK)-[A-Z0-9]{1,6}-[A-F0-9]{20}$/i
    .test(String(value || "").trim());
}

function bankTransactionReferences(transaction) {
  const reference = String(transaction.referenceNumber || "").trim();
  const generated = transaction.referenceSource === "generated" || isGeneratedBankReference(reference);
  const bankReference = Object.hasOwn(transaction, "bankReferenceNumber")
    ? String(transaction.bankReferenceNumber || "").trim()
    : generated ? "" : reference;
  return { bankReference, trackingReference: generated ? reference : "" };
}

function looksLikeBankReference(value) {
  const normalized = normalizeExactReference(value);
  return /^(?:\d{8,}|[a-z]{4}[nr]?\d{8,}|[a-z]{2}\d{8,}|utr[a-z0-9]{5,})$/i.test(normalized);
}

function voucherHasConflictingBankReference(voucher, bankReference) {
  if (!isStrongBankReference(bankReference)) return false;
  const labeledNarrationReferences = Array.from(String(voucher.narration || "").matchAll(
    /\b(?:utr|reference|ref|instrument|cheque)\s*(?:no\.?|number)?\s*[:=#-]?\s*([a-z0-9]+(?:[./_-][a-z0-9]+)*)/gi
  ), (match) => match[1]);
  const inlineNarrationReferences = String(voucher.narration || "").match(
    /\b(?:[a-z]{4}[nr]?\d{8,}|[a-z]{2}\d{8,}|utr[a-z0-9]{5,})\b/gi
  ) || [];
  return [voucher.reference, ...(voucher.bankReferences || []), ...labeledNarrationReferences, ...inlineNarrationReferences]
    .some((value) => isStrongBankReference(value) && !isGeneratedBankReference(value) &&
      looksLikeBankReference(value) &&
      normalizeExactReference(value) !== normalizeExactReference(bankReference));
}

function voucherHasUnclassifiedReference(voucher, bankReference) {
  if (!isStrongBankReference(bankReference)) return false;
  // A manually entered invoice/reference is not necessarily a bank UTR.
  // Unrecognized reference formats need review rather than a new posting.
  return [voucher.reference, ...(voucher.bankReferences || [])].some((value) =>
    isStrongBankReference(value) && !isGeneratedBankReference(value) &&
    !looksLikeBankReference(value) &&
    normalizeExactReference(value) !== normalizeExactReference(bankReference));
}

function getBankLedgerEntry(voucher, bankLedgerName, amount, expectedDirection) {
  const bankKey = normalizeLooseName(bankLedgerName);
  const incoming = String(expectedDirection || "").toLowerCase() === "incoming";
  const outgoing = String(expectedDirection || "").toLowerCase() === "outgoing";
  return voucher.ledgerEntries.find((entry) => {
    if (normalizeLooseName(entry.ledgerName) !== bankKey || !amountMatches(entry.amount, amount)) {
      return false;
    }
    if (incoming) return entry.isDebit === true;
    if (outgoing) return entry.isDebit === false;
    return false;
  }) || null;
}

function validateStatementBalanceSequence(transactions) {
  const rows = transactions.map((transaction) => ({
    debit: Number(transaction.debitAmount || 0),
    credit: Number(transaction.creditAmount || 0),
    balance:
      transaction.balanceAmount === null ||
      transaction.balanceAmount === undefined ||
      transaction.balanceAmount === ""
        ? null
        : Number(transaction.balanceAmount),
  }));
  if (rows.length === 0 || rows.some((row) => row.balance === null || !Number.isFinite(row.balance))) {
    return { available: false, valid: false, reason: "Statement running balances were unavailable." };
  }

  const test = (orderedRows) => {
    for (let index = 1; index < orderedRows.length; index += 1) {
      const previous = orderedRows[index - 1];
      const current = orderedRows[index];
      const expected = previous.balance + current.credit - current.debit;
      if (Math.abs(expected - current.balance) >= 0.01) return null;
    }
    const first = orderedRows[0];
    return {
      openingBalance: first.balance - first.credit + first.debit,
      closingBalance: orderedRows.at(-1).balance,
      movement: orderedRows.reduce((sum, row) => sum + row.credit - row.debit, 0),
    };
  };

  const forward = test(rows);
  const reversed = forward ? null : test([...rows].reverse());
  const result = forward || reversed;
  return result
    ? { available: true, valid: true, order: forward ? "statement" : "reversed", ...result }
    : { available: true, valid: false, reason: "Statement running balances do not follow the debit/credit sequence." };
}

async function fetchLedgerClosingBalance(tallyUrl, options) {
  const xml = await exportTallyXml(
    tallyUrl,
    buildLedgerBalanceExportXml(options),
    "Bank ledger closing balance"
  );
  return parseTallyAmount(getTagText(xml, "CLOSINGBALANCE"));
}

function indexBankVouchersByDate(vouchers) {
  const byDate = new Map();
  vouchers.forEach((voucher, index) => {
    const date = normalizeDateForCompare(voucher.effectiveDate || voucher.date);
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push({ voucher, index });
  });
  return byDate;
}

function financialYearBounds(value) {
  const normalized = normalizeDateForCompare(value);
  if (!normalized) return null;
  const [year, month] = normalized.split("-").map(Number);
  const startYear = month >= 4 ? year : year - 1;
  return { dateFrom: `${startYear}-04-01`, dateTo: `${startYear + 1}-03-31` };
}

function isStrongBankReference(value) {
  const normalized = normalizeExactReference(value);
  // Short words such as PAYMENT, CASH or CHARGES recur and are not transaction
  // identities. Require a reasonably long alphanumeric bank/generated token.
  return normalized.length >= 8 && /\d/.test(normalized) &&
    (/[a-z]/.test(normalized) || (/^\d{8,}$/.test(normalized) && !/^0+$/.test(normalized)));
}

function baseBankTransactionCandidates(vouchers, transaction, bankLedgerName, reservedVoucherIndexes = new Set(), byDate = null) {
  const voucherDate = normalizeDateForCompare(transaction.voucherDate);
  const amount = Number(transaction.amount || 0);
  const entries = byDate ? byDate.get(voucherDate) || [] : vouchers.map((voucher, index) => ({ voucher, index }));
  return entries.flatMap(({ voucher, index }) => {
    if (reservedVoucherIndexes.has(index)) return [];
    const date = normalizeDateForCompare(voucher.effectiveDate || voucher.date);
    if (!voucherDate || date !== voucherDate) return [];
    const bankEntry = getBankLedgerEntry(
      voucher,
      bankLedgerName,
      amount,
      transaction.expectedDirection
    );
    if (!voucherDate || date !== voucherDate || !bankEntry) return [];
    return [{ voucher, index, bankEntry }];
  });
}

function strictBankTransactionCandidates(vouchers, transaction, bankLedgerName, reservedVoucherIndexes, byDate = null) {
  const { bankReference, trackingReference } = bankTransactionReferences(transaction);
  const counterpartyLedgerName = String(transaction.counterpartyLedgerName || "").trim();
  let baseCandidates = baseBankTransactionCandidates(
    vouchers,
    transaction,
    bankLedgerName,
    new Set(),
    byDate
  );

  const references = [bankReference, trackingReference].filter(isStrongBankReference);
  const hasUsableReference = references.length > 0;
  const counterpartyKey = normalizeLooseName(counterpartyLedgerName);
  const hasUsableCounterparty = Boolean(counterpartyKey && !counterpartyKey.includes("suspense"));
  let identityInsufficient = false;
  let matchBasis = "reference";
  let candidates = vouchers.flatMap((voucher, index) => {
      // An exact reference is transaction identity, including repeated PDF rows;
      // reserving it must not turn a second check into permission to post again.
      const matchedReference = references.find((reference) => voucherHasExactReference(voucher, reference) &&
        ((!/^\d+$/.test(normalizeExactReference(reference)) && reference !== trackingReference) ||
          normalizeDateForCompare(voucher.effectiveDate || voucher.date) === normalizeDateForCompare(transaction.voucherDate)));
      if (!matchedReference) return [];
      // A reliable reference identifies a possible existing transaction even
      // when its amount, party or payment/receipt direction was edited in Tally.
      // Keep that evidence for review instead of treating it as permission to post.
      const bankEntries = voucher.ledgerEntries.filter(entry =>
        normalizeLooseName(entry.ledgerName) === normalizeLooseName(bankLedgerName));
      const bankEntry = getBankLedgerEntry(voucher, bankLedgerName,
        Number(transaction.amount || 0), transaction.expectedDirection) || bankEntries[0];
      if (!bankEntry) return [];
      const referenceConflicts = [];
      if (!amountMatches(bankEntry.amount, Number(transaction.amount || 0))) referenceConflicts.push("amount");
      if (bankEntry.isDebit !== (transaction.expectedDirection === "incoming")) referenceConflicts.push("direction");
      if (hasUsableCounterparty && !voucherHasLedger(voucher, counterpartyLedgerName)) referenceConflicts.push("party");
      return [{ voucher, index, bankEntry, referenceConflicts }];
    });
  let decisionStale = false;
  const ownTrackingVoucher = trackingReference && candidates.some(candidate =>
    String(candidate.voucher.masterId) !== String(transaction.duplicateResolution?.candidates?.[0]?.masterId) &&
    voucherHasExactReference(candidate.voucher, trackingReference));
  if (transaction.duplicateResolution?.action === "separate" && !ownTrackingVoucher) {
    const possible = [...new Map([...baseCandidates, ...candidates].map(candidate => [candidate.index, candidate])).values()];
    const review = applySeparatePaymentDecision(transaction.duplicateResolution, transaction,
      possible.map(serializeStrictVoucherMatch), bankLedgerName, counterpartyLedgerName);
    decisionStale = review.stale;
    if (!decisionStale) {
      const allowed = new Set(review.candidates.map(candidate => String(candidate.masterId)));
      baseCandidates = baseCandidates.filter(candidate => allowed.has(String(candidate.voucher.masterId)));
      candidates = candidates.filter(candidate => allowed.has(String(candidate.voucher.masterId)));
    }
  }
  const referenceConflicts = [...new Set(candidates.flatMap(candidate => candidate.referenceConflicts || []))];
  identityInsufficient = referenceConflicts.length > 0;
  if (candidates.length === 0) {
    // A manual voucher can have no UTR or only an unrelated app tracking ID.
    // A different genuine reference, however, identifies a separate transaction.
    const compatible = baseCandidates.filter(({ voucher }) => {
      if (voucherHasConflictingBankReference(voucher, bankReference)) return false;
      // Equal bank/date/amount alone is not a duplicate when both entries use
      // clearly different party ledgers. Exact references were checked above.
      if (hasUsableCounterparty && !voucherHasLedger(voucher, counterpartyLedgerName)) {
        const partyKey = normalizeLooseName(voucher.partyLedgerName);
        const bankKey = normalizeLooseName(bankLedgerName);
        const otherLedgerKeys = [...new Set((voucher.ledgerNames || []).map(normalizeLooseName))]
          .filter(key => key && key !== bankKey);
        const knownPartyKey = partyKey && partyKey !== bankKey ? partyKey
          : otherLedgerKeys.length === 1 ? otherLedgerKeys[0] : "";
        if (knownPartyKey && !knownPartyKey.includes("suspense")) return false;
      }
      return true;
    });
    const partyMatches = hasUsableCounterparty
      ? compatible.filter(({ voucher, index }) => !reservedVoucherIndexes.has(index) &&
          voucherHasLedger(voucher, counterpartyLedgerName))
      : [];
    if (partyMatches.length > 0) {
      candidates = partyMatches;
      matchBasis = "date_bank_amount_direction_party";
      identityInsufficient = candidates.some(({ voucher }) =>
        voucherHasUnclassifiedReference(voucher, bankReference));
    } else {
      candidates = compatible;
      identityInsufficient = compatible.length > 0;
      matchBasis = compatible.length > 0 ? "possible_manual_entry" : null;
    }
  }

  return {
    candidates,
    baseCandidateCount: baseCandidates.length,
    hasUsableReference,
    hasUsableCounterparty,
    identityInsufficient,
    matchBasis,
    referenceConflicts,
    decisionStale,
  };
}

function bankVerificationReason(transaction, match, status) {
  if (match.decisionStale) return "The voucher reviewed for this separate payment changed or is unavailable. Recheck Tally and review your choice again. Nothing was posted.";
  if (status === "found") return "Already entered in Tally.";
  if (status !== "ambiguous") return "No matching entry found in Tally.";
  if (match.referenceConflicts.length) {
    let details = match.referenceConflicts.includes("amount") && match.candidates.length === 1
      ? ` Statement: Rs. ${Number(transaction.amount).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}; Tally: Rs. ${Math.abs(Number(match.candidates[0].bankEntry.amount)).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.`
      : "";
    if (match.referenceConflicts.includes("party") && match.candidates.length === 1) {
      const voucher = match.candidates[0].voucher;
      const bankKey = normalizeLooseName(transaction.bankLedgerName || match.candidates[0].bankEntry.ledgerName);
      const tallyParty = voucher.partyLedgerName || voucher.ledgerNames
        .filter(name => normalizeLooseName(name) !== bankKey).join(", ") || "not recorded";
      details += ` Statement party: ${transaction.counterpartyLedgerName}; Tally party: ${tallyParty}.`;
    }
    const differences = [];
    if (match.referenceConflicts.includes("amount")) differences.push("a different amount");
    if (match.referenceConflicts.includes("direction")) differences.push("a different payment or receipt direction");
    if (match.referenceConflicts.includes("party")) differences.push("a different party ledger");
    const difference = differences.length > 1
      ? `${differences.slice(0, -1).join(", ")} and ${differences.at(-1)}` : differences[0];
    return `A Tally voucher has the same reference but ${difference}.${details} Review the voucher in Tally before posting.`;
  }
  return "Possible existing entry — please review.";
}

function bankCandidateVerificationStatus(match) {
  if (match.decisionStale) return "ambiguous";
  if (match.candidates.length === 0) return "missing";
  if (match.identityInsufficient || match.candidates.length > 1) return "ambiguous";
  return "found";
}

function serializeStrictVoucherMatch(candidate) {
  const voucher = candidate.voucher;
  return {
    date: normalizeDateForCompare(voucher.effectiveDate || voucher.date),
    voucherType: voucher.voucherType,
    voucherNumber: voucher.voucherNumber,
    reference: voucher.reference,
    bankReferences: voucher.bankReferences || [],
    amount: candidate.bankEntry ? Math.abs(Number(candidate.bankEntry.amount)) : null,
    bankLedgerName: candidate.bankEntry?.ledgerName || null,
    direction: candidate.bankEntry ? (candidate.bankEntry.isDebit ? "incoming" : "outgoing") : null,
    partyLedgerName: voucher.partyLedgerName,
    ledgerNames: voucher.ledgerNames,
    masterId: voucher.masterId,
  };
}

async function reconcileBankTransactionsInTally(config, commandPayload = {}, dependencies = {}) {
  const transactions = Array.isArray(commandPayload.transactions) ? commandPayload.transactions : [];
  const companyName = commandPayload.companyName || null;
  const tallyUrl = normalizeTallyUrl(commandPayload.tallyUrl || config.tallyUrl);
  const bankLedgerName = String(commandPayload.bankLedgerName || "").trim();
  if (!bankLedgerName) throw new Error("Bank transaction verification requires the bank ledger name.");
  if (transactions.length === 0) throw new Error("Bank transaction verification requires at least one row.");

  const normalizedTransactions = transactions.map((transaction, index) => {
    const voucherDate = normalizeDateForCompare(transaction.voucherDate);
    const amount = Number(transaction.amount || 0);
    const expectedDirection = String(transaction.expectedDirection || "").toLowerCase();
    if (!voucherDate) throw new Error(`Bank statement row ${index + 1} requires a valid date.`);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error(`Bank statement row ${index + 1} requires a positive amount.`);
    }
    if (!['incoming', 'outgoing'].includes(expectedDirection)) {
      throw new Error(`Bank statement row ${index + 1} requires a debit/credit direction.`);
    }
    return { ...transaction, voucherDate, amount, expectedDirection };
  });
  const dates = normalizedTransactions.map((transaction) => transaction.voucherDate).sort();
  const dateFrom = dates[0];
  const dateTo = dates.at(-1);
  const voucherRequest = { companyName, dateFrom, dateTo, bankLedgerName, transactions: normalizedTransactions };
  const { vouchers, diagnostics: queryDiagnostics } = dependencies.voucherProvider
    ? await dependencies.voucherProvider(tallyUrl, voucherRequest, dependencies)
    : await fetchBankReconciliationVouchers(tallyUrl, voucherRequest, dependencies);
  const reservedVoucherIndexes = new Set();
  const vouchersByDate = indexBankVouchersByDate(vouchers);
  const results = normalizedTransactions.map((transaction) => {
    const strictResult = strictBankTransactionCandidates(
      vouchers, transaction, bankLedgerName, reservedVoucherIndexes, vouchersByDate
    );
    const {
      candidates,
      baseCandidateCount,
      matchBasis,
    } = strictResult;
    const duplicateInTally = matchBasis === "reference" && candidates.length > 1;
    const verificationStatus = bankCandidateVerificationStatus(strictResult);
    if (verificationStatus === "found") {
      const indexesToReserve = duplicateInTally ? candidates.map((candidate) => candidate.index) : [candidates[0].index];
      indexesToReserve.forEach((index) => reservedVoucherIndexes.add(index));
    }
    const selectedCandidate = verificationStatus === "found" ? candidates[0] : null;
    return {
      transactionId: transaction.transactionId || null,
      verificationStatus,
      matchCount: candidates.length,
      duplicateInTally,
      duplicateVoucherCount: duplicateInTally ? candidates.length : 0,
      baseCandidateCount,
      matchBasis,
      referenceConflicts: strictResult.referenceConflicts,
      scannedCount: vouchers.length,
      voucherId: selectedCandidate ? selectedCandidate.voucher.masterId || selectedCandidate.voucher.voucherNumber : null,
      voucherNumber: selectedCandidate ? selectedCandidate.voucher.voucherNumber : null,
      voucherDate: selectedCandidate
        ? normalizeDateForCompare(selectedCandidate.voucher.effectiveDate || selectedCandidate.voucher.date)
        : null,
      reason: bankVerificationReason(transaction, strictResult, verificationStatus),
      matches: candidates.slice(0, 5).map(serializeStrictVoucherMatch),
    };
  });

  const statementBalance = validateStatementBalanceSequence(normalizedTransactions);
  const periodBankEntries = vouchers.filter((voucher) => {
    const date = normalizeDateForCompare(voucher.effectiveDate || voucher.date);
    return date >= dateFrom && date <= dateTo;
  }).flatMap((voucher) => voucher.ledgerEntries.filter(
    (entry) => normalizeLooseName(entry.ledgerName) === normalizeLooseName(bankLedgerName)
  ));
  const tallyMovement = periodBankEntries.reduce((sum, entry) => sum - Number(entry.amount || 0), 0);
  const includeBalanceProof = commandPayload.includeBalanceProof !== false;
  let tallyClosingBalance = null;
  let balanceError = includeBalanceProof ? null : "Balance proof skipped for posting duplicate preflight.";
  if (includeBalanceProof) {
    try {
      const rawTallyClosingBalance = await fetchLedgerClosingBalance(tallyUrl, {
        companyName,
        ledgerName: bankLedgerName,
        dateFrom,
        dateTo,
      });
      // Tally's internal amount sign is opposite to the bank statement view for
      // asset bank ledgers: debit balances are negative internally.
      tallyClosingBalance = Number.isFinite(rawTallyClosingBalance)
        ? -Number(rawTallyClosingBalance)
        : null;
    } catch (error) {
      balanceError = error instanceof Error ? error.message : String(error);
    }
  }
  const derivedTallyOpeningBalance = Number.isFinite(tallyClosingBalance)
    ? Number(tallyClosingBalance) - tallyMovement
    : null;
  const balancesMatch = statementBalance.valid && Number.isFinite(tallyClosingBalance)
    ? Math.abs(statementBalance.openingBalance - derivedTallyOpeningBalance) < 0.01 &&
      Math.abs(statementBalance.closingBalance - Number(tallyClosingBalance)) < 0.01
    : null;

  return {
    success: true,
    result: {
      mode: "bank_statement_batch",
      duplicateResolutionVersion: 1,
      dateFrom,
      dateTo,
      bankLedgerName,
      scannedCount: vouchers.length,
      queryDiagnostics,
      transactions: results,
      balanceProof: {
        available: statementBalance.available && Number.isFinite(tallyClosingBalance),
        statementSequenceValid: statementBalance.valid,
        statementOpeningBalance: statementBalance.valid ? statementBalance.openingBalance : null,
        statementClosingBalance: statementBalance.valid ? statementBalance.closingBalance : null,
        statementMovement: statementBalance.valid ? statementBalance.movement : null,
        tallyOpeningBalance: derivedTallyOpeningBalance,
        tallyClosingBalance,
        tallyMovement,
        balancesMatch,
        warning: balanceError || (!statementBalance.valid ? statementBalance.reason : null),
      },
    },
  };
}

function scoreBankTransactionVoucher(voucher, payload) {
  const voucherDate = normalizeDateForCompare(voucher.effectiveDate || voucher.date);
  const expectedDate = normalizeDateForCompare(payload.voucherDate);
  const amount = Number(payload.amount ?? 0);
  const bankLedgerName = String(payload.bankLedgerName || "").trim();
  const counterpartyLedgerName = String(payload.counterpartyLedgerName || "").trim();
  const referenceNumber = String(payload.referenceNumber || "").trim();
  const text = voucherSearchText(voucher);
  const normalizedText = normalizedNeedle(text);
  const referenceHit =
    referenceNumber &&
    normalizedNeedle(referenceNumber).length >= 5 &&
    normalizedText.includes(normalizedNeedle(referenceNumber));
  const bankLedgerHit = voucherHasLedger(voucher, bankLedgerName);
  const bankAmountHit = voucherHasLedgerAmount(voucher, bankLedgerName, amount);
  const anyAmountHit = voucherHasAnyAmount(voucher, amount);
  const partyHit = counterpartyLedgerName
    ? voucherHasLedger(voucher, counterpartyLedgerName) ||
      normalizedText.includes(normalizedNeedle(counterpartyLedgerName))
    : false;
  const dateHit = Boolean(expectedDate && voucherDate === expectedDate);
  const expectedDirection = String(payload.expectedDirection || "").toLowerCase();
  const likelyPaymentType =
    expectedDirection === "incoming"
      ? /receipt|journal|contra/i.test(String(voucher.voucherType || ""))
      : /payment|journal|contra/i.test(String(voucher.voucherType || ""));

  let score = 0;
  if (dateHit) score += 45;
  if (bankAmountHit) score += 35;
  else if (bankLedgerHit && anyAmountHit) score += 25;
  else if (anyAmountHit) score += 15;
  if (referenceHit) score += 30;
  if (partyHit) score += 20;
  if (likelyPaymentType) score += 5;

  const reasons = [];
  if (dateHit) reasons.push("same date");
  if (bankAmountHit) reasons.push("same bank ledger and amount");
  else if (bankLedgerHit) reasons.push("same bank ledger");
  else if (anyAmountHit) reasons.push("same amount");
  if (referenceHit) reasons.push("same UTR/reference");
  if (partyHit) reasons.push("same party ledger");

  return {
    score,
    reasons,
    dateHit,
    bankAmountHit,
    anyAmountHit,
    referenceHit,
    partyHit,
  };
}

async function verifyBankTransactionInTally(config, commandPayload = {}, dependencies = {}) {
  if (Array.isArray(commandPayload.transactions)) {
    return reconcileBankTransactionsInTally(config, commandPayload, dependencies);
  }
  const companyName = commandPayload.companyName || null;
  const tallyUrl = normalizeTallyUrl(commandPayload.tallyUrl || config.tallyUrl);
  const amount = Number(commandPayload.amount ?? 0);
  const voucherDate = normalizeDateForCompare(commandPayload.voucherDate);
  const bankLedgerName = String(commandPayload.bankLedgerName || "").trim();

  if (!voucherDate) {
    throw new Error("Bank transaction verification requires a valid date.");
  }
  if (!bankLedgerName) {
    throw new Error("Bank transaction verification requires the bank ledger name.");
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Bank transaction verification requires a positive amount.");
  }

  const normalizedTransaction = { ...commandPayload, voucherDate, amount };
  const { vouchers, diagnostics: queryDiagnostics } = await fetchBankReconciliationVouchers(
    tallyUrl,
    {
      companyName,
      dateFrom: voucherDate,
      dateTo: voucherDate,
      bankLedgerName,
      transactions: [normalizedTransaction],
    },
    dependencies
  );
  const strictResult = strictBankTransactionCandidates(
    vouchers,
    normalizedTransaction,
    bankLedgerName,
    new Set()
  );
  const strictMatches = strictResult.candidates;
  const duplicateInTally = strictResult.matchBasis === "reference" && strictMatches.length > 1;
  const verificationStatus = bankCandidateVerificationStatus(strictResult);
  const selectedVoucher = verificationStatus === "found" ? strictMatches[0].voucher : null;

  return {
    success: true,
    result: {
      verificationStatus,
      scannedCount: vouchers.length,
      queryDiagnostics,
      matchCount: strictMatches.length,
      matchBasis: strictResult.matchBasis,
      referenceConflicts: strictResult.referenceConflicts,
      duplicateInTally,
      duplicateVoucherCount: duplicateInTally ? strictMatches.length : 0,
      voucherId: selectedVoucher?.masterId || selectedVoucher?.voucherNumber || null,
      voucherNumber: selectedVoucher?.voucherNumber || null,
      voucherType: selectedVoucher?.voucherType || null,
      voucherDate: selectedVoucher
        ? normalizeDateForCompare(selectedVoucher.effectiveDate || selectedVoucher.date)
        : null,
      reason: bankVerificationReason(normalizedTransaction, strictResult, verificationStatus),
      matches: strictMatches.slice(0, 5).map(serializeStrictVoucherMatch),
    },
  };
}

function parseTallyAmount(value) {
  const cleaned = String(value ?? "")
    .replace(/,/g, "")
    .replace(/\s*(Dr|Cr)$/i, "")
    .trim();
  if (!cleaned) return null;
  const negative = cleaned.startsWith("-") || /^\(.*\)$/.test(cleaned);
  const normalized = cleaned.replace(/[()]/g, "").replace(/^-/, "");
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return null;
  return negative ? -parsed : parsed;
}

function parseTallyDate(value) {
  const raw = String(value ?? "").trim();
  if (/^\d{8}$/.test(raw)) return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  return raw || null;
}

function billReferenceType(block) {
  return (
    getTagText(block, "BILLTYPE") ||
    getTagText(block, "TYPEOFREF") ||
    getTagText(block, "REFERENCE_TYPE") ||
    ""
  ).trim();
}

function billLedgerName(block) {
  return (
    getTagText(block, "LEDGERNAME") ||
    getTagText(block, "PARTYLEDGERNAME") ||
    getTagText(block, "PARENT") ||
    getTagText(block, "LEDGER") ||
    ""
  ).trim();
}

function normalizeLooseName(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function uniquePayloadLedgerNames(commandPayload = {}) {
  const values = [
    ...(Array.isArray(commandPayload.ledgerNames) ? commandPayload.ledgerNames : []),
    commandPayload.ledgerName,
  ];
  const seen = new Set();
  const ledgerNames = [];

  for (const value of values) {
    const ledgerName = String(value || "").trim();
    const key = normalizeLooseName(ledgerName);
    if (!ledgerName || !key || seen.has(key)) continue;
    seen.add(key);
    ledgerNames.push(ledgerName);
  }

  return ledgerNames;
}

function emptyOpenBillBucket(ledgerName) {
  return {
    ledgerName,
    openBills: [],
    existingAdvances: [],
    rawCount: 0,
  };
}

function classifyOpenBillReferenceKind({
  billType,
  sourceVoucherType,
  referenceName,
  knownInvoice = false,
  knownAdvance = false,
} = {}) {
  const type = String(billType || "").toLowerCase();
  if (type.includes("advance")) return "advance";
  if (knownInvoice) return "bill";
  if (knownAdvance) return "advance";

  // Some Tally Bill collection exports omit BillType for receipt advances.
  // ADV-prefixed references are a controlled fallback only when no Sales
  // invoice with that reference was found.
  const looksLikeAdvanceReference = /^(?:adv|advance)(?:[-/\s]|\d)/i.test(String(referenceName || "").trim());
  if (looksLikeAdvanceReference && (/receipt/i.test(String(sourceVoucherType || "")) || !sourceVoucherType)) {
    return "advance";
  }
  return "bill";
}

export function parseLedgerClosingBalance(value) {
  const raw = String(value ?? "").trim();
  const parsed = parseTallyAmount(raw);
  if (parsed === null) return { amount: null, type: null, raw: null };
  const explicitType = raw.match(/\b(Dr|Cr)\s*$/i)?.[1];
  const type = explicitType
    ? explicitType.toLowerCase() === "dr" ? "Dr" : "Cr"
    : parsed < 0 ? "Dr" : parsed > 0 ? "Cr" : null;
  return {
    amount: Math.abs(parsed),
    type,
    raw,
  };
}

function toOpenBill(block, ledgerName, evidence = {}) {
  const referenceName = getAttribute(block, "NAME") || getTagText(block, "NAME") || getTagText(block, "BILLREF");
  if (!referenceName) return null;
  const rowLedgerName = billLedgerName(block);
  if (rowLedgerName && normalizeLooseName(rowLedgerName) !== normalizeLooseName(ledgerName)) return null;

  const closing =
    parseTallyAmount(getTagText(block, "CLOSINGBALANCE")) ??
    parseTallyAmount(getTagText(block, "BALANCE")) ??
    parseTallyAmount(getTagText(block, "PENDINGAMOUNT")) ??
    parseTallyAmount(getTagText(block, "AMOUNT"));
  const pendingAmount = Math.abs(closing ?? 0);
  if (pendingAmount <= 0) return null;

  const sourceVoucherType = getTagText(block, "VOUCHERTYPENAME") || getTagText(block, "VOUCHERTYPE") || null;
  const nativeAdvance = String(getTagText(block, "ISADVANCE") || "").trim().toLowerCase();
  const kind = nativeAdvance === "yes" ? "advance" : nativeAdvance === "no" ? "bill" : classifyOpenBillReferenceKind({
    billType: billReferenceType(block),
    sourceVoucherType,
    referenceName,
    knownInvoice: evidence.knownInvoice === true,
    knownAdvance: evidence.knownAdvance === true,
  });
  const common = {
    referenceName,
    voucherNumber: getTagText(block, "VOUCHERNUMBER") || referenceName,
    invoiceDate: parseTallyDate(getTagText(block, "DATE") || getTagText(block, "BILLDATE")),
    dueDate: parseTallyDate(getTagText(block, "DUEDATE")),
    originalAmount: Math.abs(parseTallyAmount(getTagText(block, "OPENINGBALANCE")) ?? pendingAmount),
    settledAmount: null,
    pendingAmount,
    sourceVoucherType,
    status: "open",
  };

  if (kind === "advance") {
    return {
      kind: "advance",
      referenceName,
      receiptDate: common.invoiceDate,
      pendingAdvanceAmount: pendingAmount,
      status: "unadjusted",
    };
  }

  return { kind: "bill", ...common };
}

function openBillNarrationKey(ledgerName, referenceName) {
  return `${normalizeLooseName(ledgerName)}|${normalizeLooseName(referenceName)}`;
}

function isPartyInvoiceVoucher(block) {
  const voucherType = (getTagText(block, "VOUCHERTYPENAME") || getAttribute(block, "VCHTYPE") || "").toLowerCase();
  return /sales|purchase|invoice/.test(voucherType) && !/debit|credit|receipt|payment/.test(voucherType);
}

function isPartySettlementVoucher(block) {
  const voucherType = (getTagText(block, "VOUCHERTYPENAME") || getAttribute(block, "VCHTYPE") || "").toLowerCase();
  return /receipt|payment/.test(voucherType);
}

function voucherBillAllocations(entryBlock) {
  return extractBlocks(entryBlock, "BILLALLOCATIONS.LIST")
    .map((allocation) => {
      const referenceName = getTagText(allocation, "NAME");
      const amount = Math.abs(parseTallyAmount(getTagText(allocation, "AMOUNT")) ?? 0);
      return {
        referenceName,
        billType: getTagText(allocation, "BILLTYPE") || getTagText(allocation, "TYPEOFREF") || null,
        amount,
      };
    })
    .filter((allocation) => allocation.referenceName && allocation.amount > 0);
}

function voucherLedgerEntries(block) {
  return extractBlocks(block, "ALLLEDGERENTRIES.LIST")
    .map((entry) => {
      const rawAmount = parseTallyAmount(getTagText(entry, "AMOUNT")) ?? 0;
      const isDeemedPositive = /^yes$/i.test(getTagText(entry, "ISDEEMEDPOSITIVE"));
      return {
        ledgerName: getTagText(entry, "LEDGERNAME"),
        amount: Math.abs(rawAmount),
        // Tally marks debit entries as deemed-positive. The amount sign is a
        // useful fallback for companies whose export omits that flag.
        isDebit: isDeemedPositive || rawAmount < 0,
        billAllocations: voucherBillAllocations(entry),
      };
    })
    .filter((entry) => entry.ledgerName && entry.amount > 0);
}

function isLikelyTaxLedgerName(ledgerName) {
  return /(?:^|[\s\-_@(/])(?:gst|cgst|sgst|igst|utgst|cess|tax|tds|tcs|round(?:ing)?\s*off)(?:$|[\s\-_@)%/0-9])/i.test(
    String(ledgerName || "")
  );
}

function salesLedgerFromInvoiceVoucher(voucher, partyLedgerName) {
  const partyKey = normalizeLooseName(partyLedgerName);
  const nonPartyCredits = voucherLedgerEntries(voucher).filter(
    (entry) => !entry.isDebit && normalizeLooseName(entry.ledgerName) !== partyKey && !isLikelyTaxLedgerName(entry.ledgerName)
  );
  if (!nonPartyCredits.length) return null;
  // Sort largest credit first so ancillary lines like "Sales Freight" never shadow the primary Sales ledger.
  nonPartyCredits.sort((a, b) => b.amount - a.amount);
  const namedSales = nonPartyCredits.find(
    (entry) => /\bsales?\b/i.test(entry.ledgerName) && !/\b(?:freight|packing|forwarding|discount|transport|loading|unloading|handling|courier)\b/i.test(entry.ledgerName)
  );
  if (namedSales) return namedSales.ledgerName;
  return nonPartyCredits[0]?.ledgerName || null;
}

function indexInvoiceNarrations(xml, requestedLedgerByKey) {
  const narrationByBill = new Map();
  const invoiceReferencesByLedger = new Map();
  const invoiceReferenceKeys = new Set();
  const advanceReferenceKeys = new Set();
  const salesLedgerByBill = new Map();

  for (const voucher of extractBlocks(xml, "VOUCHER")) {
    if (!isPartyInvoiceVoucher(voucher)) continue;
    const narration = getTagText(voucher, "NARRATION");

    const ledgerNames = [
      getTagText(voucher, "PARTYLEDGERNAME"),
      ...extractBlocks(voucher, "ALLLEDGERENTRIES.LIST").map((entry) => getTagText(entry, "LEDGERNAME")),
    ].filter(Boolean);
    const billReferences = [
      getTagText(voucher, "VOUCHERNUMBER"),
      getTagText(voucher, "REFERENCE"),
      ...extractBlocks(voucher, "BILLALLOCATIONS.LIST").map((allocation) => getTagText(allocation, "NAME")),
    ].filter(Boolean);

    for (const ledgerName of ledgerNames) {
      const requestedLedgerName = requestedLedgerByKey.get(normalizeLooseName(ledgerName));
      if (!requestedLedgerName) continue;
      const salesLedgerName = salesLedgerFromInvoiceVoucher(voucher, requestedLedgerName);
      for (const billReference of billReferences) {
        const key = openBillNarrationKey(requestedLedgerName, billReference);
        invoiceReferenceKeys.add(key);
        if (narration) narrationByBill.set(key, narration);
        if (salesLedgerName) salesLedgerByBill.set(key, salesLedgerName);
        const references = invoiceReferencesByLedger.get(requestedLedgerName) || new Set();
        references.add(billReference);
        invoiceReferencesByLedger.set(requestedLedgerName, references);
      }
    }
  }

  // A receipt's bill allocation is the strongest evidence that a payment was
  // applied to a particular invoice. Prefer it over narration/reference text,
  // which may be absent or may mention several invoices.
  const receiptEvidenceByBill = new Map();
  for (const voucher of extractBlocks(xml, "VOUCHER")) {
    if (!isPartySettlementVoucher(voucher)) continue;
    const receiptDate = parseTallyDate(getTagText(voucher, "EFFECTIVEDATE") || getTagText(voucher, "DATE"));
    if (!receiptDate) continue;
    const voucherText = [
      getTagText(voucher, "VOUCHERNUMBER"),
      getTagText(voucher, "REFERENCE"),
      getTagText(voucher, "NARRATION"),
    ].join(" ");
    const normalizedVoucherText = normalizeLooseName(voucherText);

    for (const entry of voucherLedgerEntries(voucher)) {
      const requestedLedgerName = requestedLedgerByKey.get(normalizeLooseName(entry.ledgerName));
      if (!requestedLedgerName) continue;
      const references = invoiceReferencesByLedger.get(requestedLedgerName) || new Set();
      const referenceByKey = new Map(
        [...references].map((reference) => [normalizeLooseName(reference), reference])
      );
      let matchedAllocation = false;

      for (const allocation of entry.billAllocations) {
        const allocationKey = openBillNarrationKey(requestedLedgerName, allocation.referenceName);
        const allocationLooksLikeAdvance =
          /advance/i.test(String(allocation.billType || "")) ||
          (/^(?:adv|advance)(?:[-/\s]|\d)/i.test(allocation.referenceName) &&
            !invoiceReferenceKeys.has(allocationKey));
        if (allocationLooksLikeAdvance) advanceReferenceKeys.add(allocationKey);
        const invoiceReference = referenceByKey.get(normalizeLooseName(allocation.referenceName));
        if (!invoiceReference) continue;
        const key = openBillNarrationKey(requestedLedgerName, invoiceReference);
        const existing = receiptEvidenceByBill.get(key);
        receiptEvidenceByBill.set(key, {
          lastReceiptDate: !existing || receiptDate > existing.lastReceiptDate ? receiptDate : existing.lastReceiptDate,
          matchedReceiptAmount: (existing?.matchedReceiptAmount || 0) + allocation.amount,
        });
        matchedAllocation = true;
      }

      // Older Tally versions can omit allocation blocks from a collection
      // export. Preserve the explicit narration/reference fallback for that
      // case only; never add the full receipt to multiple invoice balances.
      if (matchedAllocation) continue;
      for (const invoiceReference of references) {
        const normalizedReference = normalizeLooseName(invoiceReference);
        if (normalizedReference.length < 8 || !normalizedVoucherText.includes(normalizedReference)) continue;
        const key = openBillNarrationKey(requestedLedgerName, invoiceReference);
        const existing = receiptEvidenceByBill.get(key);
        receiptEvidenceByBill.set(key, {
          lastReceiptDate: !existing || receiptDate > existing.lastReceiptDate ? receiptDate : existing.lastReceiptDate,
          matchedReceiptAmount: (existing?.matchedReceiptAmount || 0) + entry.amount,
        });
      }
    }
  }

  return {
    narrationByBill,
    receiptEvidenceByBill,
    salesLedgerByBill,
    invoiceReferenceKeys,
    advanceReferenceKeys,
  };
}

function chunkValues(values, size) {
  const chunks = [];
  for (let index = 0; index < values.length; index += size) chunks.push(values.slice(index, index + size));
  return chunks;
}

function openBillBlockRequiresVoucherFallback(block) {
  const referenceName = getAttribute(block, "NAME") || getTagText(block, "NAME") || getTagText(block, "BILLREF");
  if (!referenceName) return false;
  const hasReferenceType = Boolean(billReferenceType(block));
  const hasReliablePendingAmount = ["CLOSINGBALANCE", "BALANCE", "PENDINGAMOUNT"].some((tagName) => Boolean(getTagText(block, tagName)));
  return !hasReferenceType || !hasReliablePendingAmount;
}

function earliestBillDate(blocks) {
  const dates = blocks.map((block) => parseTallyDate(getTagText(block, "DATE") || getTagText(block, "BILLDATE"))).filter(Boolean).sort();
  return dates[0] || null;
}

async function exportTargetedOpenBillXml(
  tallyUrl,
  { companyName, ledgerNames, asOfDate, forceTargeted = false, forceFull = false },
  exportCollection = exportTallyCollection
) {
  if (forceFull || (!forceTargeted && ledgerNames.length > OPEN_BILL_LEDGER_BATCH_SIZE)) {
    const xml = await exportCollection(tallyUrl, {
      collectionName: "Gajkesari Customer Open Bills", tallyType: "Bill",
      fetchFields: "Name,Parent,LedgerName,PartyLedgerName,BillType,TypeOfRef,Date,BillDate,DueDate,VoucherNumber,VoucherTypeName,OpeningBalance,ClosingBalance,Balance,PendingAmount,Amount",
      companyName, dateTo: asOfDate,
    });
    return { xml, batchCount: 1, queryMode: "full" };
  }
  const batches = chunkValues(ledgerNames, OPEN_BILL_LEDGER_BATCH_SIZE);
  const responses = [];
  for (const [index, batch] of batches.entries()) {
    const ledgerFilterName = "GajkesariRequestedBillLedger";
    responses.push(await exportCollection(tallyUrl, {
      collectionName: `Gajkesari Customer Open Bills ${index + 1}`, tallyType: "Bill",
      fetchFields: "Name,Parent,LedgerName,PartyLedgerName,BillType,TypeOfRef,Date,BillDate,DueDate,VoucherNumber,VoucherTypeName,OpeningBalance,ClosingBalance,Balance,PendingAmount,Amount",
      companyName, dateTo: asOfDate,
      formulae: [{ name: ledgerFilterName, formula: buildRequestedLedgerFormula(batch, ["$LedgerName", "$PartyLedgerName", "$Parent"]) }],
      filterNames: [ledgerFilterName],
    }));
  }
  return { xml: responses.join("\n"), batchCount: batches.length, queryMode: "targeted" };
}

async function exportTargetedBillEvidenceXml(tallyUrl, { companyName, ledgerNames, dateFrom, dateTo }, exportCollection = exportTallyCollection) {
  const batches = chunkValues(ledgerNames, OPEN_BILL_LEDGER_BATCH_SIZE);
  const responses = [];
  for (const [index, batch] of batches.entries()) {
    const ledgerEntryFilterName = "GajkesariRequestedPartyEntry";
    const ledgerVoucherFilterName = "GajkesariRequestedPartyVoucher";
    responses.push(await exportCollection(tallyUrl, {
      collectionName: `Gajkesari Customer Bill Evidence ${index + 1}`, tallyType: "Voucher",
      fetchFields: "Date,EffectiveDate,VoucherTypeName,VoucherNumber,Reference,Narration,PartyLedgerName,AllLedgerEntries.LedgerName,AllLedgerEntries.Amount,AllLedgerEntries.IsDeemedPositive,AllLedgerEntries.BillAllocations.Name,AllLedgerEntries.BillAllocations.BillType,AllLedgerEntries.BillAllocations.Amount",
      companyName, dateFrom, dateTo,
      formulae: [
        { name: ledgerEntryFilterName, formula: buildRequestedLedgerFormula(batch, ["$LedgerName"]) },
        { name: ledgerVoucherFilterName, formula: `$$FilterCount:AllLedgerEntries:${ledgerEntryFilterName} > 0` },
      ],
      filterNames: [ledgerVoucherFilterName],
    }));
  }
  return { xml: responses.join("\n"), batchCount: batches.length };
}

async function fetchLedgerScopedBankBills(config, commandPayload, dependencies) {
  // ChildOf gathers only this ledger. A Filter on Type: Bill first gathers all
  // company bills; a voucher-history fallback can freeze Tally on a 4 GB PC.
  const ledgerNames = [...new Set([
    ...(Array.isArray(commandPayload.ledgerNames) ? commandPayload.ledgerNames : []),
    commandPayload.ledgerName,
  ].map((name) => String(name || "").trim()).filter(Boolean))];
  if (!ledgerNames.length) throw new Error("Party open bill fetch requires ledgerName.");
  const tallyUrl = normalizeTallyUrl(commandPayload.tallyUrl || config.tallyUrl);
  const exportCollection = dependencies.exportCollection || exportTallyCollection;
  const asOfDate = normalizeDateForCompare(commandPayload.asOfDate || commandPayload.dateTo) || null;
  const startedAt = Date.now();
  const byLedger = Object.fromEntries(ledgerNames.map((name) => [name, {
    ...emptyOpenBillBucket(name), complete: false, error: "Bill read was not completed.",
  }]));
  let billBatchCount = 0;
  let billResultBytes = 0;
  let stopReason = null;
  for (const [index, ledgerName] of ledgerNames.entries()) {
    dependencies.signal?.throwIfAborted();
    liveReadContext.getStore()?.signal?.throwIfAborted();
    if (Date.now() - startedAt >= BANK_MATCH_BILL_BUDGET_MS) {
      stopReason ||= "The bill-read time budget was reached. Unchecked ledgers need review; no automatic retry was made.";
    }
    if (stopReason) {
      byLedger[ledgerName].error = stopReason;
      continue;
    }
    dependencies.onProgress?.(`Reading open bills ${index + 1}/${ledgerNames.length}: ${ledgerName}`);
    let xml;
    try {
      billBatchCount += 1;
      xml = await exportCollection(tallyUrl, {
        collectionName: `Gajkesari Ledger Open Bills ${index + 1}`,
        tallyType: "Bills", childOf: tallyFormulaString(ledgerName),
        fetchFields: "Name,Parent,LedgerName,BillDate,DueDate,OpeningBalance,ClosingBalance,IsAdvance,BillType",
        companyName: commandPayload.companyName || null, dateTo: asOfDate,
        timeoutMs: Math.min(BANK_MATCH_READ_TIMEOUT_MS, BANK_MATCH_BILL_BUDGET_MS - (Date.now() - startedAt)),
        maxResponseBytes: BANK_MATCH_MAX_XML_BYTES,
      });
    } catch (error) {
      dependencies.signal?.throwIfAborted();
      liveReadContext.getStore()?.signal?.throwIfAborted();
      // Aborting HTTP does not stop Tally's internal report calculation. Do not
      // queue more reads or retry against an unresponsive Tally in this run.
      stopReason = `Bill reading stopped: ${error?.message || "Tally did not respond"}`;
      byLedger[ledgerName].error = stopReason;
      continue;
    }
    const bucket = emptyOpenBillBucket(ledgerName);
    try {
      if (!/<COLLECTION(?:\s|\/?>)/i.test(xml) || !/<\/ENVELOPE\s*>/i.test(xml) || /<LINEERROR[\s>]/i.test(xml)) {
        throw new Error("Tally did not return a complete bill collection.");
      }
      for (const block of extractBlocks(xml, "BILL")) {
        const parent = billLedgerName(block);
        // Do not combine punctuation-distinct ledger identities or trust an
        // unexpectedly unscoped result, even if Tally reports HTTP success.
        if (parent && parent.trim().toLowerCase() !== ledgerName.toLowerCase()) {
          throw new Error("Tally returned bills for another ledger.");
        }
        const closing = parseTallyAmount(getTagText(block, "CLOSINGBALANCE"));
        if (closing === null) throw new Error("Tally omitted the pending bill balance.");
        if (closing === 0) continue;
        const nativeAdvance = String(getTagText(block, "ISADVANCE") || "").trim();
        if (!/^(yes|no)$/i.test(nativeAdvance) && !/^(advance|new ref|agst ref)$/i.test(billReferenceType(block))) {
          throw new Error("Tally omitted the bill/advance type. Review this ledger separately.");
        }
        const entry = toOpenBill(block, ledgerName);
        if (!entry) throw new Error("Tally returned an incomplete bill reference.");
        const { kind, ...value } = entry;
        bucket[kind === "advance" ? "existingAdvances" : "openBills"].push(value);
        bucket.rawCount += 1;
      }
      const bucketBytes = Buffer.byteLength(JSON.stringify(bucket), "utf8");
      if (billResultBytes + bucketBytes > BANK_MATCH_MAX_BILL_RESULT_BYTES) {
        stopReason = "The safe bill-result size was reached. Review the remaining ledgers separately.";
        throw new Error(stopReason);
      }
      billResultBytes += bucketBytes;
      byLedger[ledgerName] = { ...bucket, complete: true, error: null };
    } catch (error) {
      // Discard partial allocations for this ledger; other complete ledgers
      // retain their results and can still be posted independently.
      byLedger[ledgerName].error = error.message;
    }
  }
  const first = byLedger[ledgerNames[0]];
  return { success: true, result: {
    ledgerName: ledgerNames[0], ledgerNames, byLedger,
    complete: Object.values(byLedger).every((bucket) => bucket.complete),
    ...(first.complete ? { openBills: first.openBills, existingAdvances: first.existingAdvances } : {}),
    queryDiagnostics: {
      requestedLedgerCount: ledgerNames.length, billBatchCount, billQueryMode: "ledger_child_of",
      incompleteLedgerCount: Object.values(byLedger).filter((bucket) => !bucket.complete).length,
      billObjectCount: Object.values(byLedger).reduce((total, bucket) => total + bucket.rawCount, 0),
      voucherFallbackUsed: false, voucherBatchCount: 0, billResultBytes,
      balanceBasis: "current_outstanding", totalMs: Date.now() - startedAt, asOfDate,
    },
  } };
}

async function fetchCustomerOpenBillsFromTally(config, commandPayload = {}, dependencies = {}) {
  if (commandPayload.queryPurpose === "bank_statement_match") {
    return fetchLedgerScopedBankBills(config, commandPayload, dependencies);
  }
  const ledgerNames = uniquePayloadLedgerNames(commandPayload);
  if (ledgerNames.length === 0) {
    throw new Error("Party open bill fetch requires ledgerName.");
  }
  const requestedLedgerByKey = new Map(ledgerNames.map((ledgerName) => [normalizeLooseName(ledgerName), ledgerName]));

  const companyName = commandPayload.companyName || null;
  const tallyUrl = normalizeTallyUrl(commandPayload.tallyUrl || config.tallyUrl);
  const asOfDate = normalizeDateForCompare(commandPayload.asOfDate || commandPayload.dateTo) || null;
  const requestedDateFrom = normalizeDateForCompare(commandPayload.dateFrom) || null;
  // Legacy non-bank consumers may explicitly request a snapshot. Bank matching
  // always takes the ChildOf path above, even if full_snapshot was requested.
  const forceFull = commandPayload.queryStrategy === "full_snapshot";
  const forceTargeted = !forceFull && ledgerNames.length <= OPEN_BILL_LEDGER_BATCH_SIZE;
  const exportCollection = dependencies.exportCollection || exportTallyCollection;
  // Tally's local HTTP listener processes reports serially. Concurrent large
  // collection exports can leave one request waiting indefinitely, which
  // previously locked the whole connector cycle and surfaced as a dashboard
  // refresh timeout.
  const billExportStartedAt = Date.now();
  const billExport = dependencies.billExport || await exportTargetedOpenBillXml(
    tallyUrl,
    { companyName, ledgerNames, dateFrom: requestedDateFrom, asOfDate, forceTargeted, forceFull },
    exportCollection
  );
  const billExportCompletedAt = Date.now();
  const billBlocks = extractBlocks(billExport.xml, "BILL").filter((block) =>
    requestedLedgerByKey.has(normalizeLooseName(billLedgerName(block)))
  );
  const billFilterCompletedAt = Date.now();
  const fallbackBlocks = billBlocks.filter(openBillBlockRequiresVoucherFallback);
  const fallbackLedgerNames = Array.from(new Set(fallbackBlocks.flatMap((block) => {
    const requestedLedgerName = requestedLedgerByKey.get(normalizeLooseName(billLedgerName(block)));
    return requestedLedgerName ? [requestedLedgerName] : [];
  })));
  // Cash Discount calculation always needs invoice narration and receipt
  // allocation evidence. For other consumers, retain the narrower structural
  // fallback behaviour.
  const evidenceLedgerNames = dependencies.forceVoucherEvidence && billBlocks.length > 0
    ? ledgerNames
    : fallbackLedgerNames;
  const evidenceDateFrom =
    requestedDateFrom ||
    earliestBillDate(dependencies.forceVoucherEvidence ? billBlocks : fallbackBlocks);
  const voucherExport = dependencies.voucherExport || (evidenceLedgerNames.length > 0
    ? await exportTargetedBillEvidenceXml(
        tallyUrl,
        {
          companyName,
          ledgerNames: evidenceLedgerNames,
          dateFrom: evidenceDateFrom,
          dateTo: asOfDate,
        },
        exportCollection
      )
    : { xml: "", batchCount: 0 });
  const {
    narrationByBill,
    receiptEvidenceByBill,
    salesLedgerByBill,
    invoiceReferenceKeys,
    advanceReferenceKeys,
  } = indexInvoiceNarrations(voucherExport.xml, requestedLedgerByKey);
  const byLedger = Object.fromEntries(ledgerNames.map((ledgerName) => [ledgerName, emptyOpenBillBucket(ledgerName)]));

  for (const block of billBlocks) {
    const rowLedgerName = billLedgerName(block);
    const requestedLedgerName = requestedLedgerByKey.get(normalizeLooseName(rowLedgerName));
    if (!requestedLedgerName) continue;

    const referenceName = getAttribute(block, "NAME") || getTagText(block, "NAME") || getTagText(block, "BILLREF");
    const referenceKey = openBillNarrationKey(requestedLedgerName, referenceName);
    const entry = toOpenBill(block, requestedLedgerName, {
      knownInvoice: invoiceReferenceKeys.has(referenceKey),
      knownAdvance: advanceReferenceKeys.has(referenceKey),
    });
    if (!entry) continue;

    if (entry.kind === "bill") {
      entry.narration =
        narrationByBill.get(openBillNarrationKey(requestedLedgerName, entry.referenceName)) ||
        narrationByBill.get(openBillNarrationKey(requestedLedgerName, entry.voucherNumber)) ||
        null;
      entry.sourceSalesLedgerName =
        salesLedgerByBill.get(openBillNarrationKey(requestedLedgerName, entry.referenceName)) ||
        salesLedgerByBill.get(openBillNarrationKey(requestedLedgerName, entry.voucherNumber)) ||
        null;
      const receiptEvidence =
        receiptEvidenceByBill.get(openBillNarrationKey(requestedLedgerName, entry.referenceName)) ||
        receiptEvidenceByBill.get(openBillNarrationKey(requestedLedgerName, entry.voucherNumber)) ||
        null;
      entry.receiptDate = receiptEvidence?.lastReceiptDate || null;
      entry.matchedReceiptAmount = receiptEvidence?.matchedReceiptAmount || null;
      if (receiptEvidence && entry.originalAmount > 0) {
        const settledAmount = Math.min(entry.originalAmount, Math.max(0, receiptEvidence.matchedReceiptAmount));
        entry.settledAmount = settledAmount;
        // Some Tally releases expose a Bill collection's original balance even
        // after a receipt has been allocated. The allocation in the Receipt
        // voucher is definitive, so derive the remaining balance from it.
        entry.pendingAmount = Math.max(0, Number((entry.originalAmount - settledAmount).toFixed(2)));
      }
    }

    if (entry.kind === "bill" && entry.pendingAmount <= 0.01) continue;

    const { kind, ...openBillEntry } = entry;
    const bucket = byLedger[requestedLedgerName] || emptyOpenBillBucket(requestedLedgerName);
    bucket.rawCount += 1;
    if (kind === "advance") {
      bucket.existingAdvances.push(openBillEntry);
    } else {
      bucket.openBills.push(openBillEntry);
    }
    byLedger[requestedLedgerName] = bucket;
  }

  const firstLedgerName = ledgerNames[0];
  const firstLedgerBucket = byLedger[firstLedgerName] || emptyOpenBillBucket(firstLedgerName);

  return {
    success: true,
    result: {
      ledgerName: firstLedgerName,
      ledgerNames,
      byLedger,
      openBills: firstLedgerBucket.openBills,
      existingAdvances: firstLedgerBucket.existingAdvances,
      rawCount: Object.values(byLedger).reduce((total, bucket) => total + bucket.rawCount, 0),
      queryDiagnostics: {
        requestedLedgerCount: ledgerNames.length,
        billBatchCount: billExport.batchCount,
        billQueryMode: billExport.queryMode,
        billObjectCount: billBlocks.length,
        voucherFallbackUsed: evidenceLedgerNames.length > 0,
        voucherFallbackLedgerCount: evidenceLedgerNames.length,
        voucherEvidenceMode: dependencies.forceVoucherEvidence ? "required" : "fallback",
        voucherBatchCount: voucherExport.batchCount,
        voucherQueryMode: voucherExport.queryMode || "targeted_chunks",
        voucherDateChunkCount: voucherExport.dateChunkCount ?? 0,
        voucherRetrySplitCount: voucherExport.retrySplitCount ?? 0,
        billExportMs: billExportCompletedAt - billExportStartedAt,
        billFilterMs: billFilterCompletedAt - billExportCompletedAt,
        totalMs: Date.now() - billExportStartedAt,
        asOfDate,
      },
    },
  };
}

function signedPaise(raw) {
  const { amount, type } = parseLedgerClosingBalance(raw);
  return amount === null ? null : Math.round(amount * 100) * (type === "Cr" ? -1 : 1);
}

// The JD attribute is the base date. P holds any credit period added to it.
function followupDueDate(block) {
  const direct = getTagText(block, "DUEDATE") || getTagText(block, "BILLDUEDATE");
  if (/^\d{4}-?\d{2}-?\d{2}$/.test(direct || "")) return parseTallyDate(direct);
  const tag = block.match(/<BILLDUEDATE\b[^>]*>/i)?.[0];
  if (!tag) return null;
  const jd = Number(getAttribute(tag, "JD"));
  const period = (getAttribute(tag, "P") || direct || "").trim();
  const days = period.match(/^(\d+)\s*days?$/i);
  if (!Number.isInteger(jd) || jd < 1 || jd > 200000 || (period && !days)) return null;
  return new Date(Date.UTC(1899, 11, 31 + jd + Number(days?.[1] || 0))).toISOString().slice(0, 10);
}

// Only attribute a whole sales line to one bill if its allocations explain it.
// Monetary values stay in paise until the final result.
function invoiceDifferencePaise(customer, reference, source, pending) {
  if (!source || source.value <= 0) return 0;
  const refKey = normalizeBillRefKey(reference);
  let explained = source.value;
  for (const applied of customer.applied.get(refKey) || []) {
    explained += applied.value;
  }
  return pending - explained;
}

function invoiceHistory(customer, reference, source, pending) {
  if (!source || source.value <= 0) return null;
  const refKey = normalizeBillRefKey(reference);
  const events = [];
  const add = (kind, voucher, value, ref, extra = {}) => events.push({
    kind, number: voucher.number, date: voucher.date, type: voucher.type,
    amount: value / 100, reference: ref, ...extra,
  });
  const offsets = source.line.allocations.filter(a => /^agst ref$/i.test(a.kind));
  const single = source.line.allocations.length === offsets.length + 1 &&
    !source.line.remainder && offsets.every(a => a.value > 0);
  const original = single ? source.line.amount : source.value;
  add(single ? "Sale" : "Bill opened", source, original, reference);
  for (const offset of single ? offsets : []) {
    if (offset.unresolved || !offset.funding?.length) {
      customer.review = "Review the advance reference in Tally.";
      add("Other adjustment", source, offset.value, offset.ref);
      continue;
    }
    for (const { source: credit, used } of offset.funding) {
      const note = /credit\s*note/i.test(credit.type);
      add(credit.opening ? "Opening credit" : note ? "Credit note issued" : "Advance received", credit, used, offset.ref);
      add(note ? "Credit note applied" : "Advance applied", source, used, offset.ref);
    }
  }
  let explained = source.value;
  for (const applied of customer.applied.get(refKey) || []) {
    const { type, line, value } = applied;
    explained += value;
    const kind = value >= 0 ? "Debit adjustment" :
      /credit\s*note/i.test(type) ? "Credit note applied" : /receipt/i.test(type) ? "Payment applied" : "Other adjustment";
    add(kind, applied, Math.abs(value), reference, {
      ...(line.remainder < 0 ? { onAccount: -line.remainder / 100 } : {}),
      ...(line.amount < value ? { voucherTotal: -line.amount / 100 } : {}),
    });
  }
  events.sort((a,b) => (a.date || "").localeCompare(b.date || ""));
  return { original: original / 100, single, events, difference: (pending - explained) / 100 };
}

const FOLLOWUP_RAW_SNAPSHOT_CACHE = new Map();
const FOLLOWUP_RECONCILED_CACHE = new Map();
const FOLLOWUP_AUTO_WARM_COMPANIES = new Set();
const MAX_FOLLOWUP_CACHE_ENTRIES = 4;
const MAX_FOLLOWUP_RAW_CACHE_ENTRIES = 2;

function setBoundedCache(map, key, value, max = MAX_FOLLOWUP_CACHE_ENTRIES) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function evictStaleCompanyCacheEntries(map, prefix, keepKey) {
  for (const existingKey of [...map.keys()]) {
    if (existingKey.startsWith(prefix) && existingKey !== keepKey) {
      map.delete(existingKey);
    }
  }
}

function normalizeFollowupLookupKey(value) {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function extractInvoiceSerial(reference) {
  // Strip trailing FY suffix like "/25-26", "-2025-26", "/26-27" before reading the invoice serial.
  const cleaned = String(reference || "").trim().replace(/(?:[/-])\d{2,4}[-/]\d{2,4}$/, "");
  const match = cleaned.match(/(?:^|[/-])(\d+)$/);
  return match ? Number(match[1]) : NaN;
}

const VOUCHER_SKIP_REGEX = /<(?:ISCANCELLED|ISOPTIONAL|ISDELETED)(?:\s[^>]*)?>\s*yes\s*<\//i;
const BILL_ALLOC_STRIP_RE = /<BILLALLOCATIONS\.LIST(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/BILLALLOCATIONS\.LIST>/gi;
const EMPTY_BILL_ALLOC_RE = /^<BILLALLOCATIONS\.LIST\b[^>]*>\s*<\/BILLALLOCATIONS\.LIST>$/i;
const SALES_TYPE_RE = /sales|invoice/i;
const NON_SALES_TYPE_RE = /return|credit|purchase/i;
const SALES_NAME_RE = /\bsales?\b/i;
const ANCILLARY_SALES_NAME_RE = /\b(?:freight|packing|forwarding|discount|transport|loading|unloading|handling|courier)\b/i;

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

// Pre-parses a Tally <VOUCHER> XML block into a compact structured object
// (~9-10x smaller than raw XML) so SQLite storage, RAM, and reconciliation
// require zero regexes on warm and incremental delta scans.
export function parseFollowupEvidenceVoucher(block) {
  if (typeof block === "object" && block !== null) return block;
  if (typeof block !== "string" || !block) return { s: 1 };
  if (block.charCodeAt(0) === 123 /* '{' */) {
    try { return JSON.parse(block); } catch { /* fall through */ }
  }
  if (VOUCHER_SKIP_REGEX.test(block)) return { s: 1 };
  const type = getTagText(block, "VOUCHERTYPENAME") || "";
  const number = getTagText(block, "VOUCHERNUMBER") || null;
  const date = parseTallyDate(getTagText(block, "DATE"));
  const order = Number(getTagText(block, "MASTERID")) || 0;
  const narration = getTagText(block, "NARRATION") || null;
  const isSalesType = SALES_TYPE_RE.test(type) && !NON_SALES_TYPE_RE.test(type);
  const ledgerLines = extractBlocks(block, "ALLLEDGERENTRIES.LIST");
  const lines = [];
  for (const line of ledgerLines) {
    const hasBillAllocs = line.includes("BILLALLOCATIONS.LIST");
    const lineHeader = hasBillAllocs ? line.replace(BILL_ALLOC_STRIP_RE, "") : line;
    const rawLedgerName = getTagText(lineHeader, "LEDGERNAME");
    const ledgerKey = normalizeFollowupLookupKey(rawLedgerName);
    if (!ledgerKey) continue;
    const rawAmountText = getTagText(lineHeader, "AMOUNT");
    const amount = signedPaise(rawAmountText);
    const rawAmount = parseTallyAmount(rawAmountText) ?? 0;
    const isDebit = (/^yes$/i.test(getTagText(lineHeader, "ISDEEMEDPOSITIVE") || "") || rawAmount < 0) ? 1 : 0;
    const salesCandidate = (isSalesType && !isDebit && rawLedgerName && !isLikelyTaxLedgerName(rawLedgerName))
      ? rawLedgerName
      : null;
    let allocs = null;
    if (hasBillAllocs) {
      allocs = [];
      for (const allocation of extractBlocks(line, "BILLALLOCATIONS.LIST")) {
        const kind = getTagText(allocation, "BILLTYPE") || "";
        if (/on\s*account/i.test(kind)) continue;
        const value = signedPaise(getTagText(allocation, "AMOUNT"));
        const ref = getTagText(allocation, "NAME") || "";
        allocs.push([kind, ref, value]);
      }
      if (!allocs.length) allocs = null;
    }
    if (allocs) lines.push([ledgerKey, amount, isDebit, salesCandidate, allocs]);
    else if (salesCandidate) lines.push([ledgerKey, amount, isDebit, salesCandidate]);
    else lines.push([ledgerKey, amount, isDebit]);
  }
  return narration
    ? { t: type, n: number, d: date, o: order, r: narration, l: lines }
    : { t: type, n: number, d: date, o: order, l: lines };
}

function salesLedgerFromParsedLines(lines, partyKey) {
  let bestSales = null;
  let bestSalesAmt = -1;
  let bestAny = null;
  let bestAnyAmt = -1;
  for (const line of lines) {
    if (line[2]) continue; // isDebit
    const candidateName = line[3];
    if (!candidateName) continue;
    if (line[0] === partyKey) continue;
    const absAmt = Math.abs(line[1] || 0);
    if (absAmt <= 0) continue;
    if (absAmt > bestAnyAmt) {
      bestAnyAmt = absAmt;
      bestAny = candidateName;
    }
    if (SALES_NAME_RE.test(candidateName) && !ANCILLARY_SALES_NAME_RE.test(candidateName) && absAmt > bestSalesAmt) {
      bestSalesAmt = absAmt;
      bestSales = candidateName;
    }
  }
  return bestSales || bestAny || null;
}

export function parseFollowupLedgersXml(ledgersXml) {
  const byKey = new Map();
  if (!ledgersXml || typeof ledgersXml !== "string") return byKey;
  for (const ledger of extractBlocks(ledgersXml, "LEDGER")) {
    const key = normalizeFollowupLookupKey(getExactMasterName(ledger));
    if (!key) continue;
    const hasBillAllocs = ledger.includes("BILLALLOCATIONS.LIST");
    const master = hasBillAllocs ? ledger.replace(BILL_ALLOC_STRIP_RE, "") : ledger;
    const raw = getTagText(master, "CLOSINGBALANCE");
    const closing = raw ? signedPaise(raw) : /<CLOSINGBALANCE\b/i.test(ledger) ? 0 : null;
    const opening = signedPaise(getTagText(master, "OPENINGBALANCE"));
    let allocs = null;
    let incomplete = false;
    if (opening !== null && hasBillAllocs) {
      allocs = [];
      for (const item of extractBlocks(ledger, "BILLALLOCATIONS.LIST")) {
        if (EMPTY_BILL_ALLOC_RE.test(item.trim())) continue;
        const ref = getTagText(item, "NAME");
        const value = signedPaise(getTagText(item, "OPENINGBALANCE"));
        if (value === null || !ref) { incomplete = true; continue; }
        allocs.push([ref, value]);
      }
      if (!allocs.length) allocs = null;
    }
    const list = byKey.get(key);
    const entry = { closing, opening, allocs, incomplete };
    if (list) list.push(entry);
    else byKey.set(key, [entry]);
  }
  return byKey;
}

export function parseFollowupBillsXml(billsXml) {
  const byKey = new Map();
  if (!billsXml || typeof billsXml !== "string") return byKey;
  for (const block of extractBlocks(billsXml, "BILL")) {
    const rawBillName = billLedgerName(block);
    const key = normalizeFollowupLookupKey(rawBillName);
    if (!key) continue;
    const amount = signedPaise(getTagText(block, "CLOSINGBALANCE"));
    if (amount === 0) continue;
    let entry;
    if (amount === null) {
      entry = { amount: null, bill: null, voucherType: "", tallyDueDate: null };
    } else {
      const bill = toOpenBill(block, rawBillName);
      entry = {
        amount,
        bill,
        voucherType: bill ? (getTagText(block, "VOUCHERTYPENAME") || "") : "",
        tallyDueDate: bill ? followupDueDate(block) : null,
      };
    }
    const list = byKey.get(key);
    if (list) list.push(entry);
    else byKey.set(key, [entry]);
  }
  return byKey;
}

// Tally's Bill collection omits on-account entries. Only the unallocated
// portion of a voucher can explain a difference from the ledger closing.
// Accepts either raw Tally XML strings (legacy/unit tests) or pre-parsed
// Maps/objects (fast zero-regex path for large companies).
export function reconcileFollowupBalances(names, bills, ledgers, vouchers, options = {}) {
  const canonicalByKey = new Map();
  const customers = new Map();
  for (const name of names) {
    const key = normalizeFollowupLookupKey(name);
    if (!key || canonicalByKey.has(key)) continue;
    canonicalByKey.set(key, name);
    customers.set(key, {
      name,
      allocations: [], uncertain: new Set(), open: new Set(), namedNotes: [], review: null,
      entries: [], sources: new Map(), applied: new Map(), receipts: new Map(), closing: null, incomplete: false, onAccount: 0,
    });
  }

  const parsedLedgers = ledgers instanceof Map ? ledgers : parseFollowupLedgersXml(ledgers);
  for (const [key, customer] of customers) {
    const entries = parsedLedgers.get(key);
    if (!entries) continue;
    for (const ledgerEntry of entries) {
      customer.closing = ledgerEntry.closing;
      if (ledgerEntry.incomplete) customer.incomplete = true;
      const opening = ledgerEntry.opening;
      if (opening !== null) {
        let residual = opening;
        const line = { allocations: [] };
        if (ledgerEntry.allocs) {
          for (const [ref, value] of ledgerEntry.allocs) {
            residual -= value;
            const refKey = normalizeBillRefKey(ref);
            if (value < 0) customer.allocations.push({ ref, value, kind: "Advance", opening: true,
              line, type: "Opening credit", date: options.start, order: -1, number: null });
            else if (value > 0 && refKey && !customer.sources.has(refKey)) {
              customer.sources.set(refKey, { ref, value, kind: "Opening", opening: true,
                line: { amount: value, allocations: [], remainder: 0 }, type: "Opening balance", date: options.start, order: -1, number: ref });
            }
          }
        }
        if (residual) {
          customer.onAccount += residual;
          customer.entries.push({ kind: "On account", date: options.start, type: "Opening balance",
            reference: "Opening balance", amount: residual / 100 });
        }
      }
    }
  }

  for (const rawVoucher of vouchers) {
    const parsed = typeof rawVoucher === "string" ? parseFollowupEvidenceVoucher(rawVoucher) : rawVoucher;
    if (!parsed || parsed.s || !Array.isArray(parsed.l)) continue;
    const type = parsed.t || "";
    const number = parsed.n ?? null;
    const date = parsed.d ?? null;
    const masterOrder = parsed.o || 0;
    const narration = parsed.r ?? null;
    const isCreditNote = /credit\s*note/i.test(type);
    const isReceipt = /receipt/i.test(type);
    for (const line of parsed.l) {
      const ledgerKey = line[0];
      const customer = customers.get(ledgerKey);
      if (!customer) continue;
      const amount = line[1];
      if (amount === null || amount === undefined) { customer.incomplete = true; continue; }
      const allocs = line[4];
      const allocationLine = { amount, allocations: [], remainder: 0 };
      let remainder = amount;
      if (allocs) {
        for (const [kind, ref, value] of allocs) {
          if (!ref || value === null || value === undefined) { customer.incomplete = true; continue; }
          const refKey = normalizeBillRefKey(ref);
          remainder -= value;
          const allocationInfo = { type, number, date, kind, ref, value, line: allocationLine,
            order: masterOrder };
          allocationLine.allocations.push(allocationInfo);
          customer.allocations.push(allocationInfo);
          if (/^agst ref$/i.test(kind)) {
            if (!customer.applied.has(refKey)) customer.applied.set(refKey, []);
            customer.applied.get(refKey).push(allocationInfo);
            if (isReceipt && value < 0) {
              const receipt = customer.receipts.get(refKey) || { paise: 0, date: null };
              receipt.paise -= value;
              if (date && (!receipt.date || date > receipt.date)) receipt.date = date;
              customer.receipts.set(refKey, receipt);
            }
          } else if (/^(new ref|advance)$/i.test(kind)) {
            const source = { ...allocationInfo, narration };
            if (sale(source)) {
              if (customer.sources.has(refKey)) customer.uncertain.add(refKey);
              if (options.cd) source.salesLedger = salesLedgerFromParsedLines(parsed.l, ledgerKey);
              customer.sources.set(refKey, source);
            } else if (!customer.sources.has(refKey)) customer.sources.set(refKey, source);
          }
        }
      }
      allocationLine.remainder = remainder;
      if (isCreditNote && narration) {
        const serials = noteReferences(narration);
        if (serials.size) customer.namedNotes.push({ serials, refs: new Set(allocationLine.allocations
          .filter(a => /^agst ref$/i.test(a.kind) && a.value < 0).map(a => normalizeBillRefKey(a.ref))) });
      }
      if (remainder) {
        customer.onAccount += remainder;
        customer.entries.push({ kind: "On account", reference: number, date, type, amount: remainder / 100 });
      }
    }
  }
  for (const customer of customers.values()) {
    traceAdvances(customer);
    if (!customer.namedNotes.length) continue;
    for (const [refKey, source] of customer.sources) {
      if (!sale(source)) continue;
      const serial = extractInvoiceSerial(source.number || source.ref);
      if (Number.isFinite(serial) && customer.namedNotes.some(note => note.serials.has(serial) && !note.refs.has(refKey))) {
        customer.uncertain.add(refKey);
        customer.review = "Check the invoices named on the credit note against its Tally allocations.";
      }
    }
  }
  const byLedger = Object.fromEntries(names.map(ledgerName => [ledgerName, emptyOpenBillBucket(ledgerName)]));
  const parsedBills = bills instanceof Map ? bills : parseFollowupBillsXml(bills);
  for (const [key, customer] of customers) {
    const billEntries = parsedBills.get(key);
    if (!billEntries) continue;
    const name = customer.name;
    for (const billEntry of billEntries) {
      const amount = billEntry.amount;
      if (amount === null) { customer.incomplete = true; continue; }
      if (!amount) continue;
      const bill = billEntry.bill;
      if (!bill) { customer.incomplete = true; continue; }
      const reference = bill.referenceName;
      const refKey = normalizeBillRefKey(reference);
      if (customer.open.has(refKey) || customer.uncertain.has(refKey)) customer.review ||= "Review duplicate bill references in Tally.";
      customer.open.add(refKey);
      const source = customer.sources.get(refKey);
      const type = source?.type || billEntry.voucherType || "";
      const date = bill.invoiceDate || bill.receiptDate || source?.date;
      let kind;
      if (amount < 0) {
        kind = bill.kind === "advance" ? "Advance" : /credit\s*note/i.test(type) ? "Credit note" : "Other credit";
      } else if (bill.kind === "bill" && ((source?.opening && source.value > 0) || (/sales|invoice/i.test(type) && !/credit|purchase|return/i.test(type)))) {
        kind = "Invoice";
        const receipt = customer.receipts.get(refKey);
        byLedger[name].openBills.push({ ...bill,
          dueDate: bill.dueDate || billEntry.tallyDueDate || null,
          receiptDate: receipt?.date || null,
          matchedReceiptAmount: receipt ? receipt.paise / 100 : null,
          settledAmount: bill.originalAmount > amount / 100 ? Math.round(bill.originalAmount * 100 - amount) / 100 : null,
          narration: source?.narration, sourceVoucherType: type,
          voucherNumber: source?.number || bill.voucherNumber, pendingAmount: amount / 100,
          ...(options.cd && sale(source) ? settlementProof(customer, reference, source, amount) : {}) });
      } else {
        kind = "Other debit";
      }
      const cdDiff = options.cd && kind === "Invoice" ? invoiceDifferencePaise(customer, reference, source, amount) : 0;
      customer.entries.push({ kind, reference, date, type, number: source?.number, amount: amount / 100,
        ...(kind === "Invoice"
          ? options.cd
            ? (cdDiff ? { history: { difference: cdDiff / 100 } } : {})
            : { tallyDueDate: billEntry.tallyDueDate, history: invoiceHistory(customer, reference, source, amount) }
          : {}) });
    }
  }
  for (const customer of customers.values()) {
    const name = customer.name;
    const { entries, closing, incomplete, onAccount } = customer;
    const total = entries.reduce((sum, item) => sum + Math.round(item.amount * 100), 0);
    const verified = !incomplete && closing !== null && total === closing;
    const credits = entries.reduce((sum, item) => item.kind === "On account" ? sum :
      sum + Math.max(0, -Math.round(item.amount * 100)), 0) + Math.max(0, -onAccount);
    const hold = !verified ? "Unable to verify the balance against Tally."
      : closing <= 0 ? "No net amount due."
      : credits ? "Review unapplied credits in Tally."
      : onAccount || entries.some(item => item.kind === "Other debit") ? "Review other debit balances in Tally."
      : customer.review || (entries.some(e => e.history?.difference) ? "Review unexplained invoice adjustments in Tally." : null);
    const suggestions = verified && !customer.review ? suggestOnAccount(entries, onAccount) : [];
    if (options.cd) {
      const bucket = byLedger[name];
      bucket.settledBills = [];
      for (const [refKey, source] of customer.sources) {
        if (!sale(source) || customer.open.has(refKey) || !/rtgs|r[.\s]*t[.\s]*g[.\s]*s/i.test(source.narration || "")) continue;
        const proof = settlementProof(customer, source.ref, source, 0);
        bucket.settledBills.push({ ...proof, referenceName: source.ref, voucherNumber: source.number || source.ref,
          invoiceDate: source.date, narration: source.narration, sourceVoucherType: source.type,
          pendingAmount: 0, status: "settled" });
      }
      // Net zero is normal for a paid invoice. A late payment may still
      // require recovery, but unassigned money cannot establish its timing.
      const reason = !verified ? "Unable to verify the balance against Tally."
        : credits ? "Review unapplied credits in Tally." : customer.review ||
        (onAccount || entries.some(e => e.history?.difference)
          ? "Review customer adjustments in Tally." : null);
      bucket.settlementCheck = { verified, credits: credits / 100, reason, suggestions };
      for (const row of [...bucket.openBills, ...bucket.settledBills]) {
        if (reason || !row.sourceSalesLedgerName) row.invoiceEvidenceAmbiguous = true;
      }
      continue;
    }
    byLedger[name].balance = { entries, verified, hold, credits: credits / 100,
      suggestions,
      net: verified ? closing / 100 : null, ledger: closing === null ? null : closing / 100,
      difference: closing === null ? null : (closing - total) / 100, onAccount: onAccount / 100 };
  }
  return byLedger;
}

function followupEvidenceDir(baseDir, companyGuid, financialYear) {
  return path.join(baseDir || CONFIG_DIR, "followup-evidence", String(companyGuid || "").trim().toLowerCase(), financialYear);
}

function hasPersistedFollowupEvidence(baseDir, company) {
  const companyGuid = String(company?.guid || "").trim().toLowerCase();
  const financialYear = String(company?.financialYear || "").trim();
  if (!companyGuid || !/^\d{4}-\d{2,4}$/.test(financialYear) || !company?.companyName) return false;
  const dir = followupEvidenceDir(baseDir || CONFIG_DIR, companyGuid, financialYear);
  return fs.existsSync(evidenceDbPath(dir, company.companyName, companyGuid))
    || fs.existsSync(evidenceCachePath(dir, company.companyName));
}

// Shared snapshot warmer used by BOTH live Cash Discounts / Payment Follow-ups
// requests AND the connector's Customer Dues button / 60s background refresher.
// Reads vouchers FIRST (persisted incrementally to SQLite), then captures a
// short atomic Bill + Ledger window with automatic retry if Tally changes mid-read.
export async function prepareFollowupRawSnapshot(tallyUrl, company, dependencies = {}) {
  const companyGuid = String(company?.guid || "").trim().toLowerCase();
  const financialYear = String(company?.financialYear || "").trim();
  if (!companyGuid || !/^\d{4}-\d{2,4}$/.test(financialYear)) {
    throw new Error("Select a customer scope and financial year in Tally.");
  }
  const companyName = company.companyName;
  const asOfDate = dependencies.asOfDate || new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const year = Number(financialYear.slice(0, 4));
  const evidenceFrom = `${year}-04-01`;
  if (asOfDate < evidenceFrom || asOfDate > `${year + 1}-03-31`) {
    throw new Error("Select the current financial year in Tally to verify reminders.");
  }

  const exportCollection = dependencies.exportCollection || exportTallyCollection;
  const allowCacheWrite = dependencies.useSnapshotCache === true || (!dependencies.exportCollection && !dependencies.bypassCache);
  const canUseSnapshotCache = allowCacheWrite && !dependencies.forceRebuild;
  const baseDir = dependencies.cacheDir || CONFIG_DIR;
  const evidenceCacheDir = followupEvidenceDir(baseDir, companyGuid, financialYear);
  const companyCachePrefix = `${tallyUrl}|${companyGuid}|${financialYear}|`;

  const readCounters = () => readTallyChangeCounters(tallyUrl, companyName, exportCollection, companyGuid);
  let counters = dependencies.counters || await readCounters();
  let cacheBaseKey = `${companyCachePrefix}${asOfDate}|${counters.altVchId}|${counters.altMstId}|${baseDir}`;

  if (canUseSnapshotCache) {
    const cachedRaw = FOLLOWUP_RAW_SNAPSHOT_CACHE.get(cacheBaseKey);
    if (cachedRaw) {
      return { ...cachedRaw, snapshotCacheMode: "raw_hit" };
    }
  }

  // Step 1: Warm or incrementally advance the compact SQLite voucher store FIRST
  // so a cold 100k-voucher load is persisted even if Tally receives a new entry mid-scan.
  let evidence = await refreshCompanyEvidence({
    tallyUrl, companyName, evidenceFrom, asOfDate, exportCollection,
    dependencies: {
      ...dependencies, counters, followUps: true, compact: true, skipWindowLoad: true,
      prepareDues: false, allowSyncKeyReconcile: false,
      cacheDir: evidenceCacheDir,
    },
  });

  const readTallyXml = async (tallyType, fetchFields) => {
    dependencies.signal?.throwIfAborted();
    const xml = await exportCollection(tallyUrl, {
      companyName, dateFrom: evidenceFrom, dateTo: asOfDate, tallyType,
      collectionName: "Gajkesari Followup " + tallyType, fetchFields, timeoutMs: 180_000,
    });
    if (!/<COLLECTION\b/i.test(xml) || !/<\/ENVELOPE>/i.test(xml)) throw new Error("Incomplete Tally balance export.");
    return xml;
  };

  // Step 2: Short atomic window (Bill + Ledger + tiny delta if Tally moved during Step 1).
  // Automatically retries up to 2 times on busy multi-user Tally offices.
  const maxAttempts = dependencies.allowMidScanRetry === false ? 1 : 3;
  let parsedBills = null;
  let parsedLedgers = null;
  let verifiedCounters = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    dependencies.signal?.throwIfAborted();
    const before = attempt === 1 && !dependencies.forceRebuild && evidence.mode === "unchanged"
      ? counters
      : await readCounters();
    if (before.altVchId !== evidence.altVchId) {
      evidence = await refreshCompanyEvidence({
        tallyUrl, companyName, evidenceFrom, asOfDate, exportCollection,
        dependencies: {
          ...dependencies, counters: before, forceRebuild: false,
          followUps: true, compact: true, skipWindowLoad: true,
          prepareDues: false, allowSyncKeyReconcile: false,
          cacheDir: evidenceCacheDir,
        },
      });
    }
    dependencies.onProgress?.(attempt === 1
      ? "Checking bills and ledger balances…"
      : `Tally updated during check, catching up (retry ${attempt - 1})…`);
    const billsXml = await readTallyXml("Bill", "Name,Parent,LedgerName,BillDate,DueDate,BillDueDate,OpeningBalance,ClosingBalance,IsAdvance,BillType,VoucherTypeName");
    const ledgersXml = await readTallyXml("Ledger", "Name,ClosingBalance,OpeningBalance,BillAllocations.Name,BillAllocations.OpeningBalance");
    const after = await readCounters();
    if (before.altVchId === after.altVchId && before.altMstId === after.altMstId) {
      verifiedCounters = before;
      parsedBills = parseFollowupBillsXml(billsXml);
      await yieldToEventLoop();
      parsedLedgers = parseFollowupLedgersXml(ledgersXml);
      break;
    }
    counters = after;
    if (attempt === maxAttempts) {
      throw new Error("Tally changed during the balance check. Refresh and try again.");
    }
  }

  cacheBaseKey = `${companyCachePrefix}${asOfDate}|${verifiedCounters.altVchId}|${verifiedCounters.altMstId}|${baseDir}`;
  const resolvedCompanyGuid = verifiedCounters.companyGuid || companyGuid;
  // Never store a live SQLite handle inside FOLLOWUP_RAW_SNAPSHOT_CACHE: a
  // reconnect or re-pair calls closeEvidenceStores(), so callers always fetch a
  // fresh open handle via getEvidenceStore(evidenceCacheDir, ...).
  const snapshot = {
    parsedBills,
    parsedLedgers,
    evidence,
    evidenceCacheDir,
    companyName,
    companyGuid: resolvedCompanyGuid,
    counters: verifiedCounters,
    evidenceFrom,
    asOfDate,
    cacheBaseKey,
    companyCachePrefix,
    snapshotCacheMode: "miss",
  };
  if (allowCacheWrite) {
    evictStaleCompanyCacheEntries(FOLLOWUP_RAW_SNAPSHOT_CACHE, companyCachePrefix, cacheBaseKey);
    setBoundedCache(FOLLOWUP_RAW_SNAPSHOT_CACHE, cacheBaseKey, snapshot, MAX_FOLLOWUP_RAW_CACHE_ENTRIES);
    FOLLOWUP_AUTO_WARM_COMPANIES.add(`${companyGuid}|${financialYear}`);
  }
  return snapshot;
}

export async function readFollowupBalances(tallyUrl, company, ledgerNames, dependencies = {}) {
  const names = [...new Set((ledgerNames || []).map(name => name.trim()).filter(Boolean))];
  const companyGuid = String(company?.guid || "").trim().toLowerCase();
  if (!names.length || !companyGuid || !/^\d{4}-\d{2,4}$/.test(company.financialYear)) {
    throw new Error("Select a customer scope and financial year in Tally.");
  }
  const companyName = company.companyName;
  const asOfDate = dependencies.asOfDate || new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const year = Number(company.financialYear.slice(0, 4));
  const evidenceFrom = `${year}-04-01`;
  if (asOfDate < evidenceFrom || asOfDate > `${year + 1}-03-31`) {
    throw new Error("Select the current financial year in Tally to verify reminders.");
  }
  const exportCollection = dependencies.exportCollection || exportTallyCollection;
  const allowCacheWrite = dependencies.useSnapshotCache === true || (!dependencies.exportCollection && !dependencies.bypassCache);
  const canUseSnapshotCache = allowCacheWrite && !dependencies.forceRebuild;
  const baseDir = dependencies.cacheDir || CONFIG_DIR;
  const companyCachePrefix = `${tallyUrl}|${companyGuid}|${company.financialYear}|`;
  const namesHash = createHash("sha1").update([...names].sort().join("\0")).digest("hex");

  let initialCounters = null;
  if (canUseSnapshotCache) {
    initialCounters = await readTallyChangeCounters(tallyUrl, companyName, exportCollection, companyGuid);
    const cacheBaseKey = `${companyCachePrefix}${asOfDate}|${initialCounters.altVchId}|${initialCounters.altMstId}|${baseDir}`;
    const reconciledKey = `${cacheBaseKey}|cd=${Boolean(dependencies.cd)}|${namesHash}`;
    const cachedResult = FOLLOWUP_RECONCILED_CACHE.get(reconciledKey);
    if (cachedResult) {
      return {
        ...cachedResult,
        checkedAt: new Date().toISOString(),
        queryDiagnostics: {
          ...cachedResult.queryDiagnostics,
          snapshotCache: "reconciled_hit",
        },
      };
    }
  }

  const snapshot = await prepareFollowupRawSnapshot(tallyUrl, { ...company, guid: companyGuid }, {
    ...dependencies,
    asOfDate,
    ...(initialCounters ? { counters: initialCounters } : {}),
  });
  const { parsedBills, parsedLedgers, evidence, evidenceCacheDir, companyGuid: resolvedGuid, counters: before, cacheBaseKey, snapshotCacheMode } = snapshot;
  const reconciledKey = `${cacheBaseKey}|cd=${Boolean(dependencies.cd)}|${namesHash}`;

  if (canUseSnapshotCache) {
    const cachedResult = FOLLOWUP_RECONCILED_CACHE.get(reconciledKey);
    if (cachedResult) {
      return {
        ...cachedResult,
        checkedAt: new Date().toISOString(),
        queryDiagnostics: {
          ...cachedResult.queryDiagnostics,
          snapshotCache: "reconciled_hit",
        },
      };
    }
  }

  const store = getEvidenceStore({ dir: evidenceCacheDir, companyName, companyGuid: resolvedGuid || companyGuid, compact: true });
  const customerKeySet = new Set(names.map(normalizeFollowupLookupKey).filter(Boolean));
  const vouchers = store.windowParsed(evidenceFrom, asOfDate, parseFollowupEvidenceVoucher, customerKeySet);
  const byLedger = reconcileFollowupBalances(names, parsedBills, parsedLedgers, vouchers, { start: evidenceFrom, cd: dependencies.cd });

  // Targeted delete self-heal: only run when AltVchID actually moved with a
  // counter gap (counterMovedBy > deltaCount), meaning a voucher could have been
  // hard-deleted in Tally. Never re-scan Tally on permanently unverified ledgers
  // when no voucher was deleted.
  let healedCustomers = 0;
  const mayHaveDeletedVoucher = (evidence.mode === "delta" || evidence.mode === "extended") && (evidence.counterMovedBy || 0) > (evidence.deltaCount || 0);
  if (!dependencies.exportCollection && !dependencies.bypassCache && mayHaveDeletedVoucher) {
    const unverified = names.filter((name) => {
      const bucket = byLedger[name];
      if (!bucket) return false;
      return dependencies.cd ? !bucket.settlementCheck?.verified : !bucket.balance?.verified;
    });
    if (unverified.length > 0 && unverified.length <= 200) {
      const batches = chunkValues(unverified, 20);
      for (const [batchIdx, batch] of batches.entries()) {
        try {
          dependencies.signal?.throwIfAborted();
          dependencies.onProgress?.(`Rechecking ${unverified.length} customer(s) in Tally (${batchIdx + 1}/${batches.length})…`);
          const entryFilter = "GajkesariTargetedPartyEntry";
          const voucherFilter = "GajkesariTargetedPartyVoucher";
          const targetedXml = await exportCollection(tallyUrl, {
            companyName,
            tallyType: "Voucher",
            dateFrom: evidenceFrom,
            dateTo: asOfDate,
            collectionName: "Gajkesari Targeted Customer Recheck",
            fetchFields: FOLLOWUP_EVIDENCE_FIELDS,
            formulae: [
              { name: entryFilter, formula: buildRequestedLedgerFormula(batch, ["$LedgerName"]) },
              { name: voucherFilter, formula: `$$FilterCount:AllLedgerEntries:${entryFilter} > 0` },
            ],
            filterNames: [voucherFilter],
            timeoutMs: 30_000,
          });
          if (/<COLLECTION\b/i.test(targetedXml) && /<\/ENVELOPE>/i.test(targetedXml)) {
            const freshVouchers = extractBlocks(targetedXml, "VOUCHER").map(parseFollowupEvidenceVoucher);
            const rechecked = reconcileFollowupBalances(batch, parsedBills, parsedLedgers, freshVouchers, {
              start: evidenceFrom,
              cd: dependencies.cd,
            });
            for (const name of batch) {
              const freshBucket = rechecked[name];
              const nowVerified = dependencies.cd
                ? Boolean(freshBucket?.settlementCheck?.verified)
                : Boolean(freshBucket?.balance?.verified);
              if (nowVerified) {
                byLedger[name] = freshBucket;
                healedCustomers += 1;
              }
            }
          }
        } catch {
          // Keep the conservative unverified hold if targeted recheck fails.
        }
      }
      if (healedCustomers > 0) {
        // Evict stale raw snapshot so a subsequent switch between Follow-ups and CD does not reuse unhealed cached vouchers.
        FOLLOWUP_RAW_SNAPSHOT_CACHE.delete(cacheBaseKey);
      }
    }
  }

  const result = {
    byLedger,
    ...(dependencies.cd ? { settlementSnapshot: { ...before, asOfDate, financialYear: company.financialYear } } : {}),
    checkedAt: new Date().toISOString(),
    queryDiagnostics: {
      snapshotCache: snapshotCacheMode,
      healedCustomers,
      evidenceCache: { mode: evidence.mode, vouchersRead: evidence.vouchersRead, cachedVouchers: evidence.cachedVouchers },
    },
  };
  if (allowCacheWrite) {
    evictStaleCompanyCacheEntries(FOLLOWUP_RECONCILED_CACHE, companyCachePrefix, reconciledKey);
    setBoundedCache(FOLLOWUP_RECONCILED_CACHE, reconciledKey, result, MAX_FOLLOWUP_CACHE_ENTRIES);
  }
  return result;
}


// Whole-company read for Cash Discount. Tally charges one scan per export no
// matter how many customers it covers, so three exports replace hundreds of
// per-customer batches. The existing open-bill logic then builds the result.
const COMPANY_SCAN_EVIDENCE_FIELDS =
  "MasterID,AlterID,GUID,Date,EffectiveDate,VoucherTypeName,VoucherNumber,Reference,Narration,PartyLedgerName,IsCancelled,IsOptional,IsDeleted,AllLedgerEntries.LedgerName,AllLedgerEntries.Amount,AllLedgerEntries.IsDeemedPositive,AllLedgerEntries.BillAllocations.Name,AllLedgerEntries.BillAllocations.BillType,AllLedgerEntries.BillAllocations.Amount";
const FOLLOWUP_EVIDENCE_FIELDS =
  "MasterID,AlterID,GUID,Date,VoucherTypeName,VoucherNumber,Narration,IsCancelled,IsOptional,IsDeleted,AllLedgerEntries.LedgerName,AllLedgerEntries.Amount,AllLedgerEntries.IsDeemedPositive,AllLedgerEntries.BillAllocations.Name,AllLedgerEntries.BillAllocations.BillType,AllLedgerEntries.BillAllocations.Amount";

function dateRangeChunks(fromIso, toIso, months = 2) {
  const chunks = [];
  const end = new Date(`${toIso}T00:00:00Z`);
  let start = new Date(`${fromIso}T00:00:00Z`);
  while (start <= end) {
    const next = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months, 1));
    const stop = new Date(Math.min(next.getTime() - 86_400_000, end.getTime()));
    chunks.push({ dateFrom: start.toISOString().slice(0, 10), dateTo: stop.toISOString().slice(0, 10) });
    start = next;
  }
  return chunks;
}

// Tally's company-wide change counters (no TDL needed). AltVchID moves whenever
// any voucher is created, edited or deleted.
async function readTallyChangeCounters(tallyUrl, companyName, exportCollection, expectedGuid) {
  const xml = await exportCollection(tallyUrl, {
    collectionName: "Gajkesari Change Counters", tallyType: "Company",
    fetchFields: "Name,GUID,AltVchID,AltMstID", timeoutMs: 15_000,
  });
  const wanted = normalizeLooseName(companyName);
  const block = extractBlocks(xml, "COMPANY").find((candidate) =>
    normalizeLooseName(getAttribute(candidate, "NAME") || getTagText(candidate, "NAME")) === wanted);
  if (!block) throw new Error(`Tally did not report change counters for ${companyName}.`);
  const rawVoucherId = getTagText(block, "ALTVCHID");
  const rawMasterId = getTagText(block, "ALTMSTID");
  const companyGuid = getTagText(block, "GUID") || null;
  const expectedGuidNormalized = expectedGuid ? String(expectedGuid).trim().toLowerCase() : null;
  if (expectedGuidNormalized && (companyGuid?.trim().toLowerCase() !== expectedGuidNormalized ||
      !/^\d+$/.test(rawVoucherId || "") || !/^\d+$/.test(rawMasterId || "") ||
      !Number.isSafeInteger(Number(rawVoucherId)) || !Number.isSafeInteger(Number(rawMasterId)))) {
    throw new Error("Tally did not provide valid change counters for the active company.");
  }
  return { altVchId: Number(rawVoucherId || 0), altMstId: Number(rawMasterId || 0), companyGuid };
}

function evidenceVoucherKey(block) {
  return getTagText(block, "MASTERID") || getTagText(block, "GUID") || null;
}

const evidenceCacheQueue = new Map();

// Scans for one company run one after another so the cache is never updated twice at once.
function refreshCompanyEvidence(args) {
  const queueKey = normalizeLooseName(args.companyName);
  const run = (evidenceCacheQueue.get(queueKey) || Promise.resolve()).catch(() => {}).then(() => refreshCompanyEvidenceNow(args));
  evidenceCacheQueue.set(queueKey, run);
  return run;
}

async function refreshCompanyEvidenceNow({ tallyUrl, companyName, evidenceFrom, asOfDate, exportCollection, dependencies }) {
  const counters = dependencies.counters || await readTallyChangeCounters(tallyUrl, companyName, exportCollection);
  const compact = Boolean(dependencies.compact || dependencies.followUps);
  const store = getEvidenceStore({ dir: dependencies.cacheDir || CONFIG_DIR, companyName, companyGuid: counters.companyGuid, compact });
  let cache = dependencies.forceRebuild ? null : store.meta;
  const plan = planEvidenceRefresh({ cache, counters, companyGuid: counters.companyGuid, neededFrom: evidenceFrom, asOfDate });
  if (!plan.cache) cache = store.reset({ companyName, companyGuid: counters.companyGuid });
  const previousFrom = cache.coveredFrom;
  const previousTo = cache.coveredTo;
  const previousAltVchId = cache.altVchId;
  const stats = { mode: plan.mode, reason: plan.reason, backend: store.backend, readCalls: 0, vouchersRead: 0, reconciled: false, removed: 0, counterMovedBy: 0, deltaCount: 0, retrySplitCount: 0 };

  const collect = (xml) => {
    const blocks = extractBlocks(xml, "VOUCHER");
    const entries = [];
    for (const block of blocks) {
      if (!dependencies.followUps && !isPartyInvoiceVoucher(block) && !isPartySettlementVoucher(block)) continue;
      const key = evidenceVoucherKey(block);
      // Empty date ranges can include a blank VOUCHER placeholder.
      if (!key && dependencies.followUps && /<ALLLEDGERENTRIES[.]LIST/i.test(block)) {
        throw new Error("Missing voucher identifier in Tally export.");
      }
      if (!key) continue;
      const alterId = Number(getTagText(block, "ALTERID") || 0);
      const date = normalizeDateForCompare(getTagText(block, "DATE"));
      if (compact) {
        const parsed = parseFollowupEvidenceVoucher(block);
        entries.push({ key, alterId, date, xml: JSON.stringify(parsed), parsed });
      } else {
        entries.push({ key, alterId, date, xml: block.replace(/>\s+</g, "><") });
      }
    }
    store.put(entries);
    stats.vouchersRead += entries.length;
    return blocks.length;
  };
  const read = async (label, options) => {
    dependencies.signal?.throwIfAborted();
    stats.readCalls += 1;
    const xml = await exportCollection(tallyUrl, { companyName, tallyType: "Voucher", timeoutMs: 120_000, ...options, collectionName: `Gajkesari Evidence ${label}` });
    if (dependencies.followUps && (!/<COLLECTION\b/i.test(xml) || !/<\/ENVELOPE>/i.test(xml))) {
      throw new Error("Incomplete Tally voucher export.");
    }
    return xml;
  };

  // Adaptive halving for huge companies: if a date-range chunk times out,
  // truncates, or exceeds memory limits, split the range in half down to 1 day.
  const evidenceFields = dependencies.followUps ? FOLLOWUP_EVIDENCE_FIELDS : COMPANY_SCAN_EVIDENCE_FIELDS;
  let chunkNumber = 0;
  const readAdaptiveRange = async (dateFrom, dateTo, progressLabel) => {
    try {
      dependencies.onProgress?.(progressLabel);
      const xml = await read(`Range ${chunkNumber += 1}`, { fetchFields: evidenceFields, dateFrom, dateTo });
      collect(xml);
      await yieldToEventLoop();
    } catch (error) {
      if (dependencies.signal?.aborted) throw error;
      const msg = error instanceof Error ? error.message : String(error || "");
      const splittable = /timed out after|Incomplete Tally voucher export|exceeded the safe response size|Invalid string length/i.test(msg);
      if (!splittable || dateFrom >= dateTo) throw error;
      const days = Math.round((Date.parse(`${dateTo}T00:00:00Z`) - Date.parse(`${dateFrom}T00:00:00Z`)) / 86_400_000) + 1;
      if (days <= 1) throw error;
      const middle = shiftIsoDate(dateFrom, Math.ceil(days / 2) - 1);
      stats.retrySplitCount += 1;
      await readAdaptiveRange(dateFrom, middle, `${progressLabel} (splitting ${dateFrom}–${middle})`);
      await readAdaptiveRange(shiftIsoDate(middle, 1), dateTo, `${progressLabel} (splitting ${shiftIsoDate(middle, 1)}–${dateTo})`);
    }
  };

  const chunkMonths = dependencies.followUps ? 1 : 2;
  for (const range of plan.ranges) {
    const chunks = dateRangeChunks(range.from, range.to, chunkMonths);
    for (const [index, chunk] of chunks.entries()) {
      await readAdaptiveRange(chunk.dateFrom, chunk.dateTo, `Reading invoices and receipts ${index + 1} of ${chunks.length}...`);
    }
  }

  const windowFrom = previousFrom && previousFrom < evidenceFrom ? previousFrom : evidenceFrom;
  const windowTo = previousTo && previousTo > asOfDate ? previousTo : asOfDate;
  const allowSyncKeyReconcile = dependencies.allowSyncKeyReconcile !== false;
  let reconcile = allowSyncKeyReconcile && dependencies.prepareDues && plan.mode !== "rebuilt" &&
    Date.now() - (cache.lastReconciledAt || 0) >= RECONCILE_EVERY_MS;
  if (plan.deltaAfter !== null) {
    dependencies.onProgress?.("Reading vouchers changed in Tally since the last scan...");
    const changedCount = collect(await read("Changed", {
      fetchFields: evidenceFields, dateFrom: windowFrom, dateTo: windowTo,
      formulae: [{ name: "GajkesariAfterAlterId", formula: `$AlterID > ${plan.deltaAfter}` }],
      filterNames: ["GajkesariAfterAlterId"],
    }));
    stats.counterMovedBy = Math.max(0, counters.altVchId - previousAltVchId);
    stats.deltaCount = changedCount;
    if (allowSyncKeyReconcile) {
      reconcile ||= needsKeyReconcile({ cache, counterMovedBy: stats.counterMovedBy, deltaCount: changedCount });
    }
  }
  if (reconcile) {
    const keyChunks = dateRangeChunks(windowFrom, windowTo, chunkMonths);
    const present = new Set();
    for (const [index, chunk] of keyChunks.entries()) {
      dependencies.onProgress?.(`Checking for vouchers deleted in Tally (${index + 1}/${keyChunks.length})...`);
      const keysXml = await read(`Keys ${index + 1}`, { fetchFields: "MasterID,AlterID,GUID", dateFrom: chunk.dateFrom, dateTo: chunk.dateTo });
      for (const block of extractBlocks(keysXml, "VOUCHER")) {
        const key = evidenceVoucherKey(block);
        if (key) present.add(key);
      }
      await yieldToEventLoop();
    }
    stats.removed = store.dropMissing(present, { from: windowFrom, to: windowTo });
    stats.reconciled = true;
    cache.lastReconciledAt = Date.now();
  }

  cache.companyGuid = counters.companyGuid || cache.companyGuid;
  cache.altVchId = counters.altVchId;
  cache.altMstId = counters.altMstId;
  cache.coveredFrom = !cache.coveredFrom || windowFrom < cache.coveredFrom ? windowFrom : cache.coveredFrom;
  cache.coveredTo = !cache.coveredTo || asOfDate > cache.coveredTo ? asOfDate : cache.coveredTo;
  if (plan.mode === "rebuilt") cache.lastReconciledAt = Date.now();
  if (stats.reconciled || plan.mode !== "unchanged") {
    try { store.commit(); } catch (error) { stats.reason += ` (cache not saved: ${error.message})`; }
  }

  const vouchers = dependencies.skipWindowLoad ? [] : store.window(evidenceFrom, asOfDate);
  return { ...stats, altVchId: counters.altVchId, cachedVouchers: store.count(), vouchers };
}

async function fetchCompanyOpenBillsScan(config, commandPayload = {}, dependencies = {}) {
  const startedAt = Date.now();
  let scopeNames = uniquePayloadLedgerNames({ ledgerNames: commandPayload.scopeLedgerNames });
  if (!dependencies.prepareDues && scopeNames.length === 0) throw new Error("Company scan requires scopeLedgerNames.");
  const companyName = commandPayload.companyName || null;
  const tallyUrl = normalizeTallyUrl(commandPayload.tallyUrl || config.tallyUrl);
  const asOfDate = normalizeDateForCompare(commandPayload.asOfDate || commandPayload.dateTo) || new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const exportCollection = dependencies.exportCollection || exportTallyCollection;

  dependencies.onProgress?.("Reading every open bill in Tally...");
  const billXml = await exportCollection(tallyUrl, {
    collectionName: "Gajkesari Company Open Bills", tallyType: "Bill",
    fetchFields: "Name,Parent,LedgerName,PartyLedgerName,BillType,TypeOfRef,Date,BillDate,DueDate,VoucherNumber,VoucherTypeName,OpeningBalance,ClosingBalance,Balance,PendingAmount,Amount",
    companyName, dateTo: asOfDate, timeoutMs: 120_000,
  });
  dependencies.signal?.throwIfAborted();
  const billsReadAt = Date.now();
  const allBills = extractBlocks(billXml, "BILL");
  if (dependencies.prepareDues) {
    scopeNames = uniquePayloadLedgerNames({ ledgerNames: allBills.map(billLedgerName) });
    if (scopeNames.length === 0) return { success: true, result: { byLedger: {} } };
  }
  const scopeByKey = new Map(scopeNames.map((name) => [normalizeLooseName(name), name]));
  const scopedBills = dependencies.prepareDues ? allBills : allBills.filter((block) => scopeByKey.has(normalizeLooseName(billLedgerName(block))));
  // Receipts and narrations are needed from the oldest in-scope open bill on.
  const evidenceFrom = earliestBillDate(scopedBills);

  const evidence = evidenceFrom
    ? await refreshCompanyEvidence({ tallyUrl, companyName, evidenceFrom, asOfDate, exportCollection, dependencies })
    : { mode: "skipped", reason: "no open bills in scope", vouchers: [], readCalls: 0 };
  // The cache holds every customer's vouchers; keep only those of in-scope customers.
  const keptVouchers = dependencies.prepareDues ? evidence.vouchers : evidence.vouchers.filter((voucher) => [
    getTagText(voucher, "PARTYLEDGERNAME"),
    ...extractBlocks(voucher, "ALLLEDGERENTRIES.LIST").map((entry) => getTagText(entry, "LEDGERNAME")),
  ].some((name) => name && scopeByKey.has(normalizeLooseName(name))));
  const voucherChunks = evidence.readCalls;
  const evidenceReadAt = Date.now();

  const outcome = await fetchCustomerOpenBillsFromTally(
    config,
    { ...commandPayload, ledgerNames: scopeNames, queryStrategy: undefined, scopeLedgerNames: undefined, dateFrom: undefined },
    {
      ...dependencies,
      billExport: { xml: billXml, batchCount: 1, queryMode: "company_scan" },
      voucherExport: { xml: keptVouchers.join(String.fromCharCode(10)), batchCount: voucherChunks, queryMode: "company_scan" },
    }
  );
  outcome.result.queryDiagnostics = {
    ...outcome.result.queryDiagnostics,
    scanMode: "company_scan",
    scopeLedgerCount: scopeNames.length,
    scopedOpenBillObjects: scopedBills.length,
    evidenceFrom,
    evidenceVoucherCount: keptVouchers.length,
    evidenceCache: {
      mode: evidence.mode, reason: evidence.reason, backend: evidence.backend ?? null, altVchId: evidence.altVchId ?? null,
      cachedVouchers: evidence.cachedVouchers ?? 0, vouchersRead: evidence.vouchersRead ?? 0,
      reconciled: Boolean(evidence.reconciled), removed: evidence.removed ?? 0,
    },
    billsReadMs: billsReadAt - startedAt,
    evidenceReadMs: evidenceReadAt - billsReadAt,
    scanTotalMs: Date.now() - startedAt,
  };
  return outcome;
}

async function matchBankStatementInTally(config, commandPayload = {}, dependencies = {}) {
  const startedAt = Date.now();
  const verificationOutcome = await reconcileBankTransactionsInTally(
    config,
    commandPayload,
    dependencies
  );
  const verification = verificationOutcome.result || verificationOutcome;
  await dependencies.assertCompany?.();
  dependencies.onPartialResult?.({ phase: "voucher_presence", complete: false, ...verification });
  dependencies.signal?.throwIfAborted();
  const voucherCheckCompletedAt = Date.now();
  const transactions = Array.isArray(commandPayload.transactions) ? commandPayload.transactions : [];
  const transactionById = new Map(
    transactions.map((transaction) => [String(transaction.transactionId || ""), transaction])
  );
  const billEligibleTransactionIds = new Set(
    Array.isArray(commandPayload.billEligibleTransactionIds)
      ? commandPayload.billEligibleTransactionIds.map((value) => String(value || ""))
      : []
  );
  const missingLedgerNames = Array.from(new Set(
    (Array.isArray(verification.transactions) ? verification.transactions : []).flatMap((result) => {
      const transactionId = String(result?.transactionId || "");
      if (result?.verificationStatus !== "missing" || !billEligibleTransactionIds.has(transactionId)) {
        return [];
      }
      const ledgerName = String(transactionById.get(transactionId)?.counterpartyLedgerName || "").trim();
      return ledgerName && !/^suspense(?:\s|$)/i.test(ledgerName) ? [ledgerName] : [];
    })
  ));

  let billResult = {
    ledgerNames: [],
    byLedger: {},
    openBills: [],
    existingAdvances: [],
    rawCount: 0,
    queryDiagnostics: {
      requestedLedgerCount: 0,
      skipped: true,
      reason: "No unmatched bill-eligible statement rows.",
    },
  };
  if (missingLedgerNames.length > 0) {
    const context = dependencies.operationalContext;
    const cachedByLedger = {};
    const liveLedgerNames = [];
    for (const ledgerName of missingLedgerNames) {
      const cached = context?.partition ? getCachedBillBucket(context.partition, ledgerName) : null;
      if (cached) cachedByLedger[ledgerName] = cached;
      else liveLedgerNames.push(ledgerName);
    }
    let liveBillResult = { byLedger: {}, queryDiagnostics: { skipped: true } };
    if (liveLedgerNames.length > 0) {
      dependencies.onProgress?.(`Voucher check complete. Reading open bills for ${liveLedgerNames.length} changed ledgers...`);
      const billOutcome = await fetchCustomerOpenBillsFromTally(
        config,
        {
          companyName: commandPayload.companyName,
          ledgerName: liveLedgerNames[0],
          ledgerNames: liveLedgerNames,
          asOfDate: commandPayload.asOfDate,
          queryPurpose: "bank_statement_match",
        },
        dependencies
      );
      liveBillResult = billOutcome.result || billOutcome;
      if (context?.partition) {
        for (const ledgerName of liveLedgerNames) {
          const bucket = liveBillResult.byLedger?.[ledgerName];
          if (bucket?.complete !== false && !bucket?.error) putCachedBillBucket(context.partition, ledgerName, bucket);
        }
        saveOperationalCache(context.db, context.options);
      }
    }
    const byLedger = { ...cachedByLedger, ...(liveBillResult.byLedger || {}) };
    billResult = {
      ...liveBillResult,
      ledgerNames: missingLedgerNames,
      byLedger,
      openBills: byLedger[missingLedgerNames[0]]?.openBills || [],
      existingAdvances: byLedger[missingLedgerNames[0]]?.existingAdvances || [],
      rawCount: Object.values(byLedger).reduce((total, bucket) => total + Number(bucket?.rawCount || 0), 0),
      queryDiagnostics: {
        ...(liveBillResult.queryDiagnostics || {}),
        requestedLedgerCount: missingLedgerNames.length,
        cachedLedgerCount: Object.keys(cachedByLedger).length,
        liveLedgerCount: liveLedgerNames.length,
        cacheSource: "connector_open_bill_cache",
      },
    };
  }

  return {
    success: true,
    result: {
      ...verification,
      billLedgerNames: missingLedgerNames,
      openBillsByLedger: billResult.byLedger || {},
      connectorBillAllocationPlans: planChronologicalBillAllocations({
        transactions: transactions.filter((transaction) => billEligibleTransactionIds.has(String(transaction.transactionId || ""))),
        verificationRows: verification.transactions || [],
        openBillsByLedger: billResult.byLedger || {},
      }),
      matchDiagnostics: {
        voucherCheck: verification.queryDiagnostics || null,
        openBillCheck: billResult.queryDiagnostics || null,
        voucherCheckMs: voucherCheckCompletedAt - startedAt,
        openBillCheckMs: Date.now() - voucherCheckCompletedAt,
        totalMs: Date.now() - startedAt,
      },
    },
  };
}

// The click path reads only the statement window (plus a small buffer), in
// bounded chunks. A whole-financial-year snapshot made the first click the
// slowest and let one Tally stall fail it, so it is no longer attempted here.
const VOUCHER_WINDOW_BUFFER_DAYS = 7;
const VOUCHER_CHUNK_DAYS = 31;
const REFERENCE_LOOKUP_BUDGET_MS = 10_000;
const CACHED_VOUCHER_FETCH_FIELDS =
  "Date,EffectiveDate,VoucherTypeName,VoucherNumber,Reference,Narration,PartyLedgerName,MasterID,AlterID,GUID,IsCancelled,AllLedgerEntries.LedgerName,AllLedgerEntries.Amount,AllLedgerEntries.IsDeemedPositive,AllLedgerEntries.BankAllocations.*,AllLedgerEntries.BillAllocations.Name,AllLedgerEntries.BillAllocations.BillType,AllLedgerEntries.BillAllocations.BillDate,AllLedgerEntries.BillAllocations.Amount";

function isCompleteVoucherEnvelope(xml) {
  return /<\/ENVELOPE\s*>/i.test(xml) && /<(?:COLLECTION|VOUCHER)(?:\s|\/?>)/i.test(xml);
}

function shiftIsoDate(iso, days) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function splitDateRange(dateFrom, dateTo, maxDays) {
  const ranges = [];
  let start = dateFrom;
  while (start <= dateTo) {
    const end = shiftIsoDate(start, maxDays - 1);
    ranges.push({ dateFrom: start, dateTo: end < dateTo ? end : dateTo });
    start = shiftIsoDate(start, maxDays);
  }
  return ranges;
}

async function refreshCachedBankVouchers(
  tallyUrl,
  { companyName, dateFrom: requestedFrom, dateTo: requestedTo, bankLedgerName, transactions },
  dependencies = {}
) {
  const startedAt = Date.now();
  const options = {
    appUserDataPath: dependencies.appUserDataPath,
    baseDir: dependencies.localMatchingBaseDir,
  };
  const db = loadOperationalCache(options);
  const fy = financialYearRange(requestedFrom);
  const { key, partition } = ensureVoucherPartition(db, {
    companyGuid: dependencies.companyGuid || null,
    companyName,
    bankLedgerGuid: dependencies.bankLedgerGuid || null,
    bankLedgerName,
    financialYear: fy.key,
  });
  const dateFrom = shiftIsoDate(normalizeDateForCompare(requestedFrom), -VOUCHER_WINDOW_BUFFER_DAYS);
  const dateTo = shiftIsoDate(normalizeDateForCompare(requestedTo), VOUCHER_WINDOW_BUFFER_DAYS);
  const mode = "scoped_snapshot";
  partition.status = "refreshing";
  saveOperationalCache(db, options);

  const exportStartedAt = Date.now();
  const exportCollection = dependencies.exportCollection || exportTallyCollection;
  const exportRange = async (range) => {
    const read = () => exportCollection(tallyUrl, {
      collectionName: "Gajkesari Statement Bank Vouchers",
      tallyType: "Vouchers : Ledger",
      childOf: tallyFormulaString(bankLedgerName),
      fetchFields: CACHED_VOUCHER_FETCH_FIELDS,
      companyName,
      dateFrom: range.dateFrom,
      dateTo: range.dateTo,
      timeoutMs: BANK_MATCH_READ_TIMEOUT_MS,
      maxResponseBytes: BANK_MATCH_MAX_XML_BYTES,
    });
    try {
      return await read();
    } catch (error) {
      // One retry for a transient stall; any other failure surfaces as-is.
      if (!/timed out after/i.test(error instanceof Error ? error.message : "")) throw error;
      return read();
    }
  };
  // A busy ledger can exceed the response cap for a whole chunk; halve the
  // range until it fits (down to a single day) instead of failing the match.
  const readParsedRange = async (range) => {
    try {
      const xml = await exportRange(range);
      if (!isCompleteVoucherEnvelope(xml)) {
        throw new Error("Tally did not return a complete voucher collection for the local index.");
      }
      return parseVoucherCollection(xml);
    } catch (error) {
      if (!/exceeded the safe response size/i.test(error instanceof Error ? error.message : "") || range.dateFrom >= range.dateTo) throw error;
      const days = Math.round((Date.parse(`${range.dateTo}T00:00:00Z`) - Date.parse(`${range.dateFrom}T00:00:00Z`)) / 86_400_000) + 1;
      const firstHalf = Math.ceil(days / 2);
      const middle = shiftIsoDate(range.dateFrom, firstHalf - 1);
      return [
        ...(await readParsedRange({ dateFrom: range.dateFrom, dateTo: middle })),
        ...(await readParsedRange({ dateFrom: shiftIsoDate(middle, 1), dateTo: range.dateTo })),
      ];
    }
  };
  try {
    const changedVouchers = [];
    const chunkTimings = [];
    for (const range of splitDateRange(dateFrom, dateTo, VOUCHER_CHUNK_DAYS)) {
      const chunkStartedAt = Date.now();
      const parsed = await readParsedRange(range);
      changedVouchers.push(...parsed);
      chunkTimings.push({ ...range, ms: Date.now() - chunkStartedAt, vouchers: parsed.length });
    }
    const update = upsertVoucherPartition(partition, changedVouchers, {
      mode, bankLedgerName, dateFrom, dateTo,
    });
    partition.lastError = null;
    saveOperationalCache(db, options);
    dependencies.operationalContext = { db, key, partition, options };

    const strongReferences = (transactions || []).map(bankTransactionReferences)
      .map(({ bankReference }) => bankReference).filter(isStrongBankReference)
      .filter((reference) => !/^\d+$/.test(normalizeExactReference(reference)));
    const inWindow = (voucher) => {
      const date = normalizeDateForCompare(voucher.effectiveDate || voucher.date);
      return date >= dateFrom && date <= dateTo;
    };
    const vouchers = activeVouchers(partition).filter((voucher) => inWindow(voucher) ||
      strongReferences.some((reference) => voucherHasExactReference(voucher, reference)));

    // Best effort: rows with a UTR that is not in the window may be dated
    // elsewhere in the year. Look them up by amount within a short budget; on
    // failure the rows are simply reported as checked within the window only.
    const unresolved = (transactions || []).filter((row) => {
      const { bankReference } = bankTransactionReferences(row);
      return isStrongBankReference(bankReference) && !/^\d+$/.test(normalizeExactReference(bankReference)) &&
        !vouchers.some((voucher) => voucherHasExactReference(voucher, bankReference));
    });
    let referenceLookup = unresolved.length === 0 ? "not_needed" : "skipped";
    let referenceLookupMs = 0;
    let referenceLookupError = null;
    const financialYear = financialYearBounds(requestedFrom);
    if (unresolved.length > 0 && financialYear) {
      const lookupStartedAt = Date.now();
      try {
        const entryFilterName = "GajkesariBankIdentityAmount";
        const filterName = "GajkesariBankReferenceIdentity";
        const amountFormula = Array.from(new Set(unresolved.map((row) => Number(row.amount))))
          .map((amount) => `($Amount = ${amount} OR $Amount = ${-amount})`).join(" OR ");
        const xml = await exportCollection(tallyUrl, {
          collectionName: "Gajkesari Bank Reference Identity",
          tallyType: "Vouchers : Ledger",
          childOf: tallyFormulaString(bankLedgerName),
          fetchFields: CACHED_VOUCHER_FETCH_FIELDS,
          companyName,
          dateFrom: financialYear.dateFrom,
          dateTo: financialYear.dateTo,
          formulae: [
            { name: entryFilterName, formula: `($$IsEqual:$LedgerName:${tallyFormulaString(bankLedgerName)}) AND (${amountFormula})` },
            { name: filterName, formula: `$$FilterCount:AllLedgerEntries:${entryFilterName} > 0` },
          ],
          filterNames: [filterName],
          timeoutMs: REFERENCE_LOOKUP_BUDGET_MS,
          maxResponseBytes: BANK_MATCH_MAX_XML_BYTES,
        });
        if (!isCompleteVoucherEnvelope(xml)) throw new Error("incomplete reference lookup response");
        const idOf = (voucher) => voucher.guid || `${voucher.masterId}|${voucher.voucherNumber}`;
        const seen = new Set(vouchers.map(idOf));
        for (const voucher of parseVoucherCollection(xml)) {
          if (/^yes$/i.test(String(voucher.isCancelled || "")) || seen.has(idOf(voucher))) continue;
          seen.add(idOf(voucher));
          vouchers.push(voucher);
        }
        referenceLookup = "completed";
      } catch (error) {
        referenceLookupError = error instanceof Error ? error.message : String(error);
      }
      referenceLookupMs = Date.now() - lookupStartedAt;
    }
    return {
      vouchers,
      diagnostics: {
        source: "connector_voucher_index",
        refreshMode: mode,
        window: { dateFrom, dateTo, bufferDays: VOUCHER_WINDOW_BUFFER_DAYS },
        chunks: chunkTimings,
        exportMs: Date.now() - exportStartedAt,
        totalMs: Date.now() - startedAt,
        changedVoucherCount: changedVouchers.length,
        scannedVoucherCount: vouchers.length,
        cachedVoucherCount: partition.voucherCount || 0,
        counts: update.counts,
        financialYear: fy.key,
        referenceLookup,
        referenceLookupMs,
        referenceLookupError,
      },
    };
  } catch (error) {
    partition.status = "error";
    partition.lastError = error instanceof Error ? error.message : String(error);
    saveOperationalCache(db, options);
    throw error;
  }
}

async function fetchBankReconciliationVouchers(
  tallyUrl,
  { companyName, dateFrom, dateTo, bankLedgerName, transactions },
  dependencies = {}
) {
  const exportCollection = dependencies.exportCollection || exportTallyCollection;
  const startedAt = Date.now();
  const crossDateTransactions = (transactions || []).filter((transaction) => {
    const { bankReference } = bankTransactionReferences(transaction);
    return isStrongBankReference(bankReference) && !/^\d+$/.test(normalizeExactReference(bankReference));
  });
  // Secondary collection: gather this bank's vouchers directly, instead of
  // gathering all company vouchers and applying FilterCount afterwards.
  // Fetch bank-allocation references with the primary export
  // so a missing top-level Reference does not trigger another serial Tally
  // request for the same vouchers.
  // Always read the statement period, including manually entered vouchers
  // without a Reference. An identity-filtered export cannot prove absence.
  const leanXml = await exportCollection(tallyUrl, {
        collectionName: "Gajkesari Bank Statement Reconciliation",
        tallyType: "Vouchers : Ledger",
        childOf: tallyFormulaString(bankLedgerName),
        fetchFields:
          "Date,EffectiveDate,VoucherTypeName,VoucherNumber,Reference,Narration,PartyLedgerName,MasterID,IsCancelled,AllLedgerEntries.LedgerName,AllLedgerEntries.Amount,AllLedgerEntries.IsDeemedPositive,AllLedgerEntries.BankAllocations.*",
        companyName,
        dateFrom,
        dateTo,
        timeoutMs: BANK_MATCH_READ_TIMEOUT_MS,
        maxResponseBytes: BANK_MATCH_MAX_XML_BYTES,
      });
  const leanCompletedAt = Date.now();
  if (!/<\/ENVELOPE\s*>/i.test(leanXml) ||
      !/<(?:COLLECTION|VOUCHER)(?:\s|\/?>)/i.test(leanXml)) {
    throw new Error("Tally did not return a complete bank voucher collection. Duplicate checking could not be completed.");
  }
  const sameDateVouchers = parseVoucherCollection(leanXml).filter(
    (voucher) => !/^yes$/i.test(String(voucher.isCancelled || ""))
  );
  let crossDateVouchers = [];
  let crossDateExportMs = 0;
  const financialYear = financialYearBounds(dateFrom);
  if (crossDateTransactions.length > 0 && financialYear) {
    const crossDateStartedAt = Date.now();
    const filterName = "GajkesariBankReferenceIdentity";
    // Filter by bank entry amount, not Reference. The UTR can be in bank
    // allocations or narration, and is compared exactly after export.
    const entryFilterName = "GajkesariBankIdentityAmount";
    const amountFormula = Array.from(new Set(crossDateTransactions.map((row) => Number(row.amount))))
      .map((amount) => `($Amount = ${amount} OR $Amount = ${-amount})`)
      .join(" OR ");
    const crossDateXml = await exportCollection(tallyUrl, {
      collectionName: "Gajkesari Bank Reference Identity",
      tallyType: "Vouchers : Ledger",
      childOf: tallyFormulaString(bankLedgerName),
      fetchFields:
        "Date,EffectiveDate,VoucherTypeName,VoucherNumber,Reference,Narration,PartyLedgerName,MasterID,IsCancelled,AllLedgerEntries.LedgerName,AllLedgerEntries.Amount,AllLedgerEntries.IsDeemedPositive,AllLedgerEntries.BankAllocations.*",
      companyName,
      dateFrom: financialYear.dateFrom,
      dateTo: financialYear.dateTo,
      formulae: [
        { name: entryFilterName, formula: `($$IsEqual:$LedgerName:${tallyFormulaString(bankLedgerName)}) AND (${amountFormula})` },
        { name: filterName, formula: `$$FilterCount:AllLedgerEntries:${entryFilterName} > 0` },
      ],
      filterNames: [filterName],
      timeoutMs: BANK_MATCH_READ_TIMEOUT_MS,
      maxResponseBytes: BANK_MATCH_MAX_XML_BYTES,
    });
    if (!isCompleteVoucherEnvelope(crossDateXml)) {
      throw new Error("Tally did not return a complete financial-year duplicate lookup.");
    }
    crossDateVouchers = parseVoucherCollection(crossDateXml).filter(
      (voucher) => !/^yes$/i.test(String(voucher.isCancelled || ""))
    );
    crossDateExportMs = Date.now() - crossDateStartedAt;
  }
  const voucherByIdentity = new Map();
  for (const voucher of [...sameDateVouchers, ...crossDateVouchers]) {
    const key = [
      voucher.masterId || "",
      voucher.voucherNumber || "",
      normalizeDateForCompare(voucher.effectiveDate || voucher.date) || "",
      voucher.reference || "",
    ].join("|");
    if (!voucherByIdentity.has(key)) voucherByIdentity.set(key, voucher);
  }
  const vouchers = Array.from(voucherByIdentity.values());

  return {
    vouchers,
    diagnostics: {
      leanExportMs: leanCompletedAt - startedAt,
      referenceExportMs: 0,
      crossDateExportMs,
      totalMs: Date.now() - startedAt,
      scannedVoucherCount: vouchers.length,
      detailedVoucherCount: 0,
      detailBatchCount: 0,
      primaryIncludesBankReferences: true,
      queryMode: crossDateTransactions.length > 0
        ? "bank_ledger_plus_financial_year_amount"
        : "bank_ledger_child_of",
    },
  };
}

function toCollectionsLiveMaster(master, type) {
  if (type === "group") {
    return {
      name: master.name,
      guid: master.guid || null,
      parent: master.parent || null,
      type,
    };
  }
  const srcRaw = master?.raw || {};
  const raw = {};
  if (srcRaw.phone) raw.phone = srcRaw.phone;
  if (srcRaw.email) raw.email = srcRaw.email;
  if (srcRaw.contactPerson) raw.contactPerson = srcRaw.contactPerson;
  if (typeof srcRaw.billWiseEnabled === "boolean") raw.billWiseEnabled = srcRaw.billWiseEnabled;
  return {
    name: master.name,
    guid: master.guid || null,
    parent: master.parent || null,
    type,
    ...(master.gstin ? { gstin: master.gstin } : {}),
    ...(Object.keys(raw).length > 0 ? { raw } : {}),
  };
}

function toBankStatementLiveMaster(master, type) {
  const billWiseEnabled = master?.raw?.billWiseEnabled;
  return {
    name: master.name,
    guid: master.guid || null,
    parent: master.parent || null,
    type,
    ...(type === "ledger" ? {
      billWiseEnabled: typeof billWiseEnabled === "boolean" ? billWiseEnabled : null,
      bankName: master.bankName || null,
      bankAccountNumber: master.bankAccountNumber || null,
      ifscCode: master.ifscCode || null,
      accountHolderName: master.accountHolderName || null,
      closingBalance: master.closingBalance ?? null,
      closingBalanceType: master.closingBalanceType ?? null,
    } : {}),
  };
}

function taxLedgerIdentity(master) {
  const name = master.name || "";
  const raw = master.raw || {};
  const dutyHead = String(raw.gstDutyHead || "");
  const taxType = String(raw.taxType || "");

  return `${name} ${dutyHead} ${taxType}`;
}

function isGstLedger(master) {
  return /\b(gst|cgst|sgst|igst|cess|central\s+tax|state\s+tax|integrated\s+tax)\b/i.test(
    taxLedgerIdentity(master)
  );
}

function isWithholdingTaxLedger(master) {
  return /\b(tds|tcs|tax\s+deducted|tax\s+collected)\b/i.test(
    taxLedgerIdentity(master)
  );
}

function classifyTaxLedgers(ledgers) {
  return {
    gstLedgers: dedupeMasters(ledgers.filter(isGstLedger)),
    taxLedgers: dedupeMasters(ledgers.filter(isWithholdingTaxLedger)),
  };
}

function gstStateCodeFromName(value) {
  const key = normalizeLooseName(value);
  if (!key) return null;
  const codes = new Map([
    ["jammu and kashmir", "01"], ["himachal pradesh", "02"], ["punjab", "03"],
    ["chandigarh", "04"], ["uttarakhand", "05"], ["haryana", "06"], ["delhi", "07"],
    ["rajasthan", "08"], ["uttar pradesh", "09"], ["bihar", "10"], ["sikkim", "11"],
    ["arunachal pradesh", "12"], ["nagaland", "13"], ["manipur", "14"], ["mizoram", "15"],
    ["tripura", "16"], ["meghalaya", "17"], ["assam", "18"], ["west bengal", "19"],
    ["jharkhand", "20"], ["odisha", "21"], ["chhattisgarh", "22"], ["madhya pradesh", "23"],
    ["gujarat", "24"], ["dadra and nagar haveli and daman and diu", "26"],
    ["maharashtra", "27"], ["karnataka", "29"], ["goa", "30"], ["lakshadweep", "31"],
    ["kerala", "32"], ["tamil nadu", "33"], ["puducherry", "34"],
    ["andaman and nicobar islands", "35"], ["telangana", "36"], ["andhra pradesh", "37"],
    ["ladakh", "38"], ["other territory", "97"],
  ].map(([name, code]) => [normalizeLooseName(name), code]));
  return codes.get(key) || null;
}

function toBankLedgerPayload(master) {
  return {
    name: master.name,
    parent: master.parent || "Bank Accounts",
    guid: master.guid || null,
    bankName: master.bankName || null,
    bankAccountNumber: master.bankAccountNumber || null,
    ifscCode: master.ifscCode || null,
    branchName: master.branchName || null,
    accountHolderName: master.accountHolderName || null,
    closingBalance: Number.isFinite(master.closingBalance) ? master.closingBalance : null,
    closingBalanceType: master.closingBalanceType || null,
  };
}

function findBankLedgersFromMasters(ledgers, groups) {
  const groupParentByName = new Map(
    groups
      .filter((group) => group?.name)
      .map((group) => [normalizeLooseName(group.name), group.parent || null])
  );

  const descendsFromBankAccounts = (parentName) => {
    const visited = new Set();
    let currentName = parentName;

    while (currentName) {
      const normalized = normalizeLooseName(currentName);
      if (!normalized || visited.has(normalized)) return false;
      if (normalized === normalizeLooseName("Bank Accounts")) return true;
      visited.add(normalized);
      currentName = groupParentByName.get(normalized) || null;
    }

    return false;
  };

  return ledgers.filter((ledger) => {
    const hasBankIdentity = Boolean(
      ledger.bankName ||
      ledger.bankAccountNumber ||
      ledger.ifscCode ||
      ledger.branchName ||
      ledger.accountHolderName
    );
    return hasBankIdentity || descendsFromBankAccounts(ledger.parent);
  });
}

async function fetchBankLedgersFromTally(config, commandPayload = {}) {
  const tallyUrl = normalizeTallyUrl(commandPayload.tallyUrl || config.tallyUrl);
  const companyNames = mergeCompanyNames([
    ...(Array.isArray(commandPayload.companyNames) ? commandPayload.companyNames : []),
    commandPayload.companyName,
  ]);
  const targets = companyNames.length > 0 ? companyNames : [null];
  const byCompany = {};
  const errors = [];

  for (const companyName of targets) {
    const key = companyName || "Current company";
    try {
      const [ledgerXml, groupXml] = await Promise.all([
        exportTallyCollection(tallyUrl, {
          collectionName: "Gajkesari Bank Ledger Discovery",
          tallyType: "Ledger",
          fetchFields:
            "Name,Parent,GUID,ClosingBalance,BankName,Bank,BankerName,BankAccountNumber,AccountNumber,BankAccountNo,BankAcNo,AcNumber,IFSCCODE,IFSCODE,IFSC,BankIFSCCODE,BranchName,BankBranchName,Branch,BankAccHolderName,BankAccountName,BankAccountHolderName,AccountHolderName",
          companyName,
        }),
        exportTallyCollection(tallyUrl, {
          collectionName: "Gajkesari Bank Group Discovery",
          tallyType: "Group",
          fetchFields: "Name,Parent,GUID",
          companyName,
        }),
      ]);
      const ledgers = parseMasterCollection(ledgerXml, "LEDGER");
      const groups = parseMasterCollection(groupXml, "GROUP");
      byCompany[key] = findBankLedgersFromMasters(ledgers, groups)
        .map(toBankLedgerPayload);
    } catch (error) {
      errors.push({
        companyName: key,
        error: error instanceof Error ? error.message : String(error ?? "Could not fetch bank ledgers."),
      });
      byCompany[key] = [];
    }
  }

  if (Object.values(byCompany).every((ledgers) => !Array.isArray(ledgers) || ledgers.length === 0) && errors.length === targets.length) {
    throw new Error(errors[0]?.error || "Could not fetch bank ledgers from Tally.");
  }

  const firstCompanyName = targets[0] || "Current company";

  return {
    success: true,
    result: {
      source: "tally_bank_accounts_group",
      companyName: firstCompanyName,
      companyNames: targets.filter(Boolean),
      bankLedgers: byCompany[firstCompanyName] || [],
      byCompany,
      errors,
    },
  };
}

async function collectTallyMasters(config, commandPayload = {}) {
  const timings = {};
  const companyName = commandPayload.companyName || null;
  const tallyUrl = normalizeTallyUrl(commandPayload.tallyUrl || config.tallyUrl);
  const fieldProfile = String(commandPayload.fieldProfile || "").trim();
  const requestedMasterTypes = new Set(
    Array.isArray(commandPayload.requestedMasterTypes)
      ? commandPayload.requestedMasterTypes.map((value) => String(value || "").trim())
      : []
  );
  const shouldFetch = (type) => {
    if (requestedMasterTypes.size === 0 || requestedMasterTypes.has(type)) return true;
    // GST/tax master rows are classified from Ledger exports, not a separate
    // Tally collection.
    return type === "ledger" && (requestedMasterTypes.has("gst_ledger") || requestedMasterTypes.has("tax_ledger"));
  };
  const fetches = [];
  const fetchMaster = (key, type, collectionName, fetchFields) => {
    if (!shouldFetch(type)) return;
    fetches.push([key, () => exportTallyCollection(tallyUrl, {
      collectionName,
      tallyType: type === "stock_item" ? "StockItem" : type === "voucher_type" ? "VoucherType" : type[0].toUpperCase() + type.slice(1),
      fetchFields,
      companyName,
    })]);
  };
  const isFastProfile = fieldProfile === "bank_statement" || fieldProfile === "collections";
  const ledgerFetchFields = fieldProfile === "bank_statement"
    ? "Name,Parent,GUID,IsBillWiseOn"
    : fieldProfile === "collections"
      ? "Name,Parent,GUID,IsBillWiseOn,PartyGSTIN,Email,LedgerMobile,Mobile,PhoneNumber,Phone,LedgerPhone,ContactPerson"
      : "Name,Parent,GUID,ClosingBalance,PartyGSTIN,IsBillWiseOn,BankName,Bank,BankerName,BankAccountNumber,AccountNumber,BankAccountNo,BankAcNo,AcNumber,IFSCCODE,IFSCODE,IFSC,BankIFSCCODE,BranchName,BankBranchName,Branch,BankAccHolderName,BankAccountName,BankAccountHolderName,AccountHolderName,Email,EmailId,LedgerEmail,LedgerEmailId,LedgerMobile,Mobile,MobileNo,PhoneNumber,Phone,LedgerPhone,ContactPerson,Contact,AttentionTo,Address,Address1,Address2,Address3,Address4,Pincode,TaxType,GSTDutyHead,RateOfTaxCalculation";
  fetchMaster("ledgerXml", "ledger", "Gajkesari Ledgers Sync", ledgerFetchFields);
  fetchMaster("groupXml", "group", "Gajkesari Groups Sync", "Name,Parent,GUID");
  fetchMaster("stockItemXml", "stock_item", "Gajkesari Stock Items Sync",
    "Name,Parent,GUID,BaseUnits,OriginalBaseUnits,GSTHSNCode,HSNCode,GSTTaxRate,RateOfTaxCalculation,IsGSTApplicable");
  fetchMaster("unitXml", "unit", "Gajkesari Units Sync", "Name,GUID,OriginalName,DecimalPlaces,IsSimpleUnit");
  fetchMaster("voucherTypeXml", "voucher_type", "Gajkesari Voucher Types Sync", "Name,Parent,GUID");
  if (shouldFetch("ledger") && !isFastProfile) {
    fetches.push(["companyXml", () => exportTallyCollection(tallyUrl, {
      collectionName: "Gajkesari Company Profile Sync",
      tallyType: "Company",
      fetchFields: "Name,GUID,PartyGSTIN,GSTIN,GSTRegistrationNumber,GSTRegNumber,StateName,State,CountryName,Country,IsGSTOn,GSTRegistrationDetails.*",
      companyName,
    }).catch(() => "")]);
  }
  let resolved;
  if (isFastProfile) {
    resolved = {};
    for (const [key, request] of fetches) {
      const startedAt = Date.now();
      resolved[key] = await request();
      timings[`${key}ExportMs`] = Date.now() - startedAt;
    }
  } else {
    resolved = Object.fromEntries(await Promise.all(fetches.map(async ([key, request]) => [key, await request()])));
  }
  const ledgerXml = resolved.ledgerXml || "";
  const groupXml = resolved.groupXml || "";
  const stockItemXml = resolved.stockItemXml || "";
  const unitXml = resolved.unitXml || "";
  const voucherTypeXml = resolved.voucherTypeXml || "";
  const companyXml = resolved.companyXml || "";

  const parseStartedAt = Date.now();
  let ledgers = fieldProfile === "bank_statement"
    ? parseBankStatementMasterCollection(ledgerXml, "LEDGER")
    : fieldProfile === "collections"
      ? parseCollectionsMasterCollection(ledgerXml, "LEDGER")
      : parseMasterCollection(ledgerXml, "LEDGER");
  const groups = fieldProfile === "bank_statement"
    ? parseBankStatementMasterCollection(groupXml, "GROUP")
    : fieldProfile === "collections"
      ? parseCollectionsMasterCollection(groupXml, "GROUP")
      : parseMasterCollection(groupXml, "GROUP");
  timings.parseMs = Date.now() - parseStartedAt;

  if (fieldProfile === "bank_statement" && shouldFetch("ledger")) {
    const groupParentByName = new Map(
      groups.map((item) => [normalizeLooseName(item.name), item.parent || null])
    );
    const descendsFrom = (parentName, targetGroupName) => {
      const target = normalizeLooseName(targetGroupName);
      const visited = new Set();
      let current = parentName;
      while (current) {
        const normalized = normalizeLooseName(current);
        if (!normalized || visited.has(normalized)) return false;
        if (normalized === target) return true;
        visited.add(normalized);
        current = groupParentByName.get(normalized) || null;
      }
      return false;
    };
    const bankLedgerNames = ledgers
      .filter((ledger) =>
        descendsFrom(ledger.parent, "Bank Accounts") || descendsFrom(ledger.parent, "Bank OD A/c")
      )
      .map((ledger) => ledger.name);

    if (bankLedgerNames.length > 0) {
      const detailStartedAt = Date.now();
      const filterName = "GajkesariBankStatementLedgerFilter";
      const bankXml = await exportTallyCollection(tallyUrl, {
        collectionName: "Gajkesari Bank Statement Ledger Details",
        tallyType: "Ledger",
        fetchFields: "Name,Parent,GUID,ClosingBalance,IsBillWiseOn,BankName,Bank,BankerName,BankAccountNumber,AccountNumber,BankAccountNo,BankAcNo,AcNumber,IFSCCODE,IFSCODE,IFSC,BankIFSCCODE,BankAccHolderName,BankAccountName,BankAccountHolderName,AccountHolderName",
        companyName,
        formulae: [{ name: filterName, formula: buildRequestedLedgerFormula(bankLedgerNames, ["$Name"]) }],
        filterNames: [filterName],
      });
      timings.bankDetailExportMs = Date.now() - detailStartedAt;
      const detailParseStartedAt = Date.now();
      const detailsByName = new Map(
        parseBankStatementMasterCollection(bankXml, "LEDGER", { bankDetails: true })
          .map((master) => [normalizeLooseName(master.name), master])
      );
      ledgers = ledgers.map((ledger) => ({
        ...ledger,
        ...(detailsByName.get(normalizeLooseName(ledger.name)) || {}),
      }));
      timings.bankDetailParseMs = Date.now() - detailParseStartedAt;
    }
  }
  const stockItems = parseMasterCollection(stockItemXml, "STOCKITEM");
  const units = parseMasterCollection(unitXml, "UNIT");
  const voucherTypes = parseMasterCollection(voucherTypeXml, "VOUCHERTYPE");
  const companies = parseMasterCollection(companyXml, "COMPANY");
  const activeCompany = companies.find(
    (company) => normalizeLooseName(company.name) === normalizeLooseName(companyName)
  ) || companies[0] || null;
  const companyGstin = activeCompany?.gstin || null;
  const companyStateCode =
    String(companyGstin || "").match(/^\d{2}/)?.[0] ||
    gstStateCodeFromName(activeCompany?.raw?.stateName) ||
    null;
  const { gstLedgers, taxLedgers } = classifyTaxLedgers(ledgers);

  return {
    // Keep the requested scope with the result. syncMastersFromTally uses this
    // to avoid sending omitted master types as empty arrays, which would retire
    // a previously-good snapshot for those types on the API.
    requestedMasterTypes: Array.from(requestedMasterTypes),
    timings,
    ledgers,
    groups,
    stockItems,
    units,
    voucherTypes,
    gstLedgers,
    taxLedgers,
    companyProfile: activeCompany ? {
      name: activeCompany.name,
      guid: activeCompany.guid || null,
      gstin: companyGstin,
      stateCode: companyStateCode,
      stateName: activeCompany.raw?.stateName || null,
      countryName: activeCompany.raw?.countryName || null,
    } : {},
  };
}

async function postMastersToBackend(config, payload) {
  const response = await fetch(`${config.apiBase}/api/tally/bridge/masters`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.bridgeToken}`,
    },
    body: JSON.stringify(payload),
  });
  const result = await readJsonResponse(response);

  if (!response.ok) {
    throw new Error(result.error || `Master sync upload failed with HTTP ${response.status}.`);
  }

  return result;
}

async function syncMastersFromTally(config, commandPayload = {}) {
  const companyName = commandPayload.companyName || null;
  const tallyUrl = normalizeTallyUrl(commandPayload.tallyUrl || config.tallyUrl);
  const readiness = await testTally(tallyUrl);

  if (!readiness.tallyReachable) {
    throw new Error(readiness.error || "Tally Prime is not reachable.");
  }

  if (!readiness.companyLoaded) {
    throw new Error(readiness.error || "Tally Prime is reachable, but no company is loaded.");
  }

  const resolvedCompanyName = companyName || readiness.companyName || null;

  const requestedMasterTypes = new Set(
    Array.isArray(commandPayload.requestedMasterTypes)
      ? commandPayload.requestedMasterTypes.map((value) => String(value || "").trim())
      : []
  );
  const masters = await collectTallyMasters(
    {
      ...config,
      tallyUrl,
      companyName: resolvedCompanyName,
    },
    {
      ...commandPayload,
      companyName: commandPayload.companyName || resolvedCompanyName,
    }
  );

  const isFullMasterSync = masters.requestedMasterTypes.length === 0;
  const requestedTypes = new Set(masters.requestedMasterTypes);
  if ((isFullMasterSync || requestedTypes.has("ledger")) && masters.ledgers.length === 0) {
    throw new Error("Tally returned zero ledgers. Open the correct company and try sync again.");
  }

  const masterPayload = {};
  if (isFullMasterSync || requestedTypes.has("ledger")) {
    masterPayload.ledgers = masters.ledgers;
  }
  if (isFullMasterSync || requestedTypes.has("group")) {
    masterPayload.groups = masters.groups;
  }
  if (isFullMasterSync || requestedTypes.has("stock_item")) {
    masterPayload.stockItems = masters.stockItems;
  }
  if (isFullMasterSync || requestedTypes.has("unit")) {
    masterPayload.units = masters.units;
  }
  if (isFullMasterSync || requestedTypes.has("voucher_type")) {
    masterPayload.voucherTypes = masters.voucherTypes;
  }
  // GST and tax ledgers are derived from the Ledger collection. They remain
  // opt-in so a Bank Statements refresh writes only its ledger/group scope.
  if (isFullMasterSync || requestedTypes.has("gst_ledger")) {
    masterPayload.gstLedgers = masters.gstLedgers;
  }
  if (isFullMasterSync || requestedTypes.has("tax_ledger")) {
    masterPayload.taxLedgers = masters.taxLedgers;
  }

  const payload = {
    connectionId: config.connectionId,
    companyName: resolvedCompanyName,
    bridgeVersion: BRIDGE_VERSION,
    masters: masterPayload,
    companyProfile: masters.companyProfile,
  };
  const syncResult = await postMastersToBackend(config, payload);

  return {
    success: true,
    result: {
      syncRunId: syncResult.syncRunId,
      totals: syncResult.totals,
      accepted: syncResult.accepted,
      companyName: payload.companyName,
      bridgeVersion: payload.bridgeVersion,
    },
  };
}

async function testTally(tallyUrl) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TALLY_IMPORT_TIMEOUT_MS);
  try {
    const response = await fetch(tallyUrl, {
      method: "POST",
      // Readiness must always inspect the current Tally session. Supplying
      // SVCURRENTCOMPANY here would test a remembered/requested company and
      // could falsely report it as the active UI company.
      ...buildTallyXmlRequest('<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Function</TYPE><ID>$$CurrentCompany</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES></DESC></BODY></ENVELOPE>'),
      signal: liveReadContext.getStore()?.signal
        ? AbortSignal.any([controller.signal, liveReadContext.getStore().signal]) : controller.signal,
    });

    const text = await readTallyResponse(response);
    const looksLikeXml = /<\?xml|<ENVELOPE|<RESPONSE|<LISTOF/i.test(text);
    const lineError = text.match(/<LINEERROR[^>]*>([\s\S]*?)<\/LINEERROR>/i)?.[1]?.trim() ?? null;
    const status = text.match(/<STATUS[^>]*>([^<]+)<\/STATUS>/i)?.[1]?.trim() ?? null;

    if (!response.ok) {
      return {
        tallyReachable: false,
        companyLoaded: false,
        companyName: null,
        error: `Tally returned HTTP ${response.status}.`,
      };
    }

    if (!looksLikeXml) {
      return {
        tallyReachable: true,
        companyLoaded: false,
        companyName: null,
        error: "Tally responded, but the response was not XML.",
      };
    }

    const possibleCompanyLoaded = !lineError && status !== "0";
    const activeCompanyName = possibleCompanyLoaded
      ? getTagText(text, "RESULT") || extractCompanyName(text)
      : null;
    // The readiness collection can contain ledgers from the first loaded
    // company in a multi-company Tally session. It is not proof that this is
    // the UI-active company. Only $$CurrentCompany is authoritative.
    const companyLoaded = possibleCompanyLoaded && Boolean(activeCompanyName);

    return {
      tallyReachable: true,
      companyLoaded,
      companyName: companyLoaded ? activeCompanyName : null,
      error:
        lineError ??
        (possibleCompanyLoaded && !activeCompanyName
          ? "Tally responded but did not identify the active company."
          : null),
    };
  } catch (error) {
    return {
      tallyReachable: false,
      companyLoaded: false,
      companyName: null,
      error: formatTallyConnectivityError(tallyUrl, error),
    };
  } finally {
    clearTimeout(timeout);
  }
}

const commandLeases = new Map();
const commandClaimReads = new Map();

async function receiveNextCommands(config, limit = MAX_COMMANDS_PER_CYCLE) {
  commandClaimReads.set(config.connectionId,(commandClaimReads.get(config.connectionId)||0)+1);
  try {
  const url = new URL(`${config.apiBase}/api/tally/bridge/commands/next`);
  url.searchParams.set("connectionId", config.connectionId);
  url.searchParams.set("bridgeVersion", BRIDGE_VERSION);
  url.searchParams.set("limit", String(Math.max(1, Math.min(MAX_COMMANDS_PER_CYCLE, limit))));

  const response = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${config.bridgeToken}`,
    },
    // A sleeping/restarting cloud API must not hold the entire connector
    // cycle indefinitely. The live channel can keep serving Tally work while
    // the next heartbeat retries this lightweight command poll.
    signal: AbortSignal.timeout(BACKEND_REQUEST_TIMEOUT_MS),
  });
  const payload = await readJsonResponse(response);

  if (!response.ok) {
    throw new Error(payload.error || `Command poll failed with HTTP ${response.status}.`);
  }

  const commands = Array.isArray(payload.commands) ? payload.commands : payload.command ? [payload.command] : [];
  for (const command of commands) {
    if (command.claimToken) commandLeases.set(command.id, { id: command.id, token: command.claimToken, connectionId: config.connectionId });
  }
  return commands;
  } finally {
    const remaining=(commandClaimReads.get(config.connectionId)||1)-1;
    if(remaining)commandClaimReads.set(config.connectionId,remaining);else commandClaimReads.delete(config.connectionId);
  }
}

async function sendCommandResults(config, entries, concurrency = 10) {
  for (let index = 0; index < entries.length; index += concurrency) {
    await Promise.all(
      entries
        .slice(index, index + concurrency)
        .map(({ command, outcome }) => sendCommandResult(config, command, outcome))
    );
  }
}

async function sendCommandResult(config, command, outcome) {
  if (!outcome.success && commandExecutionContext.getStore()?.writeOutcomeUnknown) {
    outcome = { ...outcome, result: { ...(outcome.result || {}), reconciliationRequired: true, possibleDuplicateInTally: true } };
  }
  const status = outcome.success ? "succeeded" : "failed";
  const error = outcome.error ?? null;
  console.log(`Reporting command ${command.id} as ${status}${error ? `: ${error}` : ""}`);
  // Stop renewing even if the acknowledgement is lost. An uncertain command is
  // then quarantined for readback; it is never silently re-imported.
  commandLeases.delete(command.id);

  const response = await fetch(`${config.apiBase}/api/tally/bridge/commands/${command.id}/result`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.bridgeToken}`,
    },
    body: JSON.stringify({
      connectionId: config.connectionId,
      claimToken: command.claimToken,
      status,
      success: outcome.success,
      result: outcome.result ?? {},
      error,
    }),
    signal: AbortSignal.timeout(BACKEND_REQUEST_TIMEOUT_MS),
  });
  const payload = await readJsonResponse(response);

  if (!response.ok) {
    throw new Error(payload.error || `Command result failed with HTTP ${response.status}: ${JSON.stringify(payload)}`);
  }

  return payload;
}

function safeDocumentPathSegment(value, fallback) {
  const sanitized = String(value || "")
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .replace(/[.\s]+$/g, "")
    .slice(0, 100);
  return sanitized || fallback;
}

async function materializePurchaseSourceDocument(payload) {
  const source = payload?.sourceDocument;
  if (!source || typeof source !== "object") {
    return payload;
  }

  const downloadUrl = String(source.downloadUrl || "").trim();
  const documentId = safeDocumentPathSegment(source.id, "source-document");
  const companyName = safeDocumentPathSegment(payload?.companyName, "Tally company");
  const originalName = safeDocumentPathSegment(source.name, "source-invoice.pdf");
  const fileName = /\.pdf$/i.test(originalName) ? originalName : `${originalName}.pdf`;
  if (!/^https?:\/\//i.test(downloadUrl)) {
    throw new Error("Purchase source document does not have a valid download URL.");
  }

  const response = await fetch(downloadUrl, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) {
    throw new Error(`Purchase source document download failed with HTTP ${response.status}.`);
  }
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (declaredLength > MAX_PURCHASE_SOURCE_PDF_BYTES) {
    throw new Error("Purchase source PDF is larger than the 25 MB connector limit.");
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_PURCHASE_SOURCE_PDF_BYTES) {
    throw new Error("Purchase source PDF is empty or larger than the 25 MB connector limit.");
  }
  if (bytes.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new Error("Purchase source document is not a valid PDF.");
  }

  const sha256 = createHash("sha256").update(bytes).digest("hex").toUpperCase();
  const documentDir = path.join(
    CONFIG_DIR,
    "documents",
    companyName,
    "Purchase",
    documentId
  );
  const documentPath = path.join(documentDir, fileName);
  fs.mkdirSync(documentDir, { recursive: true });

  const existingSha256 = fs.existsSync(documentPath)
    ? createHash("sha256").update(fs.readFileSync(documentPath)).digest("hex").toUpperCase()
    : null;
  if (existingSha256 !== sha256) {
    const temporaryPath = `${documentPath}.${randomUUID()}.tmp`;
    fs.writeFileSync(temporaryPath, bytes, { mode: 0o600 });
    fs.rmSync(documentPath, { force: true });
    fs.renameSync(temporaryPath, documentPath);
  }

  return {
    ...payload,
    sourceDocumentPath: documentPath,
    sourceDocumentName: fileName,
    sourceDocumentSha256: sha256,
    sourceDocumentId: String(source.id || documentId).trim() || documentId,
  };
}

async function assertCommandTarget(config, command) {
  const target = command?.payload?.target;
  if (!target || target.installationId !== config.installationRef || target.sessionGeneration !== config.sessionGeneration || target.connectionId !== config.connectionId) {
    throw new Error("The command targets an old or different connector session. Review it before retrying.");
  }
  // Rendering a previously verified document is not a new Tally read/write.
  if (command.commandType === "get_connector_diagnostics" || command.commandType === "reconnect_live_channel" ||
      command.commandType === "parse_document" ||
      command.commandType === "parse_and_suggest" ||
      command.commandType === "export_debit_note_pdf" ||
      (command.commandType === "create_debit_note" && command.payload?.operation === "export_native_pdf")) return;
  const readiness = await testTally(config.tallyUrl);
  const companies = await fetchAvailableCompanies(config.tallyUrl, readiness.companyName);
  const active = companies.filter((company) => company.isActive);
  if (active.length !== 1 || String(active[0].guid || "").toLowerCase() !== target.companyGuid) {
    throw new Error("The active company GUID does not match this command. Switch Tally to the intended company.");
  }
  return active[0];
}

export async function checkDiscountBeforeImport(tallyUrl, company, payload, dependencies = {}) {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const snapshot = payload.settlementSnapshot;
  if (!company?.guid || company.companyName !== payload.companyName ||
      (payload.sourceProposal?.financialYear && payload.sourceProposal.financialYear !== company.financialYear)) {
    throw new Error("The Tally company or financial year changed. Review the debit note again.");
  }
  // The server already checked this exact snapshot. If counters match, return immediately.
  // If only altVchId/altMstId moved (e.g. Debit Note #2+ in a bulk approval batch),
  // fall through to single-customer recalculation when customer/invoice identity is present.
  if (snapshot) {
    const current = await readTallyChangeCounters(tallyUrl, company.companyName,
      dependencies.exportCollection || exportTallyCollection, company.guid.toLowerCase());
    const sameContext =
      String(snapshot.companyGuid || "").trim().toLowerCase() === String(current.companyGuid || "").trim().toLowerCase() &&
      snapshot.financialYear === company.financialYear &&
      snapshot.asOfDate === today;
    if (sameContext && current.altVchId === snapshot.altVchId && current.altMstId === snapshot.altMstId) {
      return;
    }
    if (!sameContext || !payload.partyLedgerName || !payload.linkedInvoiceNumber) {
      throw new Error("Tally changed after approval. Refresh and review the debit note again.");
    }
  }
  // Older approval paths or post-batch-write rechecks recalculate this customer from Tally.
  const name = payload.partyLedgerName;
  const read = await (dependencies.readBalances || readFollowupBalances)(tallyUrl, company, [name], { cd: true });
  const bucket = read.byLedger[name] || Object.entries(read.byLedger || {}).find(([k]) => normalizeFollowupLookupKey(k) === normalizeFollowupLookupKey(name))?.[1];
  const check = bucket?.settlementCheck;
  const matches = [...(bucket?.openBills || []), ...(bucket?.settledBills || [])]
    .filter(row => normalizeBillRefKey(row.referenceName) === normalizeBillRefKey(payload.linkedInvoiceNumber) && row.invoiceDate === payload.linkedInvoiceDate);
  if (!check?.verified || check.reason || check.credits || matches.length !== 1 || matches[0].invoiceEvidenceAmbiguous) {
    throw new Error(check?.reason || "Review the invoice allocations in Tally before recovering CD.");
  }
  const analysis = analyseCashDiscountNarration({ ...matches[0], today });
  if (!isCashDiscountRecoveryStatus(analysis.deterministicStatus) ||
      Math.round(Number(payload.amount) * 100) !== Math.round(analysis.reversalPlan?.totalReversalRequired * 100)) {
    throw new Error("The payment or recovery amount changed. Review the invoice again.");
  }
}

async function runCommand(config, command, options = {}) {
  return commandExecutionContext.run({ config, command }, () => executeCommand(config, command, options));
}

async function executeCommand(config, command, options = {}) {
  if (!command) return;
  let activeCompany;
  try {
    activeCompany = await assertCommandTarget(config, command);
    if (command.commandType === "create_debit_note" && command.payload.operation !== "export_native_pdf" &&
        (command.payload.settlementSnapshot || command.payload.linkedInvoiceNumber || /^cash_discount_/.test(command.payload.reasonCode || ""))) {
      await checkDiscountBeforeImport(config.tallyUrl, activeCompany, command.payload);
    }
  } catch (error) {
    await sendCommandResult(config, command, { success: false, error: error.message, result: { beforeExecution: true } });
    return;
  }

  if (command.commandType === "get_connector_diagnostics" || command.commandType === "reconnect_live_channel") {
    let result;
    try {
      if (!options.connectorSupport) throw new Error("Start the paired connector to use remote support.");
      result = await options.connectorSupport(command);
    } catch (error) {
      await sendCommandResult(config, command, { success: false, error: error.message });
      return;
    }
    await sendCommandResult(config, command, { success: true, result });
    return;
  }

  if (command.commandType === "parse_document") {
    try {
      const parsed = await parseDocumentLocal(command.payload || {});
      await sendCommandResult(config, command, { success: true, result: parsed });
      console.log(`Command ${command.id} completed: document parsed locally as ${parsed.outputFormat}.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? "Document parsing failed.");
      await sendCommandResult(config, command, {
        success: false,
        result: { processing: "local", ocrUsed: false, code: error?.code || "parse_failed" },
        error: message,
      });
      console.log(`Command ${command.id} failed: ${message}`);
    }
    return;
  }

  if (command.commandType === "parse_and_suggest") {
    try {
      await connectorPipelineWarmupPromise?.catch(() => {});
      const result = await parseDocumentAndSuggestLedgers(command.payload || {}, {
        appUserDataPath: options.appUserDataPath,
        baseDir: options.localMatchingBaseDir,
        embedTexts: options.embedTexts || ((inputs) => requestBridgeSemanticEmbeddings(config, inputs)),
      });
      await sendCommandResult(config, command, { success: true, result });
      console.log(`Command ${command.id} completed: parsed ${result.transactions.length} transaction(s) and retrieved vector candidates.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? "Document parsing and ledger retrieval failed.");
      await sendCommandResult(config, command, {
        success: false,
        result: { processing: "local", searchMode: "vector_only", code: error?.code || "parse_and_suggest_failed" },
        error: message,
      });
      console.log(`Command ${command.id} failed: ${message}`);
    }
    return;
  }

  if (command.commandType === "sync_masters") {
    try {
      const outcome = await syncMastersFromTally(config, command.payload);
      await sendCommandResult(config, command, outcome);
      const totals = outcome.result?.totals || {};
      console.log(
        `Command ${command.id} completed: synced ledgers=${totals.ledger ?? 0}, gstLedgers=${totals.gst_ledger ?? 0}.`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? "Master sync failed.");
      await sendCommandResult(config, command, {
        success: false,
        result: {},
        error: message,
      });
      console.log(`Command ${command.id} failed: ${message}`);
    }
    return;
  }

  if (command.commandType === "fetch_bank_ledgers") {
    try {
      const outcome = await fetchBankLedgersFromTally(config, command.payload);
      await sendCommandResult(config, command, outcome);
      const count = Object.values(outcome.result?.byCompany || {}).reduce(
        (total, ledgers) => total + (Array.isArray(ledgers) ? ledgers.length : 0),
        0
      );
      console.log(`Command ${command.id} completed: fetched ${count} bank ledger(s).`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? "Bank ledger fetch failed.");
      await sendCommandResult(config, command, {
        success: false,
        result: {},
        error: message,
      });
      console.log(`Command ${command.id} failed: ${message}`);
    }
    return;
  }

  if (command.commandType === "alter_ledger") {
    const xml = buildAlterLedgerXml(command.payload, command.payload?.companyName || null);
    const outcome = await invokeTallyXml(config.tallyUrl, xml);
    await sendCommandResult(config, command, outcome);
    console.log(
      outcome.success
        ? `Command ${command.id} completed: ledger altered.`
        : `Command ${command.id} failed: ${outcome.error || "Tally returned an error."}`
    );
    return;
  }

  if (command.commandType === "create_ledger") {
    const xml = buildCreateLedgerXml(command.payload, command.payload?.companyName || null);
    const outcome = await invokeTallyXml(config.tallyUrl, xml);
    await sendCommandResult(config, command, {
      ...outcome,
      result: {
        ...(outcome.result || {}),
        requestXml: previewXml(xml),
        ledgerName: command.payload?.name,
        parentName: command.payload?.parentName,
      },
    });
    console.log(
      outcome.success
        ? `Command ${command.id} completed: ledger created.`
        : `Command ${command.id} failed: ${outcome.error || "Tally returned an error."}`
    );
    return;
  }

  if (command.commandType === "fetch_customer_open_bills") {
    try {
      const outcome = command.payload.queryPurpose === "cd_balances"
        ? { success: true, result: await readFollowupBalances(config.tallyUrl, activeCompany, command.payload.ledgerNames, { cd: true }) }
        : await fetchCustomerOpenBillsFromTally(config, command.payload);
      await sendCommandResult(config, command, outcome);
      const fetchedLedgerCount = Array.isArray(outcome.result?.ledgerNames) ? outcome.result.ledgerNames.length : 1;
      console.log(
        `Command ${command.id} completed: fetched open bills for ${fetchedLedgerCount} party ledger(s).`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? "Open bill fetch failed.");
      await sendCommandResult(config, command, {
        success: false,
        result: {},
        error: message,
      });
      console.log(`Command ${command.id} failed: ${message}`);
    }
    return;
  }

  if (command.commandType === "verify_bank_transaction") {
    try {
      const outcome = await verifyBankTransactionInTally(config, command.payload);
      await sendCommandResult(config, command, {
        ...outcome,
        result: {
          ...(outcome.result || {}),
          transactionId: command.payload?.transactionId,
          sourceBankTransactionId: command.payload?.transactionId,
        },
      });
      console.log(
        outcome.result?.verificationStatus === "found"
          ? `Command ${command.id} completed: outgoing bank payment found in Tally.`
          : outcome.result?.verificationStatus === "ambiguous"
            ? `Command ${command.id} completed: outgoing bank payment needs review.`
            : `Command ${command.id} completed: outgoing bank payment missing in Tally.`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? "Bank transaction verification failed.");
      await sendCommandResult(config, command, {
        success: false,
        result: {
          commandPayload: command.payload ?? {},
          transactionId: command.payload?.transactionId,
          sourceBankTransactionId: command.payload?.transactionId,
        },
        error: message,
      });
      console.log(`Command ${command.id} failed: ${message}`);
    }
    return;
  }

  if (command.commandType === "create_purchase_voucher") {
    try {
      const live = await testTally(config.tallyUrl);
      const requestedCompany = String(command.payload?.companyName || "").trim();
      if (!live.tallyReachable || !live.companyLoaded) {
        throw new Error(live.error || "TallyPrime is not ready for Purchase voucher creation.");
      }
      if (
        requestedCompany &&
        normalizeLooseName(requestedCompany) !== normalizeLooseName(live.companyName)
      ) {
        throw new Error(`Tally is currently open to ${live.companyName || "another company"}. Switch to ${requestedCompany} before posting.`);
      }

      const purchasePayload = await materializePurchaseSourceDocument(command.payload);
      const posted = await postPurchaseVoucher(
        config.tallyUrl,
        purchasePayload,
        requestedCompany || live.companyName || config.companyName
      );
      await sendCommandResult(config, command, {
        ...posted.outcome,
        result: {
          ...(posted.outcome.result || {}),
          postingId: command.payload?.postingId,
          caseId: command.payload?.caseId,
          revision: command.payload?.revision,
          idempotencyKey: command.payload?.idempotencyKey,
          sourceDocumentAttached: Boolean(purchasePayload.sourceDocumentPath),
          sourceDocumentName: purchasePayload.sourceDocumentName || null,
          sourceDocumentSha256: purchasePayload.sourceDocumentSha256 || null,
        },
      });
      console.log(
        posted.outcome.success
          ? `Command ${command.id} completed: Purchase voucher verified in Tally.`
          : `Command ${command.id} needs correction: ${posted.outcome.error || "Purchase voucher verification failed."}`
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? "Purchase voucher creation failed.");
      await sendCommandResult(config, command, {
        success: false,
        result: {
          postingId: command.payload?.postingId,
          caseId: command.payload?.caseId,
          revision: command.payload?.revision,
          idempotencyKey: command.payload?.idempotencyKey,
        },
        error: message,
      });
      console.log(`Command ${command.id} failed: ${message}`);
    }
    return;
  }

  if (command.commandType === "post_bank_voucher") {
    let xml = null;
    try {
      const posted = await postBankVoucher(
        config.tallyUrl,
        command.payload,
        command.payload?.companyName || null
      );
      xml = posted.xml;
      const outcome = posted.outcome;
      await sendCommandResult(config, command, {
        ...outcome,
        result: {
          ...(outcome.result || {}),
          requestXml: xml ? previewXml(xml) : null,
          retriedWithLegacyHeader: posted.retriedWithLegacyHeader,
          transactionId: command.payload?.transactionId,
          voucherId: outcome.result?.voucherId || command.payload?.referenceNumber || command.id,
        },
      });
      console.log(
        outcome.success
          ? outcome.result?.alreadyInTally
            ? `Command ${command.id} completed: bank transaction already existed in Tally.`
            : `Command ${command.id} completed: bank voucher posted.`
          : `Command ${command.id} failed: ${outcome.error || "Tally returned an error."}`
      );
      if (!outcome.success) {
        console.log(`Command ${command.id} Tally request XML: ${previewXml(xml)}`);
      }
    } catch (error) {
      const message =
        error?.name === "AbortError"
          ? "Tally did not respond within 30 seconds while posting the bank voucher."
          : error instanceof Error
            ? error.message
            : String(error ?? "Bank voucher posting failed.");
      await sendCommandResult(config, command, {
        success: false,
        error: message,
        result: {
          requestXml: xml ? previewXml(xml) : null,
          commandPayload: command.payload ?? {},
          transactionId: command.payload?.transactionId,
          voucherId: command.payload?.referenceNumber || command.id,
        },
      });
      console.log(`Command ${command.id} failed: ${message}`);
    }
    return;
  }

  if (
    command.commandType === "export_debit_note_pdf" ||
    (command.commandType === "create_debit_note" && command.payload?.operation === "export_native_pdf")
  ) {
    try {
      const companyName = command.payload?.companyName || null;
      if (!companyName) {
        throw new Error("The native PDF export command is missing the Tally company name.");
      }
      const voucher = voucherFromConfirmedDebitNotePayload(command.payload);
      const exportedPdf = await exportNativeDebitNotePdf(
        companyName,
        voucher,
        command.payload?.partyLedgerName,
        options.renderTallyPrintToPdf
      );
      await sendCommandResult(config, command, {
        success: true,
        result: {
          proposalId: command.payload?.proposalId,
          companyName,
          voucherId: voucher.masterId,
          voucherGuid: voucher.guid || null,
          voucherNumber: voucher.voucherNumber,
          voucherDate: normalizeDateForCompare(voucher.effectiveDate || voucher.date),
          openReferenceName: voucher.reference || null,
          voucherReference: voucher.reference || null,
          voucherAlterId: voucher.alterId || null,
          voucherType: voucher.voucherType,
          partyLedgerName: debitNotePartyName(voucher, command.payload?.partyLedgerName),
          amount: debitNoteVoucherAmount(voucher),
          ...exportedPdf,
        },
      });
      console.log(`Command ${command.id} completed: native Tally Debit Note PDF exported.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? "Native Tally PDF export failed.");
      await sendCommandResult(config, command, {
        success: false,
        error: message,
        result: {
          proposalId: command.payload?.proposalId,
          companyName: command.payload?.companyName || null,
        },
      });
      console.log(`Command ${command.id} failed: ${message}`);
    }
    return;
  }

  if (command.commandType === "create_debit_note") {
    const outcome = await postAndVerifyDebitNote(config.tallyUrl, command.payload, postDebitNote, resolveDebitNoteVoucher, { checkExisting: true });
    await sendCommandResult(config, command, outcome);
    return;
  }

  if (command.commandType === "adjust_customer_advance") {
    let xml = null;
    try {
      const posted = await postCustomerAdvanceAdjustment(
        config.tallyUrl,
        command.payload,
        command.payload?.companyName || null
      );
      xml = posted.xml;
      const outcome = posted.outcome;
      await sendCommandResult(config, command, {
        ...outcome,
        result: {
          ...(outcome.result || {}),
          requestXml: previewXml(xml),
          sourceBankTransactionId: command.payload?.sourceBankTransactionId,
          voucherId: command.payload?.referenceNumber || command.id,
        },
      });
      console.log(
        outcome.success
          ? `Command ${command.id} completed: customer advance adjusted.`
          : `Command ${command.id} failed: ${outcome.error || "Tally returned an error."}`
      );
      if (!outcome.success) {
        console.log(`Command ${command.id} Tally request XML: ${previewXml(xml)}`);
      }
    } catch (error) {
      const message =
        error?.name === "AbortError"
          ? "Tally did not respond within 30 seconds while adjusting the customer advance."
          : error instanceof Error
            ? error.message
            : String(error ?? "Customer advance adjustment failed.");
      await sendCommandResult(config, command, {
        success: false,
        error: message,
        result: {
          requestXml: xml ? previewXml(xml) : null,
          commandPayload: command.payload ?? {},
          sourceBankTransactionId: command.payload?.sourceBankTransactionId,
          voucherId: command.payload?.referenceNumber || command.id,
        },
      });
      console.log(`Command ${command.id} failed: ${message}`);
    }
    return;
  }

  await sendCommandResult(config, command, {
    success: false,
    result: {},
    error: `Unsupported command type: ${command.commandType}`,
  });
}

async function pairBridge(args) {
  const apiBase = normalizeBaseUrl(args["api-base"]);
  const connectionId = required(args["connection-id"], "connection-id");
  const pairingCode = required(args["pairing-code"], "pairing-code");
  const controlToken = required(args["control-token"], "control-token");
  const tallyUrl = normalizeTallyUrl(args["tally-url"]);
  const bridgeName = args["bridge-name"] || os.hostname() || "Tally Bridge";
  const bridgeMachineId = args["bridge-machine-id"] || createMachineId();
  const bridgeMachineName = os.hostname() || "This computer";
  const readiness = await testTally(tallyUrl);
  const detectedCompanyName = readiness.companyName;

  const response = await fetch(`${apiBase}/api/tally/connections/${connectionId}/pair`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      pairingCode,
      controlToken,
      bridgeName,
      bridgeVersion: BRIDGE_VERSION,
      bridgeMachineId,
      bridgeMachineName,
      companyName: detectedCompanyName,
      tallyReachable: readiness.tallyReachable,
      companyLoaded: readiness.companyLoaded,
    }),
  });
  const payload = await readJsonResponse(response);

  if (!response.ok || !payload.bridgeToken) {
    throw new Error(payload.error || `Pairing failed with HTTP ${response.status}.`);
  }

  writeConfig({
    apiBase,
    connectionId,
    installationRef: payload.connection?.installationRef,
    sessionGeneration: payload.connection?.sessionGeneration,
    bridgeToken: payload.bridgeToken,
    tallyUrl,
    bridgeName,
    bridgeVersion: BRIDGE_VERSION,
    bridgeMachineId,
    bridgeMachineName,
  });

  console.log("Tally bridge paired successfully.");
  console.log(`Config saved to ${CONFIG_PATH}`);
}

async function sendHeartbeat(config, testResult, availableCompanies = []) {
  const response = await fetch(`${config.apiBase}/api/tally/bridge/heartbeat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.bridgeToken}`,
    },
    body: JSON.stringify({
      connectionId: config.connectionId,
      tallyUrl: config.tallyUrl,
      bridgeVersion: BRIDGE_VERSION,
      bridgeMachineId: config.bridgeMachineId,
      bridgeMachineName: config.bridgeMachineName || os.hostname() || "This computer",
      ...testResult,
      companyName: testResult.companyName ?? null,
      companies: availableCompanies,
    }),
    signal: AbortSignal.timeout(BACKEND_REQUEST_TIMEOUT_MS),
  });
  const payload = await readJsonResponse(response);

  if (!response.ok) {
    const error = new Error(payload.error || `Heartbeat failed with HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }

  return payload;
}

async function runOnce(config, options = {}, executeExclusive = null) {
  // A verified Debit Note document needs the already-confirmed voucher fields
  // and the local PDF renderer, not a fresh Tally HTTP call. Claim and finish
  // it before a slow/unreachable Tally heartbeat can hold the customer send
  // flow hostage for a minute.
  const deferredCommands = [];
  try {
    const claimedCommands = options.skipCommandPolling ? [] : await receiveNextCommands(config);
    for (const command of claimedCommands) {
      const isVerifiedDebitNotePdf =
        command.commandType === "export_debit_note_pdf" ||
        (command.commandType === "create_debit_note" && command.payload?.operation === "export_native_pdf");
      if (isVerifiedDebitNotePdf) {
        await runCommand(config, command, options);
      } else {
        deferredCommands.push(command);
      }
    }
  } catch (commandError) {
    emitLog(options, "error", commandError instanceof Error ? commandError.message : String(commandError));
  }

  const runTallyTask = (task) => executeExclusive
    ? executeExclusive(task, "background")
    : task();
  const readinessCache = options.tallyReadinessCache || null;
  const cachedReadinessIsFresh =
    readinessCache?.result &&
    Date.now() - Number(readinessCache.fetchedAt || 0) < TALLY_HEARTBEAT_PROBE_INTERVAL_MS;
  const result = cachedReadinessIsFresh
    ? readinessCache.result
    : await runTallyTask(() => testTally(config.tallyUrl));
  if (readinessCache && !cachedReadinessIsFresh) {
    readinessCache.result = result;
    readinessCache.fetchedAt = Date.now();
  }
  result.observedAt = new Date(readinessCache?.fetchedAt || Date.now()).toISOString();
  const companyCache = options.companyHeartbeatCache || null;
  const cacheIsFresh =
    companyCache &&
    companyCache.activeCompanyName === (result.companyName || null) &&
    Date.now() - Number(companyCache.fetchedAt || 0) < 60_000;
  const availableCompanies = result.tallyReachable
    ? cacheIsFresh
      ? companyCache.companies
      : await runTallyTask(() => fetchAvailableCompanies(config.tallyUrl, result.companyName))
    : [];
  if (companyCache && result.tallyReachable && !cacheIsFresh) {
    companyCache.activeCompanyName = result.companyName || null;
    companyCache.companies = availableCompanies;
    companyCache.fetchedAt = Date.now();
  }
  const heartbeat = await sendHeartbeat(config, result, availableCompanies);
  const company = result.companyName ? ` Company: ${result.companyName}.` : "";
  const companyList =
    availableCompanies.length > 0
      ? ` Companies: ${availableCompanies.map((entry) => entry.companyName).join(", ")}.`
      : "";
  const error = result.error ? ` Error: ${result.error}` : "";
  console.log(
    `Heartbeat sent. Tally reachable: ${result.tallyReachable}. Company loaded: ${result.companyLoaded}.${company}${companyList}${error}`
  );

  try {
    await processClaimedCommands(config, deferredCommands, options, executeExclusive);
  } catch (commandError) {
    console.error(commandError instanceof Error ? commandError.message : commandError);
  }

  return {
    result,
    connection: heartbeat?.connection ?? null,
    timestamp: new Date().toISOString(),
    heartbeat,
  };
}

function tallyLiveGatewayUrl(config) {
  const configured = String(process.env.TALLY_LIVE_GATEWAY_URL || process.env.CASH_DISCOUNT_GATEWAY_URL || "").trim();
  if (configured) return configured;
  const url = new URL(config.apiBase);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (["localhost", "127.0.0.1"].includes(url.hostname)) {
    url.port = "3002";
    url.pathname = "/";
  } else {
    url.pathname = "/cash-discount-live";
  }
  url.search = "";
  url.hash = "";
  return url.toString();
}

function createExclusiveScheduler(options = {}) {
  let active = false;
  let activePriority = null;
  let stopped = false;
  const priorityOrder = ["posting", "preflight", "matching", "interactive", "manual", "background"];
  const queues = new Map(priorityOrder.map((name) => [name, []]));

  const scheduleNext = () => {
    if (active || stopped) return;
    let nextPriority = null;
    let entry = null;
    for (const name of priorityOrder) {
      const queue = queues.get(name);
      if (queue.length) {
        nextPriority = name;
        entry = queue.shift();
        break;
      }
    }
    if (!entry) return;
    active = true;
    activePriority = nextPriority;
    Promise.resolve()
      .then(entry.task)
      .then(entry.resolve, entry.reject)
      .finally(() => {
        active = false;
        activePriority = null;
        scheduleNext();
      });
  };

  const execute = (task, priority = "background", lifecycle = {}) => new Promise((resolve, reject) => {
    if (stopped || options.isStopped?.()) {
      reject(new Error("The connector has stopped."));
      return;
    }
    const normalizedPriority = queues.has(priority) ? priority : "background";
    const queue = queues.get(normalizedPriority);
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      lifecycle.signal?.removeEventListener("abort", cancel);
    };
    const entry = {
      task: () => {
        cleanup();
        lifecycle.signal?.throwIfAborted();
        if (lifecycle.deadlineAt && Date.now() >= lifecycle.deadlineAt) throw new Error("Live Tally request deadline exceeded.");
        return task();
      },
      resolve,
      reject: (error) => { cleanup(); reject(error); },
    };
    const cancel = () => {
      const index = queue.indexOf(entry);
      if (index < 0) return;
      queue.splice(index, 1);
      entry.reject(new Error("Live Tally request cancelled before execution."));
    };
    if (lifecycle.signal?.aborted) { entry.reject(new Error("Live Tally request cancelled.")); return; }
    lifecycle.signal?.addEventListener("abort", cancel, { once: true });
    if (normalizedPriority !== "background") {
      timer = setTimeout(() => {
        const index = queue.indexOf(entry);
        if (index < 0) return;
        queue.splice(index, 1);
        entry.reject(new Error("Tally is busy. This request waited 60 seconds; try again when the current operation finishes."));
      }, Math.min(60_000, Math.max(1, (lifecycle.deadlineAt || Infinity) - Date.now())));
    }
    queue.push(entry);
    scheduleNext();
  });

  execute.stop = () => {
    stopped = true;
    const error = new Error("The connector has stopped.");
    for (const entry of priorityOrder.flatMap((name) => queues.get(name).splice(0))) {
      entry.reject(error);
    }
  };
  execute.hasPendingInteractive = () => priorityOrder
    .filter((name) => name !== "background")
    .some((name) => queues.get(name).length > 0);
  execute.isInteractiveActive = () => active && activePriority !== "background";
  execute.isBusy = () => active;
  return execute;
}

function startTallyLiveChannel(config, executeExclusive, options = {}) {
  let socket = null;
  let reconnectTimer = null;
  let stopped = false;
  let failedAttempts = 0;
  let replacedUntil = 0;
  let watchdog = null;
  const operations = new Map();
  const observation = { state: "disconnected", gatewayHost: null, lastAttemptAt: null,
    lastAuthenticatedAt: null, lastCloseCode: null, lastError: null };

  const log = (level, message) => emitLog(options, level, message);
  const send = (payload) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
  };
  // Retry quickly at first (a server restart is back within seconds), then
  // back off so a gateway that is down does not get hammered. A connector that a
  // newer one replaced waits longer, so two copies do not keep kicking each other.
  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    const delay = Math.max(Math.min(3000 * 2 ** Math.min(failedAttempts, 2), 12000), replacedUntil - Date.now());
    failedAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    reconnectTimer.unref?.();
  };
  // The gateway pings every 30 s. A link that has gone quiet for longer (a router
  // restart, a laptop that slept) can look open while being dead, so drop it and
  // reconnect. The same check covers a connection attempt that never finishes.
  const armWatchdog = (attemptSocket, ms) => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      if (socket !== attemptSocket || stopped) return;
      log("error", "Live Tally channel went quiet; reconnecting.");
      attemptSocket.terminate();
    }, ms);
    watchdog.unref?.();
  };

  const handleOperation = async (message) => {
    const requestId = String(message.requestId || "").trim();
    const operation = String(message.operation || "");
    if (!requestId) return;
    if (operations.has(requestId)) return;
    const controller = new AbortController();
    operations.set(requestId, controller);
    const deadlineAt = Math.min(Number(message.deadlineAt) || Infinity, Date.now() + 240_000);
    const deadlineTimer = setTimeout(() => controller.abort(), Math.max(1, deadlineAt - Date.now()));
    let phase = "Waiting for Tally";
    const onProgress = (message) => { phase = message; send({ type: "progress", requestId, message }); };
    const progressTimer = setInterval(() => onProgress(`${phase.replace(/ \(\d+s\)$/, "")} (${Math.floor((Date.now() - operationStartedAt) / 1000)}s)`), 2000);
    const operationStartedAt = Date.now();
    let lockWaitMs = 0;
    let executionStartedAt = operationStartedAt;
    log("info", `Live operation started: ${operation} (${requestId}).`);
    try {
      const lockRequestedAt = Date.now();
      const data = await executeExclusive(() => liveReadContext.run({ signal: controller.signal }, async () => {
        lockWaitMs = Date.now() - lockRequestedAt;
        executionStartedAt = Date.now();
        onProgress("Reading Tally data");
        if (operation === "company_check") {
          const readiness = await testTally(config.tallyUrl);
          return { ...readiness, activeCompany: readiness.companyName, selectedCompany: readiness.companyName,
            companies: await fetchAvailableCompanies(config.tallyUrl, readiness.companyName) };
        }
        if (!message.target || message.target.installationId !== config.installationRef || message.target.sessionGeneration !== config.sessionGeneration) {
          throw new Error("This request targets a different connector session. Reconnect with the latest installer.");
        }
        const assertCompany = async () => {
          controller.signal.throwIfAborted();
          const readiness = await testTally(config.tallyUrl);
          const companies = await fetchAvailableCompanies(config.tallyUrl, readiness.companyName);
          const active = companies.filter((company) => company.isActive);
          if (active.length !== 1 || String(active[0].guid || "").trim().toLowerCase() !== message.target.companyGuid) {
            throw new Error("The active Tally company changed. Select the intended company and check again.");
          }
          return active[0];
        };
        if (operation === "local_ledger_catalogue") {
          const db = loadLocalDb({ appUserDataPath: options.appUserDataPath, baseDir: options.localMatchingBaseDir });
          const catalogue = getLocalMasterCatalogue(db, {
            companyName: message.companyName,
            companyGuid: message.target.companyGuid,
          });
          if (!catalogue) throw new Error("The connector has no local ledger catalogue for this company. Open Ledger matching and update ledgers first.");
          return { source: "connector_local_db", ...catalogue };
        }
        const activeCompany = await assertCompany();
        if (operation === "bank_ledgers") {
          const outcome = await fetchBankLedgersFromTally(config, {
            companyNames: message.companyNames,
            companyName: message.companyName,
          });
          await assertCompany();
          return outcome.result || outcome;
        }
        if (operation === "ledger_masters") {
          const operationStartedAt = Date.now();
          const requestedMasterTypes =
            Array.isArray(message.payload?.requestedMasterTypes) && message.payload.requestedMasterTypes.length > 0
              ? message.payload.requestedMasterTypes
              : ["ledger", "group"];
          const requestedProfile = String(message.payload?.fieldProfile || "").trim();
          const isCollectionsMasterRead = requestedProfile === "collections";
          const isBankStatementMasterRead =
            !isCollectionsMasterRead &&
            requestedMasterTypes.length === 2 &&
            requestedMasterTypes.includes("ledger") &&
            requestedMasterTypes.includes("group") &&
            message.payload?.persistSnapshot !== true;
          const resolvedFieldProfile = requestedProfile || (isBankStatementMasterRead ? "bank_statement" : "");
          const cacheKey = JSON.stringify([message.target.installationId, message.target.companyGuid,
            message.target.sessionGeneration, [...requestedMasterTypes].sort(), resolvedFieldProfile]);
          const cached = liveMasterCache.get(cacheKey);
          const canCacheMasters = message.payload?.persistSnapshot !== true;
          const cacheable = canCacheMasters && message.payload?.forceRefresh !== true;
          let currentAltMstId = null;
          if (canCacheMasters && isCollectionsMasterRead) {
            try {
              const counters = await readTallyChangeCounters(normalizeTallyUrl(config.tallyUrl), activeCompany.companyName, exportTallyCollection, message.target.companyGuid);
              currentAltMstId = counters.altMstId;
            } catch { /* fall through to TTL check */ }
          }
          const cacheHit = Boolean(
            cacheable && cached && (
              (isCollectionsMasterRead && currentAltMstId !== null && cached.altMstId === currentAltMstId) ||
              (!isCollectionsMasterRead && Date.now() - cached.fetchedAt < 15_000)
            )
          );
          const masters = cacheHit ? cached.masters : await collectTallyMasters(config, {
            companyName: message.companyName,
            requestedMasterTypes,
            fieldProfile: resolvedFieldProfile,
          });
          if (canCacheMasters && !cacheHit) {
            if (liveMasterCache.size >= 4) liveMasterCache.delete(liveMasterCache.keys().next().value);
            liveMasterCache.set(cacheKey, { masters, fetchedAt: Date.now(), altMstId: currentAltMstId });
          }
          const requestedTypes = new Set(requestedMasterTypes);
          const masterPayload = {};
          if (requestedTypes.has("ledger")) masterPayload.ledgers = masters.ledgers;
          if (requestedTypes.has("group")) masterPayload.groups = masters.groups;
          if (requestedTypes.has("stock_item")) masterPayload.stockItems = masters.stockItems;
          if (requestedTypes.has("unit")) masterPayload.units = masters.units;
          if (requestedTypes.has("voucher_type")) masterPayload.voucherTypes = masters.voucherTypes;
          if (requestedTypes.has("gst_ledger")) masterPayload.gstLedgers = masters.gstLedgers;
          if (requestedTypes.has("tax_ledger")) masterPayload.taxLedgers = masters.taxLedgers;
          // Interactive ledger reads must remain local and fast. Persisting a
          // 12k+ master snapshot here blocked the browser for about a minute
          // and could disconnect the live socket. Explicit sync_masters
          // commands still use syncMastersFromTally and persist the snapshot.
          let syncRunId = null;
          if (message.payload?.persistSnapshot === true) {
            const syncResult = await postMastersToBackend(config, {
              connectionId: config.connectionId,
              companyName: message.companyName || config.companyName || null,
              bridgeVersion: BRIDGE_VERSION,
              masters: masterPayload,
              companyProfile: masters.companyProfile,
              requestedMasterTypes: masters.requestedMasterTypes,
            });
            syncRunId = syncResult.syncRunId || null;
          }
          log(
            "info",
            `Live ledger fetch completed in ${Date.now() - operationStartedAt} ms (${masters.ledgers.length} ledgers, ${masters.groups.length} groups, lock ${lockWaitMs} ms, phases ${JSON.stringify(masters.timings || {})}, persistence ${message.payload?.persistSnapshot === true ? "enabled" : "skipped"}).`
          );
          const responseLedgers = isBankStatementMasterRead
            ? masters.ledgers.map((master) => toBankStatementLiveMaster(master, "ledger"))
            : isCollectionsMasterRead
              ? masters.ledgers.map((master) => toCollectionsLiveMaster(master, "ledger"))
              : masters.ledgers;
          const responseGroups = isBankStatementMasterRead
            ? masters.groups.map((master) => toBankStatementLiveMaster(master, "group"))
            : isCollectionsMasterRead
              ? masters.groups.map((master) => toCollectionsLiveMaster(master, "group"))
              : masters.groups;
          const response = {
            source: "live_tally",
            companyName: message.companyName,
            fetchedAt: new Date().toISOString(),
            syncRunId,
            timings: { lockWaitMs, ...(masters.timings || {}), totalMs: Date.now() - lockRequestedAt },
            ledgers: responseLedgers,
            groups: responseGroups,
            stockItems: masters.stockItems,
            units: masters.units,
            companyProfile: masters.companyProfile,
          };
          // Bank Statements and Collections consume the top-level ledgers/groups.
          // Do not add the legacy nested copy here: it doubled an already-large
          // 12k row WebSocket message and caused Heroku to terminate the live socket.
          if (!isBankStatementMasterRead && !isCollectionsMasterRead) {
            response.masters = {
              ledgers: responseLedgers,
              groups: responseGroups,
              stockItems: masters.stockItems,
              units: masters.units,
            };
          }
          if (!isCollectionsMasterRead) await assertCompany();
          return response;
        }
        if (operation === "verify_bank_transaction") {
          const outcome = await reconcileBankTransactionsInTally(config, message.payload || {});
          await assertCompany();
          return outcome.result || outcome;
        }
        if (operation === "match_bank_statement") {
          const outcome = await matchBankStatementInTally(config, message.payload || {}, {
            signal: controller.signal,
            assertCompany,
            onProgress,
            onPartialResult: (data) => send({ type: "partial_result", requestId, data }),
            voucherProvider: refreshCachedBankVouchers,
            appUserDataPath: options.appUserDataPath,
            localMatchingBaseDir: options.localMatchingBaseDir,
            companyGuid: message.target?.companyGuid || null,
          });
          await assertCompany();
          return outcome.result || outcome;
        }
        if (operation === "fetch_customer_open_bills") {
          const payload = message.payload || {};
          const companyScan = payload.queryStrategy === "company_scan";
          const tallyUrl = normalizeTallyUrl(config.tallyUrl);
          const financialYear = payload.financialYear || message.financialYear;
          if (["followup_balances", "cd_balances"].includes(payload.queryPurpose)) {
            if (financialYear && financialYear !== activeCompany.financialYear) {
              throw new Error("Select the same financial year in Tally and Collections.");
            }
            const result = await readFollowupBalances(tallyUrl, {
              ...activeCompany, guid: message.target.companyGuid,
            }, companyScan ? payload.scopeLedgerNames : payload.ledgerNames, {
              signal: controller.signal, onProgress, cd: payload.queryPurpose === "cd_balances",
            });
            await assertCompany();
            if (companyScan && options.customerDues?.recordExternalCheck) {
              const buckets = Object.values(result?.byLedger || {});
              const openBills = buckets.reduce((sum, b) => sum + (Array.isArray(b?.openBills) ? b.openBills.length : 0), 0);
              options.customerDues.recordExternalCheck(
                { ...activeCompany, guid: String(message.target.companyGuid || "").trim().toLowerCase(), tallyUrl },
                { checkedAt: result?.checkedAt, customers: buckets.length, openBills }
              );
            }
            return result;
          }
          if (companyScan && options.customerDues && payload.queryPurpose !== "bank_statement_match" &&
              !payload.asOfDate && !payload.dateTo && !payload.dateFrom &&
              !payload.tallyUrl && (!financialYear || financialYear === activeCompany.financialYear) &&
              normalizeLooseName(payload.companyName) === normalizeLooseName(activeCompany.companyName)) {
            const names = uniquePayloadLedgerNames({ ledgerNames: payload.scopeLedgerNames });
            if (names.length > 0) {
              const prepared = await options.customerDues.read({
                ...activeCompany, guid: message.target.companyGuid, tallyUrl,
              }, names, () => readTallyChangeCounters(tallyUrl, activeCompany.companyName, exportTallyCollection, message.target.companyGuid))
                .catch(() => null);
              if (prepared) {
                await assertCompany();
                onProgress("Using prepared customer dues");
                return prepared;
              }
            }
          }
          const outcome = companyScan
            ? await fetchCompanyOpenBillsScan(config, payload, { signal: controller.signal, onProgress })
            : await fetchCustomerOpenBillsFromTally(config, message.payload || {}, { signal: controller.signal, onProgress });
          await assertCompany();
          return outcome.result || outcome;
        }
        throw new Error("Unsupported live Tally operation.");
      }), operation === "verify_bank_transaction"
        ? "preflight"
        : operation === "match_bank_statement"
          ? "matching"
          : "interactive", { signal: controller.signal, deadlineAt });
      controller.signal.throwIfAborted();
      const executionMs = Date.now() - executionStartedAt;
      if (data && typeof data === "object") {
        data.liveTimings = {
          ...(data.liveTimings || {}),
          lockWaitMs,
          executionMs,
          totalMs: Date.now() - operationStartedAt,
        };
        if (operation === "match_bank_statement" && data.matchDiagnostics) {
          data.matchDiagnostics = {
            ...data.matchDiagnostics,
            lockWaitMs,
            executionMs,
            totalWithLockMs: Date.now() - operationStartedAt,
          };
        }
      }
      log(
        "info",
        `Live operation completed: ${operation} (${requestId}) in ${Date.now() - operationStartedAt} ms (lock wait ${lockWaitMs} ms, execution ${executionMs} ms).`
      );
      send({ type: "operation_result", requestId, success: true, companyName: message.companyName, data });
    } catch (error) {
      log(
        "error",
        `Live operation failed: ${operation} (${requestId}) after ${Date.now() - operationStartedAt} ms: ${error instanceof Error ? error.message : String(error || "Unknown error")}`
      );
      send({
        type: "operation_result",
        requestId,
        success: false,
        companyName: message.companyName,
        error: error instanceof Error ? error.message : String(error || "Live Tally operation failed."),
      });
    } finally {
      clearInterval(progressTimer);
      clearTimeout(deadlineTimer);
      operations.delete(requestId);
    }
  };

  const connect = () => {
    if (stopped) return;
    try {
      observation.state = "connecting";
      observation.lastAttemptAt = new Date().toISOString();
      const gateway = tallyLiveGatewayUrl(config);
      observation.gatewayHost = new URL(gateway).host;
      const attemptSocket = socket = new WebSocket(gateway, {
        ca: windowsTlsCertificates(),
        perMessageDeflate: true,
        maxPayload: 64 * 1024 * 1024,
      });
      armWatchdog(attemptSocket, 20_000);
      socket.on("ping", () => { if (socket === attemptSocket && observation.state === "authenticated") armWatchdog(attemptSocket, 75_000); });
      socket.addEventListener("open", () => {
        if (socket !== attemptSocket || stopped) return;
        send({
          type: "authenticate",
          role: "connector",
          connectionId: config.connectionId,
          token: config.bridgeToken,
        });
      });
      socket.addEventListener("message", (event) => {
        if (socket !== attemptSocket || stopped) return;
        if (observation.state === "authenticated") armWatchdog(attemptSocket, 75_000);
        try {
          const message = JSON.parse(String(event.data || "{}"));
          if (message.type === "authenticated") {
            failedAttempts = 0;
            observation.state = "authenticated";
            armWatchdog(attemptSocket, 75_000);
            observation.lastAuthenticatedAt = new Date().toISOString();
            log("info", "Live Tally channel connected.");
          } else if (message.type === "operation") {
            void handleOperation(message);
          } else if (message.type === "cancel") {
            operations.get(String(message.requestId || ""))?.abort();
          } else if (message.type === "error") {
            observation.lastError = "Gateway rejected the connector session.";
            log("error", `Live Tally channel: ${message.error || "unknown error"}`);
          }
        } catch (error) {
          log("error", error instanceof Error ? error.message : "Invalid live Tally message.");
        }
      });
      socket.addEventListener("error", (event) => {
        if (socket !== attemptSocket || stopped) return;
        const detail = String(event?.message || event?.error?.message || "").trim();
        observation.lastError = "WebSocket connection failed.";
        log("error", `Live Tally channel is unavailable${detail ? `: ${detail}` : ""}; retrying.`);
      });
      socket.addEventListener("close", (event) => {
        if (socket !== attemptSocket || stopped) return;
        clearTimeout(watchdog);
        for (const controller of operations.values()) controller.abort();
        const code = Number(event?.code || 0);
        observation.state = "disconnected";
        observation.lastCloseCode = code;
        const reason = String(event?.reason || "").trim();
        if (/replaced this one/i.test(reason)) replacedUntil = Date.now() + 30_000;
        if (!stopped && (code !== 1000 || reason)) {
          log("error", `Live Tally channel closed (code ${code || "unknown"}${reason ? `: ${reason}` : ""}); retrying.`);
        }
        scheduleReconnect();
      });
    } catch (error) {
      observation.state = "disconnected";
      observation.lastError = "Could not open the gateway connection.";
      log("error", error instanceof Error ? error.message : "Could not start the live Tally channel.");
      scheduleReconnect();
    }
  };

  connect();
  return {
    status: () => ({ ...observation, activeOperations: operations.size }),
    async reconnect() {
      if (stopped) throw new Error("The connector has stopped.");
      if (operations.size || executeExclusive.hasPendingInteractive()) throw new Error("Tally is busy. Retry when the current operation finishes.");
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      failedAttempts = 0;
      replacedUntil = 0;
      const previous = socket;
      socket = null;
      previous?.close();
      connect();
      const deadline = Date.now() + 12000;
      while (!stopped && observation.state !== "authenticated" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (observation.state !== "authenticated" || stopped) throw new Error("Live channel authentication was not confirmed. Run diagnostics for the latest status.");
    },
    stop() {
      stopped = true;
      for (const controller of operations.values()) controller.abort();
      clearTimeout(reconnectTimer);
      clearTimeout(watchdog);
      socket?.close();
    },
  };
}

async function fetchCommandRealtimeConfig(config) {
  const url = new URL(`${config.apiBase}/api/tally/bridge/realtime-config`);
  url.searchParams.set("connectionId", config.connectionId);
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${config.bridgeToken}` },
  });
  const payload = await readJsonResponse(response);
  if (!response.ok) {
    const error = new Error(payload.error || `Realtime configuration failed with HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return payload.realtime ?? null;
}

async function processClaimedCommands(config, commands, options = {}, executeExclusive = null) {
  const runBackgroundTask = (task, priority = "background") => executeExclusive
    ? executeExclusive(task, priority)
    : task();
  const bankVoucherCommands = commands.filter((command) => command.commandType === "post_bank_voucher");
  for (const command of commands) {
    if (command.commandType === "post_bank_voucher") continue;
    try {
      if (command.commandType === "export_debit_note_pdf") {
        await runCommand(config, command, options);
      } else {
        await runBackgroundTask(() => runCommand(config, command, options));
      }
    } catch (error) {
      console.error(
        `Command ${command.id} failed without blocking the remaining queue: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
  if (bankVoucherCommands.length > 0) {
    await runBackgroundTask(() => runBankVoucherCommandBatch(config, bankVoucherCommands, options), "posting");
  }
}

async function drainPendingCommands(config, options = {}, executeExclusive = null) {
  let processed = 0;
  while (processed < MAX_COMMANDS_PER_CYCLE) {
    const commands = await receiveNextCommands(
      config,
      Math.min(MAX_COMMANDS_PER_CYCLE - processed, MAX_COMMANDS_PER_CYCLE)
    );
    if (commands.length === 0) break;
    // Preserve the bank-voucher batch path even when Realtime wakes the bridge.
    // Processing each notification independently would re-run duplicate
    // preflight once per voucher and be slower than the polling path.
    await processClaimedCommands(config, commands, options, executeExclusive);
    processed += commands.length;
  }
  return processed;
}

function decodeRealtimeFrame(data) {
  if (typeof data === "string") return JSON.parse(data);
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (bytes.length >= 5 && bytes[0] === 4) {
    const topicSize = bytes[1];
    const eventSize = bytes[2];
    const metadataSize = bytes[3];
    const payloadEncoding = bytes[4];
    let offset = 5;
    const frameTopic = bytes.subarray(offset, offset + topicSize).toString("utf8");
    offset += topicSize;
    const userEvent = bytes.subarray(offset, offset + eventSize).toString("utf8");
    offset += eventSize + metadataSize;
    const rawPayload = bytes.subarray(offset);
    const broadcastPayload = payloadEncoding === 1
      ? JSON.parse(rawPayload.toString("utf8"))
      : rawPayload;
    return [null, null, frameTopic, "broadcast", { event: userEvent, payload: broadcastPayload }];
  }
  return JSON.parse(bytes.toString("utf8"));
}

function startCommandWakeChannel(config, executeExclusive, options = {}) {
  let socket = null;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let stopped = false;
  let messageRef = 1;
  let realtimeConfig = null;
  let wakeRunning = false;
  let wakeRequested = false;

  const log = (level, message) => emitLog(options, level, message);
  const clearSocketTimers = () => {
    options.onWakeHealth?.(false);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  };
  const sendFrame = (topic, event, payload, joinRef = null) => {
    if (socket?.readyState !== WebSocket.OPEN) return;
    const ref = String(messageRef++);
    socket.send(JSON.stringify([joinRef, ref, topic, event, payload]));
    return ref;
  };
  const runWake = async (reason) => {
    if (wakeRunning) {
      wakeRequested = true;
      return;
    }
    wakeRunning = true;
    try {
      do {
        wakeRequested = false;
        const processed = await drainPendingCommands(config, options, executeExclusive);
        if (processed > 0) {
          log("info", `Processed ${processed} queued Tally command${processed === 1 ? "" : "s"} after ${reason}.`);
        }
      } while (wakeRequested);
    } catch (error) {
      log("error", error instanceof Error ? error.message : "Immediate Tally command check failed.");
    } finally {
      wakeRunning = false;
    }
  };
  const scheduleReconnect = () => {
    clearSocketTimers();
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, 3000);
    reconnectTimer.unref?.();
  };

  const connect = async () => {
    if (stopped) return;
    try {
      realtimeConfig = await fetchCommandRealtimeConfig(config);
      if (!realtimeConfig?.websocketUrl || !realtimeConfig?.publishableKey || !realtimeConfig?.topic) {
        throw new Error("Realtime command notifications are not configured.");
      }
      const url = new URL(realtimeConfig.websocketUrl);
      url.searchParams.set("apikey", realtimeConfig.publishableKey);
      url.searchParams.set("vsn", "2.0.0");
      const topic = `realtime:${realtimeConfig.topic}`;
      socket = new WebSocket(url.toString(), { ca: windowsTlsCertificates() });
      socket.addEventListener("open", () => {
        sendFrame(topic, "phx_join", {
          config: {
            broadcast: { ack: false, self: false },
            presence: { enabled: false },
            postgres_changes: [],
          },
        }, "1");
        heartbeatTimer = setInterval(() => sendFrame("phoenix", "heartbeat", {}), 25_000);
        heartbeatTimer.unref?.();
      });
      socket.addEventListener("message", (event) => {
        try {
          const frame = decodeRealtimeFrame(event.data);
          if (!Array.isArray(frame) || frame.length < 5) return;
          const [, , frameTopic, eventName, payload] = frame;
          if (frameTopic !== topic) return;
          if (eventName === "phx_reply" && payload?.status === "ok") {
            options.onWakeHealth?.(true);
            log("info", "Immediate Tally command notifications connected; polling remains as fallback.");
            void runWake("notification-channel startup");
            return;
          }
          if (eventName === "broadcast" && payload?.event === (realtimeConfig.event || "command_queued")) {
            void runWake("realtime notification");
          }
        } catch (error) {
          log("error", error instanceof Error ? error.message : "Invalid realtime command notification.");
        }
      });
      socket.addEventListener("error", (event) => {
        const detail = event?.error?.message || event?.message || "WebSocket connection failed";
        log("error", `Immediate command notifications are unavailable (${detail}); polling fallback remains active.`);
      });
      socket.addEventListener("close", scheduleReconnect);
    } catch (error) {
      log("error", `${error instanceof Error ? error.message : "Could not connect command notifications"} Polling fallback remains active.`);
      scheduleReconnect();
    }
  };

  void connect();
  return () => {
    stopped = true;
    clearSocketTimers();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    socket?.close();
  };
}

async function startBridge(args) {
  const config = readConfig();
  if (!config) {
    throw new Error(`Bridge is not paired. Run pair first. Expected config at ${CONFIG_PATH}`);
  }

  if (args["tally-url"]) {
    config.tallyUrl = normalizeTallyUrl(args["tally-url"]);
    writeConfig(config);
  }

  const intervalMs = Number(args.interval || DEFAULT_HEARTBEAT_INTERVAL_MS);
  await createBridgeRunner({ config, intervalMs }).start();
}

async function testBridge(args) {
  const config = readConfig() ?? {
    tallyUrl: normalizeTallyUrl(args["tally-url"]),
  };
  const result = await testTally(normalizeTallyUrl(args["tally-url"] || config.tallyUrl));
  console.log(JSON.stringify(result, null, 2));
}

function emitLog(options, level, message) {
  if (typeof options?.onLog === "function") {
    options.onLog({
      level,
      message,
      timestamp: new Date().toISOString(),
    });
    return;
  }

  if (level === "error") {
    console.error(message);
    return;
  }

  console.log(message);
}

function createBridgeRunner(options = {}) {
  const config = options.config ?? readConfig();
  if (!config) {
    throw new Error(`Bridge is not paired. Run pair first. Expected config at ${CONFIG_PATH}`);
  }

  const intervalMs = Number(options.intervalMs || DEFAULT_HEARTBEAT_INTERVAL_MS);
  let timer = null;
  let livenessTimer = null;
  let commandPollTimer = null;
  let leaseTimer = null;
  let renewingLeases = false;
  let livenessRunning = false;
  let commandPollRunning = false;
  let wakeHealthy = false;
  let lastCommandPollAt = 0;
  let backgroundCycleRunning = false;
  let stopped = false;
  let liveChannel = null;
  let stopCommandWakeChannel = null;
  const companyHeartbeatCache = {};
  const tallyReadinessCache = {};
  const executeExclusive = createExclusiveScheduler({ isStopped: () => stopped });
  const duesAbort = new AbortController();
  const duesSignal = duesAbort.signal;
  const duesTallyTask = (task) => executeExclusive(() => liveReadContext.run({ signal: duesSignal }, task), "background", { signal: duesSignal });
  // Step aside immediately if an interactive browser request arrives so background
  // pre-warming never deadlocks or blocks live Cash Discounts / Follow-ups reads.
  const duesExport = (url, request) => {
    if (executeExclusive.hasPendingInteractive() || executeExclusive.isInteractiveActive()) {
      throw new Error("Tally is busy with a live request; customer dues will resume when idle.");
    }
    return duesTallyTask(() => exportTallyCollection(url, request));
  };
  const tallyUrl = config.tallyUrl;
  let duesTimer = null;
  let duesKickoffTimer = null;
  let duesCompany = null;
  const activeDuesCompany = (companies = []) => {
    const active = companies.filter((company) => company.isActive);
    const [company] = active;
    const guid = String(company?.guid || "").trim().toLowerCase();
    return active.length === 1 && guid ? { ...company, guid, tallyUrl: normalizeTallyUrl(tallyUrl) } : null;
  };
  const isCurrentFinancialYear = (company, asOfDate) => {
    const fy = String(company?.financialYear || "").trim();
    if (!company?.guid || !/^\d{4}-\d{2,4}$/.test(fy)) return false;
    const year = Number(fy.slice(0, 4));
    return asOfDate >= `${year}-04-01` && asOfDate <= `${year + 1}-03-31`;
  };
  const customerDues = createCustomerDues({
    dir: path.join(options.appUserDataPath || CONFIG_DIR, "customer-dues"),
    normalizeLedger: normalizeLooseName,
    today: () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }),
    async readActiveCompany() {
      const readiness = await duesTallyTask(() => testTally(tallyUrl));
      duesCompany = readiness.companyLoaded
        ? activeDuesCompany(await duesTallyTask(() => fetchAvailableCompanies(tallyUrl, readiness.companyName)))
        : null;
      return duesCompany;
    },
    readCounters(company) {
      return readTallyChangeCounters(tallyUrl, company.companyName, duesExport, company.guid);
    },
    async scan(company, { date, ...dependencies }) {
      // Unified pre-warm: when the active company is in the current FY, warm the
      // EXACT SAME compact SQLite store + parsed Bill/Ledger snapshot used by
      // Cash Discounts (cd_balances) and Payment Follow-ups (followup_balances).
      if (isCurrentFinancialYear(company, date)) {
        const snapshot = await prepareFollowupRawSnapshot(normalizeTallyUrl(tallyUrl), company, {
          asOfDate: date,
          counters: dependencies.counters,
          forceRebuild: dependencies.forceRebuild,
          onProgress: dependencies.onProgress,
          exportCollection: duesExport,
          useSnapshotCache: true,
          signal: duesSignal,
        });
        const byLedger = Object.create(null);
        for (const [ledgerKey, billEntries] of snapshot.parsedBills.entries()) {
          const openBills = [];
          const existingAdvances = [];
          for (const entry of billEntries) {
            if (!entry.bill) continue;
            if (entry.bill.kind === "advance") existingAdvances.push(entry.bill);
            else openBills.push(entry.bill);
          }
          if (openBills.length || existingAdvances.length) {
            byLedger[ledgerKey] = {
              ledgerName: ledgerKey,
              openBills,
              existingAdvances,
              rawCount: openBills.length + existingAdvances.length,
            };
          }
        }
        return { byLedger };
      }
      const outcome = await fetchCompanyOpenBillsScan(config, { companyName: company.companyName, asOfDate: date }, {
        ...dependencies, exportCollection: duesExport, prepareDues: true, signal: duesSignal,
      });
      return outcome.result;
    },
    onStatus: () => options.onCustomerDuesStatus?.(customerDues.status(duesCompany)),
  });

  let stopOperatorWorker;
  async function runOperatorJob(job, signal, progress) {
    const {operation, dataset, parameters, context} = job;
    if (operation === "diagnose" && parameters.refreshDues === "true") {
      progress("Refreshing customer dues from Tally");
      const company = await customerDues.prepare({ full: true, target: dataset, signal });
      signal.throwIfAborted();
      return {company:company.companyName, financialYear:company.financialYear, dues:customerDues.summary(company)};
    }
    if (operation === "update") {
      if (!options.stageOperatorUpdate) throw Error("This installation does not support remote updates.");
      return options.stageOperatorUpdate(parameters.version, signal);
    }
    return executeExclusive(() => liveReadContext.run({signal}, async () => {
      signal.throwIfAborted();
      if (operation === "logs") return {events: options.operatorEvents?.() ?? [], source:"Current connector session"};
      if (operation === "diagnose" || operation === "reconnect") {
        return runnerOptions.connectorSupport({commandType:operation === "diagnose" ? "get_connector_diagnostics" : "reconnect_live_channel",
          createdAt:new Date().toISOString(),payload:{target:{companyGuid:dataset.company_guid}}});
      }
      const check = async () => {
        signal.throwIfAborted();
        const readiness = await testTally(tallyUrl);
        const active = activeDuesCompany(await fetchAvailableCompanies(tallyUrl, readiness.companyName));
        if (!readiness.companyLoaded || !active || active.guid !== dataset.company_guid.toLowerCase() || active.financialYear !== dataset.financial_year)
          throw Error("Open the selected Tally company and financial year, then retry.");
        return active;
      };
      const company = await check();
      progress("Reading " + company.companyName);
      let result;
      if (operation === "verify") {
        result = (await verifyBankTransactionInTally(config,{...context,companyName:company.companyName})).result;
      } else if (operation === "parse" || operation === "match") {
        const input={...context,companyName:company.companyName,companyGuid:company.guid,output:"json",topK:3};
        const parsed=operation === "match" ? await parseDocumentAndSuggestLedgers(input,{
          appUserDataPath:options.appUserDataPath,baseDir:options.localMatchingBaseDir,embedTexts:options.embedTexts,
        }) : {parsed:await parseDocumentLocal(input)};
        const rows=parsed.parsed.content?.transactions;
        if (!Array.isArray(rows)) throw Error("No transaction preview available.");
        result={source:"PDF preview",totalRows:rows.length,matchedRows:parsed.matching?.filter(r=>r.suggestions.length).length,
          rows:rows.slice(0,50).map((r,i)=>({date:r.date||r.transactionDate,description:String(r.description||"").slice(0,200),
            debit:r.debit??r.debitAmount,credit:r.credit??r.creditAmount,suggestions:parsed.matching?.[i]?.suggestions.map(m=>m.ledgerName),
            reason:parsed.matching?.[i]?.emptyReason}))};
      } else if (operation === "discount" || operation === "followups") {
        const masters=await collectTallyMasters(config,{companyName:company.companyName,requestedMasterTypes:["ledger","group"],fieldProfile:"bank_statement"});
        const customers=resolveScopedLedgers(masters,context.scope);
        if (!customers.length) throw Error("No customers match the selected scope.");
        const names=customers.map(row=>row.name);
        const scan=await readFollowupBalances(tallyUrl,company,names,{
          signal,onProgress:progress,forceRebuild:true,cd:operation==="discount",
          cacheDir:path.join(options.appUserDataPath||CONFIG_DIR,"support-evidence")});
        const buckets=scan.byLedger;
        if (Object.keys(buckets).length!==names.length || Object.values(buckets).some(b=>b.complete===false)) throw Error("Incomplete bill scan. Retry before relying on totals.");
        for (const bucket of Object.values(buckets)) {
          if (bucket.balance?.hold) for (const bill of bucket.openBills) bill.invoiceEvidenceAmbiguous = true;
        }
        const dashboard=buildLiveCashDiscountDashboard({connectionId:config.connectionId,companyName:company.companyName,financialYear:company.financialYear,
          scan:{openBillsResult:scan,ledgers:customers},proposalRows:context.proposals,followUps:false});
        result=summarizeDashboard(dashboard,job,customers,buckets);
      } else throw Error("Unknown support operation.");
      await check();
      return result;
    }), "background", {signal});
  }

  const runnerOptions = {
    ...options,
    async connectorSupport(command) {
      if (!liveChannel) throw new Error("Live channel has not started.");
      if (command.commandType === "reconnect_live_channel") {
        if (!(Date.now() - Date.parse(command.createdAt) < 90000)) throw new Error("Reconnect request expired. Submit a new request.");
        if (customerDues.status(duesCompany).status === "checking") throw new Error("Customer dues check in progress. Retry when idle.");
        await liveChannel.reconnect();
      }
      const companyMatches = Boolean(duesCompany && duesCompany.guid === command.payload.target.companyGuid);
      return {
        bridgeVersion: BRIDGE_VERSION, checkedAt: new Date().toISOString(), connectionId: config.connectionId,
        remoteUpdateAvailable: options.operatorUpdateAvailable?.() ?? false,
        live: liveChannel.status(), companyObservedAt: tallyReadinessCache.fetchedAt ? new Date(tallyReadinessCache.fetchedAt).toISOString() : null,
        companyName: duesCompany?.companyName ?? null, companyGuid: duesCompany?.guid ?? null,
        financialYear: duesCompany?.financialYear ?? null, companyMatches,
        dues: companyMatches ? customerDues.summary(duesCompany) : null,
      };
    },
  };

  const stop = (reason = "stopped", error = null) => {
    if (stopped) return;
    stopped = true;
    stopOperatorWorker?.();
    duesAbort.abort();
    clearTimeout(duesKickoffTimer);
    clearInterval(duesTimer);
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    liveChannel?.stop();
    liveChannel = null;
    stopCommandWakeChannel?.();
    stopCommandWakeChannel = null;
    executeExclusive.stop();
    clearInterval(livenessTimer);
    clearInterval(commandPollTimer);
    clearInterval(leaseTimer);
    closeEvidenceStores();
    if (typeof options.onStop === "function") {
      options.onStop({ reason, error, timestamp: new Date().toISOString() });
    }
  };

  const runSerially = async () => {
    if (stopped) return;
    if (backgroundCycleRunning) {
      emitLog(options, "info", "Previous bridge cycle is still running; skipping this heartbeat.");
      return;
    }

    backgroundCycleRunning = true;
    try {
      const cycle = await runOnce(
        config,
        { ...runnerOptions, companyHeartbeatCache, tallyReadinessCache, skipCommandPolling: true },
        executeExclusive
      );
      if (typeof options.onStatus === "function") {
        options.onStatus(cycle);
      }
      duesCompany = cycle.result.companyLoaded ? activeDuesCompany(companyHeartbeatCache.companies) : null;
      options.onCustomerDuesStatus?.(customerDues.status(duesCompany));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? "Bridge cycle failed.");
      emitLog(options, "error", message);
      if (
        error?.status === 401 ||
        error?.status === 409 ||
        error?.status === 426 ||
        /invalid bridge token|different connector installation|connector update required/i.test(
          String(error?.message ?? "")
        )
      ) {
        deleteConfig();
        stop(error?.status === 426 ? "update required" : "revoked", error);
      }
    } finally {
      backgroundCycleRunning = false;
    }
  };

  return {
    config,
    get stopped() {
      return stopped;
    },
    async start() {
      if (!config.installationRef || !Number.isInteger(config.sessionGeneration)) {
        throw new Error("Pair this PC again from Gajkesari after installing connector 0.1.58. The previous session has no installation scope.");
      }
      emitLog(options, "info", `Starting Tally bridge for ${config.tallyUrl}`);
      emitLog(options, "info", `Sending heartbeat every ${intervalMs} ms.`);
      stopCommandWakeChannel = startCommandWakeChannel(config, executeExclusive, {
        ...runnerOptions, onWakeHealth: (healthy) => { wakeHealthy = healthy; },
      });
      liveChannel = startTallyLiveChannel(config, executeExclusive, { ...options, customerDues });
      if(options.operatorSupportEnabled) stopOperatorWorker=startOperatorWorker(config,{
        run:runOperatorJob,afterUpdate:options.applyOperatorUpdate,log:message=>emitLog(options,"warn",message),
      });
      let autoWarmRunning = false;
      let autoWarmFailedAt = 0;
      const runAutoDuesRefresh = () => {
        if (stopped || !duesCompany || executeExclusive.isBusy() || executeExclusive.hasPendingInteractive()) return;
        const duesState = customerDues.status(duesCompany);
        if (duesState.hasSnapshot) {
          customerDues.prepare({ automatic: true }).catch((error) => emitLog(options, "warn", `Customer dues refresh: ${error.message}`));
          return;
        }
        // Even if the user never clicked "Customer dues" in the connector — and
        // even after a PC reboot — keep any previously scanned company's compact
        // SQLite delta + parsed snapshot warm whenever Tally is idle.
        const warmKey = `${duesCompany.guid}|${duesCompany.financialYear || ""}`;
        const todayIso = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
        const hasPriorScan = FOLLOWUP_AUTO_WARM_COMPANIES.has(warmKey)
          || duesState.status === "prepared"
          || hasPersistedFollowupEvidence(CONFIG_DIR, duesCompany);
        if (
          !autoWarmRunning
          && hasPriorScan
          && isCurrentFinancialYear(duesCompany, todayIso)
          && (Date.now() - autoWarmFailedAt >= 10 * 60_000)
        ) {
          const targetCompany = duesCompany;
          autoWarmRunning = true;
          prepareFollowupRawSnapshot(normalizeTallyUrl(tallyUrl), targetCompany, {
            asOfDate: todayIso,
            exportCollection: duesExport,
            useSnapshotCache: true,
            signal: duesSignal,
          })
            .then((snapshot) => {
              autoWarmFailedAt = 0;
              if (snapshot?.snapshotCacheMode !== "raw_hit") {
                let openBillsCount = 0;
                for (const billEntries of snapshot.parsedBills.values()) {
                  for (const entry of billEntries) {
                    if (entry.bill && entry.bill.kind !== "advance") openBillsCount += 1;
                  }
                }
                customerDues.recordExternalCheck(targetCompany, {
                  checkedAt: new Date().toISOString(),
                  customers: duesState.customers ?? snapshot.parsedBills.size,
                  openBills: openBillsCount,
                });
              }
            })
            .catch((error) => {
              autoWarmFailedAt = Date.now();
              emitLog(options, "warn", `Background balance warm-up: ${error.message}`);
            })
            .finally(() => { autoWarmRunning = false; });
        }
      };
      duesKickoffTimer = setTimeout(runAutoDuesRefresh, 15_000);
      duesKickoffTimer.unref?.();
      duesTimer = setInterval(runAutoDuesRefresh, 60_000);
      void warmConnectorPipeline(config, options);
      leaseTimer = setInterval(async () => {
        const claims = [...commandLeases.values()].filter((claim) => claim.connectionId === config.connectionId).map(({ id, token }) => ({ id, token }));
        if (stopped || renewingLeases || !claims.length) return;
        renewingLeases = true;
        try {
          const response = await fetch(`${config.apiBase}/api/tally/bridge/commands/renew`, {
            method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.bridgeToken}` },
            body: JSON.stringify({ connectionId: config.connectionId, claims }),
            signal: AbortSignal.timeout(BACKEND_REQUEST_TIMEOUT_MS),
          });
          if (!response.ok) throw new Error("Command lease renewal failed; check connector connection.");
        } catch (error) { emitLog(options, "error", error.message); }
        finally { renewingLeases = false; }
      }, 30_000);
      // Presence must never wait behind Tally exports or financial commands.
      // Reuse the observation timestamp: liveness does not make old company
      // observations fresh enough to authorize posting.
      livenessTimer = setInterval(async () => {
        if (stopped || livenessRunning) return;
        livenessRunning = true;
        try {
          const result = tallyReadinessCache.result || { tallyReachable: false, companyLoaded: false };
          const heartbeat = await sendHeartbeat(config, {
            ...result,
            livenessOnly: true,
            observedAt: tallyReadinessCache.fetchedAt ? new Date(tallyReadinessCache.fetchedAt).toISOString() : null,
            busy: executeExclusive.isBusy(),
          }, companyHeartbeatCache.companies || []);
          options.onStatus?.({ result, connection: heartbeat?.connection, heartbeat, timestamp: new Date().toISOString() });
        } catch (error) {
          emitLog(options, "error", error.message || "Heartbeat failed.");
          if ([401, 409, 426].includes(error.status)) stop("session unavailable", error);
        } finally { livenessRunning = false; }
      }, 10_000);
      commandPollTimer = setInterval(async () => {
        if (stopped || commandPollRunning || Date.now() - lastCommandPollAt < (wakeHealthy ? 60_000 : 15_000)) return;
        commandPollRunning = true;
        lastCommandPollAt = Date.now();
        try { await drainPendingCommands(config, runnerOptions, executeExclusive); }
        catch (error) { emitLog(options, "error", error.message || "Command recovery poll failed."); }
        finally { commandPollRunning = false; }
      }, 5000);
      await runSerially();
      if (!stopped) {
        timer = setInterval(() => {
          runSerially().catch((error) => {
            emitLog(options, "error", error instanceof Error ? error.message : String(error));
          });
        }, Math.max(intervalMs, TALLY_HEARTBEAT_PROBE_INTERVAL_MS));
      }
    },
    stop,
    prepareForUpdate() {
      // Do not interrupt exports, claimed commands, or an outstanding claim read.
      if (executeExclusive.isBusy() || executeExclusive.hasPendingInteractive() || commandPollRunning ||
          backgroundCycleRunning || commandClaimReads.has(config.connectionId) || [...commandLeases.values()].some(claim => claim.connectionId === config.connectionId)) return false;
      stop("restarting for update");
      return true;
    },
    async runOnce() {
      await runSerially();
    },
    customerDuesStatus() {
      return customerDues.status(duesCompany);
    },
    async prepareCustomerDues({ full = false } = {}) {
      if (stopped) throw new Error("The connector has stopped.");
      const company = await customerDues.prepare({ full });
      return customerDues.status(company);
    },
    runTallyTask(task, priority = "background", lifecycle = {}) {
      return executeExclusive(task, priority, lifecycle);
    },
  };
}

async function disconnectBridge(args = {}) {
  const config = readConfig();
  if (!config) {
    return {
      disconnected: false,
      localConfigDeleted: false,
      reason: "not_paired",
    };
  }

  const requestedConnectionId = String(args["connection-id"] || "").trim();
  if (requestedConnectionId && requestedConnectionId !== config.connectionId) {
    return {
      disconnected: false,
      localConfigDeleted: false,
      reason: "connection_mismatch",
      activeConnectionId: config.connectionId,
      requestedConnectionId,
    };
  }

  let remote = null;
  try {
    const response = await fetch(`${config.apiBase}/api/tally/bridge/disconnect`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.bridgeToken}`,
      },
      body: JSON.stringify({
        connectionId: config.connectionId,
      }),
    });
    remote = await readJsonResponse(response);
  } catch (_error) {
    // Local disconnect should succeed even if the API is unavailable.
  } finally {
    if (String(args["keep-config"] || "").toLowerCase() !== "true") {
      deleteConfig();
    }
  }

  return {
    disconnected: true,
    localConfigDeleted: String(args["keep-config"] || "").toLowerCase() !== "true",
    remote,
  };
}

async function syncMastersCli(args) {
  const config = readConfig();
  if (!config) {
    throw new Error(`Bridge is not paired. Run pair first. Expected config at ${CONFIG_PATH}`);
  }

  const nextConfig = { ...config };
  if (args["tally-url"]) {
    nextConfig.tallyUrl = normalizeTallyUrl(args["tally-url"]);
  }
  if (args["company-name"]) {
    nextConfig.companyName = args["company-name"];
  }

  const outcome = await syncMastersFromTally(nextConfig, {
    companyName: args["company-name"] || nextConfig.companyName,
    tallyUrl: nextConfig.tallyUrl,
  });

  console.log(JSON.stringify(outcome.result, null, 2));
}

async function listBankLedgersCli(args) {
  const config = readConfig();
  if (!config && !args["tally-url"]) {
    throw new Error(`Bridge is not paired. Run pair first or pass --tally-url. Expected config at ${CONFIG_PATH}`);
  }

  const companyNames = args["company-names"]
    ? String(args["company-names"]).split(",").map((value) => value.trim()).filter(Boolean)
    : [];
  const outcome = await fetchBankLedgersFromTally(
    {
      ...(config || {}),
      tallyUrl: normalizeTallyUrl(args["tally-url"] || config?.tallyUrl),
      companyName: args["company-name"] || config?.companyName || null,
    },
    {
      companyName: args["company-name"] || config?.companyName || null,
      companyNames,
    }
  );

  console.log(JSON.stringify(outcome.result, null, 2));
}

function readJsonPayload(args) {
  if (args["payload-json"]) {
    return JSON.parse(args["payload-json"]);
  }

  if (args["payload-file"]) {
    return JSON.parse(fs.readFileSync(args["payload-file"], "utf8"));
  }

  throw new Error("Provide --payload-file <path> or --payload-json '<json>'.");
}

async function validateBankVoucherCli(args) {
  const payload = readJsonPayload(args);
  const config = readConfig();
  const companyName = args["company-name"] || config?.companyName || null;
  const xml = buildBankVoucherXml(payload, companyName);

  console.log(JSON.stringify(
    {
      ok: true,
      commandType: "post_bank_voucher",
      companyName: payload.companyName || companyName,
      voucherType: payload.voucherType || "Payment",
      voucherDate: toIsoLikeDate(payload.voucherDate),
      bankLedgerName: payload.bankLedgerName,
      counterpartyLedgerName: payload.counterpartyLedgerName,
      amount: toMoney(payload.amount),
      requestXml: previewXml(xml),
    },
    null,
    2
  ));
}

function shouldPostDiagnostics(args) {
  return String(args.post || "").toLowerCase() === "true" || String(args.post || "").toLowerCase() === "yes";
}

function writeDiagnosticArtifact(outputDir, variantName, extension, content) {
  if (!outputDir) return null;
  fs.mkdirSync(outputDir, { recursive: true });
  const safeName = variantName.replace(/[^a-z0-9._-]/gi, "-");
  const filePath = path.join(outputDir, `${safeName}.${extension}`);
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

async function diagnoseBankVoucherCli(args) {
  const payload = readJsonPayload(args);
  const config = readConfig();
  const post = shouldPostDiagnostics(args);
  if (post && !config && !args["tally-url"]) {
    throw new Error(`Bridge is not paired. Run pair first or pass --tally-url. Expected config at ${CONFIG_PATH}`);
  }

  const companyName = args["company-name"] || payload.companyName || config?.companyName || null;
  const tallyUrl = post ? normalizeTallyUrl(args["tally-url"] || config?.tallyUrl) : null;
  const stopOnSuccess = String(args["stop-on-success"] ?? "true").toLowerCase() !== "false";
  const outputDir = args["output-dir"] || null;
  const variants = buildBankVoucherDiagnosticVariants(payload, companyName);
  const requestedVariantNames = String(args.variants || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const selectedVariants = requestedVariantNames.length
    ? variants.filter((variant) => requestedVariantNames.includes(variant.name))
    : variants;

  if (selectedVariants.length === 0) {
    throw new Error(`No diagnostic variants matched --variants. Available: ${variants.map((variant) => variant.name).join(", ")}`);
  }

  const results = [];
  for (const variant of selectedVariants) {
    const requestXmlPath = writeDiagnosticArtifact(outputDir, variant.name, "request.xml", variant.xml);
    const result = {
      name: variant.name,
      description: variant.description,
      requestXmlPath,
      requestXml: outputDir ? undefined : previewXml(variant.xml),
      posted: post,
      success: null,
      error: null,
      created: null,
      altered: null,
      errors: null,
      responsePath: null,
      responsePreview: null,
    };

    if (post) {
      const outcome = explainBankVoucherTallyError(
        await invokeTallyXml(tallyUrl, variant.xml),
        payload
      );
      const responseText = String(outcome.result?.response || "");
      result.success = outcome.success;
      result.error = outcome.error || null;
      result.created = outcome.result?.created ?? null;
      result.altered = outcome.result?.altered ?? null;
      result.errors = outcome.result?.errors ?? null;
      result.responsePath = writeDiagnosticArtifact(outputDir, variant.name, "response.xml", responseText);
      result.responsePreview = outputDir ? undefined : responseText;
      results.push(result);

      const created = Number(outcome.result?.created ?? 0) || 0;
      const altered = Number(outcome.result?.altered ?? 0) || 0;
      if (outcome.success && (created > 0 || altered > 0) && stopOnSuccess) {
        break;
      }
      continue;
    }

    results.push(result);
  }

  console.log(JSON.stringify(
    {
      ok: true,
      posted: post,
      tallyUrl: post ? tallyUrl : null,
      companyName,
      voucherType: payload.voucherType || "Payment",
      voucherDate: toIsoLikeDate(payload.voucherDate),
      referenceNumber: String(payload.referenceNumber || payload.transactionId || ""),
      outputDir,
      variants: results,
    },
    null,
    2
  ));
}

async function diagnoseBankVoucherDatesCli(args) {
  const payload = readJsonPayload(args);
  const config = readConfig();
  if (!config && !args["tally-url"]) {
    throw new Error(`Bridge is not paired. Run pair first or pass --tally-url. Expected config at ${CONFIG_PATH}`);
  }

  const companyName = args["company-name"] || payload.companyName || config?.companyName || null;
  const tallyUrl = normalizeTallyUrl(args["tally-url"] || config?.tallyUrl);
  const variantName = args.variant || "minimal-accounting";
  const outputDir = args["output-dir"] || null;
  const dateValues = String(args.dates || "2026-04-01,2026-06-03,2026-06-04")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (dateValues.length === 0) {
    throw new Error("Provide one or more dates with --dates YYYY-MM-DD,YYYY-MM-DD.");
  }

  const results = [];
  for (const dateValue of dateValues) {
    const voucherDate = toIsoLikeDate(dateValue);
    const datePayload = {
      ...payload,
      voucherDate: dateValue,
      referenceNumber: `DIAG-${payload.voucherType || "VCH"}-${voucherDate}`,
      narration: `${payload.narration || "Bank voucher diagnostic"} date probe ${dateValue}`,
    };
    const xml = getBankVoucherDiagnosticVariantXml(datePayload, companyName, variantName);
    const artifactName = `date-${voucherDate}`;
    const requestXmlPath = writeDiagnosticArtifact(outputDir, artifactName, "request.xml", xml);
    const outcome = explainBankVoucherTallyError(
      await invokeTallyXml(tallyUrl, xml),
      datePayload
    );
    const responseText = String(outcome.result?.response || "");
    const responsePath = writeDiagnosticArtifact(outputDir, artifactName, "response.xml", responseText);
    results.push({
      date: dateValue,
      voucherDate,
      referenceNumber: datePayload.referenceNumber,
      variant: variantName,
      success: outcome.success,
      error: outcome.error || null,
      created: outcome.result?.created ?? null,
      altered: outcome.result?.altered ?? null,
      errors: outcome.result?.errors ?? null,
      requestXmlPath,
      responsePath,
      responsePreview: outputDir ? undefined : responseText,
    });
  }

  console.log(JSON.stringify(
    {
      ok: true,
      posted: true,
      tallyUrl,
      companyName,
      voucherType: payload.voucherType || "Payment",
      variant: variantName,
      outputDir,
      results,
    },
    null,
    2
  ));
}

async function diagnoseTallyCompanyCli(args) {
  const config = readConfig();
  if (!config && !args["tally-url"]) {
    throw new Error(`Bridge is not paired. Run pair first or pass --tally-url. Expected config at ${CONFIG_PATH}`);
  }

  const tallyUrl = normalizeTallyUrl(args["tally-url"] || config?.tallyUrl);
  const companyName = args["company-name"] || config?.companyName || null;
  const xml = await exportTallyCollection(tallyUrl, {
    collectionName: "Gajkesari Company Diagnostics",
    tallyType: "Company",
    fetchFields:
      "Name,Guid,StartingFrom,BooksFrom,FinancialYearFrom,CurrentPeriod,AlterID,MasterID",
    companyName,
  });
  const companies = parseMasterCollection(xml, "COMPANY");
  console.log(JSON.stringify(
    {
      ok: true,
      tallyUrl,
      companyName,
      companies,
      rawPreview: previewXml(xml),
    },
    null,
    2
  ));
}

async function findVouchersCli(args) {
  const config = readConfig();
  if (!config && !args["tally-url"]) {
    throw new Error(`Bridge is not paired. Run pair first or pass --tally-url. Expected config at ${CONFIG_PATH}`);
  }

  const tallyUrl = normalizeTallyUrl(args["tally-url"] || config.tallyUrl);
  const companyName = args["company-name"] || config?.companyName || null;
  const refs = String(args.refs || args.ref || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  if (refs.length === 0) {
    throw new Error("Provide --refs REF1,REF2 or --ref REF.");
  }

  const xml = await exportTallyCollection(tallyUrl, {
    collectionName: "Gajkesari Voucher Lookup",
    tallyType: "Voucher",
    fetchFields:
      "Date,EffectiveDate,VoucherTypeName,VoucherNumber,Reference,Narration,PartyLedgerName,MasterID,AlterID,IsCancelled,AllLedgerEntries.LedgerName",
    companyName,
    dateFrom: "2000-04-01",
    dateTo: "2099-03-31",
  });
  const vouchers = parseVoucherCollection(xml);
  const matches = vouchers.filter((voucher) => {
    const haystack = [
      voucher.voucherNumber,
      voucher.reference,
      voucher.narration,
      voucher.partyLedgerName,
      ...voucher.ledgerNames,
      voucher.rawPreview,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

    return refs.some((ref) => haystack.includes(ref.toLowerCase()));
  });

  console.log(JSON.stringify(
    {
      ok: true,
      companyName,
      searchedRefs: refs,
      scannedCount: vouchers.length,
      matchCount: matches.length,
      matches,
    },
    null,
    2
  ));
}

async function listVouchersCli(args) {
  const config = readConfig();
  if (!config && !args["tally-url"]) {
    throw new Error(`Bridge is not paired. Run pair first or pass --tally-url. Expected config at ${CONFIG_PATH}`);
  }

  const tallyUrl = normalizeTallyUrl(args["tally-url"] || config.tallyUrl);
  const companyName = args["company-name"] || config?.companyName || null;
  const limit = Math.max(1, Math.min(Number(args.limit || 20) || 20, 200));
  const includeAll = String(args.all || "").toLowerCase() === "true" || String(args.all || "").toLowerCase() === "yes";
  const xml = await exportTallyCollection(tallyUrl, {
    collectionName: "Gajkesari Voucher List",
    tallyType: "Voucher",
    fetchFields:
      "Date,EffectiveDate,VoucherTypeName,VoucherNumber,Reference,Narration,PartyLedgerName,MasterID,AlterID,IsCancelled,AllLedgerEntries.LedgerName",
    companyName,
    dateFrom: "2000-04-01",
    dateTo: "2099-03-31",
  });
  const vouchers = parseVoucherCollection(xml);

  console.log(JSON.stringify(
    {
      ok: true,
      companyName,
      scannedCount: vouchers.length,
      vouchers: includeAll ? vouchers : vouchers.slice(-limit),
    },
    null,
    2
  ));
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  if (command === "pair") {
    await pairBridge(args);
    return;
  }

  if (command === "start") {
    await startBridge(args);
    return;
  }

  if (command === "test") {
    await testBridge(args);
    return;
  }

  if (command === "sync-masters") {
    await syncMastersCli(args);
    return;
  }

  if (command === "list-bank-ledgers") {
    await listBankLedgersCli(args);
    return;
  }

  if (command === "validate-bank-voucher") {
    await validateBankVoucherCli(args);
    return;
  }

  if (command === "diagnose-bank-voucher") {
    await diagnoseBankVoucherCli(args);
    return;
  }

  if (command === "diagnose-bank-voucher-dates") {
    await diagnoseBankVoucherDatesCli(args);
    return;
  }

  if (command === "diagnose-tally-company") {
    await diagnoseTallyCompanyCli(args);
    return;
  }

  if (command === "find-vouchers") {
    await findVouchersCli(args);
    return;
  }

  if (command === "list-vouchers") {
    await listVouchersCli(args);
    return;
  }

  console.log("Usage:");
  console.log("  node apps/tally-bridge/src/bridge.mjs pair --api-base <url> --connection-id <id> --pairing-code <code> --tally-url http://localhost:9000");
  console.log("  node apps/tally-bridge/src/bridge.mjs start");
  console.log("  node apps/tally-bridge/src/bridge.mjs sync-masters --company-name <name>");
  console.log("  node apps/tally-bridge/src/bridge.mjs list-bank-ledgers --company-name <name>");
  console.log("  node apps/tally-bridge/src/bridge.mjs validate-bank-voucher --payload-file <path>");
  console.log("  node apps/tally-bridge/src/bridge.mjs diagnose-bank-voucher --payload-file <path> --post true --output-dir ./tally-diagnostics");
  console.log("  node apps/tally-bridge/src/bridge.mjs diagnose-bank-voucher-dates --payload-file <path> --dates 2026-04-01,2026-06-03");
  console.log("  node apps/tally-bridge/src/bridge.mjs diagnose-tally-company --company-name <name>");
  console.log("  node apps/tally-bridge/src/bridge.mjs find-vouchers --refs REF1,REF2 --company-name <name>");
  console.log("  node apps/tally-bridge/src/bridge.mjs list-vouchers --company-name <name>");
  console.log("  node apps/tally-bridge/src/bridge.mjs test --tally-url http://localhost:9000");
}

export {
  BRIDGE_VERSION,
  CONFIG_DIR,
  CONFIG_PATH,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_TALLY_URL,
  createBridgeRunner,
  createExclusiveScheduler,
  classifyOpenBillReferenceKind,
  classifyTaxLedgers,
  buildCollectionExportXml,
  buildRequestedLedgerFormula,
  buildPurchaseVoucherXml,
  deleteConfig,
  disconnectBridge,
  exportTallyCollection,
  fetchAvailableCompanies,
  fetchBankLedgersFromTally,
  findBankLedgersFromMasters,
  fetchCustomerOpenBillsFromTally,
  fetchCompanyOpenBillsScan,
  matchBankStatementInTally,
  normalizeTallyUrl,
  openBillBlockRequiresVoucherFallback,
  pairBridge,
  parseBankStatementMasterCollection,
  parseTallyImportResult,
  postBankVoucher,
  runBankVoucherCommandBatch,
  purchaseVoucherReadbackComparison,
  readConfig,
  reconcileBankTransactionsInTally,
  refreshCachedBankVouchers,
  strictBankTransactionCandidates,
  indexBankVouchersByDate,
  runOnce,
  startBridge,
  testBridge,
  testTally,
  verifyPurchaseVoucherInTally,
  verifyBankTransactionInTally,
  writeConfig,
};

if (process.argv[1] && path.resolve(process.argv[1]) === CURRENT_FILE) {
  main().catch((error) => {
    console.error(formatCliError(error));
    process.exit(1);
  });
}
