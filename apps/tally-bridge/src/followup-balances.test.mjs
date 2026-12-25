import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { closeEvidenceStores } from "./company-evidence-store.mjs";
import {
  checkDiscountBeforeImport,
  parseFollowupBillsXml,
  parseFollowupEvidenceVoucher,
  parseFollowupLedgersXml,
  prepareFollowupRawSnapshot,
  readFollowupBalances,
  reconcileFollowupBalances,
} from "./bridge.mjs";

const bill = (ref, amount, type, advance = false) =>
  `<BILL NAME="${ref}"><PARENT>A</PARENT><CLOSINGBALANCE>${amount}</CLOSINGBALANCE>
  <VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><ISADVANCE>${advance ? "Yes" : "No"}</ISADVANCE></BILL>`;
const receipt = (value, applied = 0, flags = "") =>
  `<VOUCHER>${flags}<VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME><DATE>20261123</DATE>
  <ALLLEDGERENTRIES.LIST><LEDGERNAME>A</LEDGERNAME><AMOUNT>${value}</AMOUNT>
  ${applied ? `<BILLALLOCATIONS.LIST><BILLTYPE>Agst Ref</BILLTYPE><NAME>I</NAME>
  <AMOUNT>${applied}</AMOUNT></BILLALLOCATIONS.LIST>` : ""}</ALLLEDGERENTRIES.LIST></VOUCHER>`;
const read = (closing, bills, vouchers = []) => reconcileFollowupBalances(["A"], bills,
  `<LEDGER NAME="A"><CLOSINGBALANCE>${closing}</CLOSINGBALANCE></LEDGER>`, vouchers).A;

test("advance, credit note and only the unapplied part of a receipt count once", () => {
  const result = read(-40, bill("I", -100, "Sales") + bill("ADV", 20, "Receipt", true)
    + bill("CN", 15, "Credit Note"), [receipt(35, 10)]);
  assert.equal(result.balance.net, 40);
  assert.equal(result.balance.credits, 60);
  assert.equal(result.balance.onAccount, -25);
  assert.match(result.balance.hold, /credits/);
  assert.deepEqual(result.balance.entries.map(e => e.kind), ["On account", "Invoice", "Advance", "Credit note"]);
  assert.equal(result.openBills.length, 1);
  assert.equal(result.openBills[0].pendingAmount, 100);
  assert.equal(result.openBills[0].matchedReceiptAmount, 10);
});

test("fully allocated receipts and cancelled or optional activity add no credits", () => {
  const result = read("0.25 Dr", bill("I", -0.25, "Sales"), [receipt(5, 5),
    receipt(5, 0, "<ISCANCELLED>Yes</ISCANCELLED>"), receipt(4, 0, "<ISOPTIONAL>Yes</ISOPTIONAL>")]);
  assert.equal(result.balance.hold, null);
  assert.equal(result.balance.net, 0.25);
});

test("credit-only accounts, excess credits, on-account debits and discrepancies require review", () => {
  const credit = read(5, "", [receipt(5)]);
  assert.equal(credit.balance.net, -5);
  assert.equal(credit.openBills.length, 0);
  assert.ok(credit.balance.hold);
  const debit = read(-5, "", [receipt(-5)]);
  assert.equal(debit.balance.credits, 0);
  assert.match(debit.balance.hold, /debit/);
  const mismatch = read(-10, bill("I", -12, "Sales"));
  assert.equal(mismatch.balance.net, null);
  assert.equal(mismatch.balance.difference, -2);
  assert.ok(mismatch.balance.hold);
});

const voucher = (type, number, amount, refs) =>
  `<VOUCHER><DATE>20261023</DATE><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME>
  <VOUCHERNUMBER>${number}</VOUCHERNUMBER><ALLLEDGERENTRIES.LIST>
  <LEDGERNAME>A</LEDGERNAME><AMOUNT>${amount}</AMOUNT>
  ${refs.map(([kind, name, value]) => `<BILLALLOCATIONS.LIST><BILLTYPE>${kind}</BILLTYPE>
    <NAME>${name}</NAME><AMOUNT>${value}</AMOUNT></BILLALLOCATIONS.LIST>`).join("")}
  </ALLLEDGERENTRIES.LIST></VOUCHER>`;

test("an applied advance survives a closed reference and resolves independent of voucher order", () => {
  const sale = voucher("Sales", 3883, -50000, [["Agst Ref", "ADV", -10000], ["New Ref", "I", -40000]]);
  const advance = voucher("Receipt", 2199, 10000, [["Advance", "ADV", 10000]]);
  const { balance } = read(-40000, bill("I", -40000, "Sales"), [sale, advance]);
  const { history } = balance.entries[0];
  assert.equal(history.original, 50000);
  assert.equal(history.difference, 0);
  assert.equal(history.events.find(e => e.kind === "Advance applied").amount, 10000);
  assert.equal(history.events.find(e => e.kind === "Advance received").number, "2199");
  assert.equal(balance.credits, 0);
  assert.equal(balance.hold, null);
});

test("applied credit notes stay separate from cash and a split receipt retains both amounts", () => {
  const sale = voucher("Sales", 1, -100, [["New Ref", "I", -100]]);
  const note = voucher("Credit Note", 2, 15, [["Agst Ref", "I", 15]]);
  const split = voucher("Receipt", 3, 30, [["Agst Ref", "I", 20]]);
  const result = read(-55, bill("I", -65, "Sales"), [sale, note, split]);
  const history = result.balance.entries.find(e => e.kind === "Invoice").history;
  assert.equal(history.difference, 0);
  assert.equal(history.events.find(e => e.kind === "Credit note applied").amount, 15);
  const payment = history.events.find(e => e.kind === "Payment applied");
  assert.deepEqual([payment.amount, payment.voucherTotal, payment.onAccount], [20, 30, 10]);
  assert.equal(result.openBills[0].matchedReceiptAmount, 20);
  assert.equal(result.balance.credits, 10);
});

test("multiple new references never each inherit the whole sales amount", () => {
  const sale = voucher("Sales", 1, -100, [["New Ref", "I", -40], ["New Ref", "II", -60]]);
  const { balance } = read(-100, bill("I", -40, "Sales") + bill("II", -60, "Sales"), [sale]);
  assert.deepEqual(balance.entries.map(e => e.history.original), [40, 60]);
  assert.ok(balance.entries.every(e => !e.history.single));
});

test("Tally credit period uses its own date and never assumes a 30 day follow-up rule", () => {
  const due = p => read(-50, bill("I", -50, "Sales").replace("</BILL>",
    `<BILLDUEDATE TYPE="Due Date" JD="46317" P="${p}"/><\/BILL>`)).balance.entries[0].tallyDueDate;
  assert.equal(due(""), "2026-10-23");
  assert.equal(due("15 Days"), "2026-11-07");
  assert.equal(due("unknown"), null);
});

const dated = (xml, day) => xml.replace("20261023", day);
const sale = (ref, amount, offsets = []) => voucher("Sales", ref, -amount, [
  ["New Ref", ref, -amount + offsets.reduce((sum, [, value]) => sum + value, 0)],
  ...offsets.map(([key, value]) => ["Agst Ref", key, -value]),
]).replace("</VOUCHER>", `<NARRATION>ADVANCE RTGS</NARRATION>
  <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>${amount}</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`);
const cd = (closing, bills, vouchers, opening = "") => reconcileFollowupBalances(["A"], bills,
  `<LEDGER NAME="A"><CLOSINGBALANCE>${closing}</CLOSINGBALANCE>${opening}</LEDGER>`, vouchers,
  { cd: true, start: "2026-04-01" }).A;

test("FIFO suggestions are capped, read-only and hold both workflows until allocated", () => {
  const sales = [sale("later", 90), dated(sale("early", 40), "20261020")];
  const bills = bill("later", -90, "Sales") + bill("early", -40, "Sales");
  const vouchers = [...sales, receipt(55.25)];
  const follow = read(-74.75, bills, vouchers);
  const discount = cd(-74.75, bills, vouchers);
  assert.deepEqual(follow.balance.suggestions, [
    { reference: "early", date: "2026-10-20", amount: 40 },
    { reference: "later", date: "2026-10-23", amount: 15.25 },
  ]);
  assert.deepEqual(discount.settlementCheck.suggestions, follow.balance.suggestions);
  assert.match(follow.balance.hold, /credits/);
  assert.deepEqual(discount.openBills.map(b => b.pendingAmount), [90, 40]);
  assert.ok(discount.openBills.every(b => b.invoiceEvidenceAmbiguous && !b.matchedReceiptAmount));
  assert.deepEqual(read(-70, bills, vouchers).balance.suggestions, []);
  const posted = cd(-74.75, bill("later", -74.75, "Sales"), [...sales,
    voucher("Receipt", 2, 55.25, [["Agst Ref", "early", 40], ["Agst Ref", "later", 15.25]])]);
  assert.equal(posted.settlementCheck.reason, null);
  assert.equal(posted.openBills[0].invoiceEvidenceAmbiguous, false);
  assert.equal(posted.openBills[0].matchedReceiptAmount, 15.25);
  assert.equal(posted.settledBills[0].matchedReceiptAmount, 40);
});

test("opening allocations are excluded from free credit and empty Tally placeholders ignored", () => {
  const opening = `<OPENINGBALANCE>30</OPENINGBALANCE><BILLALLOCATIONS.LIST> </BILLALLOCATIONS.LIST>
    <BILLALLOCATIONS.LIST><NAME>X</NAME><OPENINGBALANCE>20</OPENINGBALANCE></BILLALLOCATIONS.LIST>`;
  const result = cd(-70, bill("I", -100, "Sales") + bill("X", 20, "Receipt", true), [sale("I", 100)], opening);
  assert.equal(result.settlementCheck.verified, true);
  assert.equal(result.settlementCheck.credits, 30);
  assert.equal(result.settlementCheck.suggestions[0].amount, 10);
  const unknown = cd(-100, bill("I", -100, "Sales"), [sale("I", 100)], opening.replace("<NAME>X</NAME>", ""));
  assert.equal(unknown.settlementCheck.verified, false);
});

test("advance draws consume dated funding FIFO once, preserving receipt dates and gross invoices", () => {
  const initial = dated(voucher("Receipt", 1, 60, [["Advance", "X", 60]]), "20261010");
  const topUp = dated(voucher("Receipt", 2, 40, [["Agst Ref", "X", 40]]), "20261018");
  const first = dated(sale("A1", 100, [["X", 50]]), "20261021");
  const second = sale("A2", 100, [["X", 50]]);
  const bills = bill("A1", -50, "Sales") + bill("A2", -50, "Sales");
  const result = cd(-100, bills, [second, first, topUp, initial]);
  assert.deepEqual(result.openBills.map(b => [b.originalAmount,b.matchedReceiptAmount,b.receiptDate,b.invoiceEvidenceAmbiguous]),
    [[100,50,"2026-10-10",false],[100,50,"2026-10-18",false]]);
  assert.deepEqual(result.openBills[1].receipts.map(p => p.amount), [10,40]);
  const short = cd(-100, bills, [second, initial, first]);
  assert.equal(short.openBills[1].invoiceEvidenceAmbiguous, true);
  assert.match(read(-100, bills, [second, initial, first]).balance.hold, /advance/);
  const collision = topUp.replace("Agst Ref", "Advance");
  assert.ok(cd(-100, bills, [initial, collision, first, second]).openBills.every(b => b.invoiceEvidenceAmbiguous));
});

test("direct credit notes are distinct from cash and narrated bill ranges require evidence", () => {
  const invoices = [sale("INV/001",100),sale("INV/002",100)];
  const note = voucher("Credit Note", 2, 10, [["Agst Ref","INV/001",10]])
    .replace("</VOUCHER>", "<NARRATION>B.No. 001-002</NARRATION></VOUCHER>");
  const bills = bill("INV/001",-90,"Sales") + bill("INV/002",-100,"Sales");
  const result = cd(-190,bills,[...invoices,note]);
  assert.match(result.settlementCheck.reason,/credit note/i);
  assert.ok(result.openBills.every(b => b.invoiceEvidenceAmbiguous && !b.matchedReceiptAmount));
  assert.ok(read(-190,bills,[note,...invoices]).balance.hold);
});

test("a credit received after approval invalidates the pending write before import", async () => {
  const company = { companyName: "Test", guid: "test-guid", financialYear: "2026-27" };
  const snapshot = { companyGuid: company.guid, financialYear: company.financialYear,
    asOfDate: new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }), altMstId: 3, altVchId: 17 };
  let current = 17;
  const exportCollection = async () => `<COMPANY NAME="Test"><GUID>test-guid</GUID>
    <ALTMSTID>3</ALTMSTID><ALTVCHID>${current}</ALTVCHID></COMPANY>`;
  const check = () => checkDiscountBeforeImport("", company,
    {companyName:"Test", settlementSnapshot:snapshot}, {exportCollection});
  await check();
  current++;
  await assert.rejects(check, /changed after approval/);
  current--;
  snapshot.asOfDate = "2000-01-01";
  await assert.rejects(check, /changed after approval/);
});

test("older approvals recheck unallocated credits before posting", async () => {
  const company = { companyName: "Test", guid: "test-guid", financialYear: "2026-27" };
  const payload = { companyName: "Test", partyLedgerName: "A", linkedInvoiceNumber: "I", linkedInvoiceDate: "2026-10-23" };
  const readBalances = async () => ({ byLedger: { A: cd(-75, bill("I",-100,"Sales"),[sale("I",100),receipt(25)]) } });
  await assert.rejects(checkDiscountBeforeImport("",company,payload,{readBalances}),/unapplied credits/);
});

test("pre-parsed compact vouchers, bills, and ledgers match raw XML reconciliation identically", () => {
  const rawLedgers = `<LEDGER NAME="A"><CLOSINGBALANCE>-75</CLOSINGBALANCE><OPENINGBALANCE>25</OPENINGBALANCE><BILLALLOCATIONS.LIST><NAME>OLD-ADV</NAME><OPENINGBALANCE>25</OPENINGBALANCE></BILLALLOCATIONS.LIST></LEDGER>`;
  const rawBills = bill("I", -100, "Sales") + bill("OLD-ADV", 25, "Receipt", true);
  const rawVouchers = [
    sale("I", 100, [], "20261001"),
    receipt(25, 0),
    `<VOUCHER><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><ISCANCELLED>Yes</ISCANCELLED><ALLLEDGERENTRIES.LIST><LEDGERNAME>A</LEDGERNAME><AMOUNT>-999</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`,
  ];
  const parsedLedgers = parseFollowupLedgersXml(rawLedgers);
  const parsedBills = parseFollowupBillsXml(rawBills);
  const parsedVouchers = rawVouchers.map(parseFollowupEvidenceVoucher);

  assert.deepEqual(
    reconcileFollowupBalances(["A"], parsedBills, parsedLedgers, parsedVouchers, { start: "2026-04-01" }),
    reconcileFollowupBalances(["A"], rawBills, rawLedgers, rawVouchers, { start: "2026-04-01" })
  );
  assert.deepEqual(
    reconcileFollowupBalances(["A"], parsedBills, parsedLedgers, parsedVouchers, { start: "2026-04-01", cd: true }),
    reconcileFollowupBalances(["A"], rawBills, rawLedgers, rawVouchers, { start: "2026-04-01", cd: true })
  );
});

test("prepareFollowupRawSnapshot warms readFollowupBalances and auto-retries on mid-scan Tally edits", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gk-perf-followup-"));
  t.after(() => { closeEvidenceStores(); fs.rmSync(dir, { recursive: true, force: true }); });
  const company = { companyName: "Huge Co", guid: "huge-guid-1", financialYear: "2026-27" };
  let altVchId = 10;
  let billReads = 0;
  let ledgerReads = 0;
  let voucherReads = 0;
  let injectedEdit = false;

  const exportCollection = async (_url, opts) => {
    if (opts.tallyType === "Company") {
      return `<ENVELOPE><COLLECTION><COMPANY NAME="Huge Co"><GUID>huge-guid-1</GUID><ALTVCHID>${altVchId}</ALTVCHID><ALTMSTID>2</ALTMSTID></COMPANY></COLLECTION></ENVELOPE>`;
    }
    if (opts.tallyType === "Bill") {
      billReads += 1;
      if (!injectedEdit) {
        injectedEdit = true;
        altVchId = 11; // Simulate an accountant saving a voucher right during Bill export!
      }
      return `<ENVELOPE><COLLECTION>${bill("INV-1", -100, "Sales")}</COLLECTION></ENVELOPE>`;
    }
    if (opts.tallyType === "Ledger") {
      ledgerReads += 1;
      return `<ENVELOPE><COLLECTION><LEDGER NAME="A"><CLOSINGBALANCE>-100</CLOSINGBALANCE></LEDGER></COLLECTION></ENVELOPE>`;
    }
    if (opts.tallyType === "Voucher") {
      voucherReads += 1;
      // Only return voucher in the April or delta read
      if (opts.filterNames?.length || opts.dateFrom === "2026-04-01") {
        return `<ENVELOPE><COLLECTION><VOUCHER><MASTERID>1</MASTERID><ALTERID>${altVchId}</ALTERID><DATE>20260405</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>INV-1</VOUCHERNUMBER><NARRATION>RTGS</NARRATION><ALLLEDGERENTRIES.LIST><LEDGERNAME>A</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-100</AMOUNT><BILLALLOCATIONS.LIST><NAME>INV-1</NAME><BILLTYPE>New Ref</BILLTYPE><AMOUNT>-100</AMOUNT></BILLALLOCATIONS.LIST></ALLLEDGERENTRIES.LIST><ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><AMOUNT>100</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER></COLLECTION></ENVELOPE>`;
      }
      return `<ENVELOPE><COLLECTION></COLLECTION></ENVELOPE>`;
    }
    throw new Error("Unexpected tallyType: " + opts.tallyType);
  };

  // Pre-warm via prepareFollowupRawSnapshot (same path Customer Dues uses)
  const snap = await prepareFollowupRawSnapshot("http://127.0.0.1:9000", company, {
    asOfDate: "2026-04-10",
    cacheDir: dir,
    exportCollection,
    useSnapshotCache: true,
  });
  assert.equal(billReads, 2); // Attempt 1 saw altVchId move 10->11, attempt 2 succeeded!
  assert.equal(ledgerReads, 2);
  assert.equal(snap.counters.altVchId, 11);

  // Simulate connector restart / re-pair closing SQLite handles while raw snapshot stays warm
  closeEvidenceStores();

  // Now readFollowupBalances with the same cacheDir & unchanged counters -> ZERO Bill/Ledger/Voucher Tally reads!
  const beforeBills = billReads;
  const beforeLedgers = ledgerReads;
  const beforeVouchers = voucherReads;
  const res = await readFollowupBalances("http://127.0.0.1:9000", company, ["A"], {
    asOfDate: "2026-04-10",
    cacheDir: dir,
    exportCollection,
    useSnapshotCache: true,
  });
  assert.equal(billReads, beforeBills);
  assert.equal(ledgerReads, beforeLedgers);
  assert.equal(voucherReads, beforeVouchers);
  assert.equal(res.queryDiagnostics.snapshotCache, "raw_hit");
  assert.equal(res.byLedger.A.balance.verified, true);
  assert.equal(res.byLedger.A.balance.net, 100);
});

test("adaptive chunk halving splits a timed-out voucher range and recovers cleanly", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gk-adaptive-split-"));
  t.after(() => { closeEvidenceStores(); fs.rmSync(dir, { recursive: true, force: true }); });
  const company = { companyName: "Mega Co", guid: "mega-guid-1", financialYear: "2026-27" };
  const rangesRequested = [];

  const exportCollection = async (_url, opts) => {
    if (opts.tallyType === "Company") {
      return `<ENVELOPE><COLLECTION><COMPANY NAME="Mega Co"><GUID>mega-guid-1</GUID><ALTVCHID>5</ALTVCHID><ALTMSTID>1</ALTMSTID></COMPANY></COLLECTION></ENVELOPE>`;
    }
    if (opts.tallyType === "Bill") {
      return `<ENVELOPE><COLLECTION>${bill("INV-9", -50, "Sales")}</COLLECTION></ENVELOPE>`;
    }
    if (opts.tallyType === "Ledger") {
      return `<ENVELOPE><COLLECTION><LEDGER NAME="A"><CLOSINGBALANCE>-50</CLOSINGBALANCE></LEDGER></COLLECTION></ENVELOPE>`;
    }
    if (opts.tallyType === "Voucher") {
      rangesRequested.push([opts.dateFrom, opts.dateTo]);
      // Fail the full 10-day range with a timeout; succeed on the halved 5-day subranges!
      if (opts.dateFrom === "2026-04-01" && opts.dateTo === "2026-04-10") {
        throw new Error("Gajkesari Evidence Range 1 timed out after 120 seconds.");
      }
      if (opts.dateFrom === "2026-04-01" && opts.dateTo === "2026-04-05") {
        return `<ENVELOPE><COLLECTION><VOUCHER><MASTERID>9</MASTERID><ALTERID>5</ALTERID><DATE>20260403</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>INV-9</VOUCHERNUMBER><ALLLEDGERENTRIES.LIST><LEDGERNAME>A</LEDGERNAME><AMOUNT>-50</AMOUNT><BILLALLOCATIONS.LIST><NAME>INV-9</NAME><BILLTYPE>New Ref</BILLTYPE><AMOUNT>-50</AMOUNT></BILLALLOCATIONS.LIST></ALLLEDGERENTRIES.LIST></VOUCHER></COLLECTION></ENVELOPE>`;
      }
      return `<ENVELOPE><COLLECTION></COLLECTION></ENVELOPE>`;
    }
    throw new Error("Unexpected tallyType: " + opts.tallyType);
  };

  const snap = await prepareFollowupRawSnapshot("http://127.0.0.1:9000", company, {
    asOfDate: "2026-04-10",
    cacheDir: dir,
    exportCollection,
  });
  assert.equal(snap.evidence.retrySplitCount, 1);
  assert.deepEqual(rangesRequested, [
    ["2026-04-01", "2026-04-10"],
    ["2026-04-01", "2026-04-05"],
    ["2026-04-06", "2026-04-10"],
  ]);
  const res = await readFollowupBalances("http://127.0.0.1:9000", company, ["A"], {
    asOfDate: "2026-04-10",
    cacheDir: dir,
    exportCollection,
  });
  assert.equal(res.byLedger.A.balance.verified, true);
  assert.equal(res.byLedger.A.balance.net, 50);
});
