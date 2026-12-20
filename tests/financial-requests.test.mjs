import test from "node:test";
import assert from "node:assert/strict";
import { retainFinancialRequests, isValidDepositAmount, isValidWithdrawalAmount, summarizePlatformLedger, addPlatformLedgerEntry } from "../worker.js";

test("financial request retention never drops pending requests", () => {
  const requests = Array.from({ length: 305 }, (_, i) => ({
    id: String(i),
    status: i < 5 ? "pending" : "accepted"
  }));
  const retained = retainFinancialRequests(requests);
  assert.equal(retained.length, 300);
  assert.equal(retained.filter(r => r.status === "pending").length, 5);
  assert.deepEqual(retained.slice(0, 5).map(r => r.id), ["0", "1", "2", "3", "4"]);
});

test("financial request retention caps completed history after preserving pending", () => {
  const requests = [
    ...Array.from({ length: 4 }, (_, i) => ({ id: "p" + i, status: "pending" })),
    ...Array.from({ length: 400 }, (_, i) => ({ id: "c" + i, status: "rejected" }))
  ];
  const retained = retainFinancialRequests(requests);
  assert.equal(retained.length, 300);
  assert.equal(retained.filter(r => r.status === "pending").length, 4);
  assert.equal(retained[4].id, "c0");
  assert.equal(retained.at(-1).id, "c295");
});

test("financial request retention handles empty and invalid inputs", () => {
  assert.deepEqual(retainFinancialRequests(null), []);
  assert.deepEqual(retainFinancialRequests([]), []);
});


import { isValidDepositAmount, isValidWithdrawalAmount, summarizePlatformLedger } from "../worker.js";

test("deposit amount boundaries are enforced in ETB", () => {
  assert.equal(isValidDepositAmount(40), true);
  assert.equal(isValidDepositAmount(1000000), true);
  for (const amount of [39.99, 1000000.01, 0, -1, NaN, Infinity]) {
    assert.equal(isValidDepositAmount(amount), false);
  }
});

test("withdrawal amount boundaries are enforced in ETB", () => {
  assert.equal(isValidWithdrawalAmount(0.01), true);
  assert.equal(isValidWithdrawalAmount(5000), true);
  for (const amount of [0, -1, 5000.01, NaN, Infinity]) {
    assert.equal(isValidWithdrawalAmount(amount), false);
  }
});

test("platform ledger totals clear pending withdrawals when accepted or refunded", () => {
  const totals = summarizePlatformLedger([
    { type: "withdrawal_pending", amount: 500 },
    { type: "withdrawal_accepted", amount: 200, pendingDelta: -200 },
    { type: "withdrawal_refunded", amount: 100, pendingDelta: -100 },
    { type: "deposit_accepted", amount: 400 },
    { type: "card_sale", grossAmount: 20, prizeContribution: 16, serviceFee: 4 },
    { type: "card_refund", grossAmount: -10, prizeContribution: -8, serviceFee: -2 }
  ]);
  assert.equal(totals.pendingWithdrawals, 200);
  assert.equal(totals.withdrawalPaid, 200);
  assert.equal(totals.withdrawalRefunds, 100);
  assert.equal(totals.depositCredits, 400);
  assert.equal(totals.grossAmount, 10);
  assert.equal(totals.prizeContribution, 8);
  assert.equal(totals.serviceFee, 2);
});

test("platform ledger totals support legacy withdrawal review records", () => {
  const totals = summarizePlatformLedger([
    { type: "withdrawal_pending", amount: 500 },
    { type: "withdrawal_accepted", amount: 500 }
  ]);
  assert.equal(totals.pendingWithdrawals, 0);
});

test("incremental lifetime ledger totals remain accurate when detailed history is capped", () => {
  let totals = summarizePlatformLedger([]);
  totals = addPlatformLedgerEntry(totals, { type: "card_sale", grossAmount: 10, prizeContribution: 8, serviceFee: 2 });
  totals = addPlatformLedgerEntry(totals, { type: "deposit_accepted", amount: 100 });
  totals = addPlatformLedgerEntry(totals, { type: "withdrawal_pending", amount: 40 });
  totals = addPlatformLedgerEntry(totals, { type: "withdrawal_accepted", amount: 40, pendingDelta: -40 });
  assert.equal(totals.grossAmount, 10);
  assert.equal(totals.serviceFee, 2);
  assert.equal(totals.depositCredits, 100);
  assert.equal(totals.withdrawalPaid, 40);
  assert.equal(totals.pendingWithdrawals, 0);
});
