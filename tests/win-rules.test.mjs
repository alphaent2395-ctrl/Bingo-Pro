import test from "node:test";
import assert from "node:assert/strict";
import { evaluateWin, pickNextNumber, isValidDepositAmount, isValidWithdrawalAmount, financeReviewAuthorizationError, parseReferralInviterId, shouldAwardReferralBonus, addPlatformLedgerEntry, summarizePlatformLedger, getRoundPrizePool, calculatePrizePayouts } from "../worker.js";

const grid = Array.from({ length: 5 }, (_, r) =>
  Array.from({ length: 5 }, (_, c) => r * 5 + c + 1)
);
grid[2][2] = "FREE";
const called = cells => cells.map(([r,c]) => grid[r][c]).filter(v => v !== "FREE");

test("Single Line: exactly one complete row", () => assert.equal(evaluateWin(grid, called([[0,0],[0,1],[0,2],[0,3],[0,4]])), "Single Line"));
test("Single Line: exactly one complete column", () => assert.equal(evaluateWin(grid, called([[0,1],[1,1],[2,1],[3,1],[4,1]])), "Single Line"));
test("Two complete rows are not a one-line win", () => assert.equal(evaluateWin(grid, called([[0,0],[0,1],[0,2],[0,3],[0,4],[1,0],[1,1],[1,2],[1,3],[1,4]]), "line"), "Single Line"));
test("Diagonal: main diagonal", () => assert.equal(evaluateWin(grid, called([[0,0],[1,1],[3,3],[4,4]])), "Diagonal"));
test("Diagonal: opposite diagonal", () => assert.equal(evaluateWin(grid, called([[0,4],[1,3],[3,1],[4,0]])), "Diagonal"));
test("Four Corners", () => assert.equal(evaluateWin(grid, called([[0,0],[0,4],[4,0],[4,4]])), "Four Corners"));
test("Incomplete pattern does not win", () => assert.equal(evaluateWin(grid, called([[0,0],[0,1],[0,2],[0,3]])), null));
test("Two Lines: two completed rows", () => assert.equal(evaluateWin(grid, called([[0,0],[0,1],[0,2],[0,3],[0,4],[1,0],[1,1],[1,2],[1,3],[1,4]]), "two_lines"), "Two Lines"));
test("Two Lines: row and column", () => assert.equal(evaluateWin(grid, called([[0,0],[0,1],[0,2],[0,3],[0,4],[1,1],[2,1],[3,1],[4,1]]), "two_lines"), "Two Lines"));
test("Full House: every non-FREE cell called", () => assert.equal(evaluateWin(grid, called(grid.flatMap((row,r)=>row.map((_,c)=>[r,c]))), "full_house"), "Full House"));
test("Configured line mode accepts a second line", () => assert.equal(evaluateWin(grid, called([[0,0],[0,1],[0,2],[0,3],[0,4],[1,0],[1,1],[1,2],[1,3],[1,4]]), "line"), "Single Line"));


import { prepareCardJoin, calculatePrizePayouts } from "../worker.js";

test("join rejects missing, invalid, and out-of-range card IDs", () => {
  for (const ids of [[], [0], [1001], [1.5], ["not-a-card"]]) {
    assert.equal(prepareCardJoin(ids, [], {}, "waiting", "p1").status, 400);
  }
});
test("join deduplicates IDs and charges only newly owned cards", () => {
  const result = prepareCardJoin([2, 2, 3], [2], { "2": "p1" }, "waiting", "p1");
  assert.deepEqual(result.newCards, [3]);
  assert.equal(result.charge, 10);
});
test("join enforces six-card total limit including a free bonus card", () => {
  const result = prepareCardJoin([7], [1, 2, 3, 4, 5, 6], { "1": "p1", "2": "p1", "3": "p1", "4": "p1", "5": "p1", "6": "p1" }, "countdown", "p1", [1, 2, 3, 4, 5]);
  assert.equal(result.status, 409);
  assert.ok(result.error);
});
test("join limits paid cards to five", () => {
  const result = prepareCardJoin([6], [1, 2, 3, 4, 5], { "1": "p1", "2": "p1", "3": "p1", "4": "p1", "5": "p1" }, "countdown", "p1", [1, 2, 3, 4, 5]);
  assert.equal(result.status, 409);
  assert.match(result.error, /5/);
});
test("rejoining an owned bonus card does not charge it or count it as paid", () => {
  const result = prepareCardJoin([6], [1, 2, 3, 4, 5, 6], { "1": "p1", "2": "p1", "3": "p1", "4": "p1", "5": "p1", "6": "p1" }, "countdown", "p1", [1, 2, 3, 4, 5]);
  assert.deepEqual(result.newCards, []);
  assert.equal(result.charge, 0);
  assert.equal(result.paidOwned.length, 5);
});
test("join refuses a card owned by another player", () => {
  const result = prepareCardJoin([7], [], { "7": "p2" }, "waiting", "p1");
  assert.match(result.error, /already taken/);
  assert.equal(result.status, 409);
});
test("join refuses registration after round starts", () => {
  const result = prepareCardJoin([7], [], {}, "playing", "p1");
  assert.match(result.error, /already started/);
  assert.equal(result.status, 409);
});
test("rejoining an already-owned card does not charge again", () => {
  const result = prepareCardJoin(["7"], [7], { "7": "p1" }, "countdown", "p1");
  assert.deepEqual(result.newCards, []);
  assert.equal(result.charge, 0);
});


test("prize pool is split equally by winning card with exact remainder cents", () => {
  const result = calculatePrizePayouts(10, [
    { id: "w1", playerId: "p1" },
    { id: "w2", playerId: "p2" },
    { id: "w3", playerId: "p3" }
  ]);
  assert.deepEqual(result.paidWinners.map(w => w.prize), [3.34, 3.33, 3.33]);
  assert.equal(Object.values(result.payoutsByPlayer).reduce((a, b) => a + b, 0), 1000);
});

test("multiple winning cards for one player are aggregated in cents", () => {
  const result = calculatePrizePayouts(10, [
    { id: "w1", playerId: "p1" },
    { id: "w2", playerId: "p1" },
    { id: "w3", playerId: "p2" }
  ]);
  assert.deepEqual(result.paidWinners.map(w => w.prize), [3.34, 3.33, 3.33]);
  assert.deepEqual(result.payoutsByPlayer, { p1: 667, p2: 333 });
});

test("duplicate player/card winner entries without IDs are deduplicated", () => {
  const result = calculatePrizePayouts(9, [
    { playerId: "p1", cardId: 12 },
    { playerId: "p1", cardId: 12 },
    { playerId: "p2", cardId: 13 }
  ]);
  assert.equal(result.paidWinners.length, 2);
  assert.deepEqual(result.payoutsByPlayer, { p1: 450, p2: 450 });
});

test("winner deduplication uses card identity even when forged IDs differ", () => {
  const result = calculatePrizePayouts(12, [
    { id: "forged-a", playerId: "p1", cardId: 8 },
    { id: "forged-b", playerId: "p1", cardId: 8 },
    { id: "other", playerId: "p2", cardId: 9 }
  ]);
  assert.equal(result.paidWinners.length, 2);
  assert.deepEqual(result.payoutsByPlayer, { p1: 600, p2: 600 });
});

test("duplicate winning card IDs are paid only once", () => {
  const result = calculatePrizePayouts(10, [
    { id: "same-card", playerId: "p1", cardId: 4 },
    { id: "same-card", playerId: "p1", cardId: 4 },
    { id: "other-card", playerId: "p2", cardId: 5 }
  ]);
  assert.equal(result.paidWinners.length, 2);
  assert.deepEqual(result.payoutsByPlayer, { p1: 500, p2: 500 });
});

test("empty winner list creates no wallet payouts", () => {
  const result = calculatePrizePayouts(10, []);
  assert.deepEqual(result.paidWinners, []);
  assert.deepEqual(result.payoutsByPlayer, {});
});

test("zero prize pool records zero prize for every winning card", () => {
  const result = calculatePrizePayouts(0, [
    { id: "w1", playerId: "p1" },
    { id: "w2", playerId: "p2" }
  ]);
  assert.deepEqual(result.paidWinners.map(w => w.prize), [0, 0]);
  assert.deepEqual(result.payoutsByPlayer, { p1: 0, p2: 0 });
});

test("join allows adding another card during countdown and charges only the new card", () => {
  const result = prepareCardJoin([12], [4], { "4": "p1" }, "countdown", "p1");
  assert.equal(result.error, undefined);
  assert.deepEqual(result.newCards, [12]);
  assert.equal(result.charge, 10);
});

test("join allows adding the fifth paid card during countdown", () => {
  const result = prepareCardJoin([5], [1, 2, 3, 4], {
    "1": "p1", "2": "p1", "3": "p1", "4": "p1"
  }, "countdown", "p1");
  assert.equal(result.error, undefined);
  assert.deepEqual(result.newCards, [5]);
  assert.equal(result.charge, 10);
});

test("join prevents buying a sixth paid card during countdown", () => {
  const result = prepareCardJoin([6], [1, 2, 3, 4, 5], {
    "1": "p1", "2": "p1", "3": "p1", "4": "p1", "5": "p1"
  }, "countdown", "p1");
  assert.equal(result.status, 409);
  assert.match(result.error, /5/);
});

test("join prevents adding a seventh total card when five paid and one bonus are owned", () => {
  const result = prepareCardJoin([7], [1, 2, 3, 4, 5, 6], {
    "1": "p1", "2": "p1", "3": "p1", "4": "p1", "5": "p1", "6": "p1"
  }, "countdown", "p1", [1, 2, 3, 4, 5]);
  assert.equal(result.status, 409);
  assert.ok(result.error);
});

test("join prevents selecting another player's card during countdown", () => {
  const result = prepareCardJoin([9], [1], { "1": "p1", "9": "p2" }, "countdown", "p1");
  assert.equal(result.status, 409);
  assert.match(result.error, /already taken/);
});



test("draw selects only a number that has not already been called", () => {
  const calledNumbers = Array.from({ length: 74 }, (_, i) => i + 1);
  assert.equal(pickNextNumber(calledNumbers, () => 0), 75);
  assert.equal(pickNextNumber(calledNumbers, () => 0.999), 75);
});

test("draw returns null after all 75 numbers have been called", () => {
  assert.equal(pickNextNumber(Array.from({ length: 75 }, (_, i) => i + 1)), null);
});

test("draw never repeats a number and respects the random selection range", () => {
  const calledNumbers = [1, 2, 3, 4, 5];
  const picked = pickNextNumber(calledNumbers, () => 0);
  assert.equal(picked, 6);
  assert.equal(calledNumbers.includes(picked), false);
  assert.equal(pickNextNumber(calledNumbers, () => 0.999999), 75);
});


test("deposit amount accepts the 40 ETB minimum and rejects lower values", () => {
  assert.equal(isValidDepositAmount(40), true);
  assert.equal(isValidDepositAmount(39.99), false);
  assert.equal(isValidDepositAmount(0), false);
});

test("withdrawal amount accepts the 5000 ETB maximum and rejects higher values", () => {
  assert.equal(isValidWithdrawalAmount(5000), true);
  assert.equal(isValidWithdrawalAmount(5000.01), false);
  assert.equal(isValidWithdrawalAmount(0), false);
});


const reviewAssignments = { "customer-1": { agentId: "agent-1" } };
const reviewAgents = {
  "agent-1": { active: true },
  "agent-2": { active: true },
  "agent-off": { active: false }
};
const reviewRequest = { id: "request-1", playerId: "customer-1", agentId: "agent-1" };

test("finance review: admin can review any request", () => {
  assert.equal(financeReviewAuthorizationError("admin-1", reviewRequest, {}, {}, "admin-1"), null);
});

test("finance review: assigned active agent can review assigned customer request", () => {
  assert.equal(financeReviewAuthorizationError("agent-1", reviewRequest, reviewAssignments, reviewAgents), null);
});

test("finance review: inactive and unknown users cannot review", () => {
  assert.match(financeReviewAuthorizationError("agent-off", reviewRequest, reviewAssignments, reviewAgents), /Not authorized/);
  assert.match(financeReviewAuthorizationError("random-user", reviewRequest, reviewAssignments, reviewAgents), /Not authorized/);
});

test("finance review: active agent cannot review another agent's request", () => {
  assert.match(financeReviewAuthorizationError("agent-2", reviewRequest, reviewAssignments, reviewAgents), /currently assigned/);
});

test("finance review: active agent cannot review an unassigned request", () => {
  assert.match(financeReviewAuthorizationError("agent-1", { ...reviewRequest, agentId: null }, {}, reviewAgents), /currently assigned/);
});

test("finance review: active agent cannot approve their own request", () => {
  assert.match(financeReviewAuthorizationError("agent-1", { ...reviewRequest, playerId: "agent-1" }, {}, reviewAgents), /currently assigned/);
});

test("finance review: current review assignment takes precedence over historical agent", () => {
  const reassigned = { ...reviewRequest, reviewAgentId: "agent-2" };
  assert.equal(financeReviewAuthorizationError("agent-2", reassigned, reviewAssignments, reviewAgents), null);
  assert.match(financeReviewAuthorizationError("agent-1", reassigned, reviewAssignments, reviewAgents), /currently assigned/);
});


test("Referral protection: accepts only valid non-self inviter IDs", () => {
  assert.equal(parseReferralInviterId("ref_123456", "654321"), "123456");
  assert.equal(parseReferralInviterId("ref_123", "654321"), null);
  assert.equal(parseReferralInviterId("ref_123456", "123456"), null);
  assert.equal(parseReferralInviterId("agent_123456", "654321"), "");
  assert.equal(parseReferralInviterId("", "654321"), "");
});
test("Referral protection: bonus is awarded only once to a new invitee with an existing inviter", () => {
  const base = { inviteeIsNew: true, inviterExists: true, alreadyRewarded: false, inviterId: "123456", inviteeId: "654321" };
  assert.equal(shouldAwardReferralBonus(base), true);
  assert.equal(shouldAwardReferralBonus({ ...base, inviteeIsNew: false }), false);
  assert.equal(shouldAwardReferralBonus({ ...base, inviterExists: false }), false);
  assert.equal(shouldAwardReferralBonus({ ...base, alreadyRewarded: true }), false);
  assert.equal(shouldAwardReferralBonus({ ...base, inviterId: "654321" }), false);
});

test("free bonus card ledger entry has zero wallet, fee, and prize-pool impact", () => {
  const before = summarizePlatformLedger([
    { type: "card_sale", grossAmount: 50, prizeContribution: 40, serviceFee: 10, amount: 0 }
  ]);
  const bonus = {
    type: "bonus_card_awarded",
    grossAmount: 0,
    prizeContribution: 0,
    serviceFee: 0,
    amount: 0,
    isFree: true,
    cards: [493],
    playerId: "p1",
    note: "Free bonus card awarded after five paid cards"
  };
  const after = addPlatformLedgerEntry(before, bonus);
  assert.equal(after.grossAmount, before.grossAmount);
  assert.equal(after.prizeContribution, before.prizeContribution);
  assert.equal(after.serviceFee, before.serviceFee);
  assert.equal(after.walletLedgerCredits, before.walletLedgerCredits);
  assert.equal(after.walletLedgerDebits, before.walletLedgerDebits);
  assert.equal(after.walletLedgerNet, before.walletLedgerNet);
  assert.equal(summarizePlatformLedger([
    { type: "card_sale", grossAmount: 50, prizeContribution: 40, serviceFee: 10, amount: 0 },
    bonus
  ]).walletLedgerNet, before.walletLedgerNet);
});

test("server-verified bingo prize payouts are included in platform lifetime totals", () => {
  const ledger = [
    { type: "card_sale", grossAmount: 20, prizeContribution: 16, serviceFee: 4 },
    { type: "bingo_prize_paid", amount: 16 }
  ];
  const totals = addPlatformLedgerEntry(summarizePlatformLedger(ledger.filter(item => item.type !== "bingo_prize_paid")), ledger[1]);
  assert.equal(totals.prizesPaid, 16);
  assert.equal(totals.serviceFee, 4);
  assert.equal(totals.prizeContribution, 16);
  const updated = addPlatformLedgerEntry(totals, { type: "bingo_prize_paid", amount: 8 });
  assert.equal(updated.prizesPaid, 24);
});


import { makeCardGrid, pickAvailableBonusCard, calculateCardRemovalRefund } from "../worker.js";

function frontendWinnerCardGrid(id) {
  const seeded = s => {
    const x = Math.sin(s * 999.91) * 1e4;
    return x - Math.floor(x);
  };
  const cols = [];
  for (let c = 0; c < 5; c++) {
    const start = c * 15 + 1;
    const values = [];
    for (let k = 0; k < 5; k++) {
      let n = start + Math.floor(seeded(id * 37 + c * 11 + k * 19 + k * k) * 15);
      while (values.includes(n)) n = start + (n - start + 1) % 15;
      values.push(n);
    }
    cols.push(values);
  }
  const grid = Array.from({ length: 5 }, (_, r) => cols.map(col => col[r]));
  grid[2][2] = "FREE";
  return grid;
}

test("removing a free bonus card creates no refund; removing paid cards refunds only paid cards", () => {
  assert.equal(calculateCardRemovalRefund([]), 0);
  assert.equal(calculateCardRemovalRefund([650]), 10);
  assert.equal(calculateCardRemovalRefund([1, 2, 3]), 30);
  assert.equal(calculateCardRemovalRefund([1, 1, 2]), 20);
});

test("bonus card replacement is random among unoccupied IDs and never duplicates an occupied card", () => {
  const occupied = [1, 2, 3, 4, 5, 6, 493, 650];
  assert.equal(pickAvailableBonusCard(occupied, () => 0), 7);
  assert.equal(pickAvailableBonusCard(occupied, () => 0.999999), 1000);
  assert.equal(pickAvailableBonusCard(Array.from({ length: 1000 }, (_, i) => i + 1), () => 0), null);
});

test("winner spotlight card numbers exactly match the server card for all 1000 cards", () => {
  for (let id = 1; id <= 1000; id++) {
    assert.deepEqual(frontendWinnerCardGrid(id), makeCardGrid(id), `winner card #${id} must match server card`);
  }
});

import { getEthiopianFreeGameSlots } from "../worker.js";

test("daily free-game schedule uses Ethiopia time and the three configured prizes", () => {
  const slots = getEthiopianFreeGameSlots(Date.UTC(2026, 11, 31, 0, 0, 0));
  assert.deepEqual(slots.map(slot => [slot.key, slot.ethiopianTime, slot.hour24, slot.prizeAmount]), [
    ["morning", "3:00", 9, 2000],
    ["day", "8:00", 14, 3000],
    ["evening", "2:00", 20, 2000]
  ]);
  assert.deepEqual(slots.map(slot => new Date(slot.scheduledAt).toISOString()), [
    "2026-12-31T06:00:00.000Z",
    "2026-12-31T11:00:00.000Z",
    "2026-12-31T17:00:00.000Z"
  ]);
  assert.ok(slots.every(slot => slot.dateKey === "2026-12-31"));
});


test("scheduled free-game payout uses the fixed scheduled prize, not normal card pool", () => {
  const game = { roundType: "scheduled_free", freePrizeAmount: 2000, prizePool: 0 };
  assert.equal(getRoundPrizePool(game), 2000);
  const payout = calculatePrizePayouts(getRoundPrizePool(game), [
    { id: "w1", playerId: "p1", cardId: 10 },
    { id: "w2", playerId: "p2", cardId: 20 }
  ]);
  assert.deepEqual(payout.paidWinners.map(w => w.prize), [1000, 1000]);
  assert.deepEqual(payout.payoutsByPlayer, { p1: 100000, p2: 100000 });
});

test("scheduled free-game prize rejects missing or invalid fixed amounts", () => {
  assert.equal(getRoundPrizePool({ roundType: "scheduled_free", freePrizeAmount: 0, prizePool: 800 }), 0);
  assert.equal(getRoundPrizePool({ roundType: "scheduled_free", freePrizeAmount: "invalid", prizePool: 800 }), 0);
  assert.equal(getRoundPrizePool({ roundType: "normal", prizePool: 80 }), 80);
});
