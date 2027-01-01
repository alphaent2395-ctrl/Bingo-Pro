import test from "node:test";
import assert from "node:assert/strict";
import { retainFinancialRequests, isValidDepositAmount, isValidWithdrawalAmount, summarizePlatformLedger, mergePlatformLedgerEntries, addPlatformLedgerEntry, isAdminOnlyRouteAuthorized, isDemoMoneyRouteBlocked, financeReviewAuthorizationError, hasUnresolvedFinancialRequest, canTransitionWithdrawal, calculateWithdrawalRefundBalances, findDuplicateActiveWithdrawals, filterAgentAcceptedWithdrawals, reconcilePlayerWalletLedger, aggregatePlayerWalletLedger, buildWalletAdjustmentAuditEntry, createWalletAuditHash, verifyWalletAdjustmentAudit, verifyWithdrawalAuditAdjustmentLink, reconcileWithdrawalAuditReviews, reconcileDepositFinancialRecords, reconcileBingoPrizeRecords, auditDuplicateWalletTransactions, buildWithdrawalReconciliationInTransaction, getWithdrawalAuditSnapshots } from "../worker.js";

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
  const { auditPlatformLedgerIntegrity, auditDuplicateWalletTransactions } = await import("../worker.js");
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

  const corrupted = reconcileDepositFinancialRecords(requests, {
    "1001": { transactions: [{ id: "d2", type: "withdraw", amount: 49 }, { id: "d2", type: "deposit", amount: 50 }] },
    "1002": { transactions: [{ id: "d3", type: "deposit", amount: 60 }] }
  }, [
    { id: "l2a", requestId: "d2", type: "deposit_accepted", amount: 50 },
    { id: "l2b", requestId: "d2", type: "deposit_accepted", amount: 50 },
    { id: "l3", requestId: "d3", type: "deposit_accepted", amount: 60 }
  ]);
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

test("withdrawal wallet reconciliation reports evicted wallet history separately", async () => {
  const { reconcileWithdrawalWalletRecords } = await import("../worker.js");
  const result = reconcileWithdrawalWalletRecords(
    [{ id: "old-withdrawal", playerId: "1020", status: "paid", amount: 30, createdAt: 100 }],
    { "1020": { transactions: [{ id: "newer", type: "card_sale", amount: 10, createdAt: 200 }] } }
  );
  assert.equal(result.checkedRequests, 1);
  assert.equal(result.walletHistoryNotRetained, 1);
  assert.equal(result.mismatchCount, 0);
  assert.deepEqual(result.mismatches, []);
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
  const missing = audit.mismatches[0];
  assert.equal(missing.requestCreatedAt, null);
  assert.deepEqual(missing.activityEvidence, [
    { id: "a2", action: "withdrawal_request_accept", adminId: null, adminName: null, at: null, targetPlayerId: null, amount: 0, method: null, reviewerRole: null, reason: null }
  ]);
  const duplicate = audit.mismatches[1];
  assert.deepEqual(duplicate.activityEvidence.map(item => item.id), ["a4", "a5", "a6"]);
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


test("bingo prize reconciliation matches winner history, platform ledger, and each player's wallet transaction", () => {
  const games = [{ id: "000230", roundId: "000230", roundType: "scheduled_free" }];
  const winners = [
    { id: "w1", roundId: "000230", playerId: "101", cardId: 1, prize: 1200 },
    { id: "w2", roundId: "000230", playerId: "101", cardId: 2, prize: 800 },
    { id: "w3", roundId: "000230", playerId: "202", cardId: 3, prize: 1000 }
  ];
  const ledger = [{
    id: "bingo-prize-000230", type: "bingo_prize_paid", roundId: "000230", amount: 3000,
    winners: [
      { playerId: "101", cardId: 1, prize: 1200 },
      { playerId: "101", cardId: 2, prize: 800 },
      { playerId: "202", cardId: 3, prize: 1000 }
    ]
  }];
  const wallets = {
    "101": { transactions: [{ id: "bingo-prize-000230-101", type: "bingo_prize", amount: 2000 }] },
    "202": { transactions: [{ id: "bingo-prize-000230-202", type: "bingo_prize", amount: 1000 }] }
  };
  const result = reconcileBingoPrizeRecords(games, winners, ledger, wallets);
  assert.equal(result.checkedRounds, 1);
  assert.equal(result.matchedRounds, 1);
  assert.equal(result.mismatchCount, 0);
  assert.equal(result.historyTotal, 3000);
  assert.equal(result.ledgerTotal, 3000);
  assert.equal(result.rows[0].status, "matched");
});

test("bingo prize reconciliation flags missing or inconsistent wallet payouts", () => {
  const games = [{ id: "000231", roundId: "000231", roundType: "normal" }];
  const winners = [{ id: "w1", roundId: "000231", playerId: "101", prize: 500 }];
  const ledger = [{
    id: "bingo-prize-000231", type: "bingo_prize_paid", roundId: "000231", amount: 500,
    winners: [{ playerId: "101", prize: 500 }]
  }];
  const result = reconcileBingoPrizeRecords(games, winners, ledger, {
    "101": { transactions: [{ id: "bingo-prize-000231-101", type: "bingo_prize", amount: 450 }] }
  });
  assert.equal(result.mismatchCount, 1);
  assert.equal(result.rows[0].status, "mismatch");
  assert.deepEqual(result.rows[0].walletMismatches[0], {
    playerId: "101", expected: 500, ledger: 500, wallet: 450, walletTransactionCount: 1
  });
});

test("bingo prize reconciliation flags absent platform ledger records", () => {
  const result = reconcileBingoPrizeRecords(
    [{ id: "000232", roundId: "000232" }],
    [{ id: "w1", roundId: "000232", playerId: "101", prize: 100 }],
    [],
    { "101": { transactions: [{ id: "bingo-prize-000232-101", type: "bingo_prize", amount: 100 }] } }
  );
  assert.equal(result.mismatchCount, 1);
  assert.equal(result.rows[0].status, "mismatch");
});


test("duplicate wallet transaction audit flags repeated IDs and request references without mutating wallets", () => {
  const wallets = {
    "2001": { balance: 80, transactions: [
      { id: "dep-1", type: "deposit", amount: 40, requestId: "request-1", createdAt: 100 },
      { id: "dep-1", type: "deposit", amount: 40, requestId: "request-1", createdAt: 100 },
      { id: "dep-2", type: "deposit", amount: 40, requestId: "request-1", createdAt: 101 },
      { id: "withdraw-1", type: "withdrawal", amount: 10, requestId: "withdraw-1", createdAt: 102 }
    ] }
  };
  const before = JSON.stringify(wallets);
  const audit = auditDuplicateWalletTransactions(wallets);
  assert.equal(audit.checkedTransactions, 4);
  assert.equal(audit.duplicateIdCount, 1);
  assert.equal(audit.conflictingIdCount, 0);
  assert.equal(audit.duplicateRequestCount, 1);
  assert.equal(JSON.stringify(wallets), before);
});

test("duplicate wallet request audit recognizes production deposit and withdrawal transaction shapes", () => {
  const audit = auditDuplicateWalletTransactions({
    "3001": { transactions: [
      { id: "deposit-request-7", type: "deposit", amount: 25, createdAt: 10 },
      { id: "deposit-request-7", type: "deposit", amount: 25, createdAt: 10 },
      { id: "withdraw-request-9", type: "withdrawal_pending", amount: 5, createdAt: 11 },
      { id: "withdraw-request-9", type: "withdrawal_pending", amount: 5, createdAt: 11 }
    ] }
  });
  assert.equal(audit.duplicateRequestCount, 2);
  assert.equal(audit.duplicateRequests.length, 2);
});

test("duplicate wallet transaction audit distinguishes conflicting IDs and isolates players", () => {
  const audit = auditDuplicateWalletTransactions({
    "2001": { transactions: [{ id: "shared", type: "deposit", amount: 10, createdAt: 1 }] },
    "2002": { transactions: [{ id: "shared", type: "deposit", amount: 20, createdAt: 2 }] }
  });
  assert.equal(audit.duplicateIdCount, 0);
  assert.equal(audit.conflictingIdCount, 1);
  assert.equal(audit.duplicateRequestCount, 0);
});


test("withdrawal ledger reconciliation detects player and method mismatches without mutating records", async () => {
  const { reconcileWithdrawalLedgerRecords } = await import("../worker.js");
  const request = { id: "identity-check", playerId: "1001", status: "accepted", amount: 25, method: "TELEBIRR" };
  const ledger = [
    { id: "pending", requestId: request.id, playerId: "1001", type: "withdrawal_pending", amount: 25, method: "TELEBIRR" },
    { id: "accepted", requestId: request.id, playerId: "9999", type: "withdrawal_accepted", amount: 25, method: "CBE" }
  ];
  const before = JSON.stringify(ledger);
  const result = reconcileWithdrawalLedgerRecords([request], ledger);
  assert.deepEqual(result.mismatches.map(item => item.issue), [
    "ledger_player_mismatch",
    "ledger_method_mismatch"
  ]);
  assert.equal(result.mismatches[0].actualPlayerId, "9999");
  assert.equal(result.mismatches[1].expectedMethod, "TELEBIRR");
  assert.equal(result.mismatches[1].actualMethod, "CBE");
  const acceptedEvidence = result.mismatches[0].ledgerEvidence.find(item => item.id === "accepted");
  assert.equal(acceptedEvidence.playerId, "9999");
  assert.equal(acceptedEvidence.method, "CBE");
  assert.equal(JSON.stringify(ledger), before);
});


test("withdrawal ledger mismatches include read-only request and ledger evidence", async () => {
  const { reconcileWithdrawalLedgerRecords } = await import("../worker.js");
  const requestCreatedAt = 1798732800000;
  const requestReviewedAt = 1798736400000;
  const result = reconcileWithdrawalLedgerRecords(
    [{
      id: "evidence-rejected",
      playerId: "8521839805",
      status: "rejected",
      amount: 125,
      method: "TELEBIRR",
      createdAt: requestCreatedAt,
      reviewedAt: requestReviewedAt
    }],
    [{
      id: "refund-event-1",
      requestId: "evidence-rejected",
      type: "withdrawal_refunded",
      amount: 125,
      pendingDelta: -125,
      createdAt: requestReviewedAt
    }]
  );
  const missingPending = result.mismatches.find(item =>
    item.issue === "missing_withdrawal_ledger_event" &&
    item.eventType === "withdrawal_pending"
  );
  assert.ok(missingPending);
  assert.equal(missingPending.requestCreatedAt, requestCreatedAt);
  assert.equal(missingPending.requestReviewedAt, requestReviewedAt);
  assert.equal(missingPending.requestAmount, 125);
  assert.deepEqual(missingPending.ledgerEvidence, [{
    id: "refund-event-1",
    type: "withdrawal_refunded",
    amount: 125,
    playerId: null,
    method: null,
    createdAt: requestReviewedAt,
    pendingDelta: -125
  }]);
});
