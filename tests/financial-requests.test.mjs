import test from "node:test";
import assert from "node:assert/strict";
import { retainFinancialRequests } from "../worker.js";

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


import { isValidDepositAmount, isValidWithdrawalAmount } from "../worker.js";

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
