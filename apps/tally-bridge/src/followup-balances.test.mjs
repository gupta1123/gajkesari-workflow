import assert from "node:assert/strict";
import test from "node:test";
import { reconcileFollowupBalances } from "./bridge.mjs";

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
