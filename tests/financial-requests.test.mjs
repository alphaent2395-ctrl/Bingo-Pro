import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHmac } from "node:crypto";
import worker from "../worker.js";
import { BingoRoom, walletRecordV2Key, getWalletRecord, putWalletRecord, persistWalletMap, saveDepositRequests, loadProofImages, writeLedgerMonth, readLedgerMonth, retainFinancialRequests, isValidDepositAmount, isValidWithdrawalAmount, summarizePlatformLedger, mergePlatformLedgerEntries, addPlatformLedgerEntry, isAdminOnlyRouteAuthorized, isDemoMoneyRouteBlocked, financeReviewAuthorizationError, hasUnresolvedFinancialRequest, canTransitionWithdrawal, calculateWithdrawalRefundBalances, findDuplicateActiveWithdrawals, filterAgentAcceptedWithdrawals, reconcilePlayerWalletLedger, aggregatePlayerWalletLedger, buildWalletAdjustmentAuditEntry, createWalletAuditHash, verifyWalletAdjustmentAudit, verifyWithdrawalAuditAdjustmentLink, reconcileWithdrawalAuditReviews, reconcileDepositFinancialRecords, buildWithdrawalReconciliationInTransaction, getWithdrawalAuditSnapshots, calculatePrizePayouts } from "../worker.js";

test("bingo prize pool is split exactly to cents with deterministic remainder handling", () => {
  const result = calculatePrizePayouts(10, [
    { playerId: "player-a", cardId: 1 },
    { playerId: "player-b", cardId: 2 },
    { playerId: "player-c", cardId: 3 }
  ]);
  assert.deepEqual(result.paidWinners.map(winner => winner.prize), [3.34, 3.33, 3.33]);
  assert.deepEqual(result.payoutsByPlayer, {
    "player-a": 334,
    "player-b": 333,
    "player-c": 333
  });
  assert.equal(Object.values(result.payoutsByPlayer).reduce((sum, cents) => sum + cents, 0), 1000);
});

test("bingo prize payout ignores duplicate winning-card records but pays distinct cards for one player", () => {
  const result = calculatePrizePayouts(12, [
    { playerId: "player-a", cardId: 1 },
    { playerId: "player-a", cardId: 1, name: "duplicate record" },
    { playerId: "player-a", cardId: 2 },
    { playerId: "player-b", cardId: 3 }
  ]);
  assert.equal(result.paidWinners.length, 3);
  assert.deepEqual(result.paidWinners.map(winner => winner.prize), [4, 4, 4]);
  assert.deepEqual(result.payoutsByPlayer, { "player-a": 800, "player-b": 400 });
});

test("bingo prize payout safely handles empty winners and invalid or negative pools", () => {
  assert.deepEqual(calculatePrizePayouts(100, []), {
    paidWinners: [],
    payoutsByPlayer: {}
  });
  for (const pool of [-10, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = calculatePrizePayouts(pool, [
      { playerId: "player-a", cardId: 1 },
      { playerId: "player-b", cardId: 2 }
    ]);
    assert.deepEqual(result.paidWinners.map(winner => winner.prize), [0, 0]);
    assert.deepEqual(result.payoutsByPlayer, { "player-a": 0, "player-b": 0 });
  }
});

test("wallet audit genesis entry verifies without an unknown prior-chain boundary", async () => {
  const entry = buildWalletAdjustmentAuditEntry({
    operationId: "genesis-operation", playerId: "2001", action: "credit", amount: 40,
    adminId: "7838251296", adminName: "Admin", reason: "Initial test adjustment",
    balanceBefore: 0, balanceAfter: 40, createdAt: 1000
  });
  entry.previousHash = "GENESIS";
  entry.hash = await createWalletAuditHash(entry);
  const result = await verifyWalletAdjustmentAudit([entry]);
  assert.equal(result.ok, true);
  assert.equal(result.checked, 1);
  assert.equal(result.legacy, 0);
  assert.equal(result.boundaryUnverified, 0);
  assert.deepEqual(result.tampered, []);
});

test("financial request retention never drops pending or approved unpaid withdrawals", () => {
  const requests = Array.from({ length: 305 }, (_, i) => ({
    id: String(i),
    status: i < 5 ? "pending" : i < 10 ? "approved_pending_payout" : "accepted"
  }));
  const retained = retainFinancialRequests(requests);
  assert.equal(retained.length, 300);
  assert.equal(retained.filter(r => ["pending", "approved_pending_payout"].includes(r.status)).length, 10);
  assert.deepEqual(retained.slice(0, 10).map(r => r.id), ["0","1","2","3","4","5","6","7","8","9"]);
});

test("financial request retention caps completed history after preserving pending", () => {
  const requests = [
    ...Array.from({ length: 4 }, (_, i) => ({ id: "p" + i, status: "pending" })),
    ...Array.from({ length: 3 }, (_, i) => ({ id: "a" + i, status: "approved_pending_payout" })),
    ...Array.from({ length: 400 }, (_, i) => ({ id: "c" + i, status: "rejected" }))
  ];
  const retained = retainFinancialRequests(requests);
  assert.equal(retained.length, 300);
  assert.equal(retained.filter(r => ["pending", "approved_pending_payout"].includes(r.status)).length, 7);
  assert.equal(retained[7].id, "c0");
  assert.equal(retained.at(-1).id, "c292");
});

test("financial request retention handles empty and invalid inputs", () => {
  assert.deepEqual(retainFinancialRequests(null), []);
  assert.deepEqual(retainFinancialRequests([]), []);
});



test("deposit amount boundaries are enforced in ETB", () => {
  assert.equal(isValidDepositAmount(40), true);
  assert.equal(isValidDepositAmount(1000000), true);
  for (const amount of [39.99, 1000000.01, 0, -1, NaN, Infinity]) {
    assert.equal(isValidDepositAmount(amount), false);
  }
});

test("withdrawal lifecycle permits only one review and one approved-to-paid transition", () => {
  const statuses = ["pending", "accepted", "approved_pending_payout", "paid", "rejected", "unknown"];
  for (const status of statuses) {
    assert.equal(canTransitionWithdrawal(status, "review"), status === "pending", "review: " + status);
    assert.equal(canTransitionWithdrawal(status, "confirm_paid"), status === "approved_pending_payout", "confirm paid: " + status);
  }
  for (const action of ["review", "confirm_paid", "unknown_action"]) {
    assert.equal(canTransitionWithdrawal("paid", action), false, "paid is terminal: " + action);
    assert.equal(canTransitionWithdrawal("rejected", action), false, "rejected is terminal: " + action);
  }
  assert.equal(canTransitionWithdrawal("approved_pending_payout", "review"), false);
  assert.equal(canTransitionWithdrawal("pending", "confirm_paid"), false);
});

test("approved but unpaid withdrawals still count as unresolved", () => {
  assert.equal(hasUnresolvedFinancialRequest([], [{ playerId: "2001", status: "approved_pending_payout" }], "2001"), true);
  assert.equal(hasUnresolvedFinancialRequest([], [{ playerId: "2001", status: "paid" }], "2001"), false);
});

test("rejected withdrawal refund restores wallet and withdrawable balances to the exact cent", () => {
  const wallet = { balance: 160.25, withdrawableBalance: 35.5 };
  const request = { id: "w-refund-1", playerId: "1001", amount: 40.25, withdrawableDeducted: true };
  const restored = calculateWithdrawalRefundBalances(wallet, request, [
    { id: request.id, playerId: "1001", amount: 40.25, status: "pending" }
  ]);
  assert.deepEqual(restored, { balance: 200.5, withdrawableBalance: 75.75 });
  assert.equal(wallet.balance, 160.25, "calculation must not mutate the stored wallet");
  assert.equal(wallet.withdrawableBalance, 35.5);
});

test("withdrawal refund does not add spendable winnings when no winnings were reserved", () => {
  const restored = calculateWithdrawalRefundBalances(
    { balance: 10, withdrawableBalance: 0 },
    { playerId: "1001", amount: 40, withdrawableDeducted: false },
    []
  );
  assert.deepEqual(restored, { balance: 50 });
});

test("withdrawal reconciliation identifies duplicate active requests for one player", () => {
  assert.deepEqual(findDuplicateActiveWithdrawals([
    { id: "w1", playerId: "1001", status: "pending" },
    { id: "w2", playerId: "1001", status: "approved_pending_payout" },
    { id: "w3", playerId: "1002", status: "pending" },
    { id: "w4", playerId: "1003", status: "accepted" },
    { id: "w5", playerId: "1003", status: "rejected" }
  ]), [{
    playerId: "1001",
    requestIds: ["w1", "w2"],
    statuses: ["pending", "approved_pending_payout"],
    count: 2
  }]);
  assert.deepEqual(findDuplicateActiveWithdrawals(null), []);
});

test("only pending withdrawals block a new withdrawal request for the same player", () => {
  const rows = [
    { playerId: "1001", status: "pending" },
    { playerId: "1002", status: "pending" },
    { playerId: "1001", status: "rejected" }
  ];
  assert.equal(hasUnresolvedFinancialRequest([], rows, "1001"), true);
  assert.equal(hasUnresolvedFinancialRequest([], rows, "1002"), true);
  assert.equal(hasUnresolvedFinancialRequest([], rows, "1003"), false);
  assert.equal(hasUnresolvedFinancialRequest([], [
    { playerId: "1001", status: "accepted" },
    { playerId: "1001", status: "paid" },
    { playerId: "1001", status: "rejected" }
  ], "1001"), false);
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
  assert.equal(totals.netServiceFeeAfterReferralBonuses, 2);
});

test("admin wallet adjustments are included in ledger history and lifetime totals", () => {
  const entries = [
    { type: "admin_wallet_credit", amount: 25 },
    { type: "admin_wallet_debit", amount: 7.5 }
  ];
  const history = summarizePlatformLedger(entries);
  const lifetime = entries.reduce((totals, entry) => addPlatformLedgerEntry(totals, entry), summarizePlatformLedger([]));
  assert.equal(history.adminWalletCredits, 25);
  assert.equal(history.adminWalletDebits, 7.5);
  assert.equal(lifetime.adminWalletCredits, 25);
  assert.equal(lifetime.adminWalletDebits, 7.5);
});

test("paid bingo prizes match between ledger history and lifetime totals", () => {
  const entries = [
    { type: "card_sale", grossAmount: 20, prizeContribution: 16, serviceFee: 4 },
    { type: "bingo_prize_paid", amount: 12.34 },
    { type: "bingo_prize_paid", amount: 3.66 }
  ];
  const fromHistory = summarizePlatformLedger(entries);
  const lifetime = entries.reduce((totals, entry) => addPlatformLedgerEntry(totals, entry), summarizePlatformLedger([]));
  assert.equal(fromHistory.prizesPaid, 16);
  assert.equal(lifetime.prizesPaid, 16);
  assert.equal(fromHistory.grossAmount, lifetime.grossAmount);
  assert.equal(fromHistory.prizeContribution, lifetime.prizeContribution);
  assert.equal(fromHistory.serviceFee, lifetime.serviceFee);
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

test("admin-only platform and finance routes reject every non-admin identity", () => {
  for (const route of ["/admin-platform-ledger", "/admin-withdrawal-reconciliation", "/admin-withdrawal-audit-review", "/admin-withdrawal-audit-snapshot", "/admin-wallet", "/admin-withdrawals", "/admin-deposits", "/admin-history"]) {
    assert.equal(isAdminOnlyRouteAuthorized(route, "111111", "7838251296"), false, route);
    assert.equal(isAdminOnlyRouteAuthorized(route, "7838251296", "7838251296"), true, route);
  }
});

test("finance review fails closed when the admin secret or verified user ID is missing", () => {
  const request = { playerId: "2001", agentId: "3001" };
  const assignments = { "2001": { agentId: "3001" } };
  const agents = { "3001": { active: true } };
  assert.match(financeReviewAuthorizationError("", request, assignments, agents), /Not authorized/i);
  assert.match(financeReviewAuthorizationError("9999", request, assignments, agents, ""), /Not authorized/i);
  assert.equal(financeReviewAuthorizationError("7838251296", request, assignments, agents, " 7838251296 "), null);
});

test("finance review authorization is limited to the assigned active agent or admin", () => {
  const request = { playerId: "2001", agentId: "3001" };
  const assignments = { "2001": { agentId: "3001" } };
  const activeAgents = { "3001": { active: true }, "3002": { active: true }, "3003": { active: false } };
  assert.equal(financeReviewAuthorizationError("7838251296", request, assignments, activeAgents, "7838251296"), null);
  assert.equal(financeReviewAuthorizationError("3001", request, assignments, activeAgents, "7838251296"), null);
  assert.match(financeReviewAuthorizationError("3002", request, assignments, activeAgents), /assigned/i);
  assert.match(financeReviewAuthorizationError("3003", request, assignments, activeAgents), /Not authorized/i);
  assert.match(financeReviewAuthorizationError("2001", request, assignments, activeAgents), /Not authorized/i);
});

test("finance review follows explicit reassignment and blocks inactive prior agent", () => {
  const request = { playerId: "2001", agentId: "3001", reviewAgentId: "3002" };
  const assignments = { "2001": { agentId: "3001" } };
  const agents = { "3001": { active: true }, "3002": { active: true } };
  assert.equal(financeReviewAuthorizationError("3002", request, assignments, agents, "7838251296"), null);
  assert.match(financeReviewAuthorizationError("3001", request, assignments, agents, "7838251296"), /assigned/i);
  agents["3002"].active = false;
  assert.match(financeReviewAuthorizationError("3002", request, assignments, agents), /Not authorized/i);
});

test("payout confirmation is admin-only", () => {
  assert.equal(isAdminOnlyRouteAuthorized("/confirm-withdrawal-paid", "7838251296", "7838251296"), true);
  assert.equal(isAdminOnlyRouteAuthorized("/confirm-withdrawal-paid", "111111", "7838251296"), false);
});

test("player finance request routes are not blocked by the admin-only gateway", () => {
  for (const route of ["/deposit-request", "/withdraw-request", "/review-deposit", "/review-withdrawal", "/agent-inbox", "/agent-approval-history"]) {
    assert.equal(isAdminOnlyRouteAuthorized(route, "111111", "7838251296"), true, route);
  }
});

test("ordinary player routes remain accessible to authenticated non-admin users", () => {
  for (const route of ["/state", "/join", "/leave", "/public-history"]) {
    assert.equal(isAdminOnlyRouteAuthorized(route, "111111", "7838251296"), true, route);
  }
});

test("bulk agent transfer reroutes pending requests using the pre-transfer customer assignment", async () => {
  const { reroutePendingAgentRequests } = await import("../worker.js");
  const originalAssignments = {
    "2001": { agentId: "3001" },
    "2002": { agentId: "3001" },
    "2003": { agentId: "3002" }
  };
  const deposits = [
    { id: "d1", playerId: "2001", status: "pending" },
    { id: "d2", playerId: "2002", status: "pending", agentId: "3001" },
    { id: "d3", playerId: "2003", status: "pending" },
    { id: "d4", playerId: "2001", status: "accepted" }
  ];
  const withdrawals = [
    { id: "w1", playerId: "2001", status: "pending", reviewAgentId: "3001" },
    { id: "w2", playerId: "2003", status: "pending", reviewAgentId: "3002" }
  ];

  const transferredAssignments = {
    ...originalAssignments,
    "2001": { agentId: "3002" },
    "2002": { agentId: "3002" }
  };

  assert.equal(reroutePendingAgentRequests(deposits, "3001", "3002", originalAssignments), 2);
  assert.equal(reroutePendingAgentRequests(withdrawals, "3001", "3002", originalAssignments), 1);
  assert.equal(deposits[0].reviewAgentId, "3002");
  assert.equal(deposits[1].reviewAgentId, "3002");
  assert.equal(deposits[2].reviewAgentId, undefined);
  assert.equal(deposits[3].reviewAgentId, undefined);
  assert.equal(withdrawals[0].reviewAgentId, "3002");
  assert.equal(withdrawals[1].reviewAgentId, "3002");
  assert.equal(transferredAssignments["2001"].agentId, "3002");
});

test("bulk agent transfer preserves explicit ownership by another agent", async () => {
  const { reroutePendingAgentRequests } = await import("../worker.js");
  const requests = [
    { playerId: "2001", status: "pending", reviewAgentId: "3999", agentId: "3001" },
    { playerId: "2002", status: "pending", agentId: "3001" }
  ];
  const assignments = { "2001": { agentId: "3001" }, "2002": { agentId: "3001" } };
  assert.equal(reroutePendingAgentRequests(requests, "3001", "3002", assignments), 1);
  assert.equal(requests[0].reviewAgentId, "3999");
  assert.equal(requests[1].reviewAgentId, "3002");
});


test("account deletion is blocked while an approved withdrawal awaits manual payout", () => {
  const deposits = [];
  const withdrawals = [
    { playerId: "1001", status: "approved_pending_payout" },
    { playerId: "1002", status: "paid" },
    { playerId: "1003", status: "rejected" }
  ];
  assert.equal(hasUnresolvedFinancialRequest(deposits, withdrawals, "1001"), true);
  assert.equal(hasUnresolvedFinancialRequest(deposits, withdrawals, "1002"), false);
  assert.equal(hasUnresolvedFinancialRequest(deposits, withdrawals, "1003"), false);
  assert.equal(hasUnresolvedFinancialRequest([{ playerId: "1001", status: "pending" }], [], "1001"), true);
  assert.equal(hasUnresolvedFinancialRequest(null, null, "1001"), false);
});


test("demo mode keeps simulated wallet routes available and blocks live payout routes", () => {
  const simulatedWalletRoutes = ["/deposit-request", "/withdraw-request", "/review-deposit", "/review-withdrawal", "/admin-wallet"];
  for (const route of simulatedWalletRoutes) {
    assert.equal(isDemoMoneyRouteBlocked(true, route), false, route);
    assert.equal(isDemoMoneyRouteBlocked(false, route), false, route);
  }
  const livePayoutRoutes = ["/confirm-withdrawal-paid", "/admin-agent-commission-payout"];
  for (const route of livePayoutRoutes) {
    assert.equal(isDemoMoneyRouteBlocked(true, route), true, route);
    assert.equal(isDemoMoneyRouteBlocked(false, route), false, route);
  }
  for (const route of ["/state", "/join", "/wallet", "/admin-platform-ledger", "/admin-withdrawal-reconciliation", "/agent-inbox"]) {
    assert.equal(isDemoMoneyRouteBlocked(true, route), false, route);
  }
});


test("lifetime ledger merge deduplicates archived and recent entries without dropping older transactions", () => {
  const archived = [
    { id: "old-card", type: "card_sale", grossAmount: 10, prizeContribution: 8, serviceFee: 2, createdAt: 100 },
    { id: "deposit-1", type: "deposit_accepted", amount: 40, createdAt: 200 }
  ];
  const recent = [
    { id: "deposit-1", type: "deposit_accepted", amount: 40, createdAt: 200 },
    { id: "new-card", type: "card_sale", grossAmount: 20, prizeContribution: 16, serviceFee: 4, createdAt: 300 }
  ];
  const merged = mergePlatformLedgerEntries(archived, recent);
  assert.equal(merged.length, 3);
  const totals = summarizePlatformLedger(merged);
  assert.equal(totals.grossAmount, 30);
  assert.equal(totals.depositCredits, 40);
  assert.equal(totals.serviceFee, 6);
  assert.equal(totals.prizeContribution, 24);
});


test("net service fee deducts referral bonuses without mislabeling it as final company profit", () => {
  const totals = summarizePlatformLedger([
    { type: "card_sale", grossAmount: 100, prizeContribution: 80, serviceFee: 20 },
    { type: "referral_bonus", amount: 5 }
  ]);
  assert.equal(totals.serviceFee, 20);
  assert.equal(totals.referralBonuses, 5);
  assert.equal(totals.netServiceFeeAfterReferralBonuses, 15);
});


test("deposit and withdrawal ledger summary separates accepted, pending, paid, and refunded funds", () => {
  const totals = summarizePlatformLedger([
    { type: "deposit_accepted", amount: 300, reviewedBy: "agent-1" },
    { type: "withdrawal_pending", amount: 150 },
    { type: "withdrawal_accepted", amount: 80, pendingDelta: -80, paidBy: "admin-1" },
    { type: "withdrawal_refunded", amount: 20, pendingDelta: -20, reviewedBy: "agent-1" }
  ]);
  assert.equal(totals.depositCredits, 300);
  assert.equal(totals.pendingWithdrawals, 50);
  assert.equal(totals.withdrawalPaid, 80);
  assert.equal(totals.withdrawalRefunds, 20);
});

test("withdrawable balance excludes deposits and other wallet credits", async () => {
  const { getWithdrawableBalance } = await import("../worker.js");
  const wallet = {
    balance: 240,
    totalBingoWinnings: 90,
    transactions: [
      { type: "deposit", amount: 100 },
      { type: "signup_bonus", amount: 10 },
      { type: "bingo_prize", amount: 90 }
    ]
  };
  assert.equal(getWithdrawableBalance(wallet, [], "1001"), 90);
  assert.equal(getWithdrawableBalance(wallet, [
    { playerId: "1001", amount: 30, status: "pending" },
    { playerId: "1001", amount: 20, status: "rejected" },
    { playerId: "1002", amount: 15, status: "paid" }
  ], "1001"), 60);
});

test("stored withdrawable balance is authoritative and never includes deposit credits", async () => {
  const { getWithdrawableBalance } = await import("../worker.js");
  assert.equal(getWithdrawableBalance({ balance: 500, totalBingoWinnings: 100, withdrawableBalance: 35 }, [
    { playerId: "1001", amount: 40, status: "pending" }
  ], "1001"), 35);
  assert.equal(getWithdrawableBalance({ balance: 500, totalBingoWinnings: 100, withdrawableBalance: 0 }, []), 0);
});


test("agent commission report filters accepted withdrawals by decision timestamp and agent attribution", () => {
  const withdrawals = [
    { id: "in", playerId: "2001", status: "paid", agentId: "3001", reviewedAt: 200 },
    { id: "old", playerId: "2001", status: "accepted", agentId: "3001", acceptedAt: 99 },
    { id: "reassigned", playerId: "2001", status: "paid", agentId: "3001", reviewAgentId: "3002", paidAt: 250 },
    { id: "current-assignment", playerId: "2002", status: "approved_pending_payout", createdAt: 220 },
    { id: "pending", playerId: "2001", status: "pending", agentId: "3001", createdAt: 210 }
  ];
  const assignments = { "2002": { agentId: "3001" } };
  const inRange = timestamp => Number(timestamp || 0) >= 150 && Number(timestamp || 0) <= 230;
  const result = filterAgentAcceptedWithdrawals(withdrawals, "3001", assignments, inRange);
  assert.deepEqual(result.map(row => row.id), ["in", "current-assignment"]);
  assert.deepEqual(filterAgentAcceptedWithdrawals(withdrawals, "3002", assignments, timestamp => Number(timestamp || 0) >= 150 && Number(timestamp || 0) <= 300).map(row => row.id), ["reassigned"]);
});

test("player wallet reconciliation labels residuals as opening-balance review, not proven mismatches", () => {
  const active = { "1001": { balance: 120 }, "1002": { balance: 0 }, "1003": { balance: 55 } };
  const legacy = { "1004": { balance: 20 } };
  const ledger = new Map([
    ["1001", { credits: 100, debits: 30, entries: 4 }],
    ["1002", { credits: 0, debits: 0, entries: 2 }],
    ["1003", { credits: 0, debits: 0, entries: 0 }],
    ["1005", { credits: 40, debits: 0, entries: 1 }]
  ]);
  const result = reconcilePlayerWalletLedger(["1001", "1002", "1003", "1004", "1005"], active, legacy, ledger);
  const byId = Object.fromEntries(result.reconciliation.map(row => [row.playerId, row]));
  assert.equal(byId["1001"].difference, 50);
  assert.equal(byId["1001"].status, "opening_balance_review");
  assert.equal(byId["1002"].status, "matched");
  assert.equal(byId["1003"].status, "no_ledger_history");
  assert.equal(byId["1004"].status, "no_ledger_history");
  assert.equal(byId["1005"].status, "missing_wallet");
  assert.equal(result.reviewCount, 4);
  assert.equal(result.missingWalletCount, 1);
});


test("platform ledger integrity audit flags missing identifiers, invalid wallet rows, and conflicting duplicate IDs", async () => {
  const { auditPlatformLedgerIntegrity } = await import("../worker.js");
  const audit = auditPlatformLedgerIntegrity(
    [
      { id: "same", type: "deposit_accepted", playerId: "1001", amount: 40, createdAt: 100 },
      { type: "card_sale", playerId: "1001", grossAmount: 10, createdAt: 110 },
      { id: "bad", type: "bingo_prize_paid", playerId: "1002", amount: "not-a-number", createdAt: 120 },
      { id: "same", type: "deposit_accepted", playerId: "1001", amount: 45, createdAt: 100 }
    ],
    [
      { id: "same", type: "deposit_accepted", playerId: "1001", amount: 40, createdAt: 100 }
    ]
  );
  assert.equal(audit.entryCount, 5);
  assert.equal(audit.missingIdCount, 1);
  assert.equal(audit.missingPlayerIdCount, 0);
  assert.equal(audit.invalidAmountCount, 1);
  assert.equal(audit.conflictingIdCount, 1);
  assert.deepEqual(audit.conflictingIds, ["same"]);
});

test("platform ledger integrity audit ignores identical archive and recent overlap", async () => {
  const { auditPlatformLedgerIntegrity } = await import("../worker.js");
  const entry = { id: "deposit-1", type: "deposit_accepted", playerId: "1001", amount: 40, createdAt: 100 };
  const audit = auditPlatformLedgerIntegrity([entry], [entry]);
  assert.equal(audit.conflictingIdCount, 0);
  assert.equal(audit.missingIdCount, 0);
  assert.equal(audit.invalidAmountCount, 0);
});


test("player wallet ledger aggregation ignores non-wallet finance events", () => {
  const ledger = aggregatePlayerWalletLedger([
    { type: "deposit_accepted", playerId: "1001", amount: 50 },
    { type: "card_sale", playerId: "1001", grossAmount: 10 },
    { type: "agent_commission_accrued", playerId: "1001", amount: 5 },
    { type: "withdrawal_pending", amount: 3 },
    { type: "bingo_prize_paid", playerId: "1002", amount: 20 }
  ]);
  assert.deepEqual(ledger.get("1001"), { credits: 50, debits: 10, entries: 2 });
  assert.deepEqual(ledger.get("1002"), { credits: 20, debits: 0, entries: 1 });
  assert.equal(ledger.has(""), false);
});

test("player wallet reconciliation detects a mismatch only when a ledger opening balance exists", () => {
  const active = {
    "1001": { balance: 120, ledgerOpeningBalance: 50 },
    "1002": { balance: 130 }
  };
  const ledger = new Map([
    ["1001", { credits: 80, debits: 10, entries: 3 }],
    ["1002", { credits: 80, debits: 0, entries: 2 }]
  ]);
  const result = reconcilePlayerWalletLedger(["1001", "1002"], active, {}, ledger);
  const byId = Object.fromEntries(result.reconciliation.map(row => [row.playerId, row]));
  assert.equal(byId["1001"].expectedBalance, 120);
  assert.equal(byId["1001"].difference, 0);
  assert.equal(byId["1001"].status, "matched");
  assert.equal(byId["1002"].status, "opening_balance_review");
  assert.equal(result.mismatchCount, 0);
  active["1001"].balance = 121;
  const mismatch = reconcilePlayerWalletLedger(["1001"], active, {}, ledger);
  assert.equal(mismatch.reconciliation[0].status, "verified_mismatch");
  assert.equal(mismatch.mismatchCount, 1);
});


test("wallet adjustment audit preserves actor, reason, operation ID and before/after balances", () => {
  const entry = buildWalletAdjustmentAuditEntry({
    operationId: "op-123", playerId: "1001", action: "add", amount: 25.5,
    adminId: "7838251296", adminName: "Main Admin", reason: "Correction approved",
    balanceBefore: 40, balanceAfter: 65.5, createdAt: 1700000000000
  });
  assert.equal(entry.operationId, "op-123");
  assert.equal(entry.playerId, "1001");
  assert.equal(entry.action, "credit");
  assert.equal(entry.adminId, "7838251296");
  assert.equal(entry.adminName, "Main Admin");
  assert.equal(entry.reason, "Correction approved");
  assert.equal(entry.balanceBefore, 40);
  assert.equal(entry.balanceAfter, 65.5);
  assert.equal(entry.mode, "simulated");
  assert.equal(entry.createdAt, 1700000000000);
});

test("wallet adjustment audit trims reason and rounds amounts to cents", () => {
  const entry = buildWalletAdjustmentAuditEntry({
    operationId: "op-124", playerId: "1002", action: "subtract", amount: 10.126,
    reason: "  reviewed correction  ", balanceBefore: 20.005, balanceAfter: 9.879
  });
  assert.equal(entry.action, "debit");
  assert.equal(entry.amount, 10.13);
  assert.equal(entry.reason, "reviewed correction");
  assert.equal(entry.balanceBefore, 20.01);
  assert.equal(entry.balanceAfter, 9.88);
});


test("new simulated wallet adjustment records receive a verifiable hash immediately", async () => {
  const first = buildWalletAdjustmentAuditEntry({
    operationId: "11111111-1111-4111-8111-111111111111",
    playerId: "1234", action: "add", amount: 5, adminId: "9",
    reason: "test-only adjustment", balanceBefore: 0, balanceAfter: 5, createdAt: 100
  });
  first.previousHash = "LEGACY_UNVERIFIED";
  first.hash = await createWalletAuditHash(first);
  assert.match(first.hash, /^[a-f0-9]{64}$/);
  const firstCheck = await verifyWalletAdjustmentAudit([first]);
  assert.deepEqual(
    { ok: firstCheck.ok, checked: firstCheck.checked, legacy: firstCheck.legacy, tampered: firstCheck.tampered },
    { ok: true, checked: 1, legacy: 0, tampered: [] }
  );

  const second = buildWalletAdjustmentAuditEntry({
    operationId: "22222222-2222-4222-8222-222222222222",
    playerId: "1234", action: "subtract", amount: 2, adminId: "9",
    reason: "second test adjustment", balanceBefore: 5, balanceAfter: 3, createdAt: 200
  });
  second.previousHash = first.hash;
  second.hash = await createWalletAuditHash(second);
  const chainCheck = await verifyWalletAdjustmentAudit([second, first]);
  assert.deepEqual(
    { ok: chainCheck.ok, checked: chainCheck.checked, legacy: chainCheck.legacy, tampered: chainCheck.tampered },
    { ok: true, checked: 2, legacy: 0, tampered: [] }
  );

  const duplicate = { ...first };
  const duplicateCheck = await verifyWalletAdjustmentAudit([second, first, duplicate]);
  assert.equal(duplicateCheck.ok, false);
  assert.deepEqual(duplicateCheck.tampered, [first.operationId]);
});

test("wallet adjustment audit hash chain detects edits and marks legacy boundary unverified", async () => {
  const oldest = buildWalletAdjustmentAuditEntry({operationId:"old",playerId:"1234",action:"add",amount:10,adminId:"9",reason:"legacy row",balanceBefore:0,balanceAfter:10,createdAt:100});
  const middle = buildWalletAdjustmentAuditEntry({operationId:"middle",playerId:"1234",action:"subtract",amount:2,adminId:"9",reason:"test debit",balanceBefore:10,balanceAfter:8,createdAt:200});
  middle.previousHash = "LEGACY_UNVERIFIED";
  middle.hash = await createWalletAuditHash(middle);
  const newest = buildWalletAdjustmentAuditEntry({operationId:"newest",playerId:"1234",action:"add",amount:3,adminId:"9",reason:"test credit",balanceBefore:8,balanceAfter:11,createdAt:300});
  newest.previousHash = middle.hash;
  newest.hash = await createWalletAuditHash(newest);
  const verified = await verifyWalletAdjustmentAudit([newest,middle,oldest]);
  assert.equal(verified.ok,true);
  assert.equal(verified.checked,2);
  assert.equal(verified.legacy,1);
  assert.equal(verified.boundaryUnverified,1);
  const altered = {...newest,amount:300};
  const failed = await verifyWalletAdjustmentAudit([altered,middle,oldest]);
  assert.equal(failed.ok,false);
  assert.deepEqual(failed.tampered,["newest"]);
});

test("wallet audit hash verification accepts a retained chain whose older predecessor was truncated", async () => {
  const retainedOldest = buildWalletAdjustmentAuditEntry({operationId:"retained-oldest",playerId:"1234",action:"add",amount:4,adminId:"9",reason:"retained record",balanceBefore:0,balanceAfter:4,createdAt:100});
  retainedOldest.previousHash = "hash-of-pruned-predecessor";
  retainedOldest.hash = await createWalletAuditHash(retainedOldest);
  const newest = buildWalletAdjustmentAuditEntry({operationId:"retained-newest",playerId:"1234",action:"subtract",amount:1,adminId:"9",reason:"newer retained record",balanceBefore:4,balanceAfter:3,createdAt:200});
  newest.previousHash = retainedOldest.hash;
  newest.hash = await createWalletAuditHash(newest);
  const result = await verifyWalletAdjustmentAudit([newest,retainedOldest]);
  assert.equal(result.ok,true);
  assert.equal(result.checked,2);
  assert.equal(result.boundaryUnverified,1);
  assert.deepEqual(result.tampered,[]);
});


test("deposit reconciliation verifies accepted wallet and ledger records and rejects financial entries for pending requests", () => {
  const requests = [
    { id: "d1", playerId: "1001", status: "pending", amount: 40 },
    { id: "d2", playerId: "1001", status: "accepted", amount: 50 },
    { id: "d3", playerId: "1002", status: "rejected", amount: 60 }
  ];
  const wallets = {
    "1001": { transactions: [{ id: "d2", type: "deposit", amount: 50 }] },
    "1002": { transactions: [] }
  };
  const ledger = [{ id: "l2", requestId: "d2", type: "deposit_accepted", amount: 50 }];
  const clean = reconcileDepositFinancialRecords(requests, wallets, ledger);
  assert.equal(clean.checkedRequests, 3);
  assert.equal(clean.mismatchCount, 0);
  assert.equal(clean.matchedRequests, 1);

  const corrupted = reconcileDepositFinancialRecords(requests, {
    "1001": { transactions: [{ id: "d2", type: "withdraw", amount: 49 }, { id: "d2", type: "deposit", amount: 50 }] },
    "1002": { transactions: [{ id: "d3", type: "deposit", amount: 60 }] }
  }, [
    { id: "l2a", requestId: "d2", type: "deposit_accepted", amount: 50 },
    { id: "l2b", requestId: "d2", type: "deposit_accepted", amount: 50 },
    { id: "l3", requestId: "d3", type: "deposit_accepted", amount: 60 }
  ]);
  assert.equal(corrupted.matchedRequests, 0, "records with duplicate wallet or ledger entries are not matched");
  assert.deepEqual(corrupted.mismatches.map(item => item.issue), [
    "duplicate_deposit_wallet_transaction",
    "duplicate_deposit_ledger_event",
    "unexpected_deposit_wallet_transaction",
    "unexpected_deposit_ledger_event"
  ]);
});

test("deposit reconciliation reports evicted wallet history separately", () => {
  const result = reconcileDepositFinancialRecords(
    [{ id: "old-deposit", playerId: "1001", status: "accepted", amount: 40, createdAt: 100 }],
    { "1001": { transactions: [{ id: "newer", type: "card_sale", amount: 10, createdAt: 200 }] } },
    [{ requestId: "old-deposit", type: "deposit_accepted", amount: 40 }]
  );
  assert.equal(result.checkedRequests, 1);
  assert.equal(result.walletHistoryNotRetained, 1);
  assert.equal(result.mismatchCount, 0);
  assert.deepEqual(result.mismatches, []);
});

test("withdrawal wallet reconciliation checks request status, transaction identity, type and amount", async () => {
  const { reconcileWithdrawalWalletRecords } = await import("../worker.js");
  const requests = [
    { id: "w1", playerId: "1001", status: "pending", amount: 40 },
    { id: "w2", playerId: "1001", status: "rejected", amount: 50 },
    { id: "w3", playerId: "1001", status: "approved_pending_payout", amount: 60 },
    { id: "w4", playerId: "1001", status: "paid", amount: 70 }
  ];
  const wallets = {
    "1001": { transactions: [
      { id: "w1", type: "withdrawal_pending", amount: 40 },
      { id: "w2", type: "withdrawal_refund", amount: 50 },
      { id: "w3", type: "withdrawal_approved", amount: 60 },
      { id: "w4", type: "withdraw", amount: 70 }
    ] }
  };
  const clean = reconcileWithdrawalWalletRecords(requests, wallets);
  assert.equal(clean.checkedRequests, 4);
  assert.equal(clean.mismatchCount, 0);

  wallets["1001"].transactions[1].amount = 49;
  wallets["1001"].transactions.push({ id: "w4", type: "withdraw", amount: 70 });
  const audit = reconcileWithdrawalWalletRecords(requests, wallets);
  assert.equal(audit.mismatchCount, 2);
  assert.deepEqual(audit.mismatches.map(item => item.issue), [
    "wallet_transaction_amount_mismatch",
    "duplicate_wallet_transaction"
  ]);
});

test("withdrawal wallet reconciliation counts only supported request statuses", async () => {
  const { reconcileWithdrawalWalletRecords } = await import("../worker.js");
  const result = reconcileWithdrawalWalletRecords(
    [
      { id: "known-pending", playerId: "1015", status: "pending", amount: 10 },
      { id: "unknown-status", playerId: "1015", status: "archived", amount: 20 },
      { playerId: "1015", status: "paid", amount: 30 }
    ],
    { "1015": { transactions: [
      { id: "known-pending", type: "withdrawal_pending", amount: 10 }
    ] } }
  );
  assert.equal(result.checkedRequests, 1);
  assert.equal(result.mismatchCount, 0);
});

test("withdrawal wallet reconciliation accepts demo-approved withdrawals and flags missing wallet history", async () => {
  const { reconcileWithdrawalWalletRecords } = await import("../worker.js");
  const accepted = reconcileWithdrawalWalletRecords(
    [{ id: "w5", playerId: "1002", status: "accepted", amount: 25 }],
    { "1002": { transactions: [{ id: "w5", type: "withdraw", amount: 25 }] } }
  );
  assert.equal(accepted.mismatchCount, 0);
  const missing = reconcileWithdrawalWalletRecords(
    [{ id: "w6", playerId: "1003", status: "paid", amount: 30 }],
    { "1003": { transactions: [] } }
  );
  assert.equal(missing.mismatchCount, 1);
  assert.equal(missing.mismatches[0].issue, "missing_wallet_transaction");
});


test("withdrawal activity reconciliation requires exactly one matching review and payout audit event", async () => {
  const { reconcileWithdrawalActivityRecords } = await import("../worker.js");
  const requests = [
    { id: "r1", playerId: "1001", status: "rejected" },
    { id: "r2", playerId: "1002", status: "accepted" },
    { id: "r3", playerId: "1003", status: "approved_pending_payout" },
    { id: "r4", playerId: "1004", status: "paid" }
  ];
  const events = [
    { id: "a1", requestId: "r1", action: "withdrawal_request_reject" },
    { id: "a2", requestId: "r2", action: "withdrawal_request_accept" },
    { id: "a3", requestId: "r3", action: "withdrawal_request_accept" },
    { id: "a4", requestId: "r4", action: "withdrawal_request_accept" },
    { id: "a5", requestId: "r4", action: "withdrawal_marked_paid" }
  ];
  const clean = reconcileWithdrawalActivityRecords(requests, events);
  assert.equal(clean.checkedRequests, 4);
  assert.equal(clean.mismatchCount, 0);

  events.push({ id: "a6", requestId: "r4", action: "withdrawal_marked_paid" });
  events.splice(0, 1);
  const audit = reconcileWithdrawalActivityRecords(requests, events);
  assert.equal(audit.mismatchCount, 2);
  assert.deepEqual(audit.mismatches.map(item => item.issue), [
    "missing_admin_activity",
    "duplicate_admin_activity"
  ]);
});


test("withdrawal ledger reconciliation retains duplicate active request checks", async () => {
  const { reconcileWithdrawalLedgerRecords } = await import("../worker.js");
  const result = reconcileWithdrawalLedgerRecords([
    { id: "active-1", playerId: "1010", status: "pending", amount: 20 },
    { id: "active-2", playerId: "1010", status: "approved_pending_payout", amount: 30 }
  ], []);
  assert.equal(result.mismatches.some(item => item.issue === "duplicate_active_withdrawal_requests"), true);
});


test("withdrawal ledger reconciliation accepts legacy paid records without an intermediate approval event", async () => {
  const { reconcileWithdrawalLedgerRecords } = await import("../worker.js");
  const legacy = reconcileWithdrawalLedgerRecords(
    [{ id: "legacy-paid", playerId: "1012", status: "paid", amount: 35 }],
    [
      { id: "legacy-pending", requestId: "legacy-paid", type: "withdrawal_pending", amount: 35 },
      { id: "legacy-paid-event", requestId: "legacy-paid", type: "withdrawal_accepted", amount: 35, pendingAlreadyReleased: true }
    ]
  );
  assert.equal(legacy.mismatchCount, 0);

  const current = reconcileWithdrawalLedgerRecords(
    [{ id: "current-paid", playerId: "1013", status: "paid", amount: 45 }],
    [
      { id: "current-pending", requestId: "current-paid", type: "withdrawal_pending", amount: 45 },
      { id: "current-approved", requestId: "current-paid", type: "withdrawal_approved_pending_payout", amount: 45 },
      { id: "current-paid-event", requestId: "current-paid", type: "withdrawal_accepted", amount: 45, pendingAlreadyReleased: true }
    ]
  );
  assert.equal(current.mismatchCount, 0);

  const duplicatedApproval = reconcileWithdrawalLedgerRecords(
    [{ id: "duplicate-approval", playerId: "1014", status: "paid", amount: 55 }],
    [
      { requestId: "duplicate-approval", type: "withdrawal_pending", amount: 55 },
      { requestId: "duplicate-approval", type: "withdrawal_approved_pending_payout", amount: 55 },
      { requestId: "duplicate-approval", type: "withdrawal_approved_pending_payout", amount: 55 },
      { requestId: "duplicate-approval", type: "withdrawal_accepted", amount: 55 }
    ]
  );
  assert.equal(duplicatedApproval.mismatchCount, 1);
  assert.equal(duplicatedApproval.mismatches[0].issue, "duplicate_withdrawal_ledger_event");
  assert.equal(duplicatedApproval.mismatches[0].eventType, "withdrawal_approved_pending_payout");
});

test("withdrawal ledger reconciliation flags events that do not match the final request status", async () => {
  const { reconcileWithdrawalLedgerRecords } = await import("../worker.js");
  const result = reconcileWithdrawalLedgerRecords(
    [{ id: "unexpected-ledger", playerId: "1011", status: "pending", amount: 15 }],
    [
      { requestId: "unexpected-ledger", type: "withdrawal_pending", amount: 15 },
      { requestId: "unexpected-ledger", type: "withdrawal_refunded", amount: 15 }
    ]
  );
  assert.equal(result.mismatchCount, 1);
  assert.equal(result.mismatches[0].issue, "unexpected_withdrawal_ledger_event");
});


test("withdrawal audit resolution links only a matching, hashed wallet adjustment", async () => {
  const operationId = "11111111-1111-4111-8111-111111111111";
  const entry = buildWalletAdjustmentAuditEntry({
    operationId, playerId: "1234", action: "add", amount: 40,
    adminId: "7838251296", adminName: "Admin", reason: "verified refund correction",
    balanceBefore: 0, balanceAfter: 40, createdAt: 100
  });
  entry.previousHash = "LEGACY_UNVERIFIED";
  entry.hash = await createWalletAuditHash(entry);
  const operations = {
    [operationId]: {
      fingerprint: { playerId: "1234", action: "add", amount: 40, reason: "verified refund correction" }
    }
  };
  assert.equal((await verifyWithdrawalAuditAdjustmentLink(operationId, "1234", operations, [entry])).ok, true);
  const duplicateEntry = { ...entry };
  assert.deepEqual(
    await verifyWithdrawalAuditAdjustmentLink(operationId, "1234", operations, [entry, duplicateEntry]),
    { ok: false, reason: "duplicate_adjustment" }
  );
  assert.equal((await verifyWithdrawalAuditAdjustmentLink(operationId, "9999", operations, [entry])).ok, false);
  assert.equal((await verifyWithdrawalAuditAdjustmentLink(operationId, "1234", {}, [entry])).ok, false);
  const tampered = { ...entry, amount: 41 };
  assert.equal((await verifyWithdrawalAuditAdjustmentLink(operationId, "1234", operations, [tampered])).ok, false);
  const mismatchedReason = {
    ...operations,
    [operationId]: { fingerprint: { ...operations[operationId].fingerprint, reason: "different reason" } }
  };
  assert.equal((await verifyWithdrawalAuditAdjustmentLink(operationId, "1234", mismatchedReason, [entry])).ok, false);
});


test("withdrawal audit review reconciliation detects broken request and adjustment references", async () => {
  const operationId = "22222222-2222-4222-8222-222222222222";
  const entry = buildWalletAdjustmentAuditEntry({
    operationId, playerId: "1234", action: "add", amount: 40,
    adminId: "7838251296", adminName: "Admin", reason: "verified refund correction",
    balanceBefore: 0, balanceAfter: 40, createdAt: 200
  });
  entry.previousHash = "LEGACY_UNVERIFIED";
  entry.hash = await createWalletAuditHash(entry);
  const operations = {
    [operationId]: {
      fingerprint: { playerId: "1234", action: "add", amount: 40, reason: "verified refund correction" }
    }
  };
  const requests = [
    { id: "wd-101", playerId: "1234", status: "rejected" },
    { id: "wd-102", playerId: "1234", status: "rejected" }
  ];
  const reviewMeta = { issue: "missing_wallet_transaction", reviewedBy: "7838251296", reviewedAt: 300, note: "Reviewed against wallet and ledger records" };
  const reviews = [
    { ...reviewMeta, id: "rv-1", requestId: "wd-101", playerId: "1234", resolution: "wallet_adjustment_recorded", operationId },
    { ...reviewMeta, id: "rv-2", requestId: "wd-102", playerId: "1234", resolution: "wallet_adjustment_recorded", operationId },
    { ...reviewMeta, id: "rv-3", requestId: "wd-missing", playerId: "1234", resolution: "resolved_no_change" },
    { ...reviewMeta, id: "rv-4", requestId: "wd-101", playerId: "9999", resolution: "resolved_no_change" }
  ];
  const result = await reconcileWithdrawalAuditReviews(requests, reviews, operations, [entry], "7838251296");
  assert.equal(result.checkedReviews, 4);
  assert.equal(result.mismatchCount, 3);
  assert.deepEqual(result.mismatches.map(item => item.issue), [
    "withdrawal_audit_adjustment_reused",
    "withdrawal_audit_request_missing",
    "withdrawal_audit_player_mismatch"
  ]);
  const repeatedSameRequest = await reconcileWithdrawalAuditReviews(
    requests,
    [
      { ...reviewMeta, id: "rv-same-1", requestId: "wd-101", playerId: "1234", resolution: "wallet_adjustment_recorded", operationId },
      { ...reviewMeta, id: "rv-same-2", requestId: "wd-101", playerId: "1234", resolution: "wallet_adjustment_recorded", operationId }
    ],
    operations, [entry], "7838251296"
  );
  assert.equal(repeatedSameRequest.mismatchCount, 1);
  assert.equal(repeatedSameRequest.mismatches[0].issue, "withdrawal_audit_adjustment_reused");

  const tampered = { ...entry, amount: 41 };
  const invalid = await reconcileWithdrawalAuditReviews(
    requests, [reviews[0]], operations, [tampered], "7838251296"
  );
  assert.equal(invalid.mismatchCount, 1);
  assert.equal(invalid.mismatches[0].issue, "withdrawal_audit_adjustment_link_invalid");

  const corrupted = await reconcileWithdrawalAuditReviews(
    requests,
    [{ ...reviewMeta, id: "rv-duplicate", requestId: "wd-101", playerId: "1234", resolution: "resolved_no_change", operationId, reviewedBy: "9999", reviewedAt: null, issue: "unknown_issue" },
     { ...reviewMeta, id: "rv-duplicate", requestId: "wd-101", playerId: "1234", resolution: "unknown_resolution" }],
    operations,
    [entry], "7838251296"
  );
  assert.deepEqual(corrupted.mismatches.map(item => item.issue), [
    "withdrawal_audit_issue_invalid",
    "withdrawal_audit_reviewer_metadata_invalid",
    "withdrawal_audit_unexpected_operation",
    "withdrawal_audit_review_id_invalid",
    "withdrawal_audit_resolution_invalid"
  ]);
});


test("withdrawal audit snapshots are built from stored reconciliation data and history merges archives", async () => {
  const values = new Map();
  const txn = {
    get: async key => values.get(key),
    list: async ({ prefix }) => new Map([...values.entries()].filter(([key]) => key.startsWith(prefix)))
  };
  const audit = await buildWithdrawalReconciliationInTransaction(txn, true);
  assert.equal(audit.ok, true);
  assert.equal(audit.mode, "simulated");
  assert.equal(audit.checkedRequests, 0);
  assert.equal(audit.mismatchCount, 0);
  const older = { id: "snapshot-old", checkedAt: 100, mismatchCount: 2 };
  const newer = { id: "snapshot-new", checkedAt: 200, mismatchCount: 0 };
  values.set("withdrawalAuditSnapshots", [newer]);
  values.set("withdrawalAuditSnapshotArchive:2026-12", [older, newer]);
  const history = await getWithdrawalAuditSnapshots(txn);
  assert.deepEqual(history.map(item => item.id), ["snapshot-new", "snapshot-old"]);
});


function makeFinancialRoom(initial = {}, envOverrides = {}) {
  const values = new Map(Object.entries(initial));
  let transactionQueue = Promise.resolve();
  const storage = {
    get: async key => values.get(key),
    put: async (key, value) => { values.set(key, value); },
    list: async ({ prefix = "" } = {}) => new Map([...values.entries()].filter(([key]) => String(key).startsWith(prefix))),
    transaction: async callback => {
      let release;
      const previous = transactionQueue;
      transactionQueue = new Promise(resolve => { release = resolve; });
      await previous;
      try {
        const txn = {
          get: async key => values.get(key),
          put: async (key, value) => { values.set(key, value); },
          list: async ({ prefix = "" } = {}) => new Map([...values.entries()].filter(([key]) => String(key).startsWith(prefix))),
          delete: async key => values.delete(key)
        };
        return await callback(txn);
      } finally {
        release();
      }
    }
  };
  return {
    room: new BingoRoom({ storage }, { DEMO_MODE: "true", DRAW_INTERVAL_MS: "4000", ADMIN_TELEGRAM_ID: "admin-review", ...envOverrides }),
    values
  };
}

async function postFinancialRequest(room, path, playerId, body) {
  const response = await room.fetch(new Request("https://zema.test" + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": playerId,
      "X-Verified-Telegram-Name": "Test Player"
    },
    body: JSON.stringify(body)
  }));
  return { status: response.status, body: await response.json() };
}

test("concurrent deposit submissions for one player create only one pending request", async () => {
  const { room, values } = makeFinancialRoom();
  const results = await Promise.all([
    postFinancialRequest(room, "/deposit-request", "player-deposit", {
      method: "DEMO-TELEBIRR", amount: 40, reference: "REF-A100"
    }),
    postFinancialRequest(room, "/deposit-request", "player-deposit", {
      method: "DEMO-TELEBIRR", amount: 40, reference: "REF-A101"
    })
  ]);
  assert.equal(results.filter(result => result.status === 200 && result.body.ok).length, 1);
  assert.equal(results.filter(result => result.status === 409).length, 1);
  assert.equal((values.get("depositRequests") || []).filter(request => request.playerId === "player-deposit" && request.status === "pending").length, 1);
  assert.equal(Object.keys(values.get("depositReferenceIndex") || {}).length, 1);
});

test("concurrent withdrawal submissions reserve wallet funds only once", async () => {
  const initialWallet = {
    balance: 100,
    totalBingoWinnings: 100,
    withdrawableBalance: 100,
    transactions: [{ id: "prize-seed", type: "bingo_prize", amount: 100 }]
  };
  const { room, values } = makeFinancialRoom({ demoWallets: { "player-withdraw": initialWallet } });
  const body = { method: "DEMO-TELEBIRR", amount: 40, account: "0912345678", accountName: "Test Player" };
  const results = await Promise.all([
    postFinancialRequest(room, "/withdraw-request", "player-withdraw", body),
    postFinancialRequest(room, "/withdraw-request", "player-withdraw", body)
  ]);
  assert.equal(results.filter(result => result.status === 200 && result.body.ok).length, 1);
  assert.equal(results.filter(result => result.status === 409).length, 1);
  const wallet = values.get("demoWallets")["player-withdraw"];
  assert.equal(wallet.balance, 60);
  assert.equal(wallet.withdrawableBalance, 60);
  assert.equal(wallet.transactions.filter(transaction => transaction.type === "withdrawal_pending").length, 1);
  assert.equal((values.get("withdrawalRequests") || []).filter(request => request.playerId === "player-withdraw" && request.status === "pending").length, 1);
  assert.equal((values.get("platformLedger") || []).filter(entry => entry.type === "withdrawal_pending" && entry.playerId === "player-withdraw").length, 1);
});


test("deposit proof attachment is single-write and cannot be changed after review", async () => {
  const pending = {
    id: "deposit-proof-1", playerId: "player-proof", playerName: "Test Player",
    method: "DEMO-TELEBIRR", reference: "REF-1234", normalizedReference: "ref-1234",
    status: "pending", proof: null
  };
  const { room, values } = makeFinancialRoom({ depositRequests: [pending] });
  const attach = image => postFinancialRequest(room, "/deposit-proof-attach", "player-proof", {
    method: "DEMO-TELEBIRR", reference: "REF-1234", proofPaymentMethod: "Telebirr",
    proofPayerName: "Test Player", proofPayerPhone: "0912345678",
    proofMime: "image/jpeg", proofImageBase64: image
  });

  const first = await attach("Zmlyc3Q=");
  assert.equal(first.status, 200);
  assert.equal(first.body.requestId, "deposit-proof-1");
  const second = await attach("c2Vjb25k");
  assert.equal(second.status, 409);
  assert.match(second.body.error, /already attached/i);
  const storedProof = values.get("depositRequests")[0].proof;
  assert.equal(storedProof.imageDataUrl, null);
  assert.equal(storedProof.parts, 1);
  assert.equal(values.get("depositProof:deposit-proof-1:0"), "data:image/jpeg;base64,Zmlyc3Q=");
  const [rehydrated] = await loadProofImages({ get: async key => values.get(key) }, values.get("depositRequests"));
  assert.equal(rehydrated.proof.imageDataUrl, "data:image/jpeg;base64,Zmlyc3Q=");

  values.get("depositRequests")[0].status = "accepted";
  const afterReview = await attach("dGhpcmQ=");
  assert.equal(afterReview.status, 404);
  assert.equal(values.get("depositRequests")[0].proof.imageDataUrl, null);
  assert.equal(values.get("depositProof:deposit-proof-1:0"), "data:image/jpeg;base64,Zmlyc3Q=");
});


test("concurrent admin acceptance of one deposit credits wallet and ledger exactly once", async () => {
  const request = {
    id: "deposit-review-race", playerId: "player-review", playerName: "Test Player",
    method: "DEMO-TELEBIRR", amount: 75, reference: "REF-REVIEW-1",
    normalizedReference: "ref-review-1", status: "pending", createdAt: 1000,
    proof: { channel: "admin_wallet", paymentMethod: "Telebirr", imageDataUrl: "data:image/jpeg;base64,Zmlyc3Q=" }
  };
  const referenceKey = "demo-telebirr:ref-review-1";
  const { room, values } = makeFinancialRoom({
    depositRequests: [request],
    depositReferenceIndex: { [referenceKey]: { requestId: request.id, status: "pending" } },
    demoWallets: { "player-review": { balance: 10, transactions: [] } }
  });
  const review = () => postFinancialRequest(room, "/review-deposit", "admin-review", {
    id: request.id, decision: "accept", reason: "Screenshot checked"
  });
  const results = await Promise.all([review(), review()]);
  assert.equal(results.filter(result => result.status === 200 && result.body.ok).length, 1);
  assert.equal(results.filter(result => result.status === 409).length, 1);
  const wallet = values.get("demoWallets")["player-review"];
  assert.equal(wallet.balance, 85);
  assert.equal(wallet.transactions.filter(item => item.id === request.id && item.type === "deposit").length, 1);
  assert.equal((values.get("platformLedger") || []).filter(item => item.id === "deposit-accepted-" + request.id).length, 1);
  assert.equal(values.get("depositRequests")[0].status, "accepted");
  assert.equal(values.get("depositReferenceIndex")[referenceKey].status, "accepted");
  assert.equal((values.get("adminActivityLog") || []).filter(item => item.requestId === request.id && item.action === "deposit_request_accept").length, 1);
});


test("concurrent withdrawal rejection refunds wallet and ledger exactly once", async () => {
  const request = { id: "withdraw-reject-race", playerId: "player-reject", amount: 35, method: "DEMO-TELEBIRR", status: "pending", withdrawableDeducted: true };
  const { room, values } = makeFinancialRoom({
    withdrawalRequests: [request],
    demoWallets: { "player-reject": { balance: 65, withdrawableBalance: 15, transactions: [{ id: request.id, type: "withdrawal_pending", amount: 35 }] } },
    platformLedger: [{ id: "pending-seed", type: "withdrawal_pending", requestId: request.id, playerId: request.playerId, amount: 35 }]
  });
  const review = () => postFinancialRequest(room, "/review-withdrawal", "admin-review", { id: request.id, decision: "reject", reason: "Test rejection" });
  const results = await Promise.all([review(), review()]);
  assert.equal(results.filter(result => result.status === 200 && result.body.ok).length, 1);
  assert.equal(results.filter(result => result.status === 409).length, 1);
  const wallet = values.get("demoWallets")[request.playerId];
  assert.equal(wallet.balance, 100);
  assert.equal(wallet.withdrawableBalance, 50);
  assert.equal(wallet.transactions.filter(item => item.id === request.id && item.type === "withdrawal_refund").length, 1);
  assert.equal(values.get("platformLedger").filter(item => item.requestId === request.id && item.type === "withdrawal_refunded").length, 1);
  assert.equal(values.get("withdrawalRequests")[0].status, "rejected");
  assert.equal(values.get("adminActivityLog").filter(item => item.requestId === request.id && item.action === "withdrawal_request_reject").length, 1);
});

test("simulated withdrawal acceptance keeps funds deducted and records one ledger completion", async () => {
  const request = { id: "withdraw-accept-demo", playerId: "player-accept", amount: 35, method: "DEMO-TELEBIRR", status: "pending", withdrawableDeducted: true };
  const { room, values } = makeFinancialRoom({
    withdrawalRequests: [request],
    demoWallets: { "player-accept": { balance: 65, withdrawableBalance: 15, transactions: [{ id: request.id, type: "withdrawal_pending", amount: 35 }] } },
    platformLedger: [{ id: "pending-accept-seed", type: "withdrawal_pending", requestId: request.id, playerId: request.playerId, amount: 35 }]
  });
  const review = () => postFinancialRequest(room, "/review-withdrawal", "admin-review", { id: request.id, decision: "accept", reason: "Simulated review" });
  const results = await Promise.all([review(), review()]);
  assert.equal(results.filter(result => result.status === 200 && result.body.ok).length, 1);
  assert.equal(results.filter(result => result.status === 409).length, 1);
  const wallet = values.get("demoWallets")[request.playerId];
  assert.equal(wallet.balance, 65);
  assert.equal(wallet.withdrawableBalance, 15);
  assert.equal(wallet.transactions.filter(item => item.id === request.id && item.type === "withdraw").length, 1);
  assert.equal(values.get("withdrawalRequests")[0].status, "accepted");
  assert.equal(values.get("platformLedger").filter(item => item.requestId === request.id && item.type === "withdrawal_accepted").length, 1);
});

test("rejected deposit does not credit wallet and releases its reference for a fresh request", async () => {
  const request = { id: "deposit-rejected-ref", playerId: "player-old", amount: 50, method: "DEMO-TELEBIRR", reference: "REF-REUSE-77", normalizedReference: "ref-reuse-77", status: "pending" };
  const referenceKey = "demo-telebirr:ref-reuse-77";
  const { room, values } = makeFinancialRoom({
    depositRequests: [request],
    depositReferenceIndex: { [referenceKey]: { requestId: request.id, status: "pending" } },
    demoWallets: { "player-old": { balance: 12, transactions: [] } }
  });
  const rejected = await postFinancialRequest(room, "/review-deposit", "admin-review", { id: request.id, decision: "reject", reason: "Proof mismatch" });
  assert.equal(rejected.status, 200);
  assert.equal(values.get("demoWallets")["player-old"].balance, 12);
  assert.equal(values.get("depositRequests")[0].status, "rejected");
  assert.equal(values.get("depositReferenceIndex")[referenceKey], undefined);
  const retry = await postFinancialRequest(room, "/deposit-request", "player-new", { method: "DEMO-TELEBIRR", amount: 50, reference: "REF-REUSE-77" });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.ok, true);
});

test("concurrent admin paid confirmation completes an approved withdrawal exactly once", async () => {
  const request = { id: "withdraw-paid-race", playerId: "player-paid", amount: 55, method: "CBE", status: "approved_pending_payout", reviewedBy: "admin-review" };
  const { room, values } = makeFinancialRoom({
    withdrawalRequests: [request],
    wallets: { "player-paid": { balance: 45, transactions: [{ id: request.id, type: "withdrawal_approved", amount: 55 }] } }
  }, { DEMO_MODE: "false", LICENSE_APPROVED: "true", LIVE_MONEY_ENABLED: "true" });
  const confirm = () => postFinancialRequest(room, "/confirm-withdrawal-paid", "admin-review", { id: request.id });
  const results = await Promise.all([confirm(), confirm()]);
  assert.equal(results.filter(result => result.status === 200 && result.body.ok).length, 1, JSON.stringify(results));
  assert.equal(results.filter(result => result.status === 409).length, 1, JSON.stringify(results));
  assert.equal(values.get("withdrawalRequests")[0].status, "paid");
  const wallet = values.get("wallets")[request.playerId];
  assert.equal(wallet.transactions.filter(item => item.id === request.id && item.type === "withdraw").length, 1);
  assert.equal(values.get("platformLedger").filter(item => item.requestId === request.id && item.type === "withdrawal_accepted").length, 1);
  assert.equal(values.get("adminActivityLog").filter(item => item.requestId === request.id && item.action === "withdrawal_marked_paid").length, 1);
});


test("deposit reference is globally reserved across players after case and whitespace normalization", async () => {
  const { room, values } = makeFinancialRoom();
  const first = await postFinancialRequest(room, "/deposit-request", "player-ref-a", {
    method: "DEMO-TELEBIRR", amount: 60, reference: " TxN- 88 Ab "
  });
  const second = await postFinancialRequest(room, "/deposit-request", "player-ref-b", {
    method: "DEMO-TELEBIRR", amount: 60, reference: "txn-88ab"
  });
  assert.equal(first.status, 200);
  assert.equal(second.status, 409);
  assert.equal((values.get("depositRequests") || []).length, 1);
  assert.equal(Object.keys(values.get("depositReferenceIndex") || {}).length, 1);
});


test("deposit reconciliation endpoint is admin-only and read-only", async () => {
  const initial = {
    depositRequests: [{ id: "audit-deposit-1", playerId: "audit-player", status: "accepted", amount: 40, method: "DEMO-TELEBIRR", reference: "AUDIT-REF", createdAt: 100 }],
    demoWallets: { "audit-player": { balance: 40, transactions: [{ id: "audit-deposit-1", type: "deposit", amount: 40, reference: "AUDIT-REF" }] } },
    platformLedger: [{ id: "audit-ledger-1", requestId: "audit-deposit-1", playerId: "audit-player", type: "deposit_accepted", amount: 40, reference: "AUDIT-REF", method: "DEMO-TELEBIRR" }]
  };
  const { room, values } = makeFinancialRoom(initial);
  const before = JSON.stringify([...values.entries()]);
  const call = async userId => {
    const response = await room.fetch(new Request("https://zema.test/admin-deposit-reconciliation", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Verified-Telegram-Id": userId, "X-Verified-Telegram-Name": "Audit Tester" }, body: "{}"
    }));
    return { status: response.status, body: await response.json() };
  };
  const denied = await call("not-admin");
  assert.equal(denied.status, 403);
  const allowed = await call("admin-review");
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.ok, true);
  assert.equal(allowed.body.readOnly, true);
  assert.equal(allowed.body.checkedRequests, 1);
  assert.equal(allowed.body.mismatchCount, 0);
  assert.equal(JSON.stringify([...values.entries()]), before, "audit endpoint must not mutate financial storage");
});

test("deposit proof images are stored in chunks and pending requests are prioritized", async () => {
  const values = new Map();
  const txn = {
    put: async (key, value) => values.set(key, value),
    get: async key => values.get(key)
  };
  const requests = Array.from({ length: 32 }, (_, index) => ({
    id: "proof-" + index,
    status: index === 31 ? "pending" : "accepted",
    proof: { imageDataUrl: "data:image/jpeg;base64," + String(index).padStart(2, "0").repeat(60000) }
  }));
  await saveDepositRequests(txn, requests);
  const stored = values.get("depositRequests");
  assert.equal(stored[0].proof.imageDataUrl, null);
  assert.equal(stored[0].proof.parts, 2);
  assert.equal(values.has("depositProof:proof-0:0"), true);
  assert.equal(values.has("depositProof:proof-0:1"), true);
  const loaded = await loadProofImages({ get: async key => values.get(key) }, stored);
  assert.equal(loaded[31].proof.imageDataUrl, requests[31].proof.imageDataUrl);
  assert.equal(loaded[0].proof.imageDataUrl, requests[0].proof.imageDataUrl);
  assert.equal(loaded[28].proof.imageDataUrl, requests[28].proof.imageDataUrl);
  assert.equal(loaded[29].proof.imageDataUrl, null);
  assert.equal(loaded[30].proof.imageDataUrl, null);
});

test("monthly ledger chunks are ordered and stale chunks are removed on rewrite", async () => {
  const values = new Map();
  const txn = {
    get: async key => values.get(key),
    put: async (key, value) => values.set(key, value),
    list: async ({ prefix = "" } = {}) => new Map([...values.entries()].filter(([key]) => String(key).startsWith(prefix))),
    delete: async key => values.delete(key)
  };
  const monthKey = "platformLedgerArchive:2026-12";
  const large = Array.from({ length: 450 }, (_, index) => ({ id: "entry-" + index, createdAt: 450 - index }));
  await writeLedgerMonth(txn, monthKey, large);
  assert.equal(values.get(monthKey).length, 200);
  assert.equal(values.get(monthKey + ":part-000001").length, 200);
  assert.equal(values.get(monthKey + ":part-000002").length, 50);
  assert.deepEqual(await readLedgerMonth(txn, monthKey), large);

  const smaller = large.slice(0, 205);
  await writeLedgerMonth(txn, monthKey, smaller);
  assert.equal(values.get(monthKey + ":part-000001").length, 5);
  assert.equal(values.has(monthKey + ":part-000002"), false);
  assert.deepEqual(await readLedgerMonth(txn, monthKey), smaller);
});


test("v2 wallet keys are namespaced by store and player without a shared wallet map", async () => {
  assert.equal(walletRecordV2Key("demoWallets", "1001"), "walletRecord:v2:demoWallets:1001");
  assert.equal(walletRecordV2Key("wallets", "1001"), "walletRecord:v2:wallets:1001");
  assert.throws(() => walletRecordV2Key("unknown", "1001"), /Invalid wallet store/);
  assert.throws(() => walletRecordV2Key("demoWallets", ""), /Invalid wallet player ID/);
  const records = new Map();
  const txn = {
    get: async key => records.get(key),
    put: async (key, value) => { records.set(key, structuredClone(value)); }
  };
  const wallet = { balance: 125.5, withdrawableBalance: 25, transactions: [{ id: "tx-1", amount: 125.5 }] };
  const key = await putWalletRecord(txn, "demoWallets", "1001", wallet);
  assert.equal(key, "walletRecord:v2:demoWallets:1001");
  assert.deepEqual(await getWalletRecord(txn, "demoWallets", "1001"), wallet);
  assert.equal(await getWalletRecord(txn, "demoWallets", "1002"), null);
  assert.equal(records.has("demoWallets"), false, "per-player write must not recreate the legacy whole-map key");
  assert.equal(records.has("wallets"), false, "per-player write must not touch live wallet map");
});

test("v2 wallet writes reject malformed records before mutating storage", async () => {
  const records = new Map();
  const txn = { get: async key => records.get(key), put: async (key, value) => records.set(key, value) };
  for (const invalid of [null, undefined, [], "bad"]) {
    await assert.rejects(putWalletRecord(txn, "demoWallets", "1001", invalid), /Invalid wallet record/);
  }
  assert.equal(records.size, 0);
});


test("wallet map persistence shadow-writes only changed player records to v2", async () => {
  const records = new Map();
  const txn = {
    get: async key => records.get(key),
    put: async (key, value) => { records.set(key, structuredClone(value)); },
    delete: async key => { records.delete(key); }
  };
  const wallets = {
    "1001": { balance: 50, transactions: [{ id: "a", amount: 50 }] },
    "1002": { balance: 80, transactions: [{ id: "b", amount: 80 }] }
  };
  await persistWalletMap(txn, "demoWallets", wallets, ["1001"]);
  assert.deepEqual(records.get("walletRecord:v2:demoWallets:1001"), wallets["1001"]);
  assert.equal(records.has("walletRecord:v2:demoWallets:1002"), false, "unchanged players are not copied by a write");
  assert.deepEqual(records.get("demoWallets"), wallets, "legacy map remains authoritative during shadow phase");
  assert.equal(records.has("walletRecord:v2:wallets:1001"), false, "demo and live namespaces remain isolated");
});

test("wallet map persistence mirrors a changed player's latest balance atomically", async () => {
  const records = new Map();
  const txn = {
    get: async key => records.get(key),
    put: async (key, value) => { records.set(key, structuredClone(value)); },
    delete: async key => { records.delete(key); }
  };
  const first = { "1001": { balance: 40, transactions: [] } };
  await persistWalletMap(txn, "demoWallets", first, ["1001"]);
  const second = { "1001": { balance: 15, transactions: [{ id: "spend", amount: 25 }] } };
  await persistWalletMap(txn, "demoWallets", second, ["1001"]);
  assert.equal(records.get("walletRecord:v2:demoWallets:1001").balance, 15);
  assert.equal(records.get("demoWallets")["1001"].balance, 15);
});


test("Admin Deposit and Withdrawal request panels auto-refresh every two seconds", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /let adminFinancialPollBusy=false;/);
  assert.match(html, /setInterval\(\(\)=>\{[\s\S]*?document\.visibilityState!=="visible"/);
  assert.match(html, /String\(user\?\.id\|\|""\)!==ADMIN_TELEGRAM_ID/);
  assert.match(html, /Promise\.all\(\[loadAdminDeposits\(\),loadAdminWithdrawals\(\)\]\)/);
  assert.match(html, /\},2000\);/);
  assert.match(html, /if\(adminDepositsLoading\)return;/);
  assert.match(html, /if\(adminWithdrawalsLoading\)return;/);
  assert.match(html, /finally\{adminDepositsLoading=false;\}/);
  assert.match(html, /finally\{adminWithdrawalsLoading=false;\}/);
  assert.match(html, /adminDepositsLoading=false;return;/);
  assert.match(html, /adminWithdrawalsLoading=false;\s*return;/);
});

test("deposit proof requests label compressed canvas screenshots as JPEG", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /canvas\.toDataURL\("image\/jpeg",0\.76\)/);
  assert.match(html, /mime:"image\/jpeg",imageBase64/);
  assert.doesNotMatch(html, /mime:(?:f|file)\.type,imageBase64/);
});


async function makeDepositTestInitData(botToken, userId = "24681012") {
  const params = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify({ id: Number(userId), first_name: "Deposit Test" })
  });
  const checkString = [...params.entries()]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => key + "=" + value)
    .join("\n");
  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = createHmac("sha256", secretKey).update(checkString).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

function makeDepositTestEnv(onDurableObjectFetch, overrides = {}) {
  const durableObject = {
    fetch: onDurableObjectFetch
  };
  return {
    TELEGRAM_BOT_TOKEN: "isolated-test-token",
    ADMIN_TELEGRAM_ID: "7838251296",
    BINGO_ROOM: {
      idFromName(name) {
        assert.equal(name, "bingo-pro-demo-room");
        return { name };
      },
      get(id) {
        assert.equal(id.name, "bingo-pro-demo-room");
        return durableObject;
      }
    },
    ...overrides
  };
}

test("authenticated deposit proof is stored through the demo Durable Object route", async () => {
  let forwardedRequest;
  const env = makeDepositTestEnv(async request => {
    forwardedRequest = request;
    return new Response(JSON.stringify({ ok: true, request: { id: "deposit-test-1" } }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  });
  const initData = await makeDepositTestInitData(env.TELEGRAM_BOT_TOKEN);
  const response = await worker.fetch(new Request("https://zema-test.invalid/deposit-proof", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Init-Data": initData
    },
    body: JSON.stringify({
      fullName: "Deposit Test",
      phone: "+251911123456",
      paymentMethod: "Telebirr",
      amount: 50,
      reference: "TEST-REF-001",
      mime: "image/jpeg",
      imageBase64: "/9j/"
    })
  }), env);
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.ok, true);
  assert.equal(result.queued, true);
  assert.equal(result.requestId, "deposit-test-1");
  assert.equal(result.proofStoredInAdmin, true);
  assert.ok(forwardedRequest, "deposit request must reach the Durable Object");
  assert.equal(new URL(forwardedRequest.url).pathname, "/deposit-request");
  const forwarded = await forwardedRequest.json();
  assert.equal(forwarded.method, "DEMO-TELEBIRR");
  assert.equal(forwarded.amount, 50);
  assert.equal(forwarded.reference, "TEST-REF-001");
  assert.equal(forwarded.proofMime, "image/jpeg");
  assert.equal(forwarded.proofImageBase64, "/9j/");
});

test("deposit proof rejects a screenshot whose bytes do not match its declared MIME", async () => {
  let durableObjectCalled = false;
  const env = makeDepositTestEnv(async () => {
    durableObjectCalled = true;
    return new Response(JSON.stringify({ ok: true, request: { id: "unexpected" } }), { status: 200 });
  });
  const initData = await makeDepositTestInitData(env.TELEGRAM_BOT_TOKEN);
  const response = await worker.fetch(new Request("https://zema-test.invalid/deposit-proof", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Init-Data": initData
    },
    body: JSON.stringify({
      fullName: "Deposit Test",
      phone: "+251911123456",
      paymentMethod: "Telebirr",
      amount: 50,
      reference: "TEST-REF-002",
      mime: "image/jpeg",
      imageBase64: "aGVsbG8="
    })
  }), env);
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /JPG\/PNG\/WEBP/);
  assert.equal(durableObjectCalled, false, "invalid proof must never be forwarded or stored");
});

test("deposit proof requires valid Telegram Mini App authentication", async () => {
  let durableObjectCalled = false;
  const env = makeDepositTestEnv(async () => {
    durableObjectCalled = true;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  const response = await worker.fetch(new Request("https://zema-test.invalid/deposit-proof", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ amount: 50 })
  }), env);
  assert.equal(response.status, 401);
  assert.equal(durableObjectCalled, false);
});
