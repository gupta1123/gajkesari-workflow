import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_FOLLOWUP_TERM_TIMING_CONFIG,
  derivePaymentFollowUpTiming,
} from "../payment-follow-up.ts";

test("tally_or_default uses Tally credit days when > invoice date, otherwise falls back to default", () => {
  // Tally has 45 credit days set -> uses Tally due date
  const withTally = derivePaymentFollowUpTiming(
    { invoiceDate: "2026-04-11", dueDate: "2026-05-26", narration: "Goods supplied" },
    "2026-06-05",
    DEFAULT_FOLLOWUP_TERM_TIMING_CONFIG
  );
  assert.equal(withTally.dueDate, "2026-05-26");
  assert.equal(withTally.dueDateSource, "tally");
  assert.equal(withTally.dueDateReason, "45 days from Tally");
  assert.equal(withTally.ageDays, 10);
  assert.equal(withTally.eligible, true);

  // Tally has no credit days (dueDate == invoiceDate) -> falls back to 30-day default
  const blankTally = derivePaymentFollowUpTiming(
    { invoiceDate: "2026-04-11", dueDate: "2026-04-11", narration: "Goods supplied" },
    "2026-06-05",
    DEFAULT_FOLLOWUP_TERM_TIMING_CONFIG
  );
  assert.equal(blankTally.dueDate, "2026-05-11");
  assert.equal(blankTally.dueDateSource, "default");
  assert.match(blankTally.dueDateReason ?? "", /30-day default/);
  assert.equal(blankTally.ageDays, 25);
});

test("always_default ignores Tally credit days and uses custom default days + grace days", () => {
  const settings = {
    ...DEFAULT_FOLLOWUP_TERM_TIMING_CONFIG,
    regularCreditDueDateSource: "always_default",
    regular_credit: { dueDaysOffset: 15, graceDays: 3, defaultPlanId: null },
  };
  const notYetEligible = derivePaymentFollowUpTiming(
    { invoiceDate: "2026-04-01", dueDate: "2026-05-16", narration: "Normal sale" },
    "2026-04-19", // Due Apr 16, +3 grace = Apr 19 -> not eligible until Apr 20
    settings
  );
  assert.equal(notYetEligible.dueDate, "2026-04-16");
  assert.equal(notYetEligible.ageDays, 3);
  assert.equal(notYetEligible.eligible, false);
  assert.match(notYetEligible.dueDateReason ?? "", /15-day default.*\+3d grace/);

  const eligible = derivePaymentFollowUpTiming(
    { invoiceDate: "2026-04-01", dueDate: "2026-05-16", narration: "Normal sale" },
    "2026-04-20",
    settings
  );
  assert.equal(eligible.eligible, true);
});

test("always_tally honors 0-day Tally due dates strictly", () => {
  const settings = {
    ...DEFAULT_FOLLOWUP_TERM_TIMING_CONFIG,
    regularCreditDueDateSource: "always_tally",
  };
  const res = derivePaymentFollowUpTiming(
    { invoiceDate: "2026-04-11", dueDate: "2026-04-11", narration: "Cash bill" },
    "2026-04-12",
    settings
  );
  assert.equal(res.dueDate, "2026-04-11");
  assert.equal(res.dueDateSource, "tally");
  assert.equal(res.ageDays, 1);
  assert.equal(res.eligible, true);
});

test("RTGS narrations always override Tally credit days and respect per-type offset & grace", () => {
  const settings = {
    ...DEFAULT_FOLLOWUP_TERM_TIMING_CONFIG,
    same_day_rtgs: { dueDaysOffset: 0, graceDays: 2, defaultPlanId: null },
    advance_rtgs: { dueDaysOffset: -1, graceDays: 0, defaultPlanId: null },
  };
  const sameDay = derivePaymentFollowUpTiming(
    { invoiceDate: "2026-04-10", dueDate: "2026-05-10", narration: "SAME DAY RTGS" },
    "2026-04-12", // Due Apr 10, +2 grace -> eligible on Apr 13
    settings
  );
  assert.equal(sameDay.dueDate, "2026-04-10");
  assert.equal(sameDay.dueDateSource, "same_day_rtgs");
  assert.equal(sameDay.eligible, false);

  const advance = derivePaymentFollowUpTiming(
    { invoiceDate: "2026-04-10", dueDate: "2026-05-10", narration: "ADVANCE RTGS" },
    "2026-04-10", // Due Apr 9 -> eligible on Apr 10
    settings
  );
  assert.equal(advance.dueDate, "2026-04-09");
  assert.equal(advance.dueDateSource, "advance_rtgs");
  assert.equal(advance.eligible, true);
});
