// ZEMA Telegram bot profile contact sharing
// Admin authorization is read exclusively from the Cloudflare ADMIN_TELEGRAM_ID secret.
var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// worker.js
var ADMIN_ONLY_ROUTES = new Set(["/reset", "/pause", "/resume", "/admin-history", "/admin-deposits", "/admin-bans", "/admin-wallet", "/admin-platform-ledger", "/admin-wallet-opening-preview", "/admin-ledger-close", "/admin-ledger-closes", "/admin-ban", "/admin-withdrawals", "/admin-agents", "/admin-agent", "/admin-agent-history", "/admin-agent-report", "/admin-agent-assign", "/admin-agent-transfer-all", "/admin-agent-commission-rate", "/admin-agent-commission-payout", "/admin-agent-commission-evidence", "/confirm-withdrawal-paid", "/admin-activity", "/admin-players", "/admin-analytics", "/admin-wallet-audit", "/admin-wallet-audit-integrity", "/admin-wallet-storage-status", "/admin-wallet-migration", "/admin-ledger-migration", "/admin-withdrawal-reconciliation", "/admin-withdrawal-audit-review", "/admin-withdrawal-audit-snapshot", "/admin-deposit-reconciliation", "/admin-deposit-audit-review", "/admin-channel-post", "/admin-channel-post-record"]);
function isAdminOnlyRouteAuthorized(pathname, userId, adminId) {
  const configuredAdminId = String(adminId || "").trim();
  return !ADMIN_ONLY_ROUTES.has(pathname) || (!!configuredAdminId && String(userId) === configuredAdminId);
}
__name(isAdminOnlyRouteAuthorized, "isAdminOnlyRouteAuthorized");
const LIVE_MONEY_ROUTES = new Set([
  "/confirm-withdrawal-paid", "/admin-agent-commission-payout"
]);
function isDemoMoneyRouteBlocked(demoMode, pathname) {
  return Boolean(demoMode) && LIVE_MONEY_ROUTES.has(pathname);
}
__name(isDemoMoneyRouteBlocked, "isDemoMoneyRouteBlocked");
var HISTORY_LIMIT = 1000;
function parseReferralInviterId(rawCode, userId) {
  const code = String(rawCode || "").trim();
  if (!code.startsWith("ref_")) return "";
  const inviterId = code.slice(4);
  if (!/^\d{4,20}$/.test(inviterId) || inviterId === String(userId)) return null;
  return inviterId;
}
function shouldAwardReferralBonus({ inviteeIsNew, inviterExists, alreadyRewarded, inviterId, inviteeId }) {
  return !!inviteeIsNew && !!inviterExists && !alreadyRewarded &&
    !!inviterId && String(inviterId) !== String(inviteeId);
}
function reroutePendingAgentRequests(requests, fromAgentId, toAgentId, assignments = {}) {
  let reroutedCount = 0;
  const sourceId = String(fromAgentId);
  const targetId = String(toAgentId);
  for (const request of Array.isArray(requests) ? requests : []) {
    if (request?.status !== "pending") continue;
    const owner = String(request.reviewAgentId || request.agentId || assignments[String(request.playerId)]?.agentId || "");
    if (owner !== sourceId) continue;
    request.reviewAgentId = targetId;
    reroutedCount++;
  }
  return reroutedCount;
}
__name(reroutePendingAgentRequests, "reroutePendingAgentRequests");
function filterAgentAcceptedWithdrawals(withdrawals = [], agentId, assignments = {}, inRange = () => true) {
  return (Array.isArray(withdrawals) ? withdrawals : []).filter(r =>
    ["accepted", "approved_pending_payout", "paid"].includes(r.status) &&
    (r.reviewAgentId ? String(r.reviewAgentId) === String(agentId) :
      (r.agentId ? String(r.agentId) === String(agentId) : String(assignments[String(r.playerId)]?.agentId || "") === String(agentId))) &&
    inRange(r.reviewedAt || r.acceptedAt || r.paidAt || r.createdAt)
  );
}
__name(filterAgentAcceptedWithdrawals, "filterAgentAcceptedWithdrawals");
function financeReviewAuthorizationError(userId, request, assignments = {}, agents = {}, adminId = "") {
  const configuredAdminId = String(adminId || "").trim();
  if (configuredAdminId && String(userId) === configuredAdminId) return null;
  if (!agents[userId]?.active) return "Not authorized to review finance requests.";
  const requestAgentId = request?.reviewAgentId
    ? String(request.reviewAgentId)
    : (request?.agentId ? String(request.agentId) : assignments[String(request?.playerId)]?.agentId);
  if (String(request?.playerId) === String(userId) || requestAgentId !== String(userId)) {
    return "You can only review requests currently assigned to you.";
  }
  return null;
}
function canTransitionWithdrawal(status, action) {
  if (action === "review") return status === "pending";
  if (action === "confirm_paid") return status === "approved_pending_payout";
  return false;
}
__name(canTransitionWithdrawal, "canTransitionWithdrawal");
function hasUnresolvedFinancialRequest(deposits = [], withdrawals = [], playerId) {
  const id = String(playerId);
  return (Array.isArray(deposits) && deposits.some(r => String(r.playerId) === id && r.status === "pending")) ||
    (Array.isArray(withdrawals) && withdrawals.some(r => String(r.playerId) === id && ["pending", "approved_pending_payout"].includes(r.status)));
}
function findDuplicateActiveWithdrawals(requests = []) {
  const byPlayer = new Map();
  for (const request of Array.isArray(requests) ? requests : []) {
    if (!request || !["pending", "approved_pending_payout"].includes(request.status)) continue;
    const playerId = String(request.playerId || "");
    if (!playerId) continue;
    if (!byPlayer.has(playerId)) byPlayer.set(playerId, []);
    byPlayer.get(playerId).push(request);
  }
  return [...byPlayer.entries()]
    .filter(([, rows]) => rows.length > 1)
    .map(([playerId, rows]) => ({
      playerId,
      requestIds: rows.map(row => String(row.id || "")).filter(Boolean),
      statuses: rows.map(row => row.status),
      count: rows.length
    }));
}
__name(findDuplicateActiveWithdrawals, "findDuplicateActiveWithdrawals");


function reconcileDepositFinancialRecords(requests = [], wallets = {}, ledgerEntries = []) {
  const rows = Array.isArray(requests) ? requests : [];
  const ledger = Array.isArray(ledgerEntries) ? ledgerEntries : [];
  const mismatches = [];
  const requestIdCounts = new Map();
  const requestIds = new Set();
  const walletTransactionIndex = new Map();
  let checkedRequests = 0;
  let matchedRequests = 0;
  let walletHistoryNotRetained = 0;
  for (const request of rows) {
    const id = String(request?.id || "");
    if (!id) continue;
    requestIds.add(id);
    requestIdCounts.set(id, (requestIdCounts.get(id) || 0) + 1);
  }
  for (const [walletPlayerId, wallet] of Object.entries(wallets || {})) {
    for (const transaction of Array.isArray(wallet?.transactions) ? wallet.transactions : []) {
      const id = String(transaction?.id || "");
      if (!id) continue;
      if (!walletTransactionIndex.has(id)) walletTransactionIndex.set(id, []);
      walletTransactionIndex.get(id).push({ playerId: String(walletPlayerId), transaction });
    }
  }
  for (const [requestId, count] of requestIdCounts) {
    if (count > 1) mismatches.push({ requestId, issue: "duplicate_deposit_request_id", count });
  }
  const depositLedger = ledger.filter(item => item?.type === "deposit_accepted");
  for (const request of rows.slice(0, 1000)) {
    if (!request?.id || !["pending", "rejected", "accepted"].includes(request.status)) continue;
    checkedRequests++;
    const requestId = String(request.id);
    const playerId = String(request.playerId || "");
    const wallet = wallets?.[playerId];
    const globalWalletMatches = walletTransactionIndex.get(requestId) || [];
    const walletMatches = globalWalletMatches.filter(item => item.playerId === playerId);
    const ledgerMatches = depositLedger.filter(item => String(item?.requestId || "") === requestId);
    if (request.status === "accepted") {
      if (walletMatches.length === 1 && ledgerMatches.length === 1) matchedRequests++;
      if (!wallet) {
        mismatches.push({ requestId, playerId, status: request.status, issue: "deposit_wallet_missing" });
      } else if (walletMatches.length === 0) {
        if (globalWalletMatches.length) {
          mismatches.push({ requestId, playerId, status: request.status, issue: "deposit_wallet_player_mismatch", actualPlayerIds: [...new Set(globalWalletMatches.map(x => x.playerId))] });
        } else {
          const retainedTransactions = Array.isArray(wallet?.transactions) ? wallet.transactions : [];
          const oldestRetainedAt = retainedTransactions.reduce((oldest, item) => Math.min(oldest, Number(item?.createdAt) || Infinity), Infinity);
          if (retainedTransactions.length && Number(request.createdAt) > 0 && Number.isFinite(oldestRetainedAt) && Number(request.createdAt) < oldestRetainedAt) walletHistoryNotRetained++;
          else mismatches.push({ requestId, playerId, status: request.status, issue: "missing_deposit_wallet_transaction" });
        }
      } else if (walletMatches.length > 1) {
        mismatches.push({ requestId, playerId, status: request.status, issue: "duplicate_deposit_wallet_transaction", count: walletMatches.length });
      } else {
        const transaction = walletMatches[0].transaction;
        if (transaction.type !== "deposit") mismatches.push({ requestId, playerId, status: request.status, issue: "deposit_wallet_transaction_type_mismatch", actualType: transaction.type || null });
        if (Math.round((Number(transaction.amount) || 0) * 100) !== Math.round((Number(request.amount) || 0) * 100)) mismatches.push({ requestId, playerId, status: request.status, issue: "deposit_wallet_transaction_amount_mismatch" });
        if (Number.isFinite(Number(transaction.balanceBefore)) && Number.isFinite(Number(transaction.balanceAfter))) {
          const recordedDelta = Math.round((Number(transaction.balanceAfter) - Number(transaction.balanceBefore)) * 100);
          const expectedDelta = Math.round(Number(request.amount || 0) * 100);
          if (recordedDelta !== expectedDelta) mismatches.push({ requestId, playerId, status: request.status, issue: "deposit_wallet_balance_delta_mismatch", expectedDelta: expectedDelta / 100, actualDelta: recordedDelta / 100 });
        }
        if (transaction.reference && request.reference && String(transaction.reference).trim() !== String(request.reference).trim()) mismatches.push({ requestId, playerId, status: request.status, issue: "deposit_wallet_reference_mismatch" });
      }
      if (ledgerMatches.length === 0) {
        mismatches.push({ requestId, playerId, status: request.status, issue: "missing_deposit_ledger_event" });
      } else if (ledgerMatches.length > 1) {
        mismatches.push({ requestId, playerId, status: request.status, issue: "duplicate_deposit_ledger_event", count: ledgerMatches.length });
      } else {
        const entry = ledgerMatches[0];
        if (Math.round((Number(entry.amount) || 0) * 100) !== Math.round((Number(request.amount) || 0) * 100)) mismatches.push({ requestId, playerId, status: request.status, issue: "deposit_ledger_amount_mismatch", expectedAmount: Number(request.amount) || 0, actualAmount: Number(entry.amount) || 0 });
        if (entry.playerId && String(entry.playerId) !== playerId) mismatches.push({ requestId, playerId, status: request.status, issue: "deposit_ledger_player_mismatch", actualPlayerId: String(entry.playerId) });
        if (entry.reference && request.reference && String(entry.reference).trim() !== String(request.reference).trim()) mismatches.push({ requestId, playerId, status: request.status, issue: "deposit_ledger_reference_mismatch" });
        if (entry.method && request.method && String(entry.method) !== String(request.method)) mismatches.push({ requestId, playerId, status: request.status, issue: "deposit_ledger_method_mismatch" });
        if (Number.isFinite(Number(entry.balanceBefore)) && Number.isFinite(Number(entry.balanceAfter))) {
          const delta = Math.round((Number(entry.balanceAfter) - Number(entry.balanceBefore)) * 100);
          const expected = Math.round(Number(request.amount || 0) * 100);
          if (delta !== expected) mismatches.push({ requestId, playerId, status: request.status, issue: "deposit_ledger_balance_delta_mismatch", expectedDelta: expected / 100, actualDelta: delta / 100 });
        }
      }
    } else {
      if (globalWalletMatches.length) mismatches.push({ requestId, playerId, status: request.status, issue: "unexpected_deposit_wallet_transaction", count: globalWalletMatches.length });
      if (ledgerMatches.length) mismatches.push({ requestId, playerId, status: request.status, issue: "unexpected_deposit_ledger_event", count: ledgerMatches.length });
    }
  }
  let orphanLedgerEvents = 0;
  for (const entry of depositLedger) {
    const requestId = String(entry?.requestId || "");
    if (!requestId || !requestIds.has(requestId)) {
      orphanLedgerEvents++;
      mismatches.push({ requestId: requestId || null, playerId: String(entry?.playerId || ""), issue: "orphan_deposit_ledger_event", ledgerEntryId: String(entry?.id || "") });
    }
  }
  return { checkedRequests, matchedRequests, walletHistoryNotRetained, orphanLedgerEvents, mismatchCount: mismatches.length, mismatches };
}
__name(reconcileDepositFinancialRecords, "reconcileDepositFinancialRecords");

function reconcileWithdrawalWalletRecords(requests = [], wallets = {}) {
  const rows = Array.isArray(requests) ? requests : [];
  const byPlayer = new Map();
  for (const request of rows) {
    const playerId = String(request?.playerId || "");
    if (!playerId) continue;
    if (!byPlayer.has(playerId)) byPlayer.set(playerId, []);
    byPlayer.get(playerId).push(request);
  }
  const mismatches = [];
  let checkedRequests = 0;
  let walletHistoryNotRetained = 0;
  for (const [playerId, playerRequests] of byPlayer) {
    const wallet = wallets?.[playerId];
    if (!wallet) {
      if (playerRequests.slice(0, 100).some(request => ["pending", "rejected", "accepted", "approved_pending_payout", "paid"].includes(request.status))) {
        mismatches.push({ playerId, requestId: "", status: "unknown", issue: "withdrawal_wallet_missing" });
      }
      continue;
    }
    const transactions = Array.isArray(wallet.transactions) ? wallet.transactions : [];
    const recentRequests = playerRequests.slice(0, 100);
    for (const request of recentRequests) {
      if (!request?.id || !["pending", "rejected", "accepted", "approved_pending_payout", "paid"].includes(request.status)) continue;
      checkedRequests++;
      const matches = transactions.filter(item => String(item?.id || "") === String(request.id));
      if (matches.length === 0) {
        const oldestRetainedAt = transactions.reduce((oldest, item) => Math.min(oldest, Number(item?.createdAt) || Infinity), Infinity);
        if (transactions.length && Number(request.createdAt) > 0 && Number.isFinite(oldestRetainedAt) && Number(request.createdAt) < oldestRetainedAt) {
          walletHistoryNotRetained++;
        } else {
          mismatches.push({ playerId, requestId: request.id, status: request.status, issue: "missing_wallet_transaction" });
        }
        continue;
      }
      if (matches.length > 1) {
        mismatches.push({ playerId, requestId: request.id, status: request.status, issue: "duplicate_wallet_transaction", count: matches.length });
        continue;
      }
      const transaction = matches[0];
      const expectedTypes = {
        pending: ["withdrawal_pending"],
        rejected: ["withdrawal_refund"],
        accepted: ["withdraw", "withdrawal_approved"],
        approved_pending_payout: ["withdrawal_approved"],
        paid: ["withdraw"]
      }[request.status];
      if (!expectedTypes.includes(String(transaction.type || ""))) {
        mismatches.push({ playerId, requestId: request.id, status: request.status, issue: "wallet_transaction_type_mismatch", actualType: transaction.type || null });
      }
      if (Math.round((Number(transaction.amount) || 0) * 100) !== Math.round((Number(request.amount) || 0) * 100)) {
        mismatches.push({ playerId, requestId: request.id, status: request.status, issue: "wallet_transaction_amount_mismatch" });
      }
    }
  }
  return { checkedRequests, walletHistoryNotRetained, mismatchCount: mismatches.length, mismatches };
}
__name(reconcileWithdrawalWalletRecords, "reconcileWithdrawalWalletRecords");


function reconcileWithdrawalActivityRecords(requests = [], activityRecords = []) {
  const events = Array.isArray(activityRecords) ? activityRecords : [];
  const mismatches = [];
  let checkedRequests = 0;
  for (const request of (Array.isArray(requests) ? requests : [])) {
    if (!request?.id) continue;
    const expectedActions = {
      rejected: ["withdrawal_request_reject"],
      accepted: ["withdrawal_request_accept"],
      approved_pending_payout: ["withdrawal_request_accept"],
      paid: ["withdrawal_request_accept", "withdrawal_marked_paid"]
    }[request.status];
    if (!expectedActions) continue;
    checkedRequests++;
    const related = events.filter(event => String(event?.requestId || "") === String(request.id));
    for (const action of expectedActions) {
      const count = related.filter(event => event.action === action).length;
      if (count !== 1) {
        mismatches.push({
          requestId: request.id,
          playerId: request.playerId,
          status: request.status,
          issue: count === 0 ? "missing_admin_activity" : "duplicate_admin_activity",
          action,
          count
        });
      }
    }
    const allowed = new Set(["withdrawal_request_accept", "withdrawal_request_reject", "withdrawal_marked_paid"]);
    const unexpected = related.filter(event => allowed.has(event.action) && !expectedActions.includes(event.action));
    for (const event of unexpected) {
      mismatches.push({
        requestId: request.id,
        playerId: request.playerId,
        status: request.status,
        issue: "unexpected_admin_activity",
        action: event.action
      });
    }
  }
  // Attach read-only request and activity evidence to each mismatch.
  // This makes missing/duplicate actions diagnosable without changing records.
  const rows = Array.isArray(requests) ? requests : [];
  for (const mismatch of mismatches) {
    const request = rows.find(item => String(item?.id || "") === String(mismatch.requestId || ""));
    if (!request) continue;
    const related = events.filter(event => String(event?.requestId || "") === String(request.id));
    mismatch.requestCreatedAt = Number(request.createdAt) || null;
    mismatch.requestReviewedAt = Number(request.reviewedAt) || null;
    mismatch.requestAmount = Number(request.amount) || 0;
    mismatch.activityEvidence = related
      .filter(event => ["withdrawal_request_accept", "withdrawal_request_reject", "withdrawal_marked_paid"].includes(event.action))
      .map(event => ({
        id: String(event.id || ""),
        action: String(event.action || ""),
        adminId: event.adminId == null ? null : String(event.adminId),
        adminName: event.adminName == null ? null : String(event.adminName),
        at: Number(event.at) || null,
        targetPlayerId: event.targetPlayerId == null ? null : String(event.targetPlayerId),
        amount: Number(event.amount) || 0,
        method: event.method == null ? null : String(event.method),
        reviewerRole: event.reviewerRole == null ? null : String(event.reviewerRole),
        reason: event.reason == null ? null : String(event.reason)
      }))
      .sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
  }
  return { checkedRequests, mismatchCount: mismatches.length, mismatches };
}
__name(reconcileWithdrawalActivityRecords, "reconcileWithdrawalActivityRecords");

function reconcileWithdrawalLedgerRecords(requests = [], ledgerEntries = []) {
  const rows = Array.isArray(requests) ? requests : [];
  const ledger = Array.isArray(ledgerEntries) ? ledgerEntries : [];
  const mismatches = [];
  let checkedRequests = 0;
  const expectedByStatus = {
    pending: ["withdrawal_pending"],
    rejected: ["withdrawal_pending", "withdrawal_refunded"],
    accepted: ["withdrawal_pending", "withdrawal_accepted"],
    approved_pending_payout: ["withdrawal_pending", "withdrawal_approved_pending_payout"],
    // Older paid requests may predate the separate approval event. The
    // final withdrawal_accepted event is required in both legacy and current flows.
    paid: ["withdrawal_pending", "withdrawal_accepted"]
  };
  const knownTypes = new Set(["withdrawal_pending", "withdrawal_refunded", "withdrawal_accepted", "withdrawal_approved_pending_payout"]);
  for (const request of rows) {
    if (!request?.id) continue;
    const expectedTypes = expectedByStatus[request.status];
    if (!expectedTypes) continue;
    checkedRequests++;
    const related = ledger.filter(entry => String(entry?.requestId || "") === String(request.id));
    for (const type of expectedTypes) {
      const count = related.filter(entry => entry.type === type).length;
      if (count !== 1) mismatches.push({
        requestId: request.id, playerId: request.playerId, status: request.status,
        issue: count === 0 ? "missing_withdrawal_ledger_event" : "duplicate_withdrawal_ledger_event",
        eventType: type, count
      });
    }
    // Current approved-pending-payout flows have this intermediate event;
    // legacy paid records legitimately move from pending straight to paid.
    if (request.status === "paid") {
      const approvalCount = related.filter(entry => entry.type === "withdrawal_approved_pending_payout").length;
      if (approvalCount > 1) mismatches.push({
        requestId: request.id, playerId: request.playerId, status: request.status,
        issue: "duplicate_withdrawal_ledger_event",
        eventType: "withdrawal_approved_pending_payout", count: approvalCount
      });
    }
    const amountCents = Math.round((Number(request.amount) || 0) * 100);
    if (related.some(entry => knownTypes.has(entry.type) &&
      Math.round((Number(entry.amount) || 0) * 100) !== amountCents)) {
      mismatches.push({ requestId: request.id, playerId: request.playerId, status: request.status, issue: "ledger_amount_mismatch" });
    }
    const playerMismatch = related.filter(entry =>
      knownTypes.has(entry.type) && entry.playerId &&
      String(entry.playerId) !== String(request.playerId || "")
    );
    for (const entry of playerMismatch) {
      mismatches.push({
        requestId: request.id, playerId: request.playerId, status: request.status,
        issue: "ledger_player_mismatch", ledgerEntryId: String(entry.id || ""),
        actualPlayerId: String(entry.playerId)
      });
    }
    const methodMismatch = related.filter(entry =>
      knownTypes.has(entry.type) && entry.method && request.method &&
      String(entry.method) !== String(request.method)
    );
    for (const entry of methodMismatch) {
      mismatches.push({
        requestId: request.id, playerId: request.playerId, status: request.status,
        issue: "ledger_method_mismatch", ledgerEntryId: String(entry.id || ""),
        expectedMethod: String(request.method), actualMethod: String(entry.method)
      });
    }
  }
  for (const duplicate of findDuplicateActiveWithdrawals(rows)) {
    mismatches.push({
      requestId: duplicate.requestIds.join(","),
      playerId: duplicate.playerId,
      status: duplicate.statuses.join(","),
      issue: "duplicate_active_withdrawal_requests",
      count: duplicate.count
    });
  }
  for (const request of rows) {
    if (!request?.id) continue;
    const expectedTypes = expectedByStatus[request.status];
    if (!expectedTypes) continue;
    const related = ledger.filter(entry => String(entry?.requestId || "") === String(request.id));
    for (const entry of related) {
      const optionalPaidApproval = request.status === "paid" && entry.type === "withdrawal_approved_pending_payout";
      if (knownTypes.has(entry.type) && !expectedTypes.includes(entry.type) && !optionalPaidApproval) {
        mismatches.push({
          requestId: request.id, playerId: request.playerId, status: request.status,
          issue: "unexpected_withdrawal_ledger_event", eventType: entry.type
        });
      }
    }
  }
  // Attach read-only evidence so Admin can distinguish legacy requests from
  // genuinely missing ledger events without changing wallet or ledger records.
  for (const mismatch of mismatches) {
    const request = rows.find(item => String(item?.id || "") === String(mismatch.requestId || ""));
    if (!request) continue;
    const related = ledger.filter(entry => String(entry?.requestId || "") === String(request.id));
    mismatch.requestCreatedAt = Number(request.createdAt) || null;
    mismatch.requestReviewedAt = Number(request.reviewedAt) || null;
    mismatch.requestAmount = Number(request.amount) || 0;
    mismatch.ledgerEvidence = related
      .filter(entry => knownTypes.has(entry.type))
      .map(entry => ({
        id: String(entry.id || ""),
        type: String(entry.type || ""),
        amount: Number(entry.amount) || 0,
        playerId: entry.playerId == null ? null : String(entry.playerId),
        method: entry.method == null ? null : String(entry.method),
        createdAt: Number(entry.createdAt) || null,
        pendingDelta: Number(entry.pendingDelta) || 0
      }))
      .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
  }
  return { checkedRequests, ledgerEntriesChecked: ledger.length, mismatchCount: mismatches.length, mismatches };
}
__name(reconcileWithdrawalLedgerRecords, "reconcileWithdrawalLedgerRecords");


function retainHistory(records) {
  return (Array.isArray(records) ? records : []).slice(0, HISTORY_LIMIT);
}
async function appendAdminActivityInTransaction(txn, entry) {
  const record = { id: crypto.randomUUID(), at: Date.now(), ...entry };
  const logs = await txn.get("adminActivityLog") || [];
  logs.unshift(record);
  await txn.put("adminActivityLog", logs.slice(0, 2000));
  const stamp = new Date(record.at);
  const key = "adminActivityArchive:" + stamp.getUTCFullYear() + "-" + String(stamp.getUTCMonth() + 1).padStart(2, "0");
  const archive = await txn.get(key) || [];
  archive.unshift(record);
  await txn.put(key, archive);
  return record;
}
async function appendAdminActivity(storage, entry) {
  await storage.transaction(txn => appendAdminActivityInTransaction(txn, entry));
}
var CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data",
  "Access-Control-Max-Age": "86400"
};
function remainingDrawDelay(nextDrawAt, now, intervalMs) {
  const dueAt = Number(nextDrawAt);
  return Number.isFinite(dueAt) && dueAt > 0
    ? Math.max(0, dueAt - now)
    : intervalMs;
}
function nextDrawDeadline(now, remainingMs) {
  return now + Math.max(0, Number(remainingMs) || 0);
}
function sameDrawDeadline(currentDeadline, observedDeadline) {
  return currentDeadline === observedDeadline;
}
function pickNextNumber(calledNumbers, random = Math.random) {
  const called = new Set((Array.isArray(calledNumbers) ? calledNumbers : []).map(Number));
  const remaining = Array.from({ length: 75 }, (_, index) => index + 1)
    .filter(number => !called.has(number));
  if (!remaining.length) return null;
  const sample = Number(random());
  const bounded = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 0.999999999999) : 0;
  return remaining[Math.floor(bounded * remaining.length)];
}
function calculateCardRemovalRefund(removedPaidCardIds, cardPrice = 10) {
  const count = Array.isArray(removedPaidCardIds) ? new Set(removedPaidCardIds.map(Number)).size : 0;
  const price = Number(cardPrice);
  if (!Number.isFinite(price) || price < 0) return 0;
  return Math.round(count * price * 100) / 100;
}
function pickAvailableBonusCard(occupiedCardIds, random = Math.random) {
  const occupied = new Set((Array.isArray(occupiedCardIds) ? occupiedCardIds : []).map(Number));
  const available = Array.from({ length: 1000 }, (_, index) => index + 1)
    .filter(cardId => !occupied.has(cardId));
  if (!available.length) return null;
  const sample = Number(random());
  const bounded = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 0.999999999999) : 0;
  return available[Math.floor(bounded * available.length)];
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" }
  });
}
__name(json, "json");
async function hmac(keyBytes, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message)
  ));
}
__name(hmac, "hmac");
function hex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
__name(hex, "hex");
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) {
    out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return out === 0;
}
__name(safeEqual, "safeEqual");
async function authenticate(request, env) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error("Telegram authentication is not configured on this Worker.");
  }
  const initData = request.headers.get("X-Telegram-Init-Data") || "";
  if (!initData) {
    throw new Error("Open BINGO PRO from the Telegram bot.");
  }
  const params = new URLSearchParams(initData);
  const entries = [...params.entries()];
  const parameterNames = new Set();
  for (const [key] of entries) {
    if (parameterNames.has(key)) {
      throw new Error("Invalid Telegram login data.");
    }
    parameterNames.add(key);
  }
  const receivedHash = params.get("hash") || "";
  const rawAuthDate = params.get("auth_date") || "";
  if (!/^[a-f0-9]{64}$/i.test(receivedHash) || !/^\d{1,12}$/.test(rawAuthDate)) {
    throw new Error("Invalid Telegram login data.");
  }
  const authDate = Number(rawAuthDate);
  if (!Number.isSafeInteger(authDate) || authDate <= 0) {
    throw new Error("Invalid Telegram login data.");
  }
  const now = Math.floor(Date.now() / 1e3);
  if (authDate > now + 60 || now - authDate > 86400) {
    throw new Error("Telegram login expired. Close and reopen the Mini App.");
  }
  params.delete("hash");
  const checkString = [...params.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${k}=${v}`).join("\n");
  const secretKey = await hmac(
    new TextEncoder().encode("WebAppData"),
    token
  );
  const calculatedHash = hex(await hmac(secretKey, checkString));
  if (!safeEqual(calculatedHash, receivedHash.toLowerCase())) {
    throw new Error("Telegram login verification failed.");
  }
  let user;
  try {
    user = JSON.parse(params.get("user") || "null");
  } catch {
  }
  if (!user || !/^[1-9]\d{0,19}$/.test(String(user.id || ""))) {
    throw new Error("Telegram user information is missing.");
  }
  return {
    id: String(user.id),
    name: String(user.first_name || "Player").slice(0, 40),
    startParam: String(params.get("start_param") || "").slice(0, 128)
  };
}
__name(authenticate, "authenticate");
function seeded(seed) {
  const x = Math.sin(seed * 999.91) * 1e4;
  return x - Math.floor(x);
}
__name(seeded, "seeded");
function makeCardGrid(id) {
  const cols = [];
  for (let c = 0; c < 5; c++) {
    const start = c * 15 + 1;
    const values = [];
    for (let k = 0; k < 5; k++) {
      let n = start + Math.floor(
        seeded(id * 37 + c * 11 + k * 19 + k * k) * 15
      );
      while (values.includes(n)) {
        n = start + (n - start + 1) % 15;
      }
      values.push(n);
    }
    cols.push(values);
  }
  const grid = Array.from(
    { length: 5 },
    (_, r) => cols.map((col) => col[r])
  );
  grid[2][2] = "FREE";
  return grid;
}
__name(makeCardGrid, "makeCardGrid");
function evaluateWin(grid, calledNumbers, mode = "any") {
  const called = new Set(calledNumbers);
  const hit = (r, c) => grid[r][c] === "FREE" || called.has(grid[r][c]);
  const rows = Array.from({ length: 5 }, (_, r) => [0,1,2,3,4].every(c => hit(r,c)));
  const cols = Array.from({ length: 5 }, (_, c) => [0,1,2,3,4].every(r => hit(r,c)));
  const rowLines = rows.filter(Boolean).length;
  const colLines = cols.filter(Boolean).length;
  const lineCount = rowLines + colLines;
  const diagonal = [0,1,2,3,4].every(i => hit(i,i)) || [0,1,2,3,4].every(i => hit(i,4-i));
  const corners = hit(0,0) && hit(0,4) && hit(4,0) && hit(4,4);
  const fullHouse = grid.every((row,r) => row.every((_,c) => hit(r,c)));
  if (mode === "line") return lineCount >= 1 ? "Single Line" : null;
  if (mode === "two_lines") return lineCount >= 2 ? "Two Lines" : null;
  if (mode === "diagonal") return diagonal ? "Diagonal" : null;
  if (mode === "corners") return corners ? "Four Corners" : null;
  if (mode === "full_house") return fullHouse ? "Full House" : null;
  if (lineCount === 1) return "Single Line";
  if (lineCount >= 2) return "Two Lines";
  if (diagonal) return "Diagonal";
  if (corners) return "Four Corners";
  return null;
}
__name(evaluateWin, "evaluateWin");
function checkWin(cardId, calledNumbers, mode = "any") { return evaluateWin(makeCardGrid(cardId), calledNumbers, mode); }
__name(checkWin, "checkWin");

const ETHIOPIAN_FREE_GAME_SLOTS = Object.freeze([
  Object.freeze({ key: "morning", ethiopianTime: "3:00", hour24: 9, prizeAmount: 2000 }),
  Object.freeze({ key: "day", ethiopianTime: "8:00", hour24: 14, prizeAmount: 3000 }),
  Object.freeze({ key: "evening", ethiopianTime: "2:00", hour24: 20, prizeAmount: 2000 })
]);

function getEthiopianFreeGameSlots(nowMs = Date.now()) {
  const date = new Date(Number(nowMs));
  if (!Number.isFinite(date.getTime())) throw new TypeError("Invalid schedule timestamp");
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Addis_Ababa", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.filter(part => part.type !== "literal").map(part => [part.type, part.value]));
  const year = Number(values.year);
  const month = Number(values.month);
  const day = Number(values.day);
  const dateKey = `${values.year}-${values.month}-${values.day}`;
  return ETHIOPIAN_FREE_GAME_SLOTS.map(slot => ({
    ...slot,
    dateKey,
    // Ethiopia is UTC+3; convert the displayed local 24-hour time to UTC.
    scheduledAt: Date.UTC(year, month - 1, day, slot.hour24 - 3, 0, 0, 0)
  }));
}
__name(getEthiopianFreeGameSlots, "getEthiopianFreeGameSlots");
function getAddisAbabaGameHours(nowMs = Date.now()) {
  const date = new Date(Number(nowMs));
  if (!Number.isFinite(date.getTime())) throw new TypeError("Invalid game-hours timestamp");
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Addis_Ababa", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.filter(part => part.type !== "literal").map(part => [part.type, part.value]));
  const year = Number(values.year), month = Number(values.month), day = Number(values.day);
  const hour = Number(values.hour), minute = Number(values.minute);
  const minuteOfDay = hour * 60 + minute;
  const isOpen = minuteOfDay >= 8 * 60 && minuteOfDay < 22 * 60;
  let nextOpenAt = Date.UTC(year, month - 1, day, 5, 0, 0, 0);
  if (minuteOfDay >= 22 * 60) nextOpenAt += 24 * 60 * 60 * 1000;
  return { isOpen, localTime: String(hour).padStart(2, "0") + ":" + String(minute).padStart(2, "0"), opensAt: "08:00", closesAt: "22:00", nextOpenAt };
}
__name(getAddisAbabaGameHours, "getAddisAbabaGameHours");


function prepareCardJoin(cardIds, ownedCardIds, cardOwners, phase, userId, paidCardIds = null) {
  const ids = Array.isArray(cardIds) ? [...new Set(cardIds.map(Number))] : [];
  if (!ids.length || ids.some(n => !Number.isInteger(n) || n < 1 || n > 1000)) return { error: "Choose one or more valid cards (1–1000).", status: 400 };
  if (!["waiting", "countdown"].includes(phase)) return { error: "The round has already started.", status: 409 };
  const alreadyOwned = ownedCardIds.map(Number);
  const paidOwned = Array.isArray(paidCardIds) ? paidCardIds.map(Number).filter(n => alreadyOwned.includes(n)) : alreadyOwned;
  for (const card of ids) {
    const owner = cardOwners[String(card)];
    if (owner && owner !== userId) return { error: `Card ${card} is already taken.`, status: 409 };
  }
  const newCards = ids.filter(card => !alreadyOwned.includes(card));
  if (paidOwned.length + newCards.length > 5) return { error: "በገንዘብ መግዛት የሚቻለው ከፍተኛ 5 ካርቴላ ብቻ ነው።", status: 409 };
  if (alreadyOwned.length + newCards.length > 6) return { error: "ከቦነስ ጋር ጠቅላላ 6 ካርቴላ ብቻ ይፈቀዳል።", status: 409 };
  return { ids, alreadyOwned, paidOwned, newCards, charge: newCards.length * 10 };
}
__name(prepareCardJoin, "prepareCardJoin");

function isValidDepositAmount(amount) {
  return Number.isFinite(amount) && amount >= 40 && amount <= 1000000;
}
__name(isValidDepositAmount, "isValidDepositAmount");

function getWithdrawableBalance(wallet, withdrawalRequests = [], playerId = null) {
  const source = wallet && typeof wallet === "object" ? wallet : {};
  const lifetimeWinnings = Number.isFinite(Number(source.totalBingoWinnings))
    ? Number(source.totalBingoWinnings)
    : (source.transactions || []).filter(entry => entry && entry.type === "bingo_prize")
        .reduce((sum, entry) => sum + (Number(entry.amount) || 0), 0);
  if (Number.isFinite(Number(source.withdrawableBalance))) {
    return Math.max(0, Math.round(Number(source.withdrawableBalance) * 100) / 100);
  }
  // Safe migration for wallets created before prize money had its own balance.
  // Historical approved/pending payouts are deducted so they cannot be withdrawn twice.
  const alreadyCommitted = (Array.isArray(withdrawalRequests) ? withdrawalRequests : [])
    .filter(request => (!playerId || String(request.playerId) === String(playerId)) &&
      ["pending", "accepted", "approved", "approved_pending_payout", "paid"].includes(String(request.status || "").toLowerCase()))
    .reduce((sum, request) => sum + (Number(request.amount) || 0), 0);
  return Math.max(0, Math.round((lifetimeWinnings - alreadyCommitted) * 100) / 100);
}
__name(getWithdrawableBalance, "getWithdrawableBalance");

function calculateWithdrawalRefundBalances(wallet, request, withdrawalRequests = []) {
  const source = wallet && typeof wallet === "object" ? wallet : {};
  const amount = Math.round((Number(request?.amount) || 0) * 100) / 100;
  const balance = Math.round(((Number(source.balance) || 0) + amount) * 100) / 100;
  const result = { balance };
  if (request?.withdrawableDeducted) {
    const priorWithdrawable = getWithdrawableBalance(source, withdrawalRequests, request.playerId);
    result.withdrawableBalance = Math.round((priorWithdrawable + amount) * 100) / 100;
  }
  return result;
}
__name(calculateWithdrawalRefundBalances, "calculateWithdrawalRefundBalances");

function isValidWithdrawalAmount(amount) {
  return Number.isFinite(amount) && amount > 0 && amount <= 5000;
}
__name(isValidWithdrawalAmount, "isValidWithdrawalAmount");

function walletAuditHashPayload(entry = {}) {
  return {
    id: String(entry.id || ""), operationId: String(entry.operationId || ""),
    playerId: String(entry.playerId || ""), action: String(entry.action || ""),
    amount: Number(entry.amount) || 0, adminId: String(entry.adminId || ""),
    adminName: String(entry.adminName || ""), reason: String(entry.reason || ""),
    balanceBefore: Number(entry.balanceBefore) || 0, balanceAfter: Number(entry.balanceAfter) || 0,
    createdAt: Number(entry.createdAt) || 0, mode: String(entry.mode || ""),
    previousHash: String(entry.previousHash || "")
  };
}
async function createWalletAuditHash(entry = {}) {
  const bytes = new TextEncoder().encode(JSON.stringify(walletAuditHashPayload(entry)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}
async function verifyWalletAdjustmentAudit(entries = []) {
  const rows = Array.isArray(entries) ? entries : [];
  const tampered = [];
  const seenOperationIds = new Set();
  let checked = 0, legacy = 0, boundaryUnverified = 0;
  for (let i = 0; i < rows.length; i++) {
    const entry = rows[i];
    if (!entry || !entry.hash) { legacy++; continue; }
    checked++;
    const operationId = String(entry.operationId || "");
    if (operationId && seenOperationIds.has(operationId)) {
      if (!tampered.includes(operationId)) tampered.push(operationId);
    } else if (operationId) seenOperationIds.add(operationId);
    const olderHashed = rows.slice(i + 1).find(item => item && item.hash);
    const actual = await createWalletAuditHash(entry);
    const hashMatches = actual === String(entry.hash);
    const linkMatches = olderHashed
      ? String(entry.previousHash || "") === String(olderHashed.hash)
      : true;
    if (!olderHashed && String(entry.previousHash || "") !== "GENESIS") boundaryUnverified++;
    if (!hashMatches || !linkMatches) {
      tampered.push(String(entry.operationId || entry.id || "unknown"));
    }
  }
  const note = rows.length === 0
    ? "ገና የAdmin Wallet Adjustment Audit መዝገብ የለም፤ የመጀመሪያው እውነተኛ ማስተካከያ GENESIS በሆነ Hash ሰንሰለት ይጀምራል።"
    : boundaryUnverified
      ? "የታዩት Hash መዝገቦች ተፈትሸዋል፤ ከዝርዝሩ ውጭ ያለው የመጨረሻ የቀድሞ ሰንሰለት ግን ሊረጋገጥ አልቻለም።"
      : legacy
        ? "የቆዩ መዝገቦች Hash የላቸውም፤ አዲሶቹ የHash መዝገቦች ብቻ ተፈትሸዋል።"
        : "ሁሉም የHash መዝገቦች ተፈትሸዋል።";
  return { ok: tampered.length === 0, checked, legacy, boundaryUnverified, tampered, note };
}
async function verifyWithdrawalAuditAdjustmentLink(operationId, playerId, operations = {}, adjustmentAudit = []) {
  const id = String(operationId || "");
  const targetPlayerId = String(playerId || "");
  const operation = operations?.[id];
  const matchingAdjustments = (Array.isArray(adjustmentAudit) ? adjustmentAudit : [])
    .filter(entry => String(entry?.operationId || "") === id);
  if (matchingAdjustments.length > 1) return { ok: false, reason: "duplicate_adjustment" };
  const adjustment = matchingAdjustments[0];
  if (!id || !operation || !adjustment || !targetPlayerId) return { ok: false, reason: "missing_adjustment" };
  const fingerprint = operation.fingerprint || {};
  const expectedAction = fingerprint.action === "add" ? "credit" : fingerprint.action === "subtract" ? "debit" : "";
  const amountMatches = Math.round((Number(fingerprint.amount) || 0) * 100) ===
    Math.round((Number(adjustment.amount) || 0) * 100);
  const hashMatches = !!adjustment.hash && await createWalletAuditHash(adjustment) === String(adjustment.hash);
  const matches = String(fingerprint.playerId || "") === targetPlayerId &&
    String(adjustment.playerId || "") === targetPlayerId &&
    adjustment.action === expectedAction && amountMatches &&
    String(fingerprint.reason || "") === String(adjustment.reason || "") && hashMatches;
  return { ok: matches, reason: matches ? null : "adjustment_mismatch", adjustment: matches ? adjustment : null };
}
__name(verifyWithdrawalAuditAdjustmentLink, "verifyWithdrawalAuditAdjustmentLink");

async function reconcileWithdrawalAuditReviews(requests = [], reviews = [], operations = {}, adjustmentAudit = [], adminId = "") {
  const requestMap = new Map((Array.isArray(requests) ? requests : []).map(item => [String(item.id), item]));
  const rows = Array.isArray(reviews) ? reviews : [];
  const mismatches = [];
  const adjustmentOwners = new Map();
  const seenReviewIds = new Set();
  const allowedIssues = new Set([
    "withdrawal_wallet_missing", "missing_wallet_transaction", "duplicate_wallet_transaction",
    "wallet_transaction_type_mismatch", "wallet_transaction_amount_mismatch",
    "missing_admin_activity", "duplicate_admin_activity", "unexpected_admin_activity",
    "missing_withdrawal_ledger_event", "duplicate_withdrawal_ledger_event",
    "ledger_amount_mismatch", "duplicate_active_withdrawal_requests",
    "unexpected_withdrawal_ledger_event"
  ]);
  const allowedResolutions = new Set(["investigating", "resolved_no_change", "wallet_adjustment_recorded"]);
  for (const review of rows) {
    const reviewId = String(review.id || "");
    if (!reviewId || seenReviewIds.has(reviewId)) {
      mismatches.push({ issue: "withdrawal_audit_review_id_invalid", requestId: review.requestId || "", playerId: review.playerId || "", reviewId, status: review.resolution || review.status || "" });
    }
    if (reviewId) seenReviewIds.add(reviewId);
    if (!allowedIssues.has(String(review.issue || ""))) {
      mismatches.push({ issue: "withdrawal_audit_issue_invalid", requestId: review.requestId || "", playerId: review.playerId || "", reviewId, status: review.resolution || review.status || "" });
    }
    if (!allowedResolutions.has(String(review.resolution || ""))) {
      mismatches.push({ issue: "withdrawal_audit_resolution_invalid", requestId: review.requestId || "", playerId: review.playerId || "", reviewId, status: review.resolution || "" });
    }
    if (String(review.reviewedBy || "") !== String(adminId || "") || !Number.isFinite(Number(review.reviewedAt)) || !String(review.note || "").trim()) {
      mismatches.push({ issue: "withdrawal_audit_reviewer_metadata_invalid", requestId: review.requestId || "", playerId: review.playerId || "", reviewId, status: review.resolution || review.status || "" });
    }
    const requestIds = [...new Set(String(review.requestId || "").split(",").map(value => value.trim()).filter(Boolean))];
    const matched = requestIds.map(id => requestMap.get(id)).filter(Boolean);
    if (!requestIds.length || matched.length !== requestIds.length) {
      mismatches.push({ issue: "withdrawal_audit_request_missing", requestId: review.requestId || "", playerId: review.playerId || "", reviewId: review.id || "", status: review.resolution || review.status || "" });
      continue;
    }
    const playerIds = [...new Set(matched.map(item => String(item.playerId || "")))];
    if (playerIds.length !== 1 || playerIds[0] !== String(review.playerId || "")) {
      mismatches.push({ issue: "withdrawal_audit_player_mismatch", requestId: review.requestId || "", playerId: review.playerId || "", reviewId: review.id || "", status: review.resolution || review.status || "" });
    }
    if (review.resolution !== "wallet_adjustment_recorded" && review.operationId) {
      mismatches.push({ issue: "withdrawal_audit_unexpected_operation", requestId: review.requestId || "", playerId: review.playerId || "", reviewId: review.id || "", operationId: String(review.operationId), status: review.resolution || "" });
    }
    if (review.resolution === "wallet_adjustment_recorded") {
      const operationId = String(review.operationId || "");
      const linkCheck = await verifyWithdrawalAuditAdjustmentLink(operationId, String(review.playerId || ""), operations, adjustmentAudit);
      if (!linkCheck.ok) mismatches.push({ issue: "withdrawal_audit_adjustment_link_invalid", requestId: review.requestId || "", playerId: review.playerId || "", reviewId: review.id || "", operationId, status: review.resolution });
      if (operationId) {
        const prior = adjustmentOwners.get(operationId);
        if (prior && prior.reviewId !== reviewId) {
          mismatches.push({ issue: "withdrawal_audit_adjustment_reused", requestId: review.requestId || "", playerId: review.playerId || "", reviewId: review.id || "", operationId, status: review.resolution });
        } else {
          adjustmentOwners.set(operationId, { reviewId, requestId: String(review.requestId || "") });
        }
      }
    }
  }
  return { checkedReviews: rows.length, mismatchCount: mismatches.length, mismatches };
}
__name(reconcileWithdrawalAuditReviews, "reconcileWithdrawalAuditReviews");

function buildWalletAdjustmentAuditEntry(input = {}) {
  return {
    id: String(input.operationId || ""), operationId: String(input.operationId || ""),
    playerId: String(input.playerId || ""), action: input.action === "add" ? "credit" : "debit",
    amount: Math.round((Number(input.amount) || 0) * 100) / 100,
    adminId: String(input.adminId || ""), adminName: String(input.adminName || ""),
    reason: String(input.reason || "").trim().slice(0, 240),
    balanceBefore: Math.round((Number(input.balanceBefore) || 0) * 100) / 100,
    balanceAfter: Math.round((Number(input.balanceAfter) || 0) * 100) / 100,
    createdAt: Number(input.createdAt) || Date.now(), mode: "simulated"
  };
}
__name(buildWalletAdjustmentAuditEntry, "buildWalletAdjustmentAuditEntry");

function addPlatformLedgerEntry(totals, item) {
  const next = { grossAmount: 0, prizeContribution: 0, serviceFee: 0, depositCredits: 0, withdrawalPaid: 0, withdrawalRefunds: 0, pendingWithdrawals: 0, prizesPaid: 0, adminWalletCredits: 0, adminWalletDebits: 0, referralBonuses: 0, signupBonuses: 0, agentCommissionPaid: 0, agentCommissionAccrued: 0, ...(totals || {}) };
  const amount = Number(item.amount) || 0;
  if (item.type === "deposit_accepted") next.depositCredits += amount;
  if (item.type === "withdrawal_pending") next.pendingWithdrawals += amount;
  if (item.type === "withdrawal_accepted") {
    next.withdrawalPaid += amount;
    // Legacy paid records cleared pending on payout. New records mark that
    // approval already released the pending amount, preventing a double subtraction.
    if (!item.pendingAlreadyReleased) next.pendingWithdrawals -= Number(item.pendingDelta === undefined ? amount : -item.pendingDelta) || 0;
  }
  if (item.type === "withdrawal_approved_pending_payout") next.pendingWithdrawals -= Number(item.pendingDelta === undefined ? amount : -item.pendingDelta) || 0;
  if (item.type === "withdrawal_refunded") { next.withdrawalRefunds += amount; next.pendingWithdrawals -= Number(item.pendingDelta === undefined ? amount : -item.pendingDelta) || 0; }
  if (item.type === "bingo_prize_paid") next.prizesPaid += amount;
  if (item.type === "admin_wallet_credit") next.adminWalletCredits += amount;
  if (item.type === "admin_wallet_debit") next.adminWalletDebits += amount;
  if (item.type === "referral_bonus") next.referralBonuses += amount;
  if (item.type === "agent_commission_paid") next.agentCommissionPaid += amount;
  if (item.type === "agent_commission_accrued") next.agentCommissionAccrued += amount;
  const walletCredits = (item.type === "demo_credit" || item.type === "deposit_accepted" || item.type === "withdrawal_refunded" ||
    item.type === "bingo_prize_paid" || item.type === "admin_wallet_credit" || item.type === "referral_bonus")
    ? amount : (item.type === "card_refund" ? Math.abs(Number(item.grossAmount) || 0) : 0);
  const walletDebits = (item.type === "withdrawal_pending" || item.type === "admin_wallet_debit" || item.type === "demo_credit_reversal")
    ? amount : (item.type === "card_sale" ? Number(item.grossAmount) || 0 : 0);
  next.walletLedgerCredits = Math.round(((Number(next.walletLedgerCredits) || 0) + walletCredits) * 100) / 100;
  next.walletLedgerDebits = Math.round(((Number(next.walletLedgerDebits) || 0) + walletDebits) * 100) / 100;
  next.walletLedgerNet = Math.round((next.walletLedgerCredits - next.walletLedgerDebits) * 100) / 100;
  next.grossAmount += Number(item.grossAmount) || 0;
  next.prizeContribution += Number(item.prizeContribution) || 0;
  next.serviceFee += Number(item.serviceFee) || 0;
  next.netServiceFeeAfterReferralBonuses = Math.round((next.serviceFee - next.referralBonuses) * 100) / 100;
  next.netServiceFeeAfterReferralBonusesAndAgentCommission = Math.round((next.serviceFee - next.referralBonuses - next.agentCommissionAccrued) * 100) / 100;
  for (const key of Object.keys(next)) next[key] = Math.round((Number(next[key]) || 0) * 100) / 100;
  return next;
}
async function removeLegacyOpeningCredit(txn, wallet, playerId) {
  const transactions = Array.isArray(wallet.transactions) ? wallet.transactions : [];
  const legacy = transactions.find(entry =>
    entry && (String(entry.id || "").startsWith("demo-opening-") ||
      (entry.type === "demo_credit" && Number(entry.amount) === 1000))
  );
  if (!legacy) return false;
  const amount = Math.max(0, Number(legacy.amount) || 1000);
  wallet.balance = Math.max(0, Math.round(((Number(wallet.balance) || 0) - amount) * 100) / 100);
  wallet.transactions = transactions.filter(entry => entry !== legacy);
  await appendPlatformLedger(txn, {
    id: "demo-opening-reversal-" + playerId,
    type: "demo_credit_reversal",
    mode: "simulated",
    playerId,
    amount,
    createdAt: Date.now(),
    note: "Legacy test opening credit removed"
  });
  return true;
}
async function persistWalletMap(txn, storeKey, wallets, changedPlayerIds = []) {
  await txn.put(storeKey, wallets);
  const migrationKey = "walletMigration:v1:" + storeKey;
  const migration = await txn.get(migrationKey);
  if (!migration || !["running", "copied", "verified"].includes(migration.status)) return;
  for (const playerId of [...new Set((changedPlayerIds || []).map(id => String(id || "")).filter(Boolean))]) {
    if (Object.prototype.hasOwnProperty.call(wallets, playerId)) {
      await txn.put("walletRecord:v1:" + storeKey + ":" + playerId, wallets[playerId]);
    }
  }
}
__name(persistWalletMap, "persistWalletMap");

function platformLedgerEntryFingerprint(item) {
  const serialized = JSON.stringify(item);
  let hashA = 2166136261, hashB = 2246822519;
  for (let i = 0; i < serialized.length; i++) {
    const code = serialized.charCodeAt(i);
    hashA = Math.imul(hashA ^ code, 16777619);
    hashB = Math.imul(hashB ^ code, 3266489917);
  }
  return (hashA >>> 0).toString(16).padStart(8, "0") +
    (hashB >>> 0).toString(16).padStart(8, "0") + ":" + serialized.length;
}
function platformLedgerShadowIdentity(item) {
  if (!item || typeof item !== "object") return "";
  return item.id ? "id:" + String(item.id) : item.requestId
    ? "request:" + String(item.requestId) + ":" + String(item.type || "unknown")
    : "entry:" + platformLedgerEntryFingerprint(item);
}
__name(platformLedgerShadowIdentity, "platformLedgerShadowIdentity");

async function persistPlatformLedgerShadow(txn, item) {
  const state = await txn.get("platformLedgerMigration:v1");
  if (!state || !["running", "copied", "verified"].includes(state.status)) return;
  const identity = platformLedgerShadowIdentity(item);
  if (identity) await txn.put("platformLedgerRecord:v1:" + encodeURIComponent(identity), item);
}
__name(persistPlatformLedgerShadow, "persistPlatformLedgerShadow");

async function appendPlatformLedger(txn, item) {
  const ledger = await txn.get("platformLedger") || [];
  const idKey = item.id ? "platformLedgerIndex:id:" + String(item.id) : null;
  const requestKey = item.requestId ? "platformLedgerIndex:request:" + String(item.requestId) + ":" + String(item.type) : null;
  // Durable idempotency keys survive the 5,000-row recent-ledger window.
  const duplicate = ledger.some(entry =>
    (item.id && entry.id === item.id) ||
    (item.requestId && entry.requestId === item.requestId && entry.type === item.type)
  );
  if (duplicate || (idKey && await txn.get(idKey)) || (requestKey && await txn.get(requestKey))) return false;
  const createdAt = Number(item.createdAt) || Date.now();
  const archiveBackfilled = await txn.get("platformLedgerArchiveBackfilled");
  if (!archiveBackfilled) {
    // Backfill monthly archives and idempotency keys from all existing archives
    // plus the recent ledger before recording the new transaction.
    const monthly = new Map();
    const archiveMap = typeof txn.list === "function" ? await txn.list({ prefix: "platformLedgerArchive:" }) : new Map();
    const existingEntries = [...archiveMap.values()].flatMap(value => Array.isArray(value) ? value : []);
    for (const entry of [...existingEntries, ...ledger]) {
      if (entry.id) await txn.put("platformLedgerIndex:id:" + String(entry.id), true);
      if (entry.requestId) await txn.put("platformLedgerIndex:request:" + String(entry.requestId) + ":" + String(entry.type), true);
      const entryTime = Number(entry.createdAt) || Date.now();
      const date = new Date(entryTime);
      const key = "platformLedgerArchive:" + date.getUTCFullYear() + "-" + String(date.getUTCMonth() + 1).padStart(2, "0");
      if (!monthly.has(key)) monthly.set(key, []);
      monthly.get(key).push(entry);
    }
    for (const [key, entries] of monthly) {
      const existing = await txn.get(key) || [];
      const byIdentity = new Map();
      for (const entry of [...existing, ...entries]) {
        const identity = entry.id || (entry.requestId
          ? [entry.requestId, entry.type || "unknown"].join(":")
          : [entry.type, entry.playerId, entry.createdAt, entry.amount].join(":"));
        if (!byIdentity.has(identity)) byIdentity.set(identity, entry);
      }
      await txn.put(key, [...byIdentity.values()].sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)));
    }
    await txn.put("platformLedgerArchiveBackfilled", true);
  }
  ledger.unshift(item);
  await txn.put("platformLedger", ledger.slice(0, 5000));
  if (idKey) await txn.put(idKey, true);
  if (requestKey) await txn.put(requestKey, true);
  const stamp = new Date(createdAt);
  const archiveKey = "platformLedgerArchive:" + stamp.getUTCFullYear() + "-" + String(stamp.getUTCMonth() + 1).padStart(2, "0");
  const monthArchive = await txn.get(archiveKey) || [];
  monthArchive.unshift(item);
  await txn.put(archiveKey, monthArchive);
  await persistPlatformLedgerShadow(txn, item);
  const totals = addPlatformLedgerEntry(await txn.get("platformLedgerTotals"), item);
  await txn.put("platformLedgerTotals", totals);
  return true;
}
__name(addPlatformLedgerEntry, "addPlatformLedgerEntry");
__name(appendPlatformLedger, "appendPlatformLedger");

function mergePlatformLedgerEntries(...collections) {
  const byIdentity = new Map();
  for (const item of collections.flatMap(list => Array.isArray(list) ? list : [])) {
    if (!item || typeof item !== "object") continue;
    // Keep lifecycle events for one request distinct; only the same event is a duplicate.
    const identity = item.id || (item.requestId
      ? [item.requestId, item.type || "unknown"].join(":")
      : platformLedgerShadowIdentity(item));
    if (!byIdentity.has(identity)) byIdentity.set(identity, item);
  }
  return [...byIdentity.values()].sort((a, b) =>
    (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)
  );
}
__name(mergePlatformLedgerEntries, "mergePlatformLedgerEntries");

const PLAYER_WALLET_LEDGER_TYPES = new Set([
  "demo_credit", "signup_bonus", "deposit_accepted", "withdrawal_refunded",
  "bingo_prize_paid", "admin_wallet_credit", "referral_bonus",
  "withdrawal_pending", "admin_wallet_debit", "demo_credit_reversal",
  "card_sale", "card_refund"
]);
function aggregatePlayerWalletLedger(entries = []) {
  const ledgerByPlayer = new Map();
  for (const item of Array.isArray(entries) ? entries : []) {
    if (!item || !PLAYER_WALLET_LEDGER_TYPES.has(item.type)) continue;
    const playerId = String(item.playerId || "");
    if (!playerId) continue;
    const amount = Number(item.amount) || 0;
    const credits = ["demo_credit","signup_bonus","deposit_accepted","withdrawal_refunded","bingo_prize_paid","admin_wallet_credit","referral_bonus"].includes(item.type)
      ? amount : (item.type === "card_refund" ? Math.abs(Number(item.grossAmount) || 0) : 0);
    const debits = ["withdrawal_pending","admin_wallet_debit","demo_credit_reversal"].includes(item.type)
      ? amount : (item.type === "card_sale" ? Number(item.grossAmount) || 0 : 0);
    const current = ledgerByPlayer.get(playerId) || { credits: 0, debits: 0, entries: 0 };
    current.credits += credits;
    current.debits += debits;
    current.entries++;
    ledgerByPlayer.set(playerId, current);
  }
  return ledgerByPlayer;
}
__name(aggregatePlayerWalletLedger, "aggregatePlayerWalletLedger");

function reconcileBingoPrizeRecords(gamesHistory = [], winnersHistory = [], platformLedger = [], wallets = {}) {
  const games = Array.isArray(gamesHistory) ? gamesHistory : [];
  const winners = Array.isArray(winnersHistory) ? winnersHistory : [];
  const ledger = (Array.isArray(platformLedger) ? platformLedger : []).filter(item => item?.type === "bingo_prize_paid");
  const roundIds = new Set([
    ...winners.map(win => String(win?.roundId || "")),
    ...ledger.map(item => String(item?.roundId || item?.requestId || ""))
  ].filter(Boolean));
  const rows = [];
  for (const roundId of roundIds) {
    const roundWinners = winners.filter(win => String(win?.roundId || "") === roundId);
    const roundLedger = ledger.filter(item => String(item?.roundId || item?.requestId || "") === roundId);
    const historyTotal = Math.round(roundWinners.reduce((sum, win) => sum + (Number(win?.prize) || 0), 0) * 100) / 100;
    const ledgerTotal = Math.round(roundLedger.reduce((sum, item) => sum + (Number(item?.amount) || 0), 0) * 100) / 100;
    const expectedByPlayer = new Map();
    for (const win of roundWinners) {
      const playerId = String(win?.playerId || "");
      if (!playerId) continue;
      expectedByPlayer.set(playerId, Math.round(((expectedByPlayer.get(playerId) || 0) + (Number(win?.prize) || 0)) * 100) / 100);
    }
    const actualByPlayer = new Map();
    for (const item of roundLedger) {
      for (const win of Array.isArray(item.winners) ? item.winners : []) {
        const playerId = String(win?.playerId || "");
        if (!playerId) continue;
        actualByPlayer.set(playerId, Math.round(((actualByPlayer.get(playerId) || 0) + (Number(win?.prize) || 0)) * 100) / 100);
      }
    }
    const playerIds = new Set([...expectedByPlayer.keys(), ...actualByPlayer.keys()]);
    const walletMismatches = [];
    for (const playerId of playerIds) {
      const expected = expectedByPlayer.get(playerId) || 0;
      const ledgerPlayerAmount = actualByPlayer.get(playerId) || 0;
      const wallet = wallets?.[playerId];
      const txId = `bingo-prize-${roundId}-${playerId}`;
      const txs = (Array.isArray(wallet?.transactions) ? wallet.transactions : []).filter(tx =>
        String(tx?.id || "") === txId && tx.type === "bingo_prize"
      );
      const walletAmount = Math.round(txs.reduce((sum, tx) => sum + (Number(tx?.amount) || 0), 0) * 100) / 100;
      if (Math.abs(expected - ledgerPlayerAmount) > 0.01 || Math.abs(expected - walletAmount) > 0.01 || txs.length !== 1) {
        walletMismatches.push({
          playerId, expected, ledger: ledgerPlayerAmount, wallet: walletAmount,
          walletTransactionCount: txs.length
        });
      }
    }
    const status = roundLedger.length === 0 || Math.abs(historyTotal - ledgerTotal) > 0.01 || walletMismatches.length
      ? "mismatch" : "matched";
    rows.push({
      roundId, roundType: games.find(game => String(game?.roundId || game?.id || "") === roundId)?.roundType || null,
      historyTotal, ledgerTotal, walletMismatches, status
    });
  }
  rows.sort((a, b) => String(b.roundId).localeCompare(String(a.roundId), undefined, { numeric: true }));
  return {
    checkedRounds: rows.length,
    matchedRounds: rows.filter(row => row.status === "matched").length,
    mismatchCount: rows.filter(row => row.status !== "matched").length,
    historyTotal: Math.round(rows.reduce((sum, row) => sum + row.historyTotal, 0) * 100) / 100,
    ledgerTotal: Math.round(rows.reduce((sum, row) => sum + row.ledgerTotal, 0) * 100) / 100,
    rows
  };
}
__name(reconcileBingoPrizeRecords, "reconcileBingoPrizeRecords");

function reconcilePlayerWalletLedger(playerIds, activeWallets = {}, legacyWallets = {}, ledgerByPlayer = new Map()) {
  const reconciliation = [];
  let reviewCount = 0;
  let mismatchCount = 0;
  let missingWalletCount = 0;
  for (const playerId of playerIds || []) {
    const hasActiveWallet = Object.prototype.hasOwnProperty.call(activeWallets, playerId);
    const wallet = hasActiveWallet ? activeWallets[playerId] : legacyWallets[playerId];
    const walletBalance = wallet && Number.isFinite(Number(wallet.balance))
      ? Math.round(Number(wallet.balance) * 100) / 100 : null;
    const recorded = ledgerByPlayer.get(String(playerId)) || { credits: 0, debits: 0, entries: 0 };
    const ledgerNet = Math.round((Number(recorded.credits || 0) - Number(recorded.debits || 0)) * 100) / 100;
    const hasOpeningBalance = wallet && Number.isFinite(Number(wallet.ledgerOpeningBalance));
    const openingBalance = hasOpeningBalance ? Math.round(Number(wallet.ledgerOpeningBalance) * 100) / 100 : null;
    const expectedBalance = hasOpeningBalance ? Math.round((openingBalance + ledgerNet) * 100) / 100 : ledgerNet;
    const difference = walletBalance === null ? null : Math.round((walletBalance - expectedBalance) * 100) / 100;
    // Without a recorded ledger opening balance, historical residuals remain review-only.
    const status = walletBalance === null ? "missing_wallet"
      : hasOpeningBalance && Math.abs(difference) > 0.01 ? "verified_mismatch"
      : Number(recorded.entries || 0) === 0 && !hasOpeningBalance ? "no_ledger_history"
      : !hasOpeningBalance && Math.abs(difference) > 0.01 ? "opening_balance_review" : "matched";
    if (status !== "matched") reviewCount++;
    if (status === "verified_mismatch") mismatchCount++;
    if (walletBalance === null) missingWalletCount++;
    reconciliation.push({
      playerId: String(playerId), walletBalance, openingBalance,
      ledgerCredits: Math.round(Number(recorded.credits || 0) * 100) / 100,
      ledgerDebits: Math.round(Number(recorded.debits || 0) * 100) / 100,
      ledgerNet, expectedBalance, difference, ledgerEntryCount: Number(recorded.entries || 0), status
    });
  }
  reconciliation.sort((a, b) =>
    (b.status === "matched" ? 0 : 1) - (a.status === "matched" ? 0 : 1) ||
    Math.abs(Number(b.difference) || 0) - Math.abs(Number(a.difference) || 0)
  );
  return { reconciliation, reviewCount, mismatchCount, missingWalletCount };
}
__name(reconcilePlayerWalletLedger, "reconcilePlayerWalletLedger");

function auditPlatformLedgerIntegrity(...collections) {
  const entries = collections.flatMap(list => Array.isArray(list) ? list : []).filter(item => item && typeof item === "object");
  const walletTypes = new Set(["demo_credit","signup_bonus","deposit_accepted","withdrawal_refunded","bingo_prize_paid","admin_wallet_credit","referral_bonus","withdrawal_pending","admin_wallet_debit","demo_credit_reversal","card_sale","card_refund"]);
  const byId = new Map();
  let missingIdCount = 0, missingPlayerIdCount = 0, invalidAmountCount = 0;
  const conflictingIds = [], invalidExamples = [];
  for (const item of entries) {
    const affectsWallet = walletTypes.has(item.type);
    if (!item.id) { if (affectsWallet) missingIdCount++; }
    else {
      const id = String(item.id);
      const fingerprint = JSON.stringify({ type: item.type || null, playerId: String(item.playerId || ""), amount: item.amount ?? null, grossAmount: item.grossAmount ?? null, createdAt: Number(item.createdAt) || 0 });
      if (!byId.has(id)) byId.set(id, fingerprint);
      else if (byId.get(id) !== fingerprint && !conflictingIds.includes(id)) conflictingIds.push(id);
    }
    if (affectsWallet) {
      if (!item.playerId) missingPlayerIdCount++;
      const rawAmount = item.type === "card_sale" || item.type === "card_refund" ? item.grossAmount : item.amount;
      const amount = Number(rawAmount);
      if (!Number.isFinite(amount) || amount < 0) {
        invalidAmountCount++;
        if (invalidExamples.length < 10) invalidExamples.push({ id: item.id || null, type: item.type, playerId: item.playerId || null });
      }
    }
  }
  return { entryCount: entries.length, missingIdCount, missingPlayerIdCount, invalidAmountCount, conflictingIdCount: conflictingIds.length, conflictingIds: conflictingIds.slice(0,10), invalidExamples, note: "Repeated IDs with identical content may be archive/recent overlap; only differing content under one ID is flagged as a conflict. Legacy entries may lack IDs." };
}
__name(auditPlatformLedgerIntegrity, "auditPlatformLedgerIntegrity");

function auditDuplicateWalletTransactions(wallets = {}) {
  const byId = new Map();
  const byRequest = new Map();
  const duplicateIds = [];
  const conflictingIds = [];
  const duplicateRequests = [];
  const examples = [];
  let checkedTransactions = 0;
  const requestTypes = new Set(["deposit","deposit_accepted","withdrawal","withdrawal_pending","withdrawal_refunded","withdrawal_refund","withdraw","withdrawal_approved","bingo_prize","bingo_prize_paid"]);
  const requestLinkedTypes = new Set(["deposit","deposit_accepted","withdrawal","withdrawal_pending","withdrawal_refunded","withdrawal_refund","withdraw","withdrawal_approved"]);
  for (const [playerId, wallet] of Object.entries(wallets || {})) {
    for (const tx of Array.isArray(wallet?.transactions) ? wallet.transactions : []) {
      if (!tx || typeof tx !== "object") continue;
      checkedTransactions++;
      const id = tx.id == null ? "" : String(tx.id);
      const fingerprint = JSON.stringify({
        playerId: String(playerId), type: tx.type || null,
        amount: tx.amount ?? null, requestId: tx.requestId ?? null,
        reference: tx.reference ?? tx.referenceId ?? null,
        createdAt: Number(tx.createdAt) || 0
      });
      if (id) {
        if (!byId.has(id)) byId.set(id, { fingerprint, playerId });
        else {
          const prior = byId.get(id);
          const target = prior.fingerprint === fingerprint ? duplicateIds : conflictingIds;
          if (!target.includes(id)) target.push(id);
          if (examples.length < 20) examples.push({
            kind: prior.fingerprint === fingerprint ? "duplicate_transaction_id" : "conflicting_transaction_id",
            id, playerId: String(playerId)
          });
        }
      }
      // Wallet deposit/withdrawal transactions use the request ID as their transaction ID.
      const requestKey = tx.requestId ?? tx.request_id ?? tx.referenceId ??
        (requestLinkedTypes.has(String(tx.type || "")) ? tx.id : null);
      if (requestTypes.has(String(tx.type || "")) && requestKey != null && String(requestKey).trim()) {
        const key = [String(playerId), String(tx.type), String(requestKey)].join("|");
        if (!byRequest.has(key)) byRequest.set(key, { id, playerId: String(playerId), type: String(tx.type), requestId: String(requestKey) });
        else {
          const prior = byRequest.get(key);
          const duplicateKey = key;
          if (!duplicateRequests.some(item => item.key === duplicateKey)) {
            duplicateRequests.push({ key: duplicateKey, playerId: String(playerId), type: String(tx.type), requestId: String(requestKey), transactionIds: [prior.id, id].filter(Boolean) });
          }
          if (examples.length < 20) examples.push({ kind: "duplicate_request_transaction", playerId: String(playerId), type: String(tx.type), requestId: String(requestKey) });
        }
      }
    }
  }
  return {
    checkedTransactions,
    duplicateIdCount: duplicateIds.length,
    conflictingIdCount: conflictingIds.length,
    duplicateRequestCount: duplicateRequests.length,
    duplicateIds: duplicateIds.slice(0, 20),
    conflictingIds: conflictingIds.slice(0, 20),
    duplicateRequests: duplicateRequests.slice(0, 20),
    examples,
    note: "Read-only wallet transaction scan. Identical archive/recent ledger overlap is not counted here; inspect duplicate request records before taking action."
  };
}
__name(auditDuplicateWalletTransactions, "auditDuplicateWalletTransactions");

function summarizePlatformLedger(ledger) {
  const totals = (Array.isArray(ledger) ? ledger : []).reduce((sum, item) => {
    const amount = Number(item.amount) || 0;
    if (item.type === "deposit_accepted") sum.depositCredits += amount;
    if (item.type === "withdrawal_accepted") {
      sum.withdrawalPaid += amount;
      const alreadyReleased = item.pendingAlreadyReleased ||
        (item.requestId && (Array.isArray(ledger) ? ledger : []).some(entry =>
          entry.type === "withdrawal_approved_pending_payout" && entry.requestId === item.requestId
        ));
      if (!alreadyReleased) sum.pendingWithdrawals -= Number(item.pendingDelta === undefined ? amount : -item.pendingDelta) || 0;
    }
    if (item.type === "withdrawal_refunded") sum.withdrawalRefunds += amount;
    if (item.type === "withdrawal_pending") sum.pendingWithdrawals += amount;
    if (item.type === "withdrawal_refunded" || item.type === "withdrawal_approved_pending_payout") sum.pendingWithdrawals -= Number(item.pendingDelta === undefined ? amount : -item.pendingDelta) || 0;
    if (item.type === "bingo_prize_paid") sum.prizesPaid += amount;
    if (item.type === "admin_wallet_credit") sum.adminWalletCredits += amount;
    if (item.type === "admin_wallet_debit") sum.adminWalletDebits += amount;
    if (item.type === "referral_bonus") sum.referralBonuses += amount;
    if (item.type === "signup_bonus") sum.signupBonuses += amount;
    if (item.type === "agent_commission_paid") sum.agentCommissionPaid += amount;
    if (item.type === "agent_commission_accrued") sum.agentCommissionAccrued += amount;
    if (item.type === "card_refund") sum.cardRefundCredits += Math.abs(Number(item.grossAmount) || 0);
    if (item.type === "card_sale") sum.cardSalesDebits += Number(item.grossAmount) || 0;
    if (item.type === "withdrawal_pending") sum.withdrawalHolds += amount;
    const walletCredits = ["demo_credit", "signup_bonus", "deposit_accepted", "withdrawal_refunded", "bingo_prize_paid", "admin_wallet_credit", "referral_bonus"].includes(item.type)
      ? amount : (item.type === "card_refund" ? Math.abs(Number(item.grossAmount) || 0) : 0);
    const walletDebits = ["withdrawal_pending", "admin_wallet_debit", "demo_credit_reversal"].includes(item.type)
      ? amount : (item.type === "card_sale" ? Number(item.grossAmount) || 0 : 0);
    sum.walletLedgerCredits += walletCredits;
    sum.walletLedgerDebits += walletDebits;
    sum.grossAmount += Number(item.grossAmount) || 0;
    sum.prizeContribution += Number(item.prizeContribution) || 0;
    sum.serviceFee += Number(item.serviceFee) || 0;
    return sum;
  }, { grossAmount: 0, prizeContribution: 0, serviceFee: 0, depositCredits: 0, withdrawalPaid: 0, withdrawalRefunds: 0, pendingWithdrawals: 0, prizesPaid: 0, adminWalletCredits: 0, adminWalletDebits: 0, referralBonuses: 0, agentCommissionPaid: 0, agentCommissionAccrued: 0, cardRefundCredits: 0, cardSalesDebits: 0, withdrawalHolds: 0, walletLedgerCredits: 0, walletLedgerDebits: 0 });
  totals.walletLedgerNet = Math.round((totals.walletLedgerCredits - totals.walletLedgerDebits) * 100) / 100;
  totals.netServiceFeeAfterReferralBonuses = Math.round((totals.serviceFee - totals.referralBonuses) * 100) / 100;
  totals.netServiceFeeAfterReferralBonusesAndAgentCommission = Math.round((totals.serviceFee - totals.referralBonuses - totals.agentCommissionAccrued) * 100) / 100;
  for (const key of Object.keys(totals)) totals[key] = Math.round(totals[key] * 100) / 100;
  return totals;
}
__name(summarizePlatformLedger, "summarizePlatformLedger");

function retainFinancialRequests(requests, limit = 300) {
  const all = Array.isArray(requests) ? requests : [];
  // Keep newly submitted and approved-but-unpaid withdrawals in the active queue.
  const unresolved = all.filter(request => request &&
    ["pending", "approved_pending_payout"].includes(request.status));
  const completed = all.filter(request => request &&
    !["pending", "approved_pending_payout"].includes(request.status));
  return [...unresolved, ...completed.slice(0, Math.max(0, limit - unresolved.length))];
}
__name(retainFinancialRequests, "retainFinancialRequests");

function getRoundPrizePool(game) {
  if (game?.roundType === "scheduled_free") {
    const fixedPrize = Number(game.freePrizeAmount);
    return Number.isFinite(fixedPrize) && fixedPrize > 0 ? fixedPrize : 0;
  }
  const pool = Number(game?.prizePool);
  return Number.isFinite(pool) && pool > 0 ? pool : 0;
}
function calculatePrizePayouts(prizePool, winners) {
  const uniqueWinners = [];
  const seenCards = new Set();
  for (const winner of Array.isArray(winners) ? winners : []) {
    // Prefer the actual card number; legacy winner records may only carry a unique ID.
    const cardKey = winner?.cardId != null
      ? "card:" + String(winner.cardId)
      : winner?.id != null
        ? "id:" + String(winner.id)
        : "player:" + String(winner?.playerId || "") + ":card:" + String(winner?.cardId ?? "");
    if (seenCards.has(cardKey)) continue;
    seenCards.add(cardKey);
    uniqueWinners.push(winner);
  }
  const rawPool = Number(prizePool);
  const poolCents = Number.isFinite(rawPool)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(rawPool * 100)))
    : 0;
  const shareCents = uniqueWinners.length ? Math.floor(poolCents / uniqueWinners.length) : 0;
  let remainderCents = uniqueWinners.length ? poolCents - shareCents * uniqueWinners.length : 0;
  const paidWinners = uniqueWinners.map(winner => {
    const cents = shareCents + (remainderCents-- > 0 ? 1 : 0);
    return { ...winner, prize: cents / 100 };
  });
  const payoutsByPlayer = {};
  for (const winner of paidWinners) {
    const cents = Math.round(winner.prize * 100);
    payoutsByPlayer[winner.playerId] = (payoutsByPlayer[winner.playerId] || 0) + cents;
  }
  return { paidWinners, payoutsByPlayer };
}
__name(calculatePrizePayouts, "calculatePrizePayouts");

var worker_default = {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: CORS
      });
    }
    const url = new URL(request.url);
    // Authenticated, read-only connectivity probe to the isolated ZEMA Python service.
    if (url.pathname === "/internal/python-service/ping") {
      if (request.method !== "GET") {
        return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
      }
      const configuredToken = String(env.ZEMA_SERVICE_TOKEN || "");
      const suppliedAuthorization = request.headers.get("Authorization") || "";
      if (!configuredToken || suppliedAuthorization !== "Bearer " + configuredToken) {
        return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
      }
      try {
        const upstream = await fetch("https://zema-python-service.onrender.com/v1/ping", {
          method: "GET",
          headers: { Authorization: "Bearer " + configuredToken },
          signal: AbortSignal.timeout(10000)
        });
        const body = await upstream.text();
        return new Response(body, {
          status: upstream.status,
          headers: { "Content-Type": upstream.headers.get("Content-Type") || "application/json", "Cache-Control": "no-store" }
        });
      } catch {
        return Response.json({ error: "Python service unavailable" }, { status: 502, headers: { "Cache-Control": "no-store" } });
      }
    }
    // Telegram webhook: accept updates only when Telegram's secret header matches.
    if (url.pathname === "/telegram-webhook") {
      if (request.method !== "POST" || !env.TELEGRAM_WEBHOOK_SECRET ||
          request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      let update;
      try { update = await request.json(); } catch { return new Response("Bad Request", { status: 400 }); }
      const message = update?.message;
      const chatId = message?.chat?.id;
      const rawText = String(message?.text || "").trim();
      const command = rawText.split(/\\s+/, 1)[0].split("@")[0].toLowerCase();
      const menu = {
        "🎮 ጨዋታ መክፈቻ": ["home", "🎮 ጨዋታውን ለመክፈት ከታች ይጫኑ።"],
        "🏆 አሸናፊዎች": ["results", "🏆 የአሸናፊዎችንና የዙር ውጤቶችን ለማየት ZEMA ይክፈቱ።"],
        "👤 ፕሮፋይል": ["profile", "👤 የተጫዋች ፕሮፋይልዎን ለማየት ይጫኑ።"],
        "💰 Wallet": ["wallet", "💰 የWallet ገጽን ለመክፈት ይጫኑ።"],
        "➕ Deposit": ["deposit", "➕ የDeposit ገጽን ለመክፈት ይጫኑ።"],
        "➖ Withdraw": ["withdraw", "➖ የWithdraw ገጽን ለመክፈት ይጫኑ።"],
        "👥 ጓደኛ ጋብዝ": ["referral", "👥 የጓደኛ መጋበዣ ሊንክዎን ለማግኘት ይጫኑ።"],
        "📜 ታሪክ": ["history", "📜 የጨዋታ ታሪክን ለማየት ZEMA ይክፈቱ።"],
        "❓ እርዳታ": ["help", "❓ እርዳታ፦ በZEMA ውስጥ Wallet፣ ፕሮፋይል እና ጨዋታ ክፍሎችን ይጠቀሙ።"]
      };
      const keyboard = {
        keyboard: [
          [{ text: "🎮 ጨዋታ መክፈቻ" }, { text: "🏆 አሸናፊዎች" }],
          [{ text: "👤 ፕሮፋይል" }, { text: "💰 Wallet" }],
          [{ text: "➕ Deposit", web_app: { url: "https://alphaent2395-ctrl.github.io/Bingo-Pro/?section=deposit" } }, { text: "➖ Withdraw", web_app: { url: "https://alphaent2395-ctrl.github.io/Bingo-Pro/?section=withdraw" } }],
          [{ text: "👥 ጓደኛ ጋብዝ" }, { text: "📜 ታሪክ" }],
          [{ text: "❓ እርዳታ" }]
        ],
        resize_keyboard: true,
        is_persistent: true
      };
      if (chatId && command === "/start") {
        await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text: "እንኳን ወደ ZEMA ONLINE BINGO በደህና መጡ! 🎉\\n\\n👤 ፕሮፋይልዎን ለማሳየትና ምዝገባውን ለመቀጠል ስልክ ቁጥርዎን በTelegram በኩል ያጋሩ።",
            reply_markup: {
              keyboard: [[{ text: "📱 ስልክ ቁጥሬን አጋራ", request_contact: true }]],
              resize_keyboard: true, one_time_keyboard: true
            }
          })
        });
      } else if (chatId && command === "/help") {
        await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, text: "ZEMA ONLINE BINGO 🎱\\n\\nከታች ያለውን Menu ይጠቀሙ።", reply_markup: keyboard })
        });
      } else if (chatId && message?.contact) {
        const contact = message.contact;
        const senderId = String(message.from?.id || "");
        const contactOwnerId = String(contact.user_id || "");
        if (!contactOwnerId || contactOwnerId !== senderId) {
          await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: chatId,
              text: "⚠️ እባክዎ የራስዎን ስልክ ቁጥር ብቻ ያጋሩ።",
              reply_markup: keyboard
            })
          });
        } else {
          const fullName = [message.from?.first_name, message.from?.last_name].filter(Boolean).join(" ") || "Telegram Player";
          const username = message.from?.username ? "@" + message.from.username : "የለም";
          await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: chatId,
              text: "👤 ZEMA ፕሮፋይልዎ\n\nስም፦ " + fullName +
                "\nTelegram Username፦ " + username +
                "\nስልክ ቁጥር፦ " + String(contact.phone_number || "—") +
                "\nTelegram ID፦ " + senderId,
              reply_markup: {
                inline_keyboard: [[{ text: "🎮 ZEMA ክፈት", web_app: { url: "https://alphaent2395-ctrl.github.io/Bingo-Pro/" } }]]
              }
            })
          });
        }
      } else if (chatId && menu[rawText]) {
        const [section, reply] = menu[rawText];
        if (section === "profile") {
          await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: chatId,
              text: "👤 ፕሮፋይልዎን ለማሳየት ስልክ ቁጥርዎን በTelegram በኩል ያጋሩ።",
              reply_markup: {
                keyboard: [[{ text: "📱 ስልክ ቁጥሬን አጋራ", request_contact: true }], [{ text: "❌ ሰርዝ" }]],
                resize_keyboard: true, one_time_keyboard: true
              }
            })
          });
        } else if (section === "referral") {
          const referralLink = "https://t.me/ZemaOnlineBingoBot?start=ref_" + encodeURIComponent(String(chatId));
          const referralText = "🎉 ጋብዝ & አግኝ!\n\nጓደኞችዎን ይጋብዙ እና ለእያንዳንዱ አዲስ ተመዝጋቢ ጓደኛ 20 ብር የPlay Wallet ስጦታ ያግኙ!\n\nየእርስዎ መጋበዣ ሊንክ፦\n" + referralLink + "";
          await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, text: referralText, link_preview_options: { is_disabled: false } })
          });
        } else {
          const target = "https://alphaent2395-ctrl.github.io/Bingo-Pro/?section=" + encodeURIComponent(section);
          await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: chatId, text: reply, reply_markup: {
                inline_keyboard: [[{ text: "🎮 ZEMA ክፈት", web_app: { url: target } }]]
              }
            })
          });
        }
      }
      return new Response("OK");
    }
    // One-time webhook registration, authorized by the separate webhook secret.
    if (url.pathname === "/telegram-webhook-setup") {
      if (request.method !== "GET" || !env.TELEGRAM_WEBHOOK_SECRET ||
          url.searchParams.get("key") !== env.TELEGRAM_WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      const result = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/setWebhook", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: "https://alpha-bingo-server.alphaent2395.workers.dev/telegram-webhook",
          secret_token: env.TELEGRAM_WEBHOOK_SECRET,
          allowed_updates: ["message"]
        })
      });
      const data = await result.json();
      return json({ ok: Boolean(data.ok), description: data.description || "Webhook registration response" }, data.ok ? 200 : 502);
    }
    if (![
      "/public-history",
      "/register",
      "/referrals",
      "/state",
      "/admin-history",
      "/admin-activity",
      "/admin-analytics",
      "/my-history",
      "/winners",
      "/join",
      "/start",
      "/leave",
      "/reset",
      "/pause",
      "/resume",
      "/delete-account",
      "/wallet",
      "/deposit-request",
      "/deposit-proof",
      "/admin-deposits",
      "/admin-bans",
      "/admin-ban",
      "/admin-wallet",
      "/admin-wallet-audit",
      "/admin-wallet-audit-integrity",
      "/admin-wallet-storage-status",
      "/admin-wallet-migration",
      "/admin-ledger-migration",
      "/admin-withdrawal-reconciliation",
      "/admin-withdrawal-audit-snapshot",
      "/admin-withdrawal-audit-review",
      "/admin-deposit-reconciliation",
      "/admin-deposit-audit-review",
      "/admin-channel-post",
      "/admin-platform-ledger",
      "/admin-wallet-opening-preview",
      "/admin-ledger-close",
      "/admin-ledger-closes",
      "/review-deposit",
      "/withdraw-request",
      "/admin-withdrawals",
      "/review-withdrawal",
      "/confirm-withdrawal-paid",
      "/admin-agents",
      "/admin-agent",
      "/admin-agent-history",
      "/admin-agent-report",
      "/admin-agent-commission-payout",
      "/admin-agent-commission-rate",
      "/admin-agent-assign",
      "/admin-agent-transfer-all",
      "/agent-customers",
      "/agent-commission-history",
      "/agent-commission-report",
      "/agent-inbox",
      "/agent-approval-history"
    ].includes(url.pathname)) {
      return json({ error: "Not found" }, 404);
    }
    // Public, read-only game history. Never trust identity headers supplied by callers.
    if (request.method === "GET" && url.pathname === "/public-history") {
      const headers = new Headers(request.headers);
      headers.delete("X-Verified-Telegram-Id");
      headers.delete("X-Verified-Telegram-Name");
      headers.delete("X-Verified-Referral-Start-Param");
      const forwarded = new Request(request, { headers });
      const id = env.BINGO_ROOM.idFromName("bingo-pro-demo-room");
      return env.BINGO_ROOM.get(id).fetch(forwarded);
    }
    try {
      const user = await authenticate(request, env);
      if (url.pathname !== "/deposit-proof" && !isAdminOnlyRouteAuthorized(url.pathname, user.id, env.ADMIN_TELEGRAM_ID)) {
        return json({ error: "Admin only." }, 403);
      }
      if (request.method === "POST" && url.pathname === "/deposit-proof") {
        let proof = {};
        try { proof = await request.json(); } catch { return json({ error: "የመረጃ ቅርጽ ትክክል አይደለም።" }, 400); }
        const fullName = String(proof.fullName || user.name || "").trim().slice(0, 80);
        const phone = String(proof.phone || "").trim().slice(0, 24);
        const paymentMethod = String(proof.paymentMethod || "Telebirr").trim();
        const methodLabel = ({"Telebirr":"Telebirr","CBEBirr":"CBEBirr","CBE":"CBE Bank"})[paymentMethod];
        const amount = Math.round(Number(proof.amount) * 100) / 100;
        const reference = String(proof.reference || "").trim().slice(0, 100);
        const mime = String(proof.mime || "").toLowerCase();
        const encoded = String(proof.imageBase64 || "");
        if (!fullName || !methodLabel || !/^\+?[0-9][0-9\s-]{7,19}$/.test(phone) ||
            !Number.isFinite(amount) || amount < 40 || amount > 1000000 ||
            reference.length < 4 || !["image/jpeg", "image/png", "image/webp"].includes(mime) ||
            !encoded || encoded.length > 8 * 1024 * 1024 || encoded.length % 4 !== 0 ||
            !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
          return json({ error: "ስም፣ ስልክ፣ ቢያንስ 40 ብር እና ትክክለኛ የክፍያ ስክሪንሹት ያስገቡ።" }, 400);
        }
        // Validate the actual decoded file signature; MIME and Base64 syntax alone are not trustworthy.
        let imageBytes;
        try { imageBytes = atob(encoded); }
        catch { return json({ error: "የፎቶ ፋይሉ ቅርጽ ትክክል አይደለም።" }, 400); }
        const byte = index => imageBytes.charCodeAt(index);
        const isJpeg = mime === "image/jpeg" && imageBytes.length >= 3 &&
          byte(0) === 0xff && byte(1) === 0xd8 && byte(2) === 0xff;
        const isPng = mime === "image/png" && imageBytes.length >= 8 &&
          [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => byte(i) === v);
        const isWebp = mime === "image/webp" && imageBytes.length >= 12 &&
          imageBytes.slice(0, 4) === "RIFF" && imageBytes.slice(8, 12) === "WEBP";
        if (!isJpeg && !isPng && !isWebp) {
          return json({ error: "የፎቶው ይዘት ከተመረጠው JPG/PNG/WEBP አይነት ጋር አይዛመድም።" }, 400);
        }
        // Persist first so a Telegram outage cannot hide a submitted request from Admin.
        const roomId = env.BINGO_ROOM.idFromName("bingo-pro-demo-room");
        const internalHeaders = new Headers({
          "Content-Type": "application/json",
          "X-Verified-Telegram-Id": user.id,
          "X-Verified-Telegram-Name": fullName || user.name
        });
        const queuedResponse = await env.BINGO_ROOM.get(roomId).fetch(new Request("https://bingo-pro-internal/deposit-request", {
          method: "POST",
          headers: internalHeaders,
          body: JSON.stringify({
            method: ({ Telebirr: "DEMO-TELEBIRR", CBEBirr: "DEMO-CBEBIRR", CBE: "DEMO-CBE" })[paymentMethod],
            amount, reference,
            proofPaymentMethod: methodLabel,
            proofPayerName: fullName,
            proofPayerPhone: phone,
            proofMime: mime,
            proofImageBase64: encoded
          })
        }));
        const queued = await queuedResponse.json().catch(() => ({ error: "Deposit request storage returned an invalid response." }));
        if (!queuedResponse.ok || !queued.ok) {
          // If this player already has a pending request from an earlier submission,
          // attach the new screenshot to that same request instead of leaving it invisible.
          const attachResponse = await env.BINGO_ROOM.get(roomId).fetch(new Request("https://bingo-pro-internal/deposit-proof-attach", {
            method: "POST",
            headers: internalHeaders,
            body: JSON.stringify({
              method: ({ Telebirr: "DEMO-TELEBIRR", CBEBirr: "DEMO-CBEBIRR", CBE: "DEMO-CBE" })[paymentMethod],
              reference, proofPaymentMethod: methodLabel, proofPayerName: fullName,
              proofPayerPhone: phone, proofMime: mime, proofImageBase64: encoded
            })
          }));
          const attached = await attachResponse.json().catch(() => ({}));
          if (attachResponse.ok && attached.ok) {
            return json({ ok: true, queued: true, requestId: attached.requestId, attachedToExisting: true, notificationSent: false, proofStoredInAdmin: true });
          }
          return json({ error: queued.error || "Deposit request could not be saved for Admin review." }, queuedResponse.status || 502);
        }

        return json({ ok: true, queued: true, requestId: queued.request.id, notificationSent: false, proofStoredInAdmin: true });
      }
      if (request.method === "POST" && url.pathname === "/admin-channel-post") {
        let payload = {};
        try { payload = await request.json(); }
        catch { return json({ error: "Invalid JSON body." }, 400); }
        const announcementBody = String(payload.text || "").trim();
        const text = "@ZemaOfficial23\n\n" + announcementBody;
        if (!announcementBody || text.length > 3500) {
          return json({ error: "Message must contain 1–3470 characters so the channel header fits." }, 400);
        }
        const botToken = String(env.TELEGRAM_BOT_TOKEN || "").trim();
        const channelId = String(env.TELEGRAM_CHANNEL_ID || "").trim();
        if (!botToken || !channelId) {
          return json({ error: "Telegram bot token or channel ID is not configured." }, 503);
        }
        let telegramResponse;
        try {
          telegramResponse = await fetch("https://api.telegram.org/bot" + botToken + "/sendMessage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: channelId,
              text,
              disable_web_page_preview: true
            })
          });
        } catch (error) {
          console.error("TELEGRAM_CHANNEL_POST_FAILED", String(error?.message || error).slice(0, 160));
          return json({ error: "Telegram could not be reached. Try again later." }, 502);
        }
        const telegramResult = await telegramResponse.json().catch(() => ({}));
        if (!telegramResponse.ok || !telegramResult.ok) {
          console.error("TELEGRAM_CHANNEL_POST_REJECTED", telegramResult.error_code || telegramResponse.status, String(telegramResult.description || "").slice(0, 160));
          return json({ error: "Telegram rejected the channel post: " + String(telegramResult.description || "Unknown Telegram API error").slice(0, 240), telegramErrorCode: telegramResult.error_code || telegramResponse.status }, 502);
        }
        const messageId = telegramResult.result?.message_id || null;
        try {
          const id = env.BINGO_ROOM.idFromName("bingo-pro-demo-room");
          const recordRequest = new Request("https://internal/admin-channel-post-record", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Verified-Telegram-Id": user.id,
              "X-Verified-Telegram-Name": user.name
            },
            body: JSON.stringify({ text: announcementBody, messageId })
          });
          const recordResponse = await env.BINGO_ROOM.get(id).fetch(recordRequest);
          if (!recordResponse.ok) console.error("CHANNEL_ANNOUNCEMENT_AUDIT_FAILED", recordResponse.status);
        } catch (auditError) {
          console.error("CHANNEL_ANNOUNCEMENT_AUDIT_FAILED", String(auditError?.message || auditError).slice(0, 160));
        }
        return json({
          ok: true,
          messageId,
          channel: channelId
        });
      }
      const headers = new Headers(request.headers);
      headers.delete("X-Verified-Referral-Start-Param");
      headers.set("X-Verified-Telegram-Id", user.id);
      headers.set("X-Verified-Telegram-Name", user.name);
      headers.set("X-Verified-Referral-Start-Param", user.startParam);
      const forwarded = new Request(request, { headers });
      const id = env.BINGO_ROOM.idFromName("bingo-pro-demo-room");
      try {
        // Await the Durable Object request so its failures are caught here and
        // returned with CORS headers instead of becoming an opaque browser
        // "Failed to fetch" network error.
        return await env.BINGO_ROOM.get(id).fetch(forwarded);
      } catch (roomError) {
        console.error("BINGO_ROOM_FETCH_FAILED", url.pathname, roomError);
        const diagnostic = String(roomError?.message || roomError || "Unknown Durable Object error")
          .replace(/[\\r\n\\t]/g, " ")
          .slice(0, 180);
        return json({
          error: "የጨዋታ አገልጋይ ለጊዜው ምላሽ አልሰጠም። እንደገና ይሞክሩ።",
          code: "GAME_SERVICE_UNAVAILABLE",
          diagnostic
        }, 503);
      }
    } catch (e) {
      return json({
        error: e.message || "Authentication failed."
      }, 401);
    }
  }
};
async function buildWithdrawalReconciliationInTransaction(txn, demoMode, adminId = "") {
  const requests = await txn.get("withdrawalRequests") || [];
  const walletStoreKey = demoMode ? "demoWallets" : "wallets";
  const wallets = await txn.get(walletStoreKey) || {};
  const walletAudit = reconcileWithdrawalWalletRecords(requests, wallets);
  const recentActivity = await txn.get("adminActivityLog") || [];
  const activityArchiveMap = typeof txn.list === "function"
    ? await txn.list({ prefix: "adminActivityArchive:" })
    : new Map();
  const archivedActivity = [...activityArchiveMap.values()].flatMap(value => Array.isArray(value) ? value : []);
  const activityById = new Map();
  for (const entry of [...archivedActivity, ...recentActivity]) {
    const identity = entry.id || [entry.requestId, entry.action, entry.at].join(":");
    if (!activityById.has(identity)) activityById.set(identity, entry);
  }
  const activityAudit = reconcileWithdrawalActivityRecords(requests, [...activityById.values()]);
  const recentLedger = await txn.get("platformLedger") || [];
  const archiveMap = typeof txn.list === "function"
    ? await txn.list({ prefix: "platformLedgerArchive:" })
    : new Map();
  const archivedLedger = [...archiveMap.values()].flatMap(value => Array.isArray(value) ? value : []);
  const ledgerByIdentity = new Map();
  for (const entry of [...archivedLedger, ...recentLedger]) {
    const identity = entry.id || [entry.requestId, entry.type, entry.createdAt].join(":");
    if (!ledgerByIdentity.has(identity)) ledgerByIdentity.set(identity, entry);
  }
  const ledger = [...ledgerByIdentity.values()];
  const ledgerAudit = reconcileWithdrawalLedgerRecords(requests, ledger);
  const recentAuditReviews = await txn.get("withdrawalAuditReviews") || [];
  const auditReviewArchiveMap = typeof txn.list === "function"
    ? await txn.list({ prefix: "withdrawalAuditReviewArchive:" })
    : new Map();
  const archivedAuditReviews = [...auditReviewArchiveMap.values()].flatMap(value => Array.isArray(value) ? value : []);
  const auditReviewById = new Map();
  for (const review of [...archivedAuditReviews, ...recentAuditReviews]) {
    const identity = String(review?.id || [review?.requestId, review?.reviewedAt, review?.reviewedBy].join(":"));
    if (!auditReviewById.has(identity)) auditReviewById.set(identity, review);
  }
  const auditReviews = [...auditReviewById.values()];
  const walletOperations = await txn.get("adminWalletOperations") || {};
  const walletAdjustmentAudit = await txn.get("adminWalletAdjustmentAudit") || [];
  const reviewAudit = await reconcileWithdrawalAuditReviews(requests, auditReviews, walletOperations, walletAdjustmentAudit, adminId);
  const allMismatches = [
    ...ledgerAudit.mismatches.map(item => ({ ...item, auditType: "Ledger" })),
    ...walletAudit.mismatches.map(item => ({ ...item, auditType: "Wallet" })),
    ...activityAudit.mismatches.map(item => ({ ...item, auditType: "Admin Activity" })),
    ...reviewAudit.mismatches.map(item => ({ ...item, auditType: "Audit Review" }))
  ];
  const mismatchCount = ledgerAudit.mismatchCount + walletAudit.mismatchCount + activityAudit.mismatchCount + reviewAudit.mismatchCount;
  return {
    ok: true,
    checkedRequests: ledgerAudit.checkedRequests,
    ledgerEntriesChecked: ledgerAudit.ledgerEntriesChecked,
    ledgerMismatchCount: ledgerAudit.mismatchCount,
    ledgerMismatches: ledgerAudit.mismatches.slice(0, 200),
    walletTransactionsChecked: walletAudit.checkedRequests,
    walletHistoryNotRetained: walletAudit.walletHistoryNotRetained,
    walletMismatchCount: walletAudit.mismatchCount,
    walletMismatches: walletAudit.mismatches.slice(0, 200),
    activityRequestsChecked: activityAudit.checkedRequests,
    activityMismatchCount: activityAudit.mismatchCount,
    activityMismatches: activityAudit.mismatches.slice(0, 200),
    auditReviewsChecked: reviewAudit.checkedReviews,
    auditReviewMismatchCount: reviewAudit.mismatchCount,
    auditReviewMismatches: reviewAudit.mismatches.slice(0, 200),
    mismatchCount,
    mismatches: allMismatches.slice(0, 200),
    truncated: mismatchCount > 200,
    checkedAt: Date.now(),
    mode: "simulated"
  };

}

async function getWithdrawalAuditSnapshots(storage) {
  const current = await storage.get("withdrawalAuditSnapshots") || [];
  const archiveMap = await storage.list({ prefix: "withdrawalAuditSnapshotArchive:" });
  const archived = [...archiveMap.values()].flatMap(value => Array.isArray(value) ? value : []);
  const byId = new Map();
  for (const item of [...archived, ...current]) {
    const id = String(item?.id || "");
    if (id && !byId.has(id)) byId.set(id, item);
  }
  return [...byId.values()].sort((a, b) => Number(b.checkedAt || 0) - Number(a.checkedAt || 0));
}

var BingoRoom = class {
  static {
    __name(this, "BingoRoom");
  }
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.alarmSync = Promise.resolve();
  }
  async reconcileAlarm() {
    const reconcile = async () => {
      const now = Date.now();
      await this.enqueueDueFreeGames(now);
      const g = await this.game();
      let alarmAt = null;
      if (g.phase === "countdown" && Number.isFinite(Number(g.countdownEndsAt))) {
        alarmAt = Number(g.countdownEndsAt);
      } else if (g.phase === "finished" && Number.isFinite(Number(g.restartAt))) {
        alarmAt = Number(g.restartAt);
      } else if (g.phase === "playing") {
        const dueAt = Number(g.nextDrawAt);
        alarmAt = Number.isFinite(dueAt) && dueAt > 0
          ? dueAt
          : now + this.interval();
      }
      let queue = await this.state.storage.get("scheduledFreeGameQueue") || [];
      // A due slot cannot wait behind a waiting, paused, countdown, or playing
      // round. Clear stale entries so they cannot create endless 30-second alarms.
      if (g.phase !== "finished") {
        if (queue.length) await this.state.storage.put("scheduledFreeGameQueue", []);
        queue = [];
      } else {
        const validQueue = queue.filter(item =>
          Number.isFinite(Number(item.scheduledAt)) &&
          now - Number(item.scheduledAt) <= 60 * 1000
        );
        if (validQueue.length !== queue.length) {
          await this.state.storage.put("scheduledFreeGameQueue", validQueue);
        }
        queue = validQueue;
      }
      const scheduleCandidates = [
        ...getEthiopianFreeGameSlots(now),
        ...getEthiopianFreeGameSlots(now + 24 * 60 * 60 * 1000)
      ].map(slot => slot.scheduledAt).filter(at => at > now);
      const nextSlotAt = queue.length ? now + 3e4 : (scheduleCandidates.length ? Math.min(...scheduleCandidates) : null);
      if (nextSlotAt != null) alarmAt = alarmAt == null ? nextSlotAt : Math.min(alarmAt, nextSlotAt);
      if (alarmAt == null) await this.state.storage.deleteAlarm();
      else await this.state.storage.setAlarm(alarmAt);
    };
    const next = this.alarmSync.then(reconcile, reconcile);
    this.alarmSync = next.catch(() => {});
    return next;
  }
  adminId() {
    return String(this.env.ADMIN_TELEGRAM_ID || "").trim();
  }
  interval() {
    const n = Number(this.env.DRAW_INTERVAL_MS);
    return Number.isFinite(n) && n >= 1e3 ? Math.min(n, 6e4) : 4e3;
  }
  winMode() {
    const m = String(this.env.WIN_MODE || "any").toLowerCase();
    return ["any", "line", "two_lines", "diagonal", "corners", "full_house"].includes(m) ? m : "any";
  }
  newGame(roundNumber) {
    return {
      phase: "waiting",
      cards: {},
      players: {},
      calledNumbers: [],
      currentNumber: null,
      countdownEndsAt: null,
      winner: null,
      winners: [],
      prizePool: 0,
      roundNumber,
      roundId: "NB-" + String(roundNumber).padStart(6, "0"),
      createdAt: Date.now()
    };
  }
  async enqueueDueFreeGames(now = Date.now()) {
    const dueSlots = getEthiopianFreeGameSlots(now).filter(slot => slot.scheduledAt <= now);
    if (!dueSlots.length) return;
    await this.state.storage.transaction(async txn => {
      const pending = await txn.get("scheduledFreeGameQueue") || [];
      const seen = new Set(await txn.get("scheduledFreeGameKeys") || []);
      const current = await txn.get("game");
      const startGraceMs = 60 * 1000;
      // A scheduled free game is valid only at its own time. If a normal/free
      // round is still running when the slot passes, mark that slot skipped.
      const canStartNow = current?.phase === "finished" &&
        current?.roundType !== "scheduled_free" &&
        Object.keys(current?.cards || {}).length > 0;
      const eligibleSlots = dueSlots
        .filter(slot => now - slot.scheduledAt <= startGraceMs)
        .sort((a, b) => a.scheduledAt - b.scheduledAt);
      const currentSlot = eligibleSlots.length ? eligibleSlots[eligibleSlots.length - 1] : null;
      const queue = canStartNow ? pending.filter(item =>
        Number.isFinite(Number(item.scheduledAt)) &&
        now - Number(item.scheduledAt) <= startGraceMs
      ) : [];
      for (const slot of dueSlots) {
        const key = slot.dateKey + ":" + slot.key;
        if (seen.has(key)) continue;
        seen.add(key);
        if (!canStartNow || !currentSlot || slot.key !== currentSlot.key || slot.dateKey !== currentSlot.dateKey) continue;
        queue.push({
          key, dateKey: slot.dateKey, slot: slot.key,
          ethiopianTime: slot.ethiopianTime,
          scheduledAt: slot.scheduledAt,
          prizeAmount: slot.prizeAmount
        });
      }
      queue.sort((a, b) => a.scheduledAt - b.scheduledAt);
      await txn.put("scheduledFreeGameQueue", queue);
      await txn.put("scheduledFreeGameKeys", [...seen].slice(-500));
    });
  }
  async startQueuedFreeGameInTransaction(txn, sourceGame, now = Date.now()) {
    const pending = await txn.get("scheduledFreeGameQueue") || [];
    const validSource = sourceGame?.phase === "finished" &&
      sourceGame?.roundType !== "scheduled_free" &&
      Object.keys(sourceGame?.cards || {}).length > 0;
    const queue = validSource ? pending.filter(item =>
      Number.isFinite(Number(item.scheduledAt)) &&
      now - Number(item.scheduledAt) <= 60 * 1000
    ) : [];
    if (queue.length !== pending.length) await txn.put("scheduledFreeGameQueue", queue);
    if (!queue.length) return null;
    // Always snapshot the exact finished normal round being handed off.
    // Never reuse a stored snapshot: it may belong to an older round.
    const snapshot = {
      sourceRoundId: sourceGame?.roundId || null,
      sourceRoundNumber: sourceGame?.roundNumber || null,
      cards: JSON.parse(JSON.stringify(sourceGame?.cards || {})),
      players: JSON.parse(JSON.stringify(sourceGame?.players || {}))
    };
    if (!Object.keys(snapshot.cards || {}).length) {
      await txn.put("scheduledFreeGameQueue", []);
      return null;
    }
    // If multiple valid slots are found together, only the latest slot may run.
    // Older slots must never be replayed as a backlog.
    const slot = queue[queue.length - 1];
    queue.length = 0;
    const next = this.newGame(await this.nextRoundNumber(txn));
    next.roundType = "scheduled_free";
    next.scheduledSlot = slot.slot;
    next.scheduledDate = slot.dateKey;
    next.scheduledAt = slot.scheduledAt;
    next.freePrizeAmount = slot.prizeAmount;
    next.prizePool = slot.prizeAmount;
    next.sourceRoundId = snapshot.sourceRoundId;
    next.sourceRoundNumber = snapshot.sourceRoundNumber;
    next.cards = { ...snapshot.cards };
    next.players = JSON.parse(JSON.stringify(snapshot.players || {}));
    next.phase = "countdown";
    next.countdownEndsAt = now + 3e4;
    await txn.put("scheduledFreeGameQueue", queue);
    await txn.put("freeGameSourceSnapshot", snapshot);
    await txn.put("game", next);
    return next;
  }
  async nextRoundNumber(txn) {
    const next = (Number(await txn.get("roundCounter")) || 0) + 1;
    await txn.put("roundCounter", next);
    return next;
  }
  async gameInTransaction(txn) {
    let g = await txn.get("game");
    if (!g) {
      g = this.newGame(await this.nextRoundNumber(txn));
      await txn.put("game", g);
    } else if (!g.roundNumber || !g.roundId) {
      g.roundNumber = await this.nextRoundNumber(txn);
      g.roundId = "NB-" + String(g.roundNumber).padStart(6, "0");
      await txn.put("game", g);
    }
    if (!Array.isArray(g.winners)) g.winners = g.winner ? [g.winner] : [];
    return g;
  }
  async game() {
    return this.state.storage.transaction(async txn => this.gameInTransaction(txn));
  }
  async history() {
    const h = await this.state.storage.get("winnersHistory");
    return Array.isArray(h) ? h : [];
  }
  async gamesHistory() {
    const h = await this.state.storage.get("gamesHistory");
    return Array.isArray(h) ? h : [];
  }
  publicGame(g, userId) {
    const isAdmin = userId === this.adminId();
    if (isAdmin) return g;
    const cards = Object.fromEntries(Object.entries(g.cards || {}).map(([cardId, owner]) => [
      cardId, String(owner) === userId ? userId : "taken"
    ]));
    return {
      ...g,
      cards,
      players: g.players?.[userId] ? { [userId]: g.players[userId] } : {},
      winners: (g.winners || []).map(w => ({
        name: w.name, pattern: w.pattern, cardId: w.cardId,
        callsCount: w.callsCount, wonAt: w.wonAt, prize: w.prize
      })),
      winner: g.winner ? {
        name: g.winner.name, pattern: g.winner.pattern,
        cardId: g.winner.cardId, callsCount: g.winner.callsCount,
        wonAt: g.winner.wonAt, prize: g.winner.prize
      } : null
    };
  }
  async fetch(request) {
    const url = new URL(request.url);
    const userId = request.headers.get("X-Verified-Telegram-Id") || "";
    const userName = request.headers.get("X-Verified-Telegram-Name") || "Player";
    const method = request.method;
    // Keep all real-money routes closed until the project is licensed and explicitly switched live.
    const liveMoneyAuthorized = String(this.env.DEMO_MODE ?? "true").toLowerCase() === "false" &&
      String(this.env.LICENSE_APPROVED ?? "").toLowerCase() === "true" &&
      String(this.env.LIVE_MONEY_ENABLED ?? "").toLowerCase() === "true";
    const demoMode = !liveMoneyAuthorized;
    if (isDemoMoneyRouteBlocked(demoMode, url.pathname)) {
      return json({ error: "ይህ የገንዘብ አገልግሎት ገና አልተፈቀደም።", demoMode: true }, 403);
    }
    if (method === "GET" && url.pathname === "/agent-customers") {
      const agents = await this.state.storage.get("agents") || {};
      if (!agents[userId]?.active) return json({ error: "Active agent access required." }, 403);
      const assignments = await this.state.storage.get("agentCustomers") || {};
      const walletStoreKey = demoMode ? "demoWallets" : "wallets";
      const wallets = await this.state.storage.get(walletStoreKey) || {};
      const game = await this.game();
      // Do not expose live financial requests in the isolated test environment.
      const deposits = demoMode ? [] : (await this.state.storage.get("depositRequests") || []);
      const withdrawals = demoMode ? [] : (await this.state.storage.get("withdrawalRequests") || []);
      const nameByPlayer = {};
      for (const [playerId, player] of Object.entries(game.players || {})) {
        if (player?.name) nameByPlayer[playerId] = String(player.name).slice(0, 80);
      }
      for (const request of [...deposits, ...withdrawals]) {
        const playerId = String(request.playerId || "");
        if (playerId && request.playerName && !nameByPlayer[playerId]) {
          nameByPlayer[playerId] = String(request.playerName).slice(0, 80);
        }
      }
      const customers = Object.entries(assignments)
        .filter(([, assignment]) => assignment.agentId === userId)
        .map(([playerId, assignment]) => {
          const customerDeposits = deposits.filter(r => String(r.playerId) === playerId);
          const customerWithdrawals = withdrawals.filter(r => String(r.playerId) === playerId);
          const acceptedDeposits = customerDeposits.filter(r => r.status === "accepted");
          const acceptedWithdrawals = customerWithdrawals.filter(r => r.status === "accepted");
          return {
            playerId,
            playerName: nameByPlayer[playerId] || "",
            assignedAt: assignment.assignedAt || null,
            balance: Math.round((Number(wallets[playerId]?.balance) || 0) * 100) / 100,
            depositCount: acceptedDeposits.length,
            depositTotal: Math.round(acceptedDeposits.reduce((sum, r) => sum + (Number(r.amount) || 0), 0) * 100) / 100,
            withdrawalCount: acceptedWithdrawals.length,
            withdrawalTotal: Math.round(acceptedWithdrawals.reduce((sum, r) => sum + (Number(r.amount) || 0), 0) * 100) / 100,
            pendingDepositCount: customerDeposits.filter(r => r.status === "pending").length,
            pendingWithdrawalCount: customerWithdrawals.filter(r => r.status === "pending").length
          };
        })
        .sort((a, b) => (b.assignedAt || 0) - (a.assignedAt || 0));
      return json({ ok: true, customers });
    }
    if (method === "GET" && url.pathname === "/agent-inbox") {
      const agents = await this.state.storage.get("agents") || {};
      if (!agents[userId]?.active) return json({ error: "Active agent access required." }, 403);
      const assignments = await this.state.storage.get("agentCustomers") || {};
      const customerIds = new Set(Object.entries(assignments).filter(([, a]) => a.agentId === userId).map(([id]) => id));
      const deposits = demoMode ? [] : (await this.state.storage.get("depositRequests") || []).filter(r =>
        r.status === "pending" && String(r.reviewAgentId || r.agentId || assignments[String(r.playerId)]?.agentId || "") === userId);
      const withdrawals = demoMode ? [] : (await this.state.storage.get("withdrawalRequests") || []).filter(r =>
        r.status === "pending" && String(r.reviewAgentId || r.agentId || assignments[String(r.playerId)]?.agentId || "") === userId);
      return json({ ok: true, deposits, withdrawals, customerCount: customerIds.size });
    }
    if (method === "GET" && url.pathname === "/agent-approval-history") {
      const agents = await this.state.storage.get("agents") || {};
      if (!agents[userId]?.active) return json({ error: "Active agent access required." }, 403);
      const history = demoMode ? [] : (await this.state.storage.get("agentApprovalHistory") || []);
      const ownHistory = history.filter(item => String(item.reviewerId) === userId);
      return json({ ok: true, history: ownHistory.slice(0, 300) });
    }
    if (method === "GET" && url.pathname === "/admin-agents") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const agents = await this.state.storage.get("agents") || {};
      const assignments = await this.state.storage.get("agentCustomers") || {};
      const deposits = demoMode ? [] : (await this.state.storage.get("depositRequests") || []);
      const withdrawals = demoMode ? [] : (await this.state.storage.get("withdrawalRequests") || []);
      const walletStoreKey = demoMode ? "demoWallets" : "wallets";
      const wallets = await this.state.storage.get(walletStoreKey) || {};
      const nameByPlayer = {};
      const game = await this.state.storage.get("game");
      for (const [playerId, player] of Object.entries(game?.players || {})) nameByPlayer[playerId] = player.name || "";
      for (const req of [...deposits, ...withdrawals]) if (req.playerName && !nameByPlayer[String(req.playerId)]) nameByPlayer[String(req.playerId)] = req.playerName;
      const agentRows = Object.values(agents).map(agent => {
        const agentId = String(agent.id);
        const customerIds = Object.entries(assignments).filter(([, a]) => String(a?.agentId || "") === agentId).map(([id]) => id);
        const pendingDeposits = deposits.filter(req => req.status === "pending" && String(req.reviewAgentId || req.agentId || assignments[String(req.playerId)]?.agentId || "") === agentId);
        const pendingWithdrawals = withdrawals.filter(req => req.status === "pending" && String(req.reviewAgentId || req.agentId || assignments[String(req.playerId)]?.agentId || "") === agentId);
        return { ...agent, affectedCustomerCount: customerIds.length, pendingDepositCount: pendingDeposits.length, pendingWithdrawalCount: pendingWithdrawals.length,
          customers: customerIds.slice(0, 300).map(playerId => ({ playerId, playerName: nameByPlayer[playerId] || "ደንበኛ", balance: Number(wallets[playerId]?.balance || 0), assignedAt: assignments[playerId]?.assignedAt || null })),
          pendingDeposits: pendingDeposits.slice(0, 100).map(req => ({ requestId: req.id, playerId: String(req.playerId || ""), playerName: req.playerName || nameByPlayer[String(req.playerId)] || "ደንበኛ", amount: Number(req.amount || 0), method: req.method || "Deposit" })),
          pendingWithdrawals: pendingWithdrawals.slice(0, 100).map(req => ({ requestId: req.id, playerId: String(req.playerId || ""), playerName: req.playerName || nameByPlayer[String(req.playerId)] || "ደንበኛ", amount: Number(req.amount || 0), method: req.method || "Withdrawal" })) };
      });
      return json({ ok: true, agents: agentRows });
    }
    if (method === "POST" && url.pathname === "/admin-agent-assign") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      let assignmentBody = {};
      try { assignmentBody = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const playerId = String(assignmentBody.playerId || "").trim();
      const agentId = String(assignmentBody.agentId || "").trim();
      const reason = String(assignmentBody.reason || "").trim().slice(0, 500);
      if (!reason) return json({ error: "ለደንበኛ ዝውውር ምክንያት ያስፈልጋል።" }, 400);
      if (!/^\d{4,20}$/.test(playerId) || !/^\d{4,20}$/.test(agentId) || playerId === agentId) {
        return json({ error: "የደንበኛው ወይም Agent Telegram ID ትክክል አይደለም።" }, 400);
      }
      const result = await this.state.storage.transaction(async txn => {
        const agents = await txn.get("agents") || {};
        if (!agents[agentId]?.active) return { error: "Active Agent አልተገኘም።" };
        const registered = await txn.get("registeredUsers") || {};
        const walletStoreKey = demoMode ? "demoWallets" : "wallets";
        const wallets = await txn.get(walletStoreKey) || {};
        const game = await this.gameInTransaction(txn);
        const exists = !!registered[playerId] || !!wallets[playerId] ||
          !!game.players?.[playerId] ||
          Object.values(game.cards || {}).some(owner => String(owner) === playerId);
        if (!exists) return { error: "ደንበኛው በስርዓቱ አልተገኘም።" };
        const assignments = await txn.get("agentCustomers") || {};
        const previous = assignments[playerId]?.agentId || null;
        let lockedHistoricalDepositCount = 0;
        let lockedHistoricalWithdrawalCount = 0;
        if (previous !== agentId && !demoMode) {
          const deposits = await txn.get("depositRequests") || [];
          for (const deposit of deposits) {
            if (String(deposit.playerId) !== playerId || deposit.status !== "accepted" || deposit.agentId) continue;
            deposit.agentId = previous || "unassigned";
            deposit.agentAttributionLockedAt = Date.now();
            deposit.agentAttributionLockedBy = userId;
            lockedHistoricalDepositCount++;
          }
          if (lockedHistoricalDepositCount) await txn.put("depositRequests", deposits);
          const acceptedWithdrawals = await txn.get("withdrawalRequests") || [];
          for (const withdrawal of acceptedWithdrawals) {
            if (String(withdrawal.playerId) !== playerId || withdrawal.status !== "accepted" || withdrawal.agentId) continue;
            withdrawal.agentId = previous || "unassigned";
            withdrawal.agentAttributionLockedAt = Date.now();
            withdrawal.agentAttributionLockedBy = userId;
            lockedHistoricalWithdrawalCount++;
          }
          if (lockedHistoricalWithdrawalCount) await txn.put("withdrawalRequests", acceptedWithdrawals);
        }
        assignments[playerId] = { agentId, assignedAt: Date.now(), assignedBy: userId, previousAgentId: previous };
        await txn.put("agentCustomers", assignments);
        // Re-route pending reviews to the newly assigned agent without rewriting
        // the original agent attribution used for historical commission reporting.
        let reroutedDepositCount = 0;
        let reroutedWithdrawalCount = 0;
        const pendingDeposits = demoMode ? [] : (await txn.get("depositRequests") || []);
        for (const request of pendingDeposits) {
          if (String(request.playerId) !== playerId || request.status !== "pending") continue;
          request.reviewAgentId = agentId;
          reroutedDepositCount++;
        }
        if (reroutedDepositCount) await txn.put("depositRequests", pendingDeposits);
        const pendingWithdrawals = demoMode ? [] : (await txn.get("withdrawalRequests") || []);
        for (const request of pendingWithdrawals) {
          if (String(request.playerId) !== playerId || request.status !== "pending") continue;
          request.reviewAgentId = agentId;
          reroutedWithdrawalCount++;
        }
        if (reroutedWithdrawalCount) await txn.put("withdrawalRequests", pendingWithdrawals);
        const logs = await txn.get("agentManagementHistory") || [];
        logs.unshift({ id: crypto.randomUUID(), agentId, playerId, action: "assign_customer", previousAgentId: previous, reason, lockedHistoricalDepositCount, lockedHistoricalWithdrawalCount, reroutedDepositCount, reroutedWithdrawalCount, adminId: userId, adminName: userName, at: Date.now() });
        await txn.put("agentManagementHistory", logs.slice(0, 1000));
        return { ok: true, playerId, agentId, previousAgentId: previous };
      });
      return json(result, result.error ? 400 : 200);
    }
    if (method === "POST" && url.pathname === "/admin-agent-transfer-all") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      let body = {};
      try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const fromAgentId = String(body.fromAgentId || "").trim();
      const toAgentId = String(body.toAgentId || "").trim();
      const reason = String(body.reason || "").trim().slice(0, 500);
      if (!/^\d{4,20}$/.test(fromAgentId) || !/^\d{4,20}$/.test(toAgentId) || fromAgentId === toAgentId || !reason) {
        return json({ error: "የAgent ID ወይም የዝውውር ምክንያት ትክክል አይደለም።" }, 400);
      }
      const result = await this.state.storage.transaction(async txn => {
        const agents = await txn.get("agents") || {};
        if (!agents[fromAgentId]) return { error: "የቀድሞ Agent አልተገኘም።" };
        if (!agents[toAgentId]?.active) return { error: "አዲሱ Active Agent አልተገኘም።" };
        const assignments = await txn.get("agentCustomers") || {};
        // Snapshot ownership before changing customer assignments so pending requests
        // without an explicit reviewAgentId/agentId still resolve to the source agent.
        const previousAssignments = Object.fromEntries(Object.entries(assignments).map(([id, value]) => [id, value ? { ...value } : value]));
        const customerIds = Object.entries(assignments).filter(([, a]) => String(a?.agentId || "") === fromAgentId).map(([id]) => String(id));
        const deposits = await txn.get("depositRequests") || [];
        const withdrawals = await txn.get("withdrawalRequests") || [];
        let lockedHistoricalDepositCount = 0, lockedHistoricalWithdrawalCount = 0, reroutedDepositCount = 0, reroutedWithdrawalCount = 0;
        const now = Date.now();
        for (const playerId of customerIds) {
          for (const deposit of deposits) {
            if (String(deposit.playerId) !== playerId || deposit.status !== "accepted" || deposit.agentId) continue;
            deposit.agentId = fromAgentId;
            deposit.agentAttributionLockedAt = now;
            deposit.agentAttributionLockedBy = userId;
            lockedHistoricalDepositCount++;
          }
          for (const withdrawal of withdrawals) {
            if (String(withdrawal.playerId) !== playerId || withdrawal.status !== "accepted" || withdrawal.agentId) continue;
            withdrawal.agentId = fromAgentId;
            withdrawal.agentAttributionLockedAt = now;
            withdrawal.agentAttributionLockedBy = userId;
            lockedHistoricalWithdrawalCount++;
          }
          assignments[playerId] = { agentId: toAgentId, assignedAt: now, assignedBy: userId, previousAgentId: fromAgentId };
        }
        // Resolve ownership against the pre-transfer snapshot, then explicitly
        // route pending requests to the new agent.
        reroutedDepositCount = reroutePendingAgentRequests(deposits, fromAgentId, toAgentId, previousAssignments);
        reroutedWithdrawalCount = reroutePendingAgentRequests(withdrawals, fromAgentId, toAgentId, previousAssignments);
        await txn.put("agentCustomers", assignments);
        if (deposits.length) await txn.put("depositRequests", deposits);
        if (withdrawals.length) await txn.put("withdrawalRequests", withdrawals);
        const logs = await txn.get("agentManagementHistory") || [];
        logs.unshift({ id: crypto.randomUUID(), agentId: toAgentId, previousAgentId: fromAgentId, action: "bulk_reassign_customers", reason, customerIds, affectedCustomerCount: customerIds.length, lockedHistoricalDepositCount, lockedHistoricalWithdrawalCount, reroutedDepositCount, reroutedWithdrawalCount, adminId: userId, adminName: userName, at: now });
        await txn.put("agentManagementHistory", logs.slice(0, 1000));
        return { ok: true, affectedCustomerCount: customerIds.length, lockedHistoricalDepositCount, reroutedDepositCount, reroutedWithdrawalCount };
      });
      return json(result, result.error ? 400 : 200);
    }
    if (method === "POST" && url.pathname === "/admin-agent") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      let agentBody = {};
      try { agentBody = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const targetId = String(agentBody.playerId || "").trim();
      const action = String(agentBody.action || "add");
      const name = String(agentBody.name || "").trim().slice(0, 60);
      const reason = String(agentBody.reason || "").trim().slice(0, 500);
      if (!/^\d{4,20}$/.test(targetId) || targetId === this.adminId() || !["add", "activate", "deactivate", "remove"].includes(action)) {
        return json({ error: "የAgent Telegram ID ወይም ተግባር ትክክል አይደለም።" }, 400);
      }
      if (["activate", "deactivate", "remove"].includes(action) && !reason) {
        return json({ error: "ለAgent ማንቃት፣ ማቦዘን ወይም ማስወገድ ምክንያት ያስፈልጋል።" }, 400);
      }
      const result = await this.state.storage.transaction(async txn => {
        const agents = await txn.get("agents") || {};
        const now = Date.now();
        let affectedCustomerCount = 0, pendingDepositCount = 0, pendingWithdrawalCount = 0;
        if (action === "deactivate" || action === "remove") {
          const assignments = await txn.get("agentCustomers") || {};
          affectedCustomerCount = Object.values(assignments).filter(a => String(a?.agentId || "") === targetId).length;
          const deposits = await txn.get("depositRequests") || [];
          const withdrawals = await txn.get("withdrawalRequests") || [];
          pendingDepositCount = deposits.filter(r => r.status === "pending" &&
            String(r.reviewAgentId || r.agentId || assignments[String(r.playerId)]?.agentId || "") === targetId).length;
          pendingWithdrawalCount = withdrawals.filter(r => r.status === "pending" &&
            String(r.reviewAgentId || r.agentId || assignments[String(r.playerId)]?.agentId || "") === targetId).length;
        }
        if (action === "add") {
          if (agents[targetId]) return { error: "ይህ Agent አስቀድሞ ተመዝግቧል።" };
          agents[targetId] = { id: targetId, name: name || ("Agent " + targetId), active: true, createdAt: now, createdBy: userId };
        } else {
          if (!agents[targetId]) return { error: "Agent አልተገኘም።" };
          if ((action === "deactivate" || action === "remove") &&
              (affectedCustomerCount || pendingDepositCount || pendingWithdrawalCount)) {
            return { error: "Agent ከመቦዘኑ/ከመወገዱ በፊት ደንበኞቹንና Pending Deposit/Withdrawal ጥያቄዎቹን ወደ Active Agent ያዛውሩ።", affectedCustomerCount, pendingDepositCount, pendingWithdrawalCount };
          }
          if (action === "activate") agents[targetId] = { ...agents[targetId], active: true, updatedAt: now, lastActionReason: reason };
          if (action === "deactivate") agents[targetId] = { ...agents[targetId], active: false, updatedAt: now, lastActionReason: reason };
          if (action === "remove") agents[targetId] = { ...agents[targetId], active: false, removedAt: now, removedBy: userId, lastActionReason: reason };
        }
        await txn.put("agents", agents);
        const logs = await txn.get("agentManagementHistory") || [];
        logs.unshift({ id: crypto.randomUUID(), agentId: targetId, action, reason: action === "add" ? "" : reason, affectedCustomerCount, pendingDepositCount, pendingWithdrawalCount, adminId: userId, adminName: userName, at: now });
        await txn.put("agentManagementHistory", logs.slice(0, 1000));
        return { ok: true, agent: agents[targetId], affectedCustomerCount, pendingDepositCount, pendingWithdrawalCount };
      });
      return json(result, result.error ? 409 : 200);
    }
    if (method === "POST" && url.pathname === "/admin-agent-commission-rate") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      let rateBody = {};
      try { rateBody = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      if (rateBody.rate === null || rateBody.rate === undefined || (typeof rateBody.rate === "string" && !rateBody.rate.trim())) {
        return json({ error: "Commission rate must be between 0 and 100 percent." }, 400);
      }
      const rate = Number(rateBody.rate);
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) return json({ error: "Commission rate must be between 0 and 100 percent." }, 400);
      const normalizedRate = Math.round(rate * 100) / 100;
      const changedAt = Date.now();
      await this.state.storage.transaction(async txn => {
        const history = await txn.get("agentCommissionRateHistory") || [];
        history.unshift({ rate: normalizedRate, changedAt, changedBy: userId, changedByName: userName });
        await txn.put("agentCommissionRateHistory", history.slice(0, 500));
        await txn.put("agentCommissionRate", normalizedRate);
        await txn.put("agentCommissionRateUpdatedAt", changedAt);
      });
      return json({ ok: true, rate: normalizedRate });
    }
    if (method === "POST" && url.pathname === "/admin-agent-commission-payout") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      let payoutBody = {};
      try { payoutBody = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const agentId = String(payoutBody.agentId || "").trim();
      const amount = Math.round(Number(payoutBody.amount) * 100) / 100;
      const reference = String(payoutBody.reference || "").trim().slice(0, 100);
      if (!/^\d{4,20}$/.test(agentId) || !Number.isFinite(amount) || amount <= 0 || !reference) return json({ error: "Agent ID, positive amount and payment reference are required." }, 400);
      const result = await this.state.storage.transaction(async txn => {
        const agents = await txn.get("agents") || {};
        if (!agents[agentId]) return { error: "Agent not found." };
        const assignments = await txn.get("agentCustomers") || {};
        const deposits = await txn.get("depositRequests") || [];
        const rateValue = await txn.get("agentCommissionRate");
        const rate = Number.isFinite(Number(rateValue)) ? Number(rateValue) : 0;
        const customerIds = new Set(Object.entries(assignments).filter(([, a]) => String(a?.agentId) === agentId).map(([id]) => String(id)));
        const agentDeposits = deposits.filter(r => r.status === "accepted" && (r.agentId ? String(r.agentId) === agentId : customerIds.has(String(r.playerId))));
        const accrued = Math.round(agentDeposits.reduce((sum, r) => sum + (r.commissionAmount !== undefined && r.commissionAmount !== null && Number.isFinite(Number(r.commissionAmount)) ? Number(r.commissionAmount) : 0), 0) * 100) / 100;
        const payouts = await txn.get("agentCommissionPayouts") || [];
        const payoutReferences = await txn.get("agentCommissionPayoutReferences") || {};
        // Normalize legacy keys too, so whitespace/case variants cannot bypass duplicate checks.
        for (const [key, value] of Object.entries(payoutReferences)) {
          const normalizedKey = String(key).replace(/\s+/g, "").toLowerCase();
          if (normalizedKey && !payoutReferences[normalizedKey]) payoutReferences[normalizedKey] = value;
        }
        for (const prior of payouts) {
          const priorReference = String(prior.reference || "").replace(/\s+/g, "").toLowerCase();
          if (priorReference && !payoutReferences[priorReference]) {
            payoutReferences[priorReference] = { agentId: String(prior.agentId || ""), payoutId: prior.id || null, recordedAt: prior.paidAt || null };
          }
        }
        const payoutTotals = await txn.get("agentCommissionPayoutTotals") || {};
        const recordedPayoutTotal = Math.round(payouts.filter(p => String(p.agentId) === agentId)
          .reduce((sum, p) => sum + (Number.isFinite(Number(p.amount)) && Number(p.amount) > 0 ? Number(p.amount) : 0), 0) * 100) / 100;
        const storedPayoutTotal = Object.prototype.hasOwnProperty.call(payoutTotals, agentId) && Number.isFinite(Number(payoutTotals[agentId]))
          ? Math.max(0, Math.round(Number(payoutTotals[agentId]) * 100) / 100)
          : 0;
        // Never let a stale/understated aggregate permit a duplicate commission payout.
        const paid = Math.max(recordedPayoutTotal, storedPayoutTotal);
        payoutTotals[agentId] = paid;
        const normalizedReference = reference.replace(/\s+/g, "").toLowerCase();
        if (payoutReferences[normalizedReference] || payouts.some(p => String(p.reference || "").replace(/\s+/g, "").toLowerCase() === normalizedReference)) return { error: "This payment reference has already been recorded." };
        const outstanding = Math.round((accrued - paid) * 100) / 100;
        if (amount > outstanding + 0.001) return { error: "Payout exceeds unpaid commission balance (" + outstanding.toFixed(2) + " ETB)." };
        const record = { id: crypto.randomUUID(), agentId, agentName: agents[agentId].name || ("Agent " + agentId), amount, reference, unpaidAfter: Math.max(0, Math.round((outstanding - amount) * 100) / 100), paidBy: userId, paidByName: userName, paidAt: Date.now() };
        payouts.unshift(record);
        payoutTotals[agentId] = Math.round((paid + amount) * 100) / 100;
        payoutReferences[normalizedReference] = { agentId, payoutId: record.id, recordedAt: record.paidAt };
        await txn.put("agentCommissionPayoutReferences", payoutReferences);
        await txn.put("agentCommissionPayoutTotals", payoutTotals);
        await txn.put("agentCommissionPayouts", payouts.slice(0, 2000));
        await appendPlatformLedger(txn, { id: "agent-commission-" + record.id, type: "agent_commission_paid", agentId, amount, reference, paidBy: userId, paidByName: userName, createdAt: record.paidAt });
        return { ok: true, payout: record, outstanding: Math.round((outstanding - amount) * 100) / 100 };
      });
      return json(result, result.error ? 400 : 200);
    }
    if (method === "POST" && url.pathname === "/admin-agent-commission-evidence") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      let body = {};
      try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const payoutId = String(body.payoutId || "").trim();
      const evidenceReference = String(body.evidenceReference || "").trim().slice(0, 120);
      const evidenceNote = String(body.evidenceNote || "").trim().slice(0, 600);
      if (!payoutId || !evidenceReference) return json({ error: "Payout ID and evidence reference are required." }, 400);
      const result = await this.state.storage.transaction(async txn => {
        const payouts = await txn.get("agentCommissionPayouts") || [];
        const payout = payouts.find(row => String(row.id) === payoutId);
        if (!payout) return { error: "Commission payout record not found." };
        const normalized = evidenceReference.replace(/\\s+/g, "").toLowerCase();
        const duplicate = payouts.some(row => String(row.id) !== payoutId &&
          String(row.evidenceReference || "").replace(/\\s+/g, "").toLowerCase() === normalized);
        if (duplicate) return { error: "This evidence reference is already linked to another payout." };
        const previous = String(payout.evidenceReference || "").replace(/\\s+/g, "").toLowerCase();
        if (previous && previous !== normalized) return { error: "Evidence is already attached. Use the existing reference or request a separate audit correction." };
        payout.evidenceReference = evidenceReference;
        payout.evidenceNote = evidenceNote;
        payout.evidenceStatus = "recorded_pending_independent_check";
        payout.evidenceRecordedBy = userId;
        payout.evidenceRecordedByName = userName;
        payout.evidenceRecordedAt = Date.now();
        await txn.put("agentCommissionPayouts", payouts);
        return { ok: true, payout: { id: payout.id, evidenceReference, evidenceStatus: payout.evidenceStatus, evidenceRecordedAt: payout.evidenceRecordedAt } };
      });
      if (result.error) return json(result, 400);
      await appendAdminActivity(this.state.storage, {
        adminId: userId, adminName: userName, action: "agent_commission_evidence_recorded",
        requestId: payoutId, evidenceReference, reason: evidenceNote, reviewerRole: "admin"
      });
      return json(result);
    }
    if (method === "GET" && url.pathname === "/agent-commission-report") {
      const agents = await this.state.storage.get("agents") || {};
      if (!agents[userId]?.active) return json({ error: "Active agent access required." }, 403);
      const [allDeposits, assignments, payoutTotals] = await Promise.all([
        this.state.storage.get("depositRequests"), this.state.storage.get("agentCustomers"),
        this.state.storage.get("agentCommissionPayoutTotals")
      ]);
      const assignedCustomerIds = new Set(Object.entries(assignments || {})
        .filter(([, assignment]) => String(assignment?.agentId) === userId)
        .map(([customerId]) => String(customerId)));
      // Prefer the agent ID captured on the deposit request. Use current assignment
      // only for legacy requests that do not contain an agentId.
      const deposits = (allDeposits || []).filter(r => r.status === "accepted" &&
        (r.agentId ? String(r.agentId) === userId : assignedCustomerIds.has(String(r.playerId))));
      const payouts = (await this.state.storage.get("agentCommissionPayouts") || []).filter(p =>
        String(p.agentId) === userId);
      const commission = Math.round(deposits.reduce((sum, r) =>
        sum + (r.commissionAmount !== undefined && r.commissionAmount !== null && Number.isFinite(Number(r.commissionAmount)) ? Number(r.commissionAmount) : 0), 0) * 100) / 100;
      const recordedPayoutTotal = Math.round(payouts.reduce((sum, p) =>
        sum + (Number.isFinite(Number(p.amount)) && Number(p.amount) > 0 ? Number(p.amount) : 0), 0) * 100) / 100;
      const storedPayoutTotal = payoutTotals && Object.prototype.hasOwnProperty.call(payoutTotals, userId) && Number.isFinite(Number(payoutTotals[userId]))
        ? Math.max(0, Math.round(Number(payoutTotals[userId]) * 100) / 100)
        : 0;
      const paidCommission = Math.max(recordedPayoutTotal, storedPayoutTotal);
      const legacy = deposits.filter(r => r.commissionAmount === undefined || r.commissionAmount === null || !Number.isFinite(Number(r.commissionAmount)));
      return json({
        ok: true,
        depositCount: deposits.length,
        depositTotal: Math.round(deposits.reduce((sum, r) => sum + (Number(r.amount) || 0), 0) * 100) / 100,
        commission,
        paidCommission,
        unpaidCommission: Math.max(0, Math.round((commission - paidCommission) * 100) / 100),
        legacyUnratedDepositCount: legacy.length,
        legacyUnratedDepositTotal: Math.round(legacy.reduce((sum, r) => sum + (Number(r.amount) || 0), 0) * 100) / 100
      });
    }
    if (method === "GET" && url.pathname === "/agent-commission-history") {
      const agents = await this.state.storage.get("agents") || {};
      if (!agents[userId]?.active) return json({ error: "Active agent access required." }, 403);
      const payouts = await this.state.storage.get("agentCommissionPayouts") || [];
      return json({ ok: true, payouts: payouts.filter(p => String(p.agentId) === userId) });
    }
    if (method === "GET" && url.pathname === "/admin-agent-report") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const [agents, assignments, deposits, withdrawals, rate, payoutRows, rateHistory, managementRows, payoutTotalRows] = await Promise.all([
        this.state.storage.get("agents"), this.state.storage.get("agentCustomers"),
        this.state.storage.get("depositRequests"), this.state.storage.get("withdrawalRequests"),
        this.state.storage.get("agentCommissionRate"), this.state.storage.get("agentCommissionPayouts"),
        this.state.storage.get("agentCommissionRateHistory"), this.state.storage.get("agentManagementHistory"),
        this.state.storage.get("agentCommissionPayoutTotals")
      ]);
      const agentMap = agents || {}, assigned = assignments || {};
      const depositRows = deposits || [], withdrawalRows = withdrawals || [], payouts = payoutRows || [], payoutTotals = payoutTotalRows || {};
      const commissionRate = Number.isFinite(Number(rate)) ? Number(rate) : 0;
      const fromValue = url.searchParams.get("from");
      const toValue = url.searchParams.get("to");
      const from = fromValue === null ? null : Number(fromValue);
      const to = toValue === null ? null : Number(toValue);
      if ((fromValue !== null && !Number.isFinite(from)) || (toValue !== null && !Number.isFinite(to)) ||
          (from !== null && to !== null && from > to)) return json({ error: "Invalid commission report date range." }, 400);
      const inRange = value => {
        if (from === null && to === null) return true;
        const at = Number(value) || 0;
        return (from === null || at >= from) && (to === null || at <= to);
      };
      const monthlyBuckets = new Map();
      const addMonthly = (agentId, agentName, timestamp, accrued, paid, type) => {
        const at = Number(timestamp) || 0;
        if (!at || !inRange(at)) return;
        const month = new Date(at).toISOString().slice(0, 7);
        const key = String(agentId) + "|" + month;
        const item = monthlyBuckets.get(key) || { agentId: String(agentId), agentName, month, depositCount: 0, accrued: 0, payoutCount: 0, paid: 0 };
        if (type === "deposit") { item.depositCount++; item.accrued += accrued; }
        if (type === "payout") { item.payoutCount++; item.paid += paid; }
        monthlyBuckets.set(key, item);
      };
      const report = Object.entries(agentMap).map(([agentId, agent]) => {
        const customerIds = Object.entries(assigned)
          .filter(([, assignment]) => String(assignment?.agentId) === String(agentId))
          .map(([customerId]) => String(customerId));
        const ownsCustomer = new Set(customerIds);
        const pendingDepositCount = depositRows.filter(r => r.status === "pending" &&
          String(r.reviewAgentId || r.agentId || assigned[String(r.playerId)]?.agentId || "") === String(agentId)).length;
        const pendingWithdrawalCount = withdrawalRows.filter(r => r.status === "pending" &&
          String(r.reviewAgentId || r.agentId || assigned[String(r.playerId)]?.agentId || "") === String(agentId)).length;
        const approvedPendingPayouts = withdrawalRows.filter(r => r.status === "approved_pending_payout" &&
          String(r.reviewAgentId || r.agentId || assigned[String(r.playerId)]?.agentId || "") === String(agentId));
        const approvedPendingPayoutCount = approvedPendingPayouts.length;
        const approvedPendingPayoutTotal = Math.round(approvedPendingPayouts.reduce((sum, r) => sum + (Number(r.amount) || 0), 0) * 100) / 100;
        const historicalCustomerIds = new Set();
        for (const item of managementRows || []) {
          if (item.action === "assign_customer" && item.playerId) {
            if (String(item.agentId) === String(agentId) || String(item.previousAgentId || "") === String(agentId)) {
              historicalCustomerIds.add(String(item.playerId));
            }
          }
          if (item.action === "bulk_reassign_customers" && Array.isArray(item.customerIds)) {
            if (String(item.agentId) === String(agentId) || String(item.previousAgentId || "") === String(agentId)) {
              for (const customerId of item.customerIds) historicalCustomerIds.add(String(customerId));
            }
          }
        }
        for (const row of depositRows) {
          if (row.playerId && String(row.agentId || "") === String(agentId)) historicalCustomerIds.add(String(row.playerId));
        }
        for (const row of withdrawalRows) {
          if (row.playerId && String(row.agentId || "") === String(agentId)) historicalCustomerIds.add(String(row.playerId));
        }
        // Commission remains tied to the agent captured at approval; only legacy
        // deposits without attribution fall back to the customer's current assignment.
        const acceptedDeposits = depositRows.filter(r => r.status === "accepted" &&
          (r.agentId ? String(r.agentId) === String(agentId) : ownsCustomer.has(String(r.playerId))) &&
          inRange(r.reviewedAt || r.acceptedAt || r.createdAt));
        // Accepted withdrawals belong in the report of the agent who reviewed them.
        // Preserve original agentId for audit history; reviewAgentId captures reassigned reviewer.
        const acceptedWithdrawals = filterAgentAcceptedWithdrawals(withdrawalRows, agentId, assigned, inRange);
        const depositTotal = Math.round(acceptedDeposits.reduce((sum, r) => sum + (Number(r.amount) || 0), 0) * 100) / 100;
        const withdrawalTotal = Math.round(acceptedWithdrawals.reduce((sum, r) => sum + (Number(r.amount) || 0), 0) * 100) / 100;
        const legacyUnratedDeposits = acceptedDeposits.filter(r => r.commissionAmount === undefined || r.commissionAmount === null || !Number.isFinite(Number(r.commissionAmount)));
        const legacyUnratedDepositTotal = Math.round(legacyUnratedDeposits.reduce((sum, r) => sum + (Number(r.amount) || 0), 0) * 100) / 100;
        const commission = Math.round(acceptedDeposits.reduce((sum, r) => sum + (r.commissionAmount !== undefined && r.commissionAmount !== null && Number.isFinite(Number(r.commissionAmount)) ? Number(r.commissionAmount) : 0), 0) * 100) / 100;
        for (const row of acceptedDeposits) addMonthly(agentId, agent.name || ("Agent " + agentId), row.reviewedAt || row.acceptedAt || row.createdAt,
          row.commissionAmount !== undefined && row.commissionAmount !== null && Number.isFinite(Number(row.commissionAmount)) ? Number(row.commissionAmount) : 0, 0, "deposit");
        const agentPayoutRows = payouts.filter(p => String(p.agentId) === String(agentId) && inRange(p.paidAt || p.createdAt));
        for (const row of agentPayoutRows) addMonthly(agentId, agent.name || ("Agent " + agentId), row.paidAt || row.createdAt, 0,
          Number.isFinite(Number(row.amount)) && Number(row.amount) > 0 ? Number(row.amount) : 0, "payout");
        const recordedPayoutTotal = Math.round(agentPayoutRows.reduce((sum, p) =>
          sum + (Number.isFinite(Number(p.amount)) && Number(p.amount) > 0 ? Number(p.amount) : 0), 0) * 100) / 100;
        const storedPayoutTotal = Object.prototype.hasOwnProperty.call(payoutTotals, String(agentId)) && Number.isFinite(Number(payoutTotals[String(agentId)]))
          ? Math.max(0, Math.round(Number(payoutTotals[String(agentId)]) * 100) / 100)
          : 0;
        const paidCommission = from === null && to === null
          ? Math.max(recordedPayoutTotal, storedPayoutTotal)
          : recordedPayoutTotal;
        return {
          agentId, agentName: agent.name || ("Agent " + agentId), active: !!agent.active,
          customerCount: customerIds.length, currentAssignedCustomerCount: customerIds.length,
          pendingDepositCount, pendingWithdrawalCount, approvedPendingPayoutCount, approvedPendingPayoutTotal,
          historicalCustomerCount: historicalCustomerIds.size,
          historicalAcceptedDepositCount: acceptedDeposits.filter(r => String(r.agentId || "") === String(agentId)).length,
          depositCount: acceptedDeposits.length, depositTotal,
          withdrawalCount: acceptedWithdrawals.length, withdrawalTotal,
          commission, paidCommission, unpaidCommission: Math.max(0, Math.round((commission - paidCommission) * 100) / 100),
          legacyUnratedDepositCount: legacyUnratedDeposits.length, legacyUnratedDepositTotal,
          depositDetailTotalCount: acceptedDeposits.length,
          depositDetails: acceptedDeposits.map(r => ({
            requestId: String(r.id || ""),
            customerId: String(r.playerId || ""),
            customerName: String(r.playerName || ""),
            method: String(r.method || ""),
            amount: Number(r.amount || 0),
            acceptedAt: Number(r.reviewedAt || r.acceptedAt || 0) || null,
            reviewerId: String(r.reviewedBy || ""),
            reviewerName: String(r.reviewerName || ""),
            reviewerRole: String(r.reviewerRole || ""),
            commissionRateApplied: r.commissionRateApplied !== undefined && r.commissionRateApplied !== null && Number.isFinite(Number(r.commissionRateApplied)) ? Number(r.commissionRateApplied) : null,
            commissionAmount: r.commissionAmount !== undefined && r.commissionAmount !== null && Number.isFinite(Number(r.commissionAmount)) ? Number(r.commissionAmount) : null,
            commissionLocked: r.commissionAmount !== undefined && r.commissionAmount !== null && Number.isFinite(Number(r.commissionAmount))
          })).sort((a, b) => b.acceptedAt - a.acceptedAt).slice(0, 300)
        };
      }).sort((a, b) => b.depositTotal - a.depositTotal);
      const filteredPayouts = payouts.filter(p => inRange(p.paidAt || p.createdAt));
      const monthlyBreakdown = [...monthlyBuckets.values()].map(x => ({
        ...x, accrued: Math.round(x.accrued * 100) / 100, paid: Math.round(x.paid * 100) / 100,
        unpaid: Math.max(0, Math.round((x.accrued - x.paid) * 100) / 100)
      })).sort((a, b) => b.month.localeCompare(a.month) || a.agentName.localeCompare(b.agentName));
      return json({ ok: true, commissionRate, rateConfigured: rate !== undefined && rate !== null, from: fromValue, to: toValue,
        agents: report, payouts: filteredPayouts.slice(0, 300), monthlyBreakdown, rateHistory: rateHistory || [] });
    }
    if (method === "GET" && url.pathname === "/admin-agent-history") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const [history, management, agents, deposits, withdrawals, game] = await Promise.all([
        this.state.storage.get("agentApprovalHistory"),
        this.state.storage.get("agentManagementHistory"),
        this.state.storage.get("agents"),
        this.state.storage.get("depositRequests"),
        this.state.storage.get("withdrawalRequests"),
        this.game()
      ]);
      const agentMap = agents || {};
      const customerNames = {};
      for (const row of [...(deposits || []), ...(withdrawals || [])]) {
        if (row.playerId && row.playerName) customerNames[String(row.playerId)] = row.playerName;
      }
      for (const [playerId, player] of Object.entries(game?.players || {})) {
        if (!customerNames[playerId] && player?.name) customerNames[playerId] = player.name;
      }
      const enrichedManagement = (management || []).map(item => ({
        ...item,
        agentName: agentMap[String(item.agentId)]?.name || ("Agent " + item.agentId),
        previousAgentName: item.previousAgentId
          ? (agentMap[String(item.previousAgentId)]?.name || ("Agent " + item.previousAgentId))
          : "",
        customerName: customerNames[String(item.playerId)] || ""
      }));
      return json({ ok: true, history: history || [], management: enrichedManagement });
    }
    if (method === "GET" && url.pathname === "/admin-analytics") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const game = await this.game();
      const registered = await this.state.storage.get("registeredUsers") || {};
      const walletKey = demoMode ? "demoWallets" : "wallets";
      const wallets = await this.state.storage.get(walletKey) || {};
      const games = await this.gamesHistory();
      const winners = await this.history();
      const activity = await this.state.storage.get("adminActivityLog") || [];
      const playerIds = new Set([...Object.keys(registered), ...Object.keys(wallets), ...Object.keys(game.players || {})]);
      const walletTotal = Object.values(wallets).reduce((sum, w) => sum + Math.max(0, Number(w?.balance) || 0), 0);
      const sevenDaysAgo = Date.now() - 7 * 86400000;
      const recentActivity = activity.filter(x => Number(x.at) >= sevenDaysAgo);
      const activityByType = {};
      for (const item of recentActivity) activityByType[item.action] = (activityByType[item.action] || 0) + 1;
      return json({
        ok: true,
        demoWallet: demoMode,
        players: playerIds.size,
        registeredPlayers: Object.keys(registered).length,
        currentRoundPlayers: Object.keys(game.players || {}).length,
        currentRoundCards: Object.keys(game.cards || {}).length,
        currentRound: game.roundId || null,
        currentPhase: game.phase,
        currentRoundCalls: Array.isArray(game.calledNumbers) ? game.calledNumbers.length : 0,
        completedRounds: games.length,
        winners: winners.length,
        walletBalanceTotal: Math.round(walletTotal * 100) / 100,
        adminActionsLast7Days: recentActivity.length,
        activityByType
      });
    }
    if (method === "GET" && url.pathname === "/admin-players") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const game = await this.game();
      const registered = await this.state.storage.get("registeredUsers") || {};
      const walletKey = demoMode ? "demoWallets" : "wallets";
      const wallets = await this.state.storage.get(walletKey) || {};
      const assignments = await this.state.storage.get("agentCustomers") || {};
      const bans = await this.state.storage.get("bannedPlayers") || {};
      const deposits = await this.state.storage.get("depositRequests") || [];
      const withdrawals = await this.state.storage.get("withdrawalRequests") || [];
      const referrals = await this.state.storage.get("referrals") || {};
      const ids = new Set([
        ...Object.keys(registered), ...Object.keys(wallets),
        ...Object.keys(game.players || {}),
        ...Object.values(game.cards || {}).map(String),
        ...Object.keys(bans), ...Object.keys(assignments)
      ]);
      const names = {};
      for (const [id, player] of Object.entries(game.players || {})) {
        if (player?.name) names[id] = String(player.name).slice(0, 80);
      }
      for (const req of [...deposits, ...withdrawals]) {
        const id = String(req.playerId || "");
        if (id && req.playerName && !names[id]) names[id] = String(req.playerName).slice(0, 80);
      }
      const q = String(url.searchParams.get("q") || "").trim().toLowerCase();
      const players = [...ids].filter(id => /^\d{4,20}$/.test(id)).map(id => ({
        playerId: id,
        name: names[id] || "Player",
        registeredAt: Number(registered[id]?.registeredAt) || null,
        balance: Math.round((Number(wallets[id]?.balance) || 0) * 100) / 100,
        cards: Object.entries(game.cards || {}).filter(([, owner]) => String(owner) === id).map(([cardId]) => Number(cardId)).sort((a, b) => a - b),
        cardsInCurrentRound: Object.values(game.cards || {}).filter(owner => String(owner) === id).length,
        currentRound: Object.values(game.cards || {}).some(owner => String(owner) === id) ? game.roundId : null,
        banned: !!bans[id],
        banReason: bans[id]?.reason || "",
        agentId: assignments[id]?.agentId || registered[id]?.agentId || null,
        invitedBy: referrals[id]?.inviterId || registered[id]?.inviterId || null
      })).filter(p => !q || [p.playerId, p.name, p.agentId].join(" ").toLowerCase().includes(q))
        .sort((a, b) => (b.registeredAt || 0) - (a.registeredAt || 0));
      const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit")) || 500));
      return json({ ok: true, players: players.slice(0, limit), total: players.length, demoWallet: demoMode });
    }
    if (method === "POST" && url.pathname === "/admin-channel-post-record") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      let body = {};
      try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const message = String(body.text || "").trim().slice(0, 3500);
      const messageId = String(body.messageId || "").slice(0, 40);
      if (!message || !messageId) return json({ error: "Announcement record is incomplete." }, 400);
      await appendAdminActivity(this.state.storage, {
        adminId: userId,
        adminName: userName,
        action: "channel_announcement_sent",
        channel: "@ZemaOfficial23",
        messageId,
        message,
        messagePreview: message.slice(0, 180)
      });
      return json({ ok: true });
    }
    if (method === "GET" && url.pathname === "/admin-activity") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const from = Number(url.searchParams.get("from"));
      const to = Number(url.searchParams.get("to"));
      let logs = await this.state.storage.get("adminActivityLog") || [];
      if (Number.isFinite(from) && Number.isFinite(to) && from <= to) {
        const first = new Date(from), last = new Date(to), keys = [];
        let cursor = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), 1));
        const lastMonth = Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), 1);
        while (cursor.getTime() <= lastMonth) {
          if (keys.length >= 36) return json({ error: "የቀን ክልሉ ከ36 ወር በላይ ነው።" }, 400);
          keys.push("adminActivityArchive:" + cursor.getUTCFullYear() + "-" + String(cursor.getUTCMonth() + 1).padStart(2, "0"));
          cursor.setUTCMonth(cursor.getUTCMonth() + 1);
        }
        const archived = [];
        for (const key of keys) archived.push(...(await this.state.storage.get(key) || []));
        const unique = new Map();
        for (const item of [...archived, ...logs]) {
          const at = Number(item.at) || 0;
          if (at < from || at > to) continue;
          if (!unique.has(item.id)) unique.set(item.id, item);
        }
        logs = [...unique.values()].sort((a,b) => (Number(b.at)||0) - (Number(a.at)||0));
      }
      const total = logs.length;
      const limit = Math.min(20000, Math.max(1, Number(url.searchParams.get("limit")) || 500));
      return json({ ok: true, activity: logs.slice(0, limit), total, truncated: total > limit });
    }
    if (method === "GET" && url.pathname === "/admin-bans") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      return json({ ok: true, bans: await this.state.storage.get("bannedPlayers") || {} });
    }
    if (method === "POST" && url.pathname === "/admin-ban") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      let body = {};
      try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
      const targetId = String(body.playerId || "").trim();
      const action = String(body.action || "");
      const reason = String(body.reason || "").trim().slice(0, 160);
      if (!/^\d{4,20}$/.test(targetId) || !["ban", "unban"].includes(action)) return json({ error: "የተጫዋች ID ወይም ተግባር ትክክል አይደለም።" }, 400);
      if (targetId === this.adminId()) return json({ error: "Admin መለያን ማገድ አይቻልም።" }, 400);
      const bans = await this.state.storage.get("bannedPlayers") || {};
      if (action === "ban") bans[targetId] = { reason, bannedAt: Date.now() }; else delete bans[targetId];
      await this.state.storage.put("bannedPlayers", bans);
      await appendAdminActivity(this.state.storage, { adminId: userId, adminName: userName, action: action === "ban" ? "player_ban" : "player_unban", targetPlayerId: targetId, reason });
      if (action === "ban") {
        const g = await this.game();
        for (const [cardId, owner] of Object.entries(g.cards || {})) if (String(owner) === targetId) delete g.cards[cardId];
        delete g.players[targetId];
        await this.state.storage.put("game", g);
      }
      return json({ ok: true, playerId: targetId, banned: action === "ban", ban: bans[targetId] || null });
    }
    const bannedPlayers = await this.state.storage.get("bannedPlayers") || {};
    if (bannedPlayers[userId] && userId !== this.adminId()) return json({ error: "የBINGO PRO መለያዎ በAdmin ታግዷል።" }, 403);
    if (method === "GET" && url.pathname === "/admin-history") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const [winnersHistory, gamesHistory, recentLedger, archiveMap, wallets] = await Promise.all([
        this.history(),
        this.gamesHistory(),
        this.state.storage.get("platformLedger"),
        typeof this.state.storage.list === "function"
          ? this.state.storage.list({ prefix: "platformLedgerArchive:" })
          : Promise.resolve(new Map()),
        this.state.storage.get(demoMode ? "demoWallets" : "wallets")
      ]);
      const archivedLedger = [...archiveMap.values()].flatMap(value => Array.isArray(value) ? value : []);
      const allLedger = mergePlatformLedgerEntries(archivedLedger, recentLedger || []);
      return json({
        ok: true,
        winnersHistory,
        gamesHistory,
        prizeReconciliation: reconcileBingoPrizeRecords(gamesHistory, winnersHistory, allLedger, wallets || {})
      });
    }
    if (method === "GET" && url.pathname === "/public-history") {
      const games = await this.gamesHistory();
      return json({
        ok: true,
        gamesHistory: games.map(g => ({
          id: g.id, roundId: g.roundId || g.id,
          startedAt: g.startedAt, finishedAt: g.finishedAt,
          calledCount: g.calledCount,
          playersCount: Array.isArray(g.players) ? g.players.length : Object.keys(g.players || {}).length,
          winnersCount: (g.winners || []).length
        }))
      });
    }
    if (method === "GET" && url.pathname === "/my-history") {
      const [allWinners, allGames] = await Promise.all([this.history(), this.gamesHistory()]);
      return json({
        ok: true,
        winners: allWinners.filter(w => String(w.playerId) === userId),
        games: allGames.filter(g => (g.players || []).some(p => String(p.playerId) === userId)).map(g => ({
          id: g.id, startedAt: g.startedAt, finishedAt: g.finishedAt,
          calledCount: g.calledCount,
          players: (g.players || []).filter(p => String(p.playerId) === userId),
          winners: (g.winners || []).filter(w => String(w.playerId) === userId)
        }))
      });
    }
    if (method === "GET" && url.pathname === "/referrals") {
      const referrals = await this.state.storage.get("referrals") || {};
      const entries = Object.values(referrals).filter(r => String(r.inviterId) === userId);
      const rewardTotal = entries.reduce((sum, entry) => sum + (Number(entry.reward) || 20), 0);
      return json({ ok: true, count: entries.length, reward: Math.round(rewardTotal * 100) / 100, referrals: Object.entries(referrals).filter(([, r]) => String(r.inviterId) === userId).map(([inviteeId, r]) => ({ invitee: "••••" + String(inviteeId).slice(-4), registeredAt: r.registeredAt, reward: Number(r.reward) || 20 })).sort((a, b) => Number(b.registeredAt || 0) - Number(a.registeredAt || 0)) });
    }
    if (method === "GET" && url.pathname === "/wallet") {
      const walletStoreKey = demoMode ? "demoWallets" : "wallets";
      const wallet = await this.state.storage.transaction(async txn => {
        const wallets = await txn.get(walletStoreKey) || {};
        if (!wallets[userId]) wallets[userId] = { balance: 0, transactions: [] };
        if (demoMode) await removeLegacyOpeningCredit(txn, wallets[userId], userId);
        await persistWalletMap(txn, walletStoreKey, wallets, [userId]);
        return wallets[userId];
      });
      const requests = await this.state.storage.get("depositRequests") || [];
      const withdrawals = await this.state.storage.get("withdrawalRequests") || [];
      const withdrawableBalance = getWithdrawableBalance(wallet, withdrawals, userId);
      const legacyWinTotal = (wallet.transactions || []).filter(t => t.type === "bingo_prize")
        .reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
      const totalBingoWinnings = Number.isFinite(Number(wallet.totalBingoWinnings))
        ? Number(wallet.totalBingoWinnings) : Math.round(legacyWinTotal * 100) / 100;
      return json({ ok: true, balance: wallet.balance || 0, withdrawableBalance, transactions: wallet.transactions || [],
        demoMode, totalBingoWinnings: demoMode ? Number(wallet.totalBingoWinnings) || 0 : totalBingoWinnings,
        requests: requests.filter(r => r.playerId === userId),
        withdrawals: withdrawals.filter(r => r.playerId === userId) });
    }
    if (method === "GET" && url.pathname === "/wallet-history") {
      // Player-scoped, read-only history from the durable monthly ledger archives.
      // Never return another player's records or admin-only ledger metadata.
      const recentLedger = await this.state.storage.get("platformLedger") || [];
      const archiveMap = await this.state.storage.list({ prefix: "platformLedgerArchive:" });
      const archivedLedger = [...archiveMap.values()].flatMap(value => Array.isArray(value) ? value : []);
      const entries = mergePlatformLedgerEntries(archivedLedger, recentLedger).flatMap(item => {
        if (!item || !PLAYER_WALLET_LEDGER_TYPES.has(item.type)) return [];
        if (item.type === "bingo_prize_paid") {
          const wins = (Array.isArray(item.winners) ? item.winners : [])
            .filter(win => String(win.playerId || "") === String(userId))
            .map((win, index) => ({
              id: String(item.id || item.requestId || "bingo-prize") + ":" + String(win.cardId || index),
              type: item.type,
              amount: Number(win.prize) || 0,
              note: "Bingo ሽልማት · " + String(win.cardId || item.roundId || ""),
              createdAt: Number(item.createdAt) || 0
            }));
          if (wins.length) return wins;
        }
        if (String(item.playerId || "") !== String(userId)) return [];
        return [{
          id: item.id || item.requestId || "",
          type: item.type,
          amount: item.type === "card_sale" || item.type === "card_refund"
            ? Math.abs(Number(item.grossAmount) || 0)
            : Number(item.amount) || 0,
          note: String(item.reason || item.note || item.method || ""),
          createdAt: Number(item.createdAt) || 0
        }];
      }).sort((a, b) => b.createdAt - a.createdAt);
      return json({ ok: true, transactions: entries, total: entries.length, source: "player_ledger" });
    }
    if (method === "GET" && url.pathname === "/admin-deposits") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      return json({ ok: true, requests: (await this.state.storage.get("depositRequests") || []).slice(0, 300) });
    }
    if (method === "GET" && url.pathname === "/admin-withdrawals") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const requests = (await this.state.storage.get("withdrawalRequests") || []).slice(0, 300);
      const walletStoreKey = demoMode ? "demoWallets" : "wallets";
      const wallets = await this.state.storage.get(walletStoreKey) || {};
      const agents = await this.state.storage.get("agents") || {};
      const assignments = await this.state.storage.get("agentCustomers") || {};
      return json({ ok: true, requests: requests.map(r => {
        const assignedAgentId = String(r.reviewAgentId || r.agentId || assignments[String(r.playerId)]?.agentId || "");
        return {
          ...r,
          assignedAgentId: assignedAgentId || null,
          assignedAgentName: agents[assignedAgentId]?.name || (assignedAgentId ? "Agent " + assignedAgentId : ""),
          currentBalance: Math.round((Number(wallets[r.playerId]?.balance) || 0) * 100) / 100
        };
      }) });
    }
    if (method === "GET" && url.pathname === "/state") {
      // Self-heal scheduled game transitions during normal client polling.
      // Durable Object alarms remain the primary scheduler; this fallback
      // prevents a missed/delayed alarm from leaving countdown or draws stuck.
      let g = await this.game();
      let now = Date.now();

      // Repair missing deadlines before reconciling alarms. A playing round
      // without nextDrawAt otherwise gets an alarm scheduled in the future
      // but may never execute a draw if the alarm delivery is delayed.
      if (g.phase === "playing" &&
          (!Number.isFinite(Number(g.nextDrawAt)) || Number(g.nextDrawAt) <= 0)) {
        g.nextDrawAt = now;
        await this.state.storage.put("game", g);
      }
      if (g.phase === "countdown" &&
          (!Number.isFinite(Number(g.countdownEndsAt)) || Number(g.countdownEndsAt) <= 0)) {
        g.countdownEndsAt = now + 3e4;
        await this.state.storage.put("game", g);
      }

      now = Date.now();
      const countdownDue = g.phase === "countdown" &&
        Number(g.countdownEndsAt) <= now;
      const drawDue = g.phase === "playing" &&
        Number(g.nextDrawAt) <= now;
      const restartDue = g.phase === "finished" &&
        Number.isFinite(Number(g.restartAt)) &&
        Number(g.restartAt) <= now;
      // Run the scheduler from the regular state poll as well as from
      // Durable Object alarms. This keeps countdowns and number draws moving
      // even if the platform alarm delivery is delayed or missed.
      if (["countdown", "playing", "finished"].includes(g.phase)) {
        await this.alarm();
        g = await this.game();
      }
      return json(this.publicGame(g, userId));
    }
    if (method === "GET" && url.pathname === "/winners") {
      const allWinners = await this.history();
      return json({
        ok: true,
        winnersHistory: allWinners.filter(w => String(w.playerId) === userId)
      });
    }
    if (url.pathname === "/admin-wallet-storage-status" && method === "GET") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const stores = [];
      for (const storeKey of ["demoWallets", "wallets"]) {
        const wallets = await this.state.storage.get(storeKey) || {};
        const walletRows = Object.entries(wallets);
        let transactionCount = 0;
        let invalidWalletCount = 0;
        let totalBalance = 0;
        let largestWalletBytes = 0;
        let largestWalletSuffix = "";
        for (const [playerId, wallet] of walletRows) {
          if (!wallet || typeof wallet !== "object" || Array.isArray(wallet)) {
            invalidWalletCount++;
            continue;
          }
          const rows = Array.isArray(wallet.transactions) ? wallet.transactions : [];
          transactionCount += rows.length;
          const balance = Number(wallet.balance);
          if (Number.isFinite(balance)) totalBalance += balance;
          else invalidWalletCount++;
          const walletBytes = new TextEncoder().encode(JSON.stringify(wallet)).byteLength;
          if (walletBytes > largestWalletBytes) {
            largestWalletBytes = walletBytes;
            largestWalletSuffix = String(playerId).slice(-4);
          }
        }
        stores.push({
          store: storeKey,
          walletCount: walletRows.length,
          transactionCount,
          invalidWalletCount,
          totalBalance: Math.round(totalBalance * 100) / 100,
          estimatedBytes: new TextEncoder().encode(JSON.stringify(wallets)).byteLength,
          largestWalletBytes,
          largestWalletSuffix: largestWalletBytes ? "••••" + largestWalletSuffix : null
        });
      }
      const recentLedger = await this.state.storage.get("platformLedger") || [];
      const recentEntries = Array.isArray(recentLedger) ? recentLedger : [];
      const archiveMap = await this.state.storage.list({ prefix: "platformLedgerArchive:" });
      const archivedEntries = [...archiveMap.values()].flatMap(value => Array.isArray(value) ? value : []);
      // Recent rows are intentionally also present in monthly archives. Count
      // duplicates within each store separately from expected cross-store overlap.
      const ledgerIdentity = entry => entry?.id
        ? "id:" + String(entry.id)
        : entry?.requestId
          ? "request:" + String(entry.requestId) + ":" + String(entry.type || "")
          : [entry?.type, entry?.playerId, entry?.createdAt, entry?.amount].join(":");
      const collectLedgerIdentities = entries => {
        const identities = new Set();
        let duplicateCount = 0;
        for (const entry of entries) {
          const identity = ledgerIdentity(entry);
          if (identities.has(identity)) duplicateCount++;
          else identities.add(identity);
        }
        return { identities, duplicateCount };
      };
      const archiveStats = collectLedgerIdentities(archivedEntries);
      const recentStats = collectLedgerIdentities(recentEntries);
      const ledgerIdentities = new Set([...archiveStats.identities, ...recentStats.identities]);
      const overlapEntryCount = [...recentStats.identities].filter(identity => archiveStats.identities.has(identity)).length;
      const duplicateLedgerCount = archiveStats.duplicateCount + recentStats.duplicateCount;
      const ledgerEntries = [...archivedEntries, ...recentEntries];
      let largestArchiveBytes = 0;
      for (const value of archiveMap.values()) {
        const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
        if (bytes > largestArchiveBytes) largestArchiveBytes = bytes;
      }
      const ledgerEstimatedBytes = new TextEncoder().encode(JSON.stringify(ledgerEntries)).byteLength;
      const ledger = {
        recentEntryCount: Array.isArray(recentLedger) ? recentLedger.length : 0,
        archivedEntryCount: archivedEntries.length,
        uniqueEntryCount: ledgerIdentities.size,
        duplicateEntryCount: duplicateLedgerCount,
        archivedDuplicateEntryCount: archiveStats.duplicateCount,
        recentDuplicateEntryCount: recentStats.duplicateCount,
        overlapEntryCount,
        archiveMonthCount: archiveMap.size,
        estimatedBytes: ledgerEstimatedBytes,
        largestArchiveBytes,
        archiveBackfilled: (await this.state.storage.get("platformLedgerArchiveBackfilled")) === true
      };
      return json({
        ok: true,
        readOnly: true,
        storageLayout: "legacy-map",
        schemaVersion: 6,
        checkedAt: Date.now(),
        ledger,
        stores
      });
    }
    // The ledger migration status endpoint is read-only and accepts GET.
    // All other Durable Object routes remain POST-only.
    const isLedgerMigrationStatusGet =
      method === "GET" && url.pathname === "/admin-ledger-migration";
    if (method !== "POST" && !isLedgerMigrationStatusGet) {
      return json({ error: "Method not allowed" }, 405);
    }
    let body = {};
    if (method === "POST") {
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
    }
    if (url.pathname === "/register") {
      // Registration rewards are simulated in demo mode; live money routes remain blocked until licensed.
      // Referral attribution comes only from Telegram initData after HMAC verification.
      // Never trust a referral code supplied in the client-controlled JSON body.
      const rawCode = String(request.headers.get("X-Verified-Referral-Start-Param") || "").trim();
      const agentId = rawCode.startsWith("agent_") ? rawCode.slice(6) : "";
      const inviterId = parseReferralInviterId(rawCode, userId);
      if (inviterId === null) {
        return json({ error: "የመጋበዣ ኮዱ ትክክል አይደለም።" }, 400);
      }
      const result = await this.state.storage.transaction(async txn => {
        const registered = await txn.get("registeredUsers") || {};
        if (registered[userId]) return { ok: true, alreadyRegistered: true, rewarded: false };
        const g = await this.gameInTransaction(txn);
        const walletStoreKey = demoMode ? "demoWallets" : "wallets";
        const wallets = await txn.get(walletStoreKey) || {};
        const winners = await txn.get("winnersHistory") || [];
        const games = await txn.get("gamesHistory") || [];
        const deposits = await txn.get("depositRequests") || [];
        const withdrawals = await txn.get("withdrawalRequests") || [];
        const existingWallet = wallets[userId];
        if (demoMode && existingWallet) await removeLegacyOpeningCredit(txn, existingWallet, userId);
        const existedBefore = !!(existingWallet && (Number(existingWallet.balance) > 0 || (existingWallet.transactions || []).length > 0)) ||
          Object.values(g.cards || {}).some(owner => String(owner) === userId) ||
          !!g.players?.[userId] ||
          winners.some(x => String(x.playerId) === userId) ||
          games.some(x => (x.players || []).some(p => String(p.playerId) === userId)) ||
          deposits.some(x => String(x.playerId) === userId) ||
          withdrawals.some(x => String(x.playerId) === userId);
        registered[userId] = { registeredAt: Date.now(), inviterId: null, agentId: null };
        let signupBonusAwarded = false;
        if (!existedBefore) {
          const signupWallet = wallets[userId] || { balance: 0, transactions: [] };
          signupWallet.balance = Math.round(((Number(signupWallet.balance) || 0) + 10) * 100) / 100;
          signupWallet.transactions = [{
            id: "signup-bonus-" + userId, type: "signup_bonus", amount: 10,
            note: "የመጀመሪያ ምዝገባ ቦነስ", createdAt: Date.now()
          }, ...(signupWallet.transactions || [])].slice(0, 100);
          wallets[userId] = signupWallet;
          await appendPlatformLedger(txn, {
            id: "signup-bonus-" + userId, type: "signup_bonus",
            mode: demoMode ? "simulated" : "live", playerId: userId,
            amount: 10, createdAt: Date.now()
          });
          signupBonusAwarded = true;
        }
        const agents = await txn.get("agents") || {};
        if (!existedBefore && agentId && /^\d{4,20}$/.test(agentId) && agentId !== userId && agents[agentId]?.active) {
          registered[userId].agentId = agentId;
          const assignments = await txn.get("agentCustomers") || {};
          assignments[userId] = { agentId, assignedAt: Date.now() };
          await txn.put("agentCustomers", assignments);
        }
        let rewarded = false;
        const inviterExists = !!registered[inviterId] || !!wallets[inviterId] ||
          Object.values(g.cards || {}).some(owner => String(owner) === inviterId) ||
          !!g.players?.[inviterId] ||
          winners.some(x => String(x.playerId) === inviterId) ||
          games.some(x => (x.players || []).some(p => String(p.playerId) === inviterId)) ||
          deposits.some(x => String(x.playerId) === inviterId) ||
          withdrawals.some(x => String(x.playerId) === inviterId);
        const referrals = await txn.get("referrals") || {};
        if (!demoMode && shouldAwardReferralBonus({ inviteeIsNew: !existedBefore, inviterExists, alreadyRewarded: !!referrals[userId], inviterId, inviteeId: userId })) {
            const inviterWallet = wallets[inviterId] || { balance: 0, transactions: [] };
            inviterWallet.balance = Math.round(((Number(inviterWallet.balance) || 0) + 20) * 100) / 100;
            inviterWallet.transactions = [{
              id: "referral-" + userId, type: "referral_bonus", amount: 20,
              note: "የጓደኛ መጋበዣ ሽልማት", createdAt: Date.now()
            }, ...(inviterWallet.transactions || [])].slice(0, 100);
            wallets[inviterId] = inviterWallet;
            await appendPlatformLedger(txn, {
              id: "referral-bonus-" + userId,
              requestId: "referral-" + userId,
              type: "referral_bonus",
              mode: demoMode ? "simulated" : "live",
              playerId: inviterId,
              referredPlayerId: userId,
              amount: 20,
              createdAt: Date.now()
            });
            referrals[userId] = { inviterId, registeredAt: Date.now(), reward: 20 };
            registered[userId].inviterId = inviterId;
            await txn.put("referrals", referrals);
            await persistWalletMap(txn, walletStoreKey, wallets, [userId, inviterId]);
            rewarded = true;
          }
        await persistWalletMap(txn, walletStoreKey, wallets, [userId, inviterId]);
        await txn.put("registeredUsers", registered);
        return { ok: true, alreadyRegistered: false, rewarded, signupBonusAwarded, signupBonus: signupBonusAwarded ? 10 : 0 };
      });
      return json(result);
    }
    if (url.pathname === "/deposit-request") {
      if (!demoMode) return json({ error: "Demo የDeposit ጥያቄዎች በLive ሁኔታ አይፈቀዱም።" }, 403);
      const methodName = String(body.method || "");
      const amount = Math.round(Number(body.amount) * 100) / 100;
      const suppliedReference = String(body.reference || "").trim().slice(0, 100);
      const demoMethods = new Set(["DEMO-TELEBIRR", "DEMO-CBEBIRR", "DEMO-CBE", "Points"]);
      if (!demoMethods.has(methodName) || !isValidDepositAmount(amount) || suppliedReference.length < 4) {
        return json({ error: "የDemo ዘዴ ይምረጡ፣ ማጣቀሻ ቢያንስ 4 ቁምፊ እና መጠን ቢያንስ 40 ብር ይሁን።" }, 400);
      }
      const id = crypto.randomUUID();
      const reference = suppliedReference || ("DEMO-" + id);
      const normalizedReference = reference.toLowerCase().replace(/\s+/g, "");
      const request = {
         id, playerId: userId, playerName: userName, method: methodName, amount,
         reference, normalizedReference, status: "pending", createdAt: Date.now(), demo: true,
         proof: body.proofPaymentMethod ? {
           channel: "admin_wallet",
           paymentMethod: String(body.proofPaymentMethod || "").slice(0, 40),
           payerName: String(body.proofPayerName || userName).slice(0, 80),
           payerPhone: String(body.proofPayerPhone || "").slice(0, 24),
           mime: String(body.proofMime || "").slice(0, 40),
           imageDataUrl: body.proofImageBase64 ? ("data:" + String(body.proofMime || "image/jpeg") + ";base64," + String(body.proofImageBase64)) : null
         } : null
       };
      const result = await this.state.storage.transaction(async txn => {
        const requests = await txn.get("depositRequests") || [];
        const assignments = await txn.get("agentCustomers") || {};
        request.agentId = assignments[userId]?.agentId || null;
        if (requests.some(r => r.playerId === userId && r.status === "pending")) {
          return { error: "አንድ ያልተመለሰ ጥያቄ አስቀድሞ አለዎት።" };
        }
        const referenceKey = methodName.toLowerCase() + ":" + normalizedReference;
        const referenceIndex = await txn.get("depositReferenceIndex") || {};
        const legacyDuplicate = requests.some(r =>
          r.method === methodName && r.status !== "rejected" &&
          String(r.normalizedReference || String(r.reference || "").toLowerCase().replace(/\s+/g, "")) === normalizedReference
        );
        if (referenceIndex[referenceKey] || legacyDuplicate) {
          return { error: "ይህ የግብይት Reference ቁጥር አስቀድሞ ተጠቅሟል።" };
        }
        referenceIndex[referenceKey] = { requestId: request.id, status: "pending" };
        await txn.put("depositReferenceIndex", referenceIndex);
        await txn.put("depositRequests", retainFinancialRequests([request, ...requests]));
        return { ok: true, request };
      });
      return json(result, result.error ? 409 : 200);
    }
    if (method === "POST" && url.pathname === "/deposit-proof-attach") {
      const methodName = String(body.method || "");
      const normalizedReference = String(body.reference || "").trim().toLowerCase().replace(/\s+/g, "");
      const image = String(body.proofImageBase64 || "");
      const mime = String(body.proofMime || "");
      if (!methodName || !normalizedReference || !image || image.length > 8 * 1024 * 1024 ||
          image.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(image) ||
          !["image/jpeg", "image/png", "image/webp"].includes(mime)) {
        return json({ error: "Invalid deposit proof attachment." }, 400);
      }
      const updated = await this.state.storage.transaction(async txn => {
        const requests = await txn.get("depositRequests") || [];
        const index = requests.findIndex(r =>
          String(r.playerId) === userId && r.status === "pending" &&
          r.method === methodName &&
          String(r.normalizedReference || String(r.reference || "").toLowerCase().replace(/\s+/g, "")) === normalizedReference
        );
        if (index < 0) return null;
        const current = requests[index];
        // Preserve the first submitted screenshot; later retries must not silently replace evidence.
        if (current.proof?.imageDataUrl) return { error: "Deposit proof is already attached to this pending request." };
        requests[index] = {
          ...current,
          proof: {
            channel: "admin_wallet",
            paymentMethod: String(body.proofPaymentMethod || "").slice(0, 40),
            payerName: String(body.proofPayerName || userName).slice(0, 80),
            payerPhone: String(body.proofPayerPhone || "").slice(0, 24),
            mime,
            imageDataUrl: "data:" + mime + ";base64," + image
          }
        };
        await txn.put("depositRequests", requests);
        return { requestId: current.id };
      });
      if (updated?.error) return json({ error: updated.error }, 409);
      return json(updated?.requestId ? { ok: true, requestId: updated.requestId } : { error: "Matching pending deposit request not found." }, updated?.requestId ? 200 : 404);
    }
    if (method === "POST" && url.pathname === "/deposit-proof-message") {
      const requestId = String(body.requestId || "");
      const messageId = String(body.messageId || "").trim();
      if (!requestId || !/^\\d{1,40}$/.test(messageId)) return json({ error: "Invalid proof message metadata." }, 400);
      const updated = await this.state.storage.transaction(async txn => {
        const requests = await txn.get("depositRequests") || [];
        const index = requests.findIndex(r => r.id === requestId && String(r.playerId) === userId && r.status === "pending");
        if (index < 0) return { status: "not_found" };
        const existingProof = requests[index].proof || {};
        // Telegram evidence references are immutable once attached to a pending request.
        if (existingProof.messageId) {
          return existingProof.channel === "telegram" && String(existingProof.messageId) === messageId
            ? { status: "unchanged" }
            : { status: "conflict" };
        }
        requests[index] = { ...requests[index], proof: { ...existingProof, channel: "telegram", messageId } };
        await txn.put("depositRequests", requests);
        return { status: "updated" };
      });
      if (updated.status === "not_found") return json({ ok: false }, 404);
      if (updated.status === "conflict") return json({ error: "Deposit proof message is already attached and cannot be replaced." }, 409);
      return json({ ok: true, unchanged: updated.status === "unchanged" });
    }
    if (url.pathname === "/admin-ledger-close" && method === "POST") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const date = String(body.date || "").trim();
      const match = /^(\\d{4})-(\\d{2})-(\\d{2})$/.exec(date);
      if (!match) return json({ error: "ትክክለኛ ቀን ያስገቡ።" }, 400);
      const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
      const localDayStart = Date.UTC(year, month - 1, day);
      if (new Date(localDayStart).getUTCFullYear() !== year ||
          new Date(localDayStart).getUTCMonth() + 1 !== month ||
          new Date(localDayStart).getUTCDate() !== day) {
        return json({ error: "የቀኑ ቀን ትክክል አይደለም።" }, 400);
      }
      // Ethiopia uses UTC+3; close a complete Addis Ababa calendar day.
      const from = localDayStart - 3 * 60 * 60 * 1000;
      const to = localDayStart + 24 * 60 * 60 * 1000 - 3 * 60 * 60 * 1000 - 1;
      if (to > Date.now()) return json({ error: "የወደፊት ቀን መዝጋት አይቻልም።" }, 400);
      const snapshotKey = "platformLedgerDailyClose:" + date;
      const result = await this.state.storage.transaction(async txn => {
        const existing = await txn.get(snapshotKey);
        if (existing) return { ok: true, alreadyClosed: true, snapshot: existing };
        const recent = await txn.get("platformLedger") || [];
        const first = new Date(from), last = new Date(to);
        const monthKeys = new Set([
          "platformLedgerArchive:" + first.getUTCFullYear() + "-" + String(first.getUTCMonth() + 1).padStart(2, "0"),
          "platformLedgerArchive:" + last.getUTCFullYear() + "-" + String(last.getUTCMonth() + 1).padStart(2, "0")
        ]);
        const archived = [];
        for (const key of monthKeys) archived.push(...(await txn.get(key) || []));
        const entries = mergePlatformLedgerEntries(archived, recent)
          .filter(item => Number(item.createdAt) >= from && Number(item.createdAt) <= to);
        const totals = summarizePlatformLedger(entries);
        const walletStoreKey = demoMode ? "demoWallets" : "wallets";
        const wallets = await txn.get(walletStoreKey) || {};
        let closingWalletBalance = 0, walletCount = 0, invalidWalletCount = 0;
        for (const wallet of Object.values(wallets)) {
          if (!wallet || typeof wallet !== "object" || !Number.isFinite(Number(wallet.balance))) {
            invalidWalletCount++;
            continue;
          }
          closingWalletBalance += Number(wallet.balance);
          walletCount++;
        }
        const snapshot = {
          date, timezone: "Africa/Addis_Ababa (UTC+03:00)", from, to,
          closedAt: Date.now(), closedBy: userId,
          entryCount: entries.length, totals,
          closingWallet: {
            walletCount, invalidWalletCount,
            balance: Math.round(closingWalletBalance * 100) / 100
          },
          entries
        };
        await txn.put(snapshotKey, snapshot);
        return { ok: true, alreadyClosed: false, snapshot };
      });
      return json(result, 200);
    }
    if (url.pathname === "/admin-ledger-closes" && method === "GET") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const archives = await this.state.storage.list({ prefix: "platformLedgerDailyClose:" });
      const closes = [...archives.values()]
        .filter(item => item && typeof item === "object" && item.date)
        .map(item => ({
          date: item.date, closedAt: item.closedAt, closedBy: item.closedBy,
          entryCount: item.entryCount, totals: item.totals,
          closingWallet: item.closingWallet
        }))
        .sort((a, b) => String(b.date).localeCompare(String(a.date)));
      return json({ ok: true, closes });
    }
    if (url.pathname === "/admin-platform-ledger") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      // The admin-only report must retain the recorded platform ledger,
      // regardless of the wallet mode currently selected for player operations.
      const ledger = await this.state.storage.get("platformLedger") || [];
      const from = Number(url.searchParams.get("from"));
      const to = Number(url.searchParams.get("to"));
      let entries = ledger;
      if (Number.isFinite(from) && Number.isFinite(to) && from <= to) {
        const first = new Date(from);
        const last = new Date(to);
        const monthKeys = [];
        let cursor = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), 1));
        const lastMonth = Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), 1);
        while (cursor.getTime() <= lastMonth) {
          if (monthKeys.length >= 36) return json({ error: "የቀን ክልሉ ከ36 ወር በላይ ነው። እባክዎ በ36 ወር ወይም ከዚያ በታች ይምረጡ።" }, 400);
          monthKeys.push("platformLedgerArchive:" + cursor.getUTCFullYear() + "-" + String(cursor.getUTCMonth() + 1).padStart(2, "0"));
          cursor.setUTCMonth(cursor.getUTCMonth() + 1);
        }
        const archived = [];
        for (const key of monthKeys) archived.push(...(await this.state.storage.get(key) || []));
        const byId = new Map();
        for (const item of [...archived, ...ledger]) {
          const itemTime = Number(item.createdAt) || 0;
          if (itemTime < from || itemTime > to) continue;
          const identity = item.id || (item.requestId ? [item.requestId, item.type || "unknown"].join(":") : [item.type, item.playerId, itemTime, item.amount].join(":"));
          if (!byId.has(identity)) byId.set(identity, item);
        }
        entries = [...byId.values()].sort((a,b)=>(Number(b.createdAt)||0)-(Number(a.createdAt)||0));
      }
      const totalEntries = entries.length;
      const truncated = totalEntries > 20000;
      entries = entries.slice(0, 20000);
      // Monthly archives retain the complete history after the recent ledger is capped.
      // Merge by transaction identity so entries present in both stores count only once.
      const archiveMap = await this.state.storage.list({ prefix: "platformLedgerArchive:" });
      const archivedEntries = [...archiveMap.values()].flatMap(value => Array.isArray(value) ? value : []);
      const lifetimeEntries = mergePlatformLedgerEntries(archivedEntries, ledger);
      const totals = summarizePlatformLedger(lifetimeEntries);
      const ledgerIntegrity = auditPlatformLedgerIntegrity(archivedEntries, ledger);
      const latestLedgerEntryAt = lifetimeEntries.length
        ? Math.max(...lifetimeEntries.map(item => Number(item.createdAt) || 0))
        : null;
      // Prefer the active wallet store, but fall back to a player's legacy
      // wallet when their balance predates the store split. Never add both
      // records for the same player, so a migrated wallet cannot be double-counted.
      const walletStoreKey = demoMode ? "demoWallets" : "wallets";
      const legacyWalletStoreKey = demoMode ? "wallets" : "demoWallets";
      const activeWallets = await this.state.storage.get(walletStoreKey) || {};
      const legacyWallets = await this.state.storage.get(legacyWalletStoreKey) || {};
      const playerIds = new Set([...Object.keys(legacyWallets), ...Object.keys(activeWallets)]);
      let walletBalanceTotal = 0;
      let activeWalletBalanceTotal = 0;
      let legacyOnlyBalanceTotal = 0;
      let negativeBalanceCount = 0;
      let invalidBalanceCount = 0;
      let walletCount = 0;
      let activeWalletCount = 0;
      let legacyFallbackCount = 0;
      let overlappingWalletCount = 0;
      let overlappingBalanceMismatchCount = 0;
      for (const playerId of playerIds) {
        const hasActiveWallet = Object.prototype.hasOwnProperty.call(activeWallets, playerId);
        const hasLegacyWallet = Object.prototype.hasOwnProperty.call(legacyWallets, playerId);
        const wallet = hasActiveWallet ? activeWallets[playerId] : legacyWallets[playerId];
        if (hasActiveWallet) activeWalletCount++;
        if (hasActiveWallet && hasLegacyWallet) {
          overlappingWalletCount++;
          const activeBalance = Number(activeWallets[playerId]?.balance);
          const legacyBalance = Number(legacyWallets[playerId]?.balance);
          if (Number.isFinite(activeBalance) && Number.isFinite(legacyBalance) && Math.abs(activeBalance - legacyBalance) > 0.01) overlappingBalanceMismatchCount++;
        }
        if (!hasActiveWallet && wallet) legacyFallbackCount++;
        if (!wallet || typeof wallet !== "object") { invalidBalanceCount++; continue; }
        walletCount++;
        const balance = Number(wallet.balance);
        if (!Number.isFinite(balance)) { invalidBalanceCount++; continue; }
        walletBalanceTotal += balance;
        if (hasActiveWallet) activeWalletBalanceTotal += balance;
        else legacyOnlyBalanceTotal += balance;
        if (balance < 0) negativeBalanceCount++;
      }
      const ledgerCredits = Number(totals.walletLedgerCredits) || 0;
      const ledgerDebits = Number(totals.walletLedgerDebits) || 0;
      const ledgerNet = Math.round((ledgerCredits - ledgerDebits) * 100) / 100;
      const duplicateWalletTransactions = auditDuplicateWalletTransactions({ ...legacyWallets, ...activeWallets });
      const ledgerByPlayer = aggregatePlayerWalletLedger(lifetimeEntries);
      const reconciliationIds = new Set([...playerIds, ...ledgerByPlayer.keys()]);
      const playerAudit = reconcilePlayerWalletLedger(reconciliationIds, activeWallets, legacyWallets, ledgerByPlayer);
      const playerReconciliation = playerAudit.reconciliation;
      const playerReviewCount = playerAudit.reviewCount;
      const playerMismatchCount = playerAudit.mismatchCount;
      const playerMissingWalletCount = playerAudit.missingWalletCount;
      const playerStatusCounts = playerReconciliation.reduce((counts, item) => {
        const status = String(item?.status || "unknown");
        counts[status] = (counts[status] || 0) + 1;
        return counts;
      }, { matched: 0, verified_mismatch: 0, missing_wallet: 0, no_ledger_history: 0, opening_balance_review: 0 });
      const walletAudit = {
        playerReconciliation,
        playerReconciliationTotal: playerReconciliation.length,
        playerMismatchCount,
        playerReviewCount,
        playerMissingWalletCount,
        playerStatusCounts,
        playerReconciliationNote: "Per-player differences are read-only review flags. Old wallet activity before complete ledger tracking may cause a residual; do not treat a residual alone as proof of missing money.",
        walletCount,
        activeWalletCount,
        legacyFallbackCount,
        overlappingWalletCount,
        overlappingBalanceMismatchCount,
        activeWalletBalanceTotal: Math.round(activeWalletBalanceTotal * 100) / 100,
        legacyOnlyBalanceTotal: Math.round(legacyOnlyBalanceTotal * 100) / 100,
        totalBalance: Math.round(walletBalanceTotal * 100) / 100,
        negativeBalanceCount,
        invalidBalanceCount,
        ledgerCredits,
        ledgerDebits,
        ledgerNet,
        openingOrLegacyDifference: Math.round((walletBalanceTotal - ledgerNet) * 100) / 100,
        checkedAt: Date.now(),
        note: "Read-only comparison. Opening balances and historical ledger entries before tracking may create a residual; this is not proof of a discrepancy."
      };
      return json({
        ok: true, totals, walletAudit: { ...walletAudit, ledgerIntegrity, duplicateWalletTransactions }, entries: entries.slice(0, 20000),
        totalEntries, lifetimeEntryCount: lifetimeEntries.length, latestLedgerEntryAt,
        ledgerStatus: lifetimeEntries.length ? "recorded" : "empty",
        truncated, archiveRangeLoaded: entries !== ledger
      });
    }
    if (url.pathname === "/admin-wallet-opening-preview") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const walletStoreKey = demoMode ? "demoWallets" : "wallets";
      const legacyWalletStoreKey = demoMode ? "wallets" : "demoWallets";
      const activeWallets = await this.state.storage.get(walletStoreKey) || {};
      const legacyWallets = await this.state.storage.get(legacyWalletStoreKey) || {};
      const recentLedger = await this.state.storage.get("platformLedger") || [];
      const archiveMap = await this.state.storage.list({ prefix: "platformLedgerArchive:" });
      const archivedLedger = [...archiveMap.values()].flatMap(value => Array.isArray(value) ? value : []);
      const lifetimeLedger = mergePlatformLedgerEntries(archivedLedger, recentLedger);
      const ledgerByPlayer = aggregatePlayerWalletLedger(lifetimeLedger);
      const ids = new Set([...Object.keys(activeWallets), ...Object.keys(legacyWallets), ...ledgerByPlayer.keys()]);
      const rows = [];
      let totalBalance = 0, candidateOpeningTotal = 0, existingCount = 0, invalidCount = 0;
      let negativeBalanceCount = 0, overlapMismatchCount = 0, negativeOpeningCount = 0;
      for (const playerId of ids) {
        const hasActive = Object.prototype.hasOwnProperty.call(activeWallets, playerId);
        const hasLegacy = Object.prototype.hasOwnProperty.call(legacyWallets, playerId);
        const wallet = hasActive ? activeWallets[playerId] : legacyWallets[playerId];
        const balance = Number(wallet?.balance);
        const ledger = ledgerByPlayer.get(String(playerId)) || { credits: 0, debits: 0, entries: 0 };
        const ledgerNet = Math.round((Number(ledger.credits || 0) - Number(ledger.debits || 0)) * 100) / 100;
        const hasOpening = Number.isFinite(Number(wallet?.ledgerOpeningBalance));
        const opening = hasOpening ? Math.round(Number(wallet.ledgerOpeningBalance) * 100) / 100 : null;
        const candidate = Number.isFinite(balance) ? Math.round((balance - ledgerNet) * 100) / 100 : null;
        let status = "ready";
        if (!wallet || !Number.isFinite(balance)) { status = "invalid_wallet"; invalidCount++; }
        else if (balance < -0.01) { status = "negative_wallet"; negativeBalanceCount++; }
        else if (hasOpening) { status = "already_recorded"; existingCount++; }
        else if (hasActive && hasLegacy && Number.isFinite(Number(legacyWallets[playerId]?.balance)) && Math.abs(balance - Number(legacyWallets[playerId].balance)) > 0.01) { status = "overlapping_wallet_mismatch"; overlapMismatchCount++; }
        else if (candidate < -0.01) { status = "negative_opening_balance"; negativeOpeningCount++; }
        if (Number.isFinite(balance)) totalBalance += balance;
        if (candidate !== null && !hasOpening) candidateOpeningTotal += candidate;
        rows.push({ playerId: String(playerId), balance: Number.isFinite(balance) ? Math.round(balance * 100) / 100 : null, ledgerNet, openingBalance: opening, candidateOpeningBalance: candidate, ledgerEntryCount: Number(ledger.entries || 0), status, store: hasActive ? walletStoreKey : legacyWalletStoreKey });
      }
      rows.sort((a,b)=>a.status.localeCompare(b.status)||a.playerId.localeCompare(b.playerId,undefined,{numeric:true}));
      const blockers = invalidCount + negativeBalanceCount + overlapMismatchCount + negativeOpeningCount;
      return json({
        ok: true, readOnly: true, mode: "simulated", checkedAt: Date.now(),
        walletCount: rows.length, totalBalance: Math.round(totalBalance * 100) / 100,
        candidateOpeningTotal: Math.round(candidateOpeningTotal * 100) / 100,
        existingCount, invalidCount, negativeBalanceCount, overlapMismatchCount, negativeOpeningCount,
        readyCount: rows.filter(row => row.status === "ready").length,
        blockerCount: blockers, rows,
        note: "Preview only. No wallet values or opening balances were changed. Review every candidate before any baseline is recorded."
      });
    }
    if (url.pathname === "/admin-deposit-reconciliation") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const requests = await this.state.storage.get("depositRequests") || [];
      const walletStoreKey = demoMode ? "demoWallets" : "wallets";
      const wallets = await this.state.storage.get(walletStoreKey) || {};
      const recentLedger = await this.state.storage.get("platformLedger") || [];
      const archiveMap = await this.state.storage.list({ prefix: "platformLedgerArchive:" });
      const archivedLedger = [...archiveMap.values()].flatMap(value => Array.isArray(value) ? value : []);
      const ledger = mergePlatformLedgerEntries(archivedLedger, recentLedger);
      const audit = reconcileDepositFinancialRecords(requests, wallets, ledger);
      const recentReviews = await this.state.storage.get("depositAuditReviews") || [];
      const reviewArchiveMap = await this.state.storage.list({ prefix: "depositAuditReviewArchive:" });
      const archivedReviews = [...reviewArchiveMap.values()].flatMap(value => Array.isArray(value) ? value : []);
      const reviewMap = new Map();
      for (const review of [...archivedReviews, ...recentReviews]) {
        const key = String(review?.id || [review?.requestId, review?.issue, review?.reviewedAt].join(":"));
        if (!reviewMap.has(key)) reviewMap.set(key, review);
      }
      const auditReviews = [...reviewMap.values()].sort((a,b)=>Number(b.reviewedAt||0)-Number(a.reviewedAt||0));
      return json({ ok: true, ...audit, ledgerEntriesChecked: ledger.length, requestCount: requests.length, auditReviews: auditReviews.slice(0,300), auditReviewsTotal: auditReviews.length, checkedAt: Date.now(), readOnly: true, demoMode: Boolean(demoMode), note: "Read-only comparison of internal simulated records. Wallet history may be capped; older missing wallet transactions are reported separately. This does not verify bank payment." });
    }
    if (url.pathname === "/admin-deposit-audit-review") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const requestId = String(body.requestId || "").trim().slice(0, 240);
      const issue = String(body.issue || "").trim().slice(0, 100);
      const note = String(body.note || "").trim().slice(0, 500);
      const resolution = String(body.resolution || "investigating").trim();
      const allowedIssues = new Set(["duplicate_deposit_request_id","deposit_wallet_missing","deposit_wallet_player_mismatch","missing_deposit_wallet_transaction","duplicate_deposit_wallet_transaction","deposit_wallet_transaction_type_mismatch","deposit_wallet_transaction_amount_mismatch","deposit_wallet_balance_delta_mismatch","deposit_wallet_reference_mismatch","missing_deposit_ledger_event","duplicate_deposit_ledger_event","deposit_ledger_amount_mismatch","deposit_ledger_player_mismatch","deposit_ledger_reference_mismatch","deposit_ledger_method_mismatch","deposit_ledger_balance_delta_mismatch","unexpected_deposit_wallet_transaction","unexpected_deposit_ledger_event","orphan_deposit_ledger_event"]);
      if (!requestId || !allowedIssues.has(issue) || !["investigating","resolved_no_change"].includes(resolution) || note.length < 5) return json({ error: "Request ID፣ Audit Issue፣ የመፍትሄ ሁኔታ እና ቢያንስ 5 ፊደል ማብራሪያ ያስገቡ።" }, 400);
      const result = await this.state.storage.transaction(async txn => {
        const requests = await txn.get("depositRequests") || [];
        const linkedRequest = requests.find(item => String(item?.id || "") === requestId);
        if (!linkedRequest && issue !== "orphan_deposit_ledger_event") return { error: "Deposit request not found." };
        const reviews = await txn.get("depositAuditReviews") || [];
        const record = { id: crypto.randomUUID(), requestId, playerId: String(linkedRequest?.playerId || body.playerId || ""), issue, note, resolution, reviewedBy: userId, reviewedByName: userName, reviewedAt: Date.now(), mode: "simulated", status: "reviewed" };
        const activity = await appendAdminActivityInTransaction(txn, { adminId: userId, adminName: userName, action: "deposit_audit_reviewed", requestId, auditReviewId: record.id, auditIssue: issue, resolution, reason: note, reviewerRole: "admin", mode: "simulated" });
        record.activityId = activity.id;
        record.activityAt = activity.at;
        reviews.unshift(record);
        const overflow = reviews.slice(1000);
        if (overflow.length) {
          const month = new Date(record.reviewedAt).toISOString().slice(0,7);
          const archiveKey = "depositAuditReviewArchive:" + month;
          const archived = await txn.get(archiveKey) || [];
          const ids = new Set(archived.map(item => String(item?.id || "")));
          for (const item of overflow) if (!ids.has(String(item?.id || ""))) archived.push(item);
          await txn.put(archiveKey, archived);
        }
        await txn.put("depositAuditReviews", reviews.slice(0,1000));
        return { ok: true, record };
      });
      return json(result, result.error ? 409 : 200);
    }
    if (url.pathname === "/admin-wallet-audit-integrity") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const rows = await this.state.storage.get("adminWalletAdjustmentAudit") || [];
      const integrity = await verifyWalletAdjustmentAudit(rows);
      return json({ ok: true, integrity, totalEntries: rows.length, checkedAt: Date.now() });
    }
    if (url.pathname === "/admin-wallet-migration") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const storeKey = String(body.store || "demoWallets");
      if (!["wallets", "demoWallets"].includes(storeKey)) return json({ error: "Invalid wallet store." }, 400);
      const migrationKey = "walletMigration:v1:" + storeKey;
      const action = String(body.action || "status");
      const result = await this.state.storage.transaction(async txn => {
        let state = await txn.get(migrationKey);
        if (action === "status") return { ok: true, store: storeKey, state: state || { status: "not_started" } };
        if (action === "start") {
          if (state && ["running", "copied", "verified"].includes(state.status)) return { ok: true, store: storeKey, state, resumed: true };
          const wallets = await txn.get(storeKey) || {};
          state = {
            schemaVersion: 1, status: "running", cursor: "",
            sourceCountAtStart: Object.keys(wallets).length,
            copiedCount: 0, startedAt: Date.now(), updatedAt: Date.now()
          };
          await txn.put(migrationKey, state);
          return { ok: true, store: storeKey, state, resumed: false };
        }
        if (action === "batch") {
          if (!state || !["running", "copied"].includes(state.status)) return { error: "Migration has not been started." };
          const wallets = await txn.get(storeKey) || {};
          const ids = Object.keys(wallets).sort().filter(id => id > String(state.cursor || "")).slice(0, 50);
          for (const id of ids) await txn.put("walletRecord:v1:" + storeKey + ":" + id, wallets[id]);
          const nextCursor = ids.length ? ids[ids.length - 1] : String(state.cursor || "");
          const hasMore = Object.keys(wallets).some(id => id > nextCursor);
          state = {
            ...state, cursor: nextCursor,
            copiedCount: Number(state.copiedCount || 0) + ids.length,
            status: hasMore ? "running" : "copied",
            updatedAt: Date.now()
          };
          await txn.put(migrationKey, state);
          return { ok: true, store: storeKey, batchCount: ids.length, hasMore, state };
        }
        if (action === "verify") {
          if (!state || !["copied", "verified"].includes(state.status)) return { error: "Complete all copy batches before verification." };
          const wallets = await txn.get(storeKey) || {};
          let checkedCount = 0, missingCount = 0, mismatchCount = 0;
          for (const [id, wallet] of Object.entries(wallets)) {
            const mirrored = await txn.get("walletRecord:v1:" + storeKey + ":" + id);
            checkedCount++;
            if (mirrored === undefined) missingCount++;
            else if (JSON.stringify(mirrored) !== JSON.stringify(wallet)) mismatchCount++;
          }
          const ok = missingCount === 0 && mismatchCount === 0 && checkedCount === Object.keys(wallets).length;
          state = { ...state, status: ok ? "verified" : "needs_review", verifiedAt: Date.now(), checkedCount, missingCount, mismatchCount, updatedAt: Date.now() };
          await txn.put(migrationKey, state);
          return { ok, store: storeKey, state, readCutover: false };
        }
        return { error: "Unknown migration action." };
      });
      return json(result, result.error ? 409 : 200);
    }
    if (url.pathname === "/admin-ledger-migration") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const action = String(body.action || "status");
      const migrationKey = "platformLedgerMigration:v1";
      const result = await this.state.storage.transaction(async txn => {
        let state = await txn.get(migrationKey);
        const getSources = async () => {
          const archives = await txn.list({ prefix: "platformLedgerArchive:" });
          return [...[...archives.keys()].sort(), "platformLedger"];
        };
        const uniqueRows = rows => {
          const byIdentity = new Map();
          for (const entry of Array.isArray(rows) ? rows : []) {
            const identity = platformLedgerShadowIdentity(entry);
            if (identity && !byIdentity.has(identity)) byIdentity.set(identity, entry);
          }
          return [...byIdentity.entries()].sort((a, b) => a[0].localeCompare(b[0]));
        };
        if (action === "status") return { ok: true, state: state || { status: "not_started" } };
        if (action === "start") {
          if (state && ["running", "copied", "verifying", "verified"].includes(state.status)) return { ok: true, state, resumed: true };
          const sourceKeys = await getSources();
          let sourceCountAtStart = 0;
          for (const key of sourceKeys) {
            const rows = await txn.get(key);
            if (Array.isArray(rows)) sourceCountAtStart += rows.length;
          }
          state = {
            schemaVersion: 2, status: "running", sourceKeys,
            sourceIndex: 0, sourceCursor: "",
            sourceCountAtStart, copiedCount: 0, duplicateSourceCount: 0,
            verifySourceIndex: 0, verifySourceCursor: "",
            checkedCount: 0, missingCount: 0, mismatchCount: 0, duplicateEntryCount: 0,
            startedAt: Date.now(), updatedAt: Date.now()
          };
          await txn.put(migrationKey, state);
          return { ok: true, state, resumed: false };
        }
        if (action === "batch") {
          if (!state || !["running", "copied"].includes(state.status)) return { error: "Ledger migration has not been started." };
          if (state.status === "copied") return { ok: true, batchCount: 0, hasMore: false, state };
          let sourceIndex = Number(state.sourceIndex) || 0;
          let sourceCursor = String(state.sourceCursor || "");
          let batchCount = 0, copiedCount = 0, duplicateSourceCount = 0;
          while (batchCount < 50 && sourceIndex < state.sourceKeys.length) {
            const rows = await txn.get(state.sourceKeys[sourceIndex]);
            const candidates = uniqueRows(rows).filter(([identity]) => identity > sourceCursor);
            if (!candidates.length) { sourceIndex++; sourceCursor = ""; continue; }
            for (const [identity, entry] of candidates) {
              if (batchCount >= 50) break;
              batchCount++;
              sourceCursor = identity;
              const key = "platformLedgerRecord:v1:" + encodeURIComponent(identity);
              const existing = await txn.get(key);
              if (existing === undefined) { await txn.put(key, entry); copiedCount++; }
              else if (JSON.stringify(existing) !== JSON.stringify(entry)) duplicateSourceCount++;
            }
            if (batchCount < 50) { sourceIndex++; sourceCursor = ""; }
          }
          const hasMore = sourceIndex < state.sourceKeys.length;
          state = {
            ...state, sourceIndex, sourceCursor,
            copiedCount: Number(state.copiedCount || 0) + copiedCount,
            duplicateSourceCount: Number(state.duplicateSourceCount || 0) + duplicateSourceCount,
            status: hasMore ? "running" : "copied", updatedAt: Date.now()
          };
          await txn.put(migrationKey, state);
          return { ok: true, batchCount, copiedCount, duplicateSourceCount, hasMore, state };
        }
        if (action === "verify") {
          if (!state || !["copied", "verifying", "verified", "needs_review"].includes(state.status)) return { error: "Complete all ledger copy batches before verification." };
          let sourceIndex = Number(state.verifySourceIndex) || 0;
          let sourceCursor = String(state.verifySourceCursor || "");
          let checkedCount = Number(state.checkedCount) || 0;
          let missingCount = Number(state.missingCount) || 0;
          let mismatchCount = Number(state.mismatchCount) || 0;
          let duplicateEntryCount = Number(state.duplicateEntryCount) || 0;
          let batchCount = 0;
          while (batchCount < 50 && sourceIndex < state.sourceKeys.length) {
            const rows = await txn.get(state.sourceKeys[sourceIndex]);
            if (!sourceCursor) duplicateEntryCount += Math.max(0, (Array.isArray(rows) ? rows.length : 0) - uniqueRows(rows).length);
            const candidates = uniqueRows(rows).filter(([identity]) => identity > sourceCursor);
            if (!candidates.length) { sourceIndex++; sourceCursor = ""; continue; }
            for (const [identity, entry] of candidates) {
              if (batchCount >= 50) break;
              batchCount++; checkedCount++; sourceCursor = identity;
              const mirrored = await txn.get("platformLedgerRecord:v1:" + encodeURIComponent(identity));
              if (mirrored === undefined) missingCount++;
              else if (JSON.stringify(mirrored) !== JSON.stringify(entry)) mismatchCount++;
            }
            if (batchCount < 50) { sourceIndex++; sourceCursor = ""; }
          }
          const hasMore = sourceIndex < state.sourceKeys.length;
          const ok = !hasMore && missingCount === 0 && mismatchCount === 0;
          state = {
            ...state, verifySourceIndex: sourceIndex, verifySourceCursor: sourceCursor,
            checkedCount, missingCount, mismatchCount, duplicateEntryCount,
            status: hasMore ? "verifying" : ok ? "verified" : "needs_review",
            verifiedAt: hasMore ? null : Date.now(), updatedAt: Date.now()
          };
          await txn.put(migrationKey, state);
          return { ok: hasMore || ok, hasMore, batchCount, state, readCutover: false };
        }
        return { error: "Unknown ledger migration action." };
      });
      return json(result, result.error ? 409 : 200);
    }

    if (url.pathname === "/admin-wallet-audit") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const adminId = String(body.adminId || "").trim().toLowerCase();
      const playerId = String(body.playerId || "").trim().toLowerCase();
      const action = String(body.action || "").trim().toLowerCase();
      const from = body.from ? new Date(String(body.from) + "T00:00:00").getTime() : 0;
      const to = body.to ? new Date(String(body.to) + "T23:59:59.999").getTime() : Infinity;
      if ((body.from && !Number.isFinite(from)) || (body.to && !Number.isFinite(to)) || from > to) return json({ error: "የቀን ማጣሪያው ትክክል አይደለም።" }, 400);
      const rows = await this.state.storage.get("adminWalletAdjustmentAudit") || [];
      const filtered = rows.filter(entry =>
        (!adminId || String(entry.adminId || "").toLowerCase().includes(adminId)) &&
        (!playerId || String(entry.playerId || "").toLowerCase().includes(playerId)) &&
        (!action || String(entry.action || "").toLowerCase() === action) &&
        Number(entry.createdAt || 0) >= from && Number(entry.createdAt || 0) <= to
      ).sort((a,b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
      return json({ ok: true, total: filtered.length, entries: filtered.slice(0, 5000), truncated: filtered.length > 5000 });
    }
    if (url.pathname === "/admin-wallet") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const targetId = String(body.playerId || "").trim();
      const action = String(body.action || "");
      const amount = Math.round(Number(body.amount) * 100) / 100;
      const operationId = String(body.operationId || "");
      const reason = String(body.reason || "").trim().slice(0, 240);
      if (!/^\d{4,20}$/.test(targetId) || !["get", "add", "subtract"].includes(action)) return json({ error: "የተጫዋች ID ወይም ተግባር ትክክል አይደለም።" }, 400);
      if (action !== "get" && !demoMode) return json({ error: "Wallet ማስተካከያ በሙከራ ሁኔታ ብቻ ይፈቀዳል።" }, 403);
      if (action !== "get" && (!Number.isFinite(amount) || amount <= 0 || amount > 1000000 || !/^[a-f0-9-]{36}$/i.test(operationId) || reason.length < 5)) return json({ error: "መጠን፣ Operation ID እና ቢያንስ 5 ፊደል ያለው ምክንያት ያስገቡ።" }, 400);
      const result = await this.state.storage.transaction(async txn => {
        const walletStoreKey = demoMode ? "demoWallets" : "wallets";
        const wallets = await txn.get(walletStoreKey) || {};
        const processedOps = await txn.get("adminWalletOperations") || {};
        const now = Date.now();
        // Financial operation IDs must remain reserved permanently. Expiring
        // these records could let a delayed retry apply the same wallet change twice.
        const operationFingerprint = { playerId: targetId, action, amount, reason };
        const previousOperation = action !== "get" ? processedOps[operationId] : null;
        if (previousOperation) {
          const previousFingerprint = previousOperation.fingerprint;
          if (previousFingerprint &&
              (previousFingerprint.playerId !== targetId ||
               previousFingerprint.action !== action ||
               previousFingerprint.amount !== amount ||
               previousFingerprint.reason !== reason)) {
            return { error: "ይህ Operation ID ለሌላ የWallet ተግባር ተጠቅሟል።" };
          }
          const replayWallet = wallets[targetId] || { balance: 0, transactions: [] };
          const auditRows = await txn.get("adminWalletAdjustmentAudit") || [];
          const replayAudit = auditRows.find(entry => entry.operationId === operationId) || null;
          return { ...(previousOperation.response || previousOperation), transactions: replayWallet.transactions || [], adjustment: replayAudit };
        }
        const wallet = wallets[targetId] || { balance: 0, transactions: [] };
        if (action === "get") { const adjustments = await txn.get("adminWalletAdjustmentAudit") || []; return { ok: true, playerId: targetId, balance: wallet.balance || 0, transactions: wallet.transactions || [], adjustments: adjustments.filter(entry => entry.playerId === targetId).slice(0, 100) }; }
        const balanceBefore = Math.round((Number(wallet.balance) || 0) * 100) / 100;
        const delta = action === "add" ? amount : -amount;
        const next = Math.round((balanceBefore + delta) * 100) / 100;
        if (next < 0) return { error: "በWallet ውስጥ በቂ ቀሪ ሂሳብ የለም።" };
        wallet.balance = next;
        wallet.transactions = [{
          id: operationId,
          type: action === "add" ? "admin_adjustment" : "withdraw",
          amount,
          note: reason,
          reason,
          balanceBefore,
          balanceAfter: next,
          adminId: userId,
          adminName: userName,
          operationId,
          createdAt: now
        }, ...(wallet.transactions || [])].slice(0, 1000);
        wallets[targetId] = wallet;
        await persistWalletMap(txn, walletStoreKey, wallets, [targetId]);
        const ledgerEntry = {
          id: operationId,
          type: action === "add" ? "admin_wallet_credit" : "admin_wallet_debit",
          mode: demoMode ? "simulated" : "live",
          amount,
          playerId: targetId,
          adminId: userId,
          adminName: userName,
          reason,
          balanceBefore,
          balanceAfter: next,
          createdAt: now
        };
        await appendPlatformLedger(txn, ledgerEntry);
        const auditEntry = buildWalletAdjustmentAuditEntry({ operationId, playerId: targetId, action, amount, adminId: userId, adminName: userName, reason, balanceBefore, balanceAfter: next, createdAt: now });
        const adjustmentAudit = await txn.get("adminWalletAdjustmentAudit") || [];
        auditEntry.previousHash = adjustmentAudit[0]?.hash || "GENESIS";
        auditEntry.hash = await createWalletAuditHash(auditEntry);
        adjustmentAudit.unshift(auditEntry);
        await txn.put("adminWalletAdjustmentAudit", adjustmentAudit.slice(0, 5000));
        const response = { ok: true, playerId: targetId, balance: wallet.balance, balanceBefore, balanceAfter: next, transactions: wallet.transactions, adjustment: auditEntry };
        processedOps[operationId] = {
          fingerprint: operationFingerprint,
          response: { ok: true, playerId: targetId, balance: wallet.balance, balanceBefore, balanceAfter: next },
          createdAt: now
        };
        await txn.put("adminWalletOperations", processedOps);
        return response;
      });
      if (result.ok && action !== "get") await appendAdminActivity(this.state.storage, { adminId: userId, adminName: userName, action: action === "add" ? "demo_wallet_credit" : "demo_wallet_debit", targetPlayerId: targetId, amount, reason, balanceBefore: result.balanceBefore, balanceAfter: result.balanceAfter, operationId, mode: "simulated", note: reason });
      return json(result, result.error ? 409 : 200);
    }
    if (url.pathname === "/review-deposit") {
      const requestId = String(body.id || "");
      const decision = String(body.decision || "");
      const reason = String(body.reason || "").trim().slice(0, 160);
      if (!requestId || !["accept", "reject"].includes(decision)) return json({ error: "Invalid review request." }, 400);
      const result = await this.state.storage.transaction(async txn => {
        const agents = await txn.get("agents") || {};
        const isAdmin = userId === this.adminId();
        const assignments = await txn.get("agentCustomers") || {};
        const requests = await txn.get("depositRequests") || [];
        const idx = requests.findIndex(r => r.id === requestId);
        if (idx < 0) return { error: "ጥያቄው አልተገኘም።" };
        const req = requests[idx];
        const authorizationError = financeReviewAuthorizationError(userId, req, assignments, agents, this.adminId());
        if (authorizationError) return { error: authorizationError };
        if (!canTransitionWithdrawal(req.status, "review")) return { error: "ጥያቄው አስቀድሞ ተመልሷል።" };
        const referenceKey = String(req.method || "").toLowerCase() + ":" + String(req.normalizedReference || String(req.reference || "").toLowerCase().replace(/\s+/g, ""));
        const referenceIndex = await txn.get("depositReferenceIndex") || {};
        const indexedReference = referenceIndex[referenceKey];
        if (decision === "accept" && indexedReference && indexedReference.requestId !== req.id) return { error: "ይህ Reference ቁጥር በሌላ ጥያቄ ተጠቅሟል።" };
        const walletStoreKey = demoMode ? "demoWallets" : "wallets";
        const wallets = await txn.get(walletStoreKey) || {};
        const wallet = wallets[req.playerId] || { balance: 0, transactions: [] };
        const balanceBefore = Math.round((Number(wallet.balance) || 0) * 100) / 100;
        const balanceAfter = decision === "accept"
          ? Math.round((balanceBefore + Number(req.amount || 0)) * 100) / 100
          : balanceBefore;
        const reviewedAt = Date.now();
        if (decision === "accept") {
          wallet.balance = balanceAfter;
          wallet.transactions = [{
            id: req.id, type: "deposit", amount: req.amount,
            reference: req.reference || "", balanceBefore, balanceAfter,
            note: req.method + " deposit accepted", reviewedBy: userId,
            reviewedAt, createdAt: reviewedAt, mode: demoMode ? "simulated" : "live"
          }, ...(wallet.transactions || [])].slice(0, 1000);
          wallets[req.playerId] = wallet;
          await persistWalletMap(txn, walletStoreKey, wallets, [req.playerId]);
          await appendPlatformLedger(txn, {
            id: "deposit-accepted-" + req.id, type: "deposit_accepted",
            mode: demoMode ? "simulated" : "live", playerId: req.playerId,
            requestId: req.id, amount: req.amount, method: req.method,
            reference: req.reference || "", balanceBefore, balanceAfter,
            reviewedBy: userId, createdAt: reviewedAt
          });
        }
        let commissionFields = {};
        if (decision === "accept" && !demoMode) {
          const rateValue = await txn.get("agentCommissionRate");
          const appliedRate = Number.isFinite(Number(rateValue)) ? Number(rateValue) : 0;
          // If an unapproved request was reassigned, commission follows the current review owner.
          // Otherwise retain the agent captured when the request was created.
          const assignedAgentId = req.reviewAgentId || req.agentId || assignments[String(req.playerId)]?.agentId || null;
          commissionFields = {
            agentId: assignedAgentId ? String(assignedAgentId) : null,
            commissionRateApplied: appliedRate,
            commissionAmount: assignedAgentId ? Math.round(Number(req.amount || 0) * appliedRate) / 100 : 0
          };
        }
        if (decision === "accept" && commissionFields.agentId && commissionFields.commissionAmount > 0) {
          await appendPlatformLedger(txn, { id: `agent-commission-accrued-${req.id}`, requestId: req.id, type: "agent_commission_accrued", playerId: req.playerId, agentId: commissionFields.agentId, amount: commissionFields.commissionAmount, createdAt: reviewedAt });
        }
        requests[idx] = { ...req, ...commissionFields, status: decision === "accept" ? "accepted" : "rejected", reviewedAt, reviewedBy: userId, reviewerName: userName, reviewerRole: isAdmin ? "admin" : "agent", reviewReason: reason, balanceBefore, balanceAfter, walletUpdated: decision === "accept" };
        const history = await txn.get("agentApprovalHistory") || [];
        const assignmentAtReview = (await txn.get("agentCustomers") || {})[String(req.playerId)] || {};
        const assignedAgentIdAtReview = String(req.reviewAgentId || req.agentId || assignmentAtReview.agentId || "");
        const agentAtReview = (await txn.get("agents") || {})[assignedAgentIdAtReview];
        history.unshift({ id: crypto.randomUUID(), requestId: req.id, type: "deposit", method: req.method || "", playerId: req.playerId, playerName: req.playerName, amount: req.amount, decision, assignedAgentId: assignedAgentIdAtReview || null, assignedAgentName: agentAtReview?.name || (assignedAgentIdAtReview ? "Agent " + assignedAgentIdAtReview : "Unassigned"), reviewerId: userId, reviewerName: userName, reviewerRole: isAdmin ? "admin" : "agent", reason, at: reviewedAt });
        await txn.put("agentApprovalHistory", history.slice(0, 1000));
        if (decision === "reject") { if (indexedReference?.requestId === req.id) delete referenceIndex[referenceKey]; }
        else referenceIndex[referenceKey] = { requestId: req.id, status: "accepted" };
        await txn.put("depositReferenceIndex", referenceIndex);
        await txn.put("depositRequests", requests);
        await appendAdminActivityInTransaction(txn, {
          adminId: userId, adminName: userName,
          action: "deposit_request_" + decision,
          targetPlayerId: req.playerId,
          amount: req.amount,
          requestId: req.id,
          method: req.method,
          reviewerRole: isAdmin ? "admin" : "agent",
          balanceBefore, balanceAfter,
          reference: req.reference || "",
          reason
        });
        return { ok: true, request: requests[idx], balance: balanceAfter, balanceBefore, balanceAfter };
      });
      return json(result, result.error ? 409 : 200);
    }
    if (url.pathname === "/withdraw-request") {
      if (!demoMode) return json({ error: "Demo የWithdrawal ጥያቄዎች በLive ሁኔታ አይፈቀዱም።" }, 403);
      const methodName = String(body.method || "");
      const amount = Math.round(Number(body.amount) * 100) / 100;
      const account = String(body.account || "").trim().slice(0, 32);
      const accountName = String(body.accountName || "").trim().slice(0, 80);
      const demoMethods = new Set(["DEMO-TELEBIRR", "DEMO-CBEBIRR", "DEMO-CBE", "TELEBIRR", "CBEBIRR", "CBE", "Points"]);
      const phoneAccount = /^\+?[0-9][0-9\s-]{7,19}$/;
      const bankAccount = /^[0-9]{8,24}$/;
      const validAccount = ["DEMO-CBE", "CBE"].includes(methodName)
        ? bankAccount.test(account.replace(/\s/g, ""))
        : phoneAccount.test(account);
      if (!demoMethods.has(methodName) || !isValidWithdrawalAmount(amount) || accountName.length < 2 || !validAccount) {
        return json({ error: "የክፍያ ዘዴ፣ ሙሉ ስም፣ ትክክለኛ ስልክ/የባንክ ቁጥር እና ከ0 በላይ እስከ 5,000 ብር ያስገቡ።" }, 400);
      }
      const result = await this.state.storage.transaction(async txn => {
        const requests = await txn.get("withdrawalRequests") || [];
        if (requests.some(r => r.playerId === userId && ["pending", "approved_pending_payout"].includes(r.status))) return { error: "አንድ ያልተጠናቀቀ Withdrawal ጥያቄ አስቀድሞ አለዎት። ክፍያው ወይም ግምገማው እስኪጠናቀቅ ይጠብቁ።" };
        const walletStoreKey = demoMode ? "demoWallets" : "wallets";
        const wallets = await txn.get(walletStoreKey) || {};
        const wallet = wallets[userId] || { balance: 0, transactions: [] };
        const balance = Math.round((Number(wallet.balance) || 0) * 100) / 100;
        const withdrawableBalance = getWithdrawableBalance(wallet, requests, userId);
        if (withdrawableBalance < amount) {
          return { error: "Deposit ወይም ሌላ የWallet ብር ሳይሆን በBingo ያሸነፉት የሚወጣ ብር ብቻ ነው። የሚወጣ የWinning Balance በቂ አይደለም።" };
        }
        if (balance < amount) return { error: "በWallet ውስጥ በቂ ቀሪ ብር የለም።" };
        wallet.withdrawableBalance = Math.round((withdrawableBalance - amount) * 100) / 100;
        wallet.balance = Math.round((balance - amount) * 100) / 100;
        const id = crypto.randomUUID();
        wallet.transactions = [{ id, type: "withdrawal_pending", amount, note: "Withdrawal ጥያቄ በAdmin ግምገማ ላይ", createdAt: Date.now() }, ...(wallet.transactions || [])].slice(0, 1000);
        wallets[userId] = wallet;
        const assignments = await txn.get("agentCustomers") || {};
        const request = { id, playerId: userId, playerName: userName, method: methodName, amount, account, accountName, withdrawableDeducted: true, balanceAfterRequest: wallet.balance, agentId: assignments[userId]?.agentId || null, status: "pending", createdAt: Date.now() };
        await persistWalletMap(txn, walletStoreKey, wallets, [userId]);
        await txn.put("withdrawalRequests", retainFinancialRequests([request, ...requests]));
        await appendPlatformLedger(txn, { id: crypto.randomUUID(), type: "withdrawal_pending", mode: demoMode ? "simulated" : "live", playerId: userId, requestId: id, amount, method: methodName, createdAt: Date.now() });
        return { ok: true, request, balance: wallet.balance };
      });
      return json(result, result.error ? 409 : 200);
    }
    if (url.pathname === "/review-withdrawal") {
      const requestId = String(body.id || "");
      const decision = String(body.decision || "");
      const reason = String(body.reason || "").trim().slice(0, 160);
      if (!requestId || !["accept", "reject"].includes(decision)) return json({ error: "የጥያቄው ምርጫ ትክክል አይደለም።" }, 400);
      const result = await this.state.storage.transaction(async txn => {
        const agents = await txn.get("agents") || {};
        const isAdmin = userId === this.adminId();
        const assignments = await txn.get("agentCustomers") || {};
        const requests = await txn.get("withdrawalRequests") || [];
        const idx = requests.findIndex(r => r.id === requestId);
        if (idx < 0) return { error: "ጥያቄው አልተገኘም።" };
        const req = requests[idx];
        const authorizationError = financeReviewAuthorizationError(userId, req, assignments, agents, this.adminId());
        if (authorizationError) return { error: authorizationError };
        if (req.status !== "pending") return { error: "ጥያቄው አስቀድሞ ተመልሷል።" };
        const walletStoreKey = demoMode ? "demoWallets" : "wallets";
        const wallets = await txn.get(walletStoreKey) || {};
        const wallet = wallets[req.playerId] || { balance: 0, transactions: [] };
        const reviewedAt = Date.now();
        if (decision === "reject") {
          const refundBalances = calculateWithdrawalRefundBalances(wallet, req, requests);
          wallet.balance = refundBalances.balance;
          if (refundBalances.withdrawableBalance !== undefined) {
            wallet.withdrawableBalance = refundBalances.withdrawableBalance;
          }
          const refundTransaction = {
            id: req.id,
            type: "withdrawal_refund",
            amount: req.amount,
            note: "Withdrawal ተከልክሏል — ተመላሽ",
            reviewedBy: userId,
            reviewedAt,
            createdAt: reviewedAt
          };
          // Replace the original pending transaction instead of showing two rows
          // with the same request ID in the player's wallet history.
          const existingIndex = (wallet.transactions || []).findIndex(t => t.id === req.id);
          wallet.transactions = existingIndex >= 0
            ? wallet.transactions.map((t, i) => i === existingIndex ? refundTransaction : t).slice(0, 1000)
            : [refundTransaction, ...(wallet.transactions || [])].slice(0, 100);
        } else {
          const existing = (wallet.transactions || []).some(t => t.id === req.id);
          wallet.transactions = existing
            ? wallet.transactions.map(t => t.id === req.id ? { ...t, type: demoMode ? "withdraw" : "withdrawal_approved", reviewedBy: userId, reviewedAt, note: demoMode ? "Withdrawal በDemo ተፈቅዷል፤ እውነተኛ ብር አይከፈልም።" : "Withdrawal ጸድቋል፤ የእጅ ክፍያ እስኪፈጸም ይጠብቁ።" } : t)
            : [{ id: req.id, type: demoMode ? "withdraw" : "withdrawal_approved", amount: req.amount, note: demoMode ? "Withdrawal በDemo ተፈቅዷል፤ እውነተኛ ብር አይከፈልም።" : "Withdrawal ጸድቋል፤ የእጅ ክፍያ እስኪፈጸም ይጠብቁ።", reviewedBy: userId, reviewedAt, createdAt: req.createdAt || reviewedAt }, ...(wallet.transactions || [])].slice(0, 1000);
        }
        wallets[req.playerId] = wallet;
        await persistWalletMap(txn, walletStoreKey, wallets, [req.playerId]);
        if (decision === "reject") {
          await appendPlatformLedger(txn, { id: crypto.randomUUID(), type: "withdrawal_refunded", mode: demoMode ? "simulated" : "live", playerId: req.playerId, requestId: req.id, amount: req.amount, pendingDelta: -req.amount, method: req.method, reviewedBy: userId, createdAt: reviewedAt });
        } else {
          await appendPlatformLedger(txn, { id: crypto.randomUUID(), type: demoMode ? "withdrawal_accepted" : "withdrawal_approved_pending_payout", mode: demoMode ? "simulated" : "live", playerId: req.playerId, requestId: req.id, amount: req.amount, pendingDelta: -req.amount, method: req.method, reviewedBy: userId, createdAt: reviewedAt });
        }
        const assignmentAtReview = assignments[String(req.playerId)] || {};
        const assignedAgentIdAtReview = String(req.reviewAgentId || req.agentId || assignmentAtReview.agentId || "");
        requests[idx] = {
          ...req,
          ...(decision === "accept" && assignedAgentIdAtReview ? { agentId: assignedAgentIdAtReview } : {}),
          status: decision === "accept" ? (demoMode ? "accepted" : "approved_pending_payout") : "rejected",
          reviewedAt, reviewedBy: userId, reviewerName: userName,
          reviewerRole: isAdmin ? "admin" : "agent", reviewReason: reason
        };
        const history = await txn.get("agentApprovalHistory") || [];
        const agentAtReview = (await txn.get("agents") || {})[assignedAgentIdAtReview];
        history.unshift({ id: crypto.randomUUID(), requestId: req.id, type: "withdrawal", method: req.method || "", playerId: req.playerId, playerName: req.playerName, amount: req.amount, decision, assignedAgentId: assignedAgentIdAtReview || null, assignedAgentName: agentAtReview?.name || (assignedAgentIdAtReview ? "Agent " + assignedAgentIdAtReview : "Unassigned"), reviewerId: userId, reviewerName: userName, reviewerRole: isAdmin ? "admin" : "agent", reason, at: reviewedAt });
        await txn.put("agentApprovalHistory", history.slice(0, 1000));
        await txn.put("withdrawalRequests", requests);
        await appendAdminActivityInTransaction(txn, {
          adminId: userId, adminName: userName,
          action: "withdrawal_request_" + decision,
          targetPlayerId: req.playerId,
          amount: req.amount,
          requestId: req.id,
          method: req.method,
          reviewerRole: isAdmin ? "admin" : "agent",
          reason,
          mode: "simulated"
        });
        return { ok: true, request: requests[idx], balance: wallet.balance || 0 };
      });
      return json(result, result.error ? 409 : 200);
    }
    if (url.pathname === "/admin-withdrawal-reconciliation") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const result = await this.state.storage.transaction(txn => buildWithdrawalReconciliationInTransaction(txn, demoMode, this.adminId()));
      const recentAuditReviews = await this.state.storage.get("withdrawalAuditReviews") || [];
      const archiveMap = await this.state.storage.list({ prefix: "withdrawalAuditReviewArchive:" });
      const archivedAuditReviews = [...archiveMap.values()].flatMap(value => Array.isArray(value) ? value : []);
      const reviewMap = new Map();
      for (const review of [...archivedAuditReviews, ...recentAuditReviews]) {
        const identity = String(review?.id || [review?.requestId, review?.reviewedAt, review?.reviewedBy].join(":"));
        if (!reviewMap.has(identity)) reviewMap.set(identity, review);
      }
      const allAuditReviews = [...reviewMap.values()].sort((a, b) => Number(b.reviewedAt || 0) - Number(a.reviewedAt || 0));
      const auditSnapshots = await getWithdrawalAuditSnapshots(this.state.storage);
      return json({ ...result, auditReviews: allAuditReviews.slice(0, 200), auditReviewsTotal: allAuditReviews.length, auditSnapshots: auditSnapshots.slice(0, 30), auditSnapshotsTotal: auditSnapshots.length });
    }
    if (url.pathname === "/admin-withdrawal-audit-snapshot") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const result = await this.state.storage.transaction(async txn => {
        const audit = await buildWithdrawalReconciliationInTransaction(txn, demoMode, userId);
        const snapshot = {
          id: crypto.randomUUID(), checkedAt: audit.checkedAt, checkedBy: userId,
          checkedByName: userName, mode: "simulated", checkedRequests: audit.checkedRequests,
          ledgerEntriesChecked: audit.ledgerEntriesChecked, walletHistoryNotRetained: audit.walletHistoryNotRetained, mismatchCount: audit.mismatchCount,
          ledgerMismatchCount: audit.ledgerMismatchCount, walletMismatchCount: audit.walletMismatchCount,
          activityMismatchCount: audit.activityMismatchCount, auditReviewMismatchCount: audit.auditReviewMismatchCount,
          truncated: audit.truncated, mismatches: audit.mismatches
        };
        const current = await txn.get("withdrawalAuditSnapshots") || [];
        current.unshift(snapshot);
        const overflow = current.slice(100);
        if (overflow.length) {
          const month = new Date(snapshot.checkedAt).toISOString().slice(0, 7);
          const archiveKey = "withdrawalAuditSnapshotArchive:" + month;
          const archived = await txn.get(archiveKey) || [];
          const ids = new Set(archived.map(item => String(item?.id || "")));
          for (const item of overflow) if (!ids.has(String(item?.id || ""))) archived.push(item);
          await txn.put(archiveKey, archived);
        }
        await txn.put("withdrawalAuditSnapshots", current.slice(0, 100));
        await appendAdminActivityInTransaction(txn, {
          adminId: userId, adminName: userName, action: "withdrawal_audit_snapshot_saved",
          reason: "Withdrawal reconciliation snapshot saved", snapshotId: snapshot.id,
          mismatchCount: snapshot.mismatchCount, mode: "simulated"
        });
        return { ok: true, snapshot };
      });
      return json(result, result.error ? 409 : 200);
    }
    if (url.pathname === "/admin-withdrawal-audit-review") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const requestId = String(body.requestId || "").trim().slice(0, 240);
      const issue = String(body.issue || "").trim().slice(0, 100);
      const note = String(body.note || "").trim().slice(0, 500);
      const resolution = String(body.resolution || "investigating").trim();
      const operationId = String(body.operationId || "").trim();
      const allowedIssues = new Set([
        "withdrawal_wallet_missing", "missing_wallet_transaction", "duplicate_wallet_transaction",
        "wallet_transaction_type_mismatch", "wallet_transaction_amount_mismatch",
        "missing_admin_activity", "duplicate_admin_activity", "unexpected_admin_activity",
        "missing_withdrawal_ledger_event", "duplicate_withdrawal_ledger_event",
        "ledger_amount_mismatch", "duplicate_active_withdrawal_requests",
        "unexpected_withdrawal_ledger_event"
      ]);
      if (!requestId || !allowedIssues.has(issue) ||
          !["investigating", "resolved_no_change", "wallet_adjustment_recorded"].includes(resolution) ||
          note.length < 5) {
        return json({ error: "Request ID፣ ትክክለኛ Audit Issue፣ የመፍትሄ ሁኔታ እና ቢያንስ 5 ፊደል ማብራሪያ ያስገቡ።" }, 400);
      }
      if (resolution === "wallet_adjustment_recorded" && !/^[a-f0-9-]{36}$/i.test(operationId)) {
        return json({ error: "የተፈጸመው Wallet Adjustment Operation ID ያስገቡ።" }, 400);
      }
      if (resolution !== "wallet_adjustment_recorded" && operationId) {
        return json({ error: "Operation ID ለWallet Adjustment መፍትሄ ብቻ ይፈቀዳል።" }, 400);
      }
      const result = await this.state.storage.transaction(async txn => {
        const requests = await txn.get("withdrawalRequests") || [];
        const requestIds = [...new Set(requestId.split(",").map(value => value.trim()).filter(Boolean))];
        const matchedRequests = requestIds.map(id => requests.find(item => String(item.id) === id)).filter(Boolean);
        if (!requestIds.length || matchedRequests.length !== requestIds.length) {
          return { error: "Withdrawal request not found." };
        }
        const playerIds = [...new Set(matchedRequests.map(item => String(item.playerId || "")))];
        if (playerIds.length !== 1 || !playerIds[0]) {
          return { error: "የተመረጡት Withdrawal ጥያቄዎች አንድ ተጫዋች መሆን አለባቸው።" };
        }
        let linkedAdjustment = null;
        if (resolution === "wallet_adjustment_recorded") {
          const operations = await txn.get("adminWalletOperations") || {};
          const adjustmentAudit = await txn.get("adminWalletAdjustmentAudit") || [];
          const linkCheck = await verifyWithdrawalAuditAdjustmentLink(operationId, playerIds[0], operations, adjustmentAudit);
          linkedAdjustment = linkCheck.adjustment;
          if (!linkCheck.ok) {
            return { error: "የተጠቀሰው Wallet Adjustment አልተገኘም፣ Hash አልተረጋገጠም ወይም ከWithdrawal ተጫዋች ጋር አይዛመድም።" };
          }
        }
        const records = await txn.get("withdrawalAuditReviews") || [];
        const record = {
          id: crypto.randomUUID(), requestId, playerId: playerIds[0], issue, note,
          resolution, operationId: operationId || null,
          adjustmentAmount: linkedAdjustment ? linkedAdjustment.amount : null,
          reviewedBy: userId, reviewedByName: userName, reviewedAt: Date.now(),
          mode: "simulated", status: "reviewed"
        };
        records.unshift(record);
        const overflow = records.slice(1000);
        if (overflow.length) {
          const month = new Date(record.reviewedAt).toISOString().slice(0, 7);
          const archiveKey = "withdrawalAuditReviewArchive:" + month;
          const archived = await txn.get(archiveKey) || [];
          const archivedIds = new Set(archived.map(item => String(item?.id || "")));
          for (const item of overflow) {
            if (!archivedIds.has(String(item?.id || ""))) archived.push(item);
          }
          await txn.put(archiveKey, archived);
        }
        await txn.put("withdrawalAuditReviews", records.slice(0, 1000));
        await appendAdminActivityInTransaction(txn, {
          adminId: userId, adminName: userName,
          action: "withdrawal_audit_reviewed",
          requestId, auditIssue: issue, resolution, operationId: operationId || null,
          reason: note, reviewerRole: "admin", mode: "simulated"
        });
        return { ok: true, record };
      });
      return json(result, result.error ? 409 : 200);
    }
    if (url.pathname === "/confirm-withdrawal-paid") {
      if (userId !== this.adminId()) return json({ error: "Admin access required." }, 403);
      const requestId = String(body.id || "");
      if (!requestId) return json({ error: "Withdrawal request ID is required." }, 400);
      const result = await this.state.storage.transaction(async txn => {
        const requests = await txn.get("withdrawalRequests") || [];
        const idx = requests.findIndex(r => r.id === requestId);
        if (idx < 0) return { error: "Withdrawal request not found." };
        const req = requests[idx];
        if (!canTransitionWithdrawal(req.status, "confirm_paid")) return { error: "Only an approved, unpaid withdrawal can be marked as paid." };
        const paidAt = Date.now();
        requests[idx] = { ...req, status: "paid", paidAt, paidBy: userId, paidByName: userName };
        const walletStoreKey = demoMode ? "demoWallets" : "wallets";
        const wallets = await txn.get(walletStoreKey) || {};
        const wallet = wallets[req.playerId] || { balance: 0, transactions: [] };
        const exists = (wallet.transactions || []).some(t => t.id === req.id);
        wallet.transactions = exists
          ? wallet.transactions.map(t => t.id === req.id ? { ...t, type: "withdraw", paidBy: userId, paidByName: userName, paidAt, note: "Withdrawal ሂደት ተጠናቋል።" } : t).slice(0, 1000)
          : [{ id: req.id, type: "withdraw", amount: req.amount, paidBy: userId, paidByName: userName, paidAt, note: "Withdrawal ሂደት ተጠናቋል።", createdAt: paidAt }, ...(wallet.transactions || [])].slice(0, 100);
        wallets[req.playerId] = wallet;
        await persistWalletMap(txn, walletStoreKey, wallets, [req.playerId]);
        await txn.put("withdrawalRequests", requests);
        await appendPlatformLedger(txn, { id: crypto.randomUUID(), type: "withdrawal_accepted", mode: demoMode ? "simulated" : "live", playerId: req.playerId, requestId: req.id, amount: req.amount, pendingDelta: -req.amount, pendingAlreadyReleased: true, method: req.method, reviewedBy: req.reviewedBy || null, paidBy: userId, paidByName: userName, createdAt: paidAt });
        await appendAdminActivityInTransaction(txn, {
          adminId: userId, adminName: userName,
          action: "withdrawal_marked_paid",
          targetPlayerId: req.playerId,
          amount: req.amount,
          requestId: req.id,
          method: req.method,
          reviewerRole: "admin",
          mode: demoMode ? "simulated" : "live",
          reason: demoMode ? "Simulated withdrawal completion" : "Admin confirmed payout"
        });
        return { ok: true, request: requests[idx] };
      });
      return json(result, result.error ? 409 : 200);
    }
    if (url.pathname === "/delete-account") {
      const result = await this.state.storage.transaction(async (txn) => {
        const g = await this.gameInTransaction(txn);
        const hasCardsInActiveRound = ["countdown", "playing", "paused"].includes(g.phase) &&
          Object.values(g.cards || {}).some(ownerId => String(ownerId) === userId);
        if (hasCardsInActiveRound) {
          return { error: "You cannot delete your account while your cards are in an active or paused round. Wait until the round finishes." };
        }
        const depositRequests = await txn.get("depositRequests") || [];
        const withdrawalRequests = await txn.get("withdrawalRequests") || [];
        const hasPendingFinancialRequest = hasUnresolvedFinancialRequest(depositRequests, withdrawalRequests, userId);
        if (hasPendingFinancialRequest) {
          return { error: "Resolve all pending deposit or withdrawal requests before deleting your account." };
        }
        const wallets = await txn.get("wallets") || {};
        const walletBalance = Number(wallets[userId]?.balance) || 0;
        if (walletBalance > 0) {
          return { error: "Please resolve your remaining wallet balance before deleting your account." };
        }
        for (const [cardId, ownerId] of Object.entries(g.cards || {})) {
          if (String(ownerId) === userId) delete g.cards[cardId];
        }
        delete g.players[userId];
        g.winners = (g.winners || []).filter(w => String(w.playerId) !== userId);
        g.winner = g.winners[0] || null;
        const winnerHistory = (await txn.get("winnersHistory") || [])
          .filter(w => String(w.playerId) !== userId);
        const gamesHistory = (await txn.get("gamesHistory") || []).map(item => ({
          ...item,
          players: (item.players || []).filter(p => String(p.playerId) !== userId),
          winners: (item.winners || []).filter(w => String(w.playerId) !== userId)
        })).filter(item => item.players.length > 0);
        await txn.put("game", g);
        await txn.put("winnersHistory", winnerHistory);
        await txn.put("gamesHistory", gamesHistory);
        return { ok: true };
      });
      return json({ ...result, message: result.error ? undefined : "BINGO PRO account data deleted." }, result.error ? 409 : 200);
    }
    if (url.pathname === "/join") {
      const gameHours = getAddisAbabaGameHours(Date.now());
      if (!gameHours.isOpen) return json({ error: "የጨዋታ ሰዓት አሁን ተዘግቷል። በየቀኑ ከጠዋቱ 2:00 እስከ ከሰዓቱ 4:00 ይከፈታል።", gameHours: { opensAt: gameHours.opensAt, closesAt: gameHours.closesAt, nextOpenAt: gameHours.nextOpenAt } }, 423);
      const result = await this.state.storage.transaction(async (txn) => {
        const g = await this.gameInTransaction(txn);
        if (g.roundType === "scheduled_free") return { error: "Free-game cards are already registered for this round." };
        const currentOwned = Object.keys(g.cards).filter(card => g.cards[card] === userId).map(Number);
        const currentPlayer = g.players?.[userId] || {};
        const plan = prepareCardJoin(body.cardIds, currentOwned, g.cards, g.phase, userId, currentPlayer.paidCardIds);
        if (plan.error) return plan;
        const { newCards, charge } = plan;
        const wallets = demoMode ? (await txn.get("demoWallets") || {}) : (await txn.get("wallets") || {});
        const wallet = wallets[userId] || { balance: 0, transactions: [] };
        if (demoMode) await removeLegacyOpeningCredit(txn, wallet, userId);
        const balance = Math.round((Number(wallet.balance) || 0) * 100) / 100;
        if (balance < charge) return { error: `በቂ Balance የለም። ለ${newCards.length} ካርድ ${charge} ETB ያስፈልጋል።`, required: charge, balance };
        for (const card of newCards) g.cards[String(card)] = userId;
        if (charge > 0) {
          wallet.balance = Math.round((balance - charge) * 100) / 100;
          wallet.transactions = [{ id: crypto.randomUUID(), type: demoMode ? "demo_card_purchase" : "card_purchase", amount: charge, note: demoMode ? "DEMO card fee; test credits only" : `Bingo card fee: ${newCards.length} × 10 ETB (2 ETB service fee + 8 ETB prize pool per card)`, createdAt: Date.now() }, ...(wallet.transactions || [])].slice(0, 1000);
          wallets[userId] = wallet;
          g.prizePool = Math.round(((Number(g.prizePool) || 0) + newCards.length * 8) * 100) / 100;
          await appendPlatformLedger(txn, {
            id: crypto.randomUUID(), type: "card_sale", playerId: userId, cards: newCards,
            grossAmount: charge, prizeContribution: newCards.length * 8,
            serviceFee: newCards.length * 2, mode: demoMode ? "simulated" : "live",
            createdAt: Date.now()
          });
          if (!demoMode) await persistWalletMap(txn, "wallets", wallets, [userId]);
          else await persistWalletMap(txn, "demoWallets", wallets, [userId]);
        }
        const paidCardIds = [...new Set([...(plan.paidOwned || []), ...newCards])];
        const bonusCardIds = Array.isArray(currentPlayer.bonusCardIds) ? currentPlayer.bonusCardIds.map(Number).filter(n => g.cards[String(n)] === userId) : [];
        let bonusCardId = null;
        if (paidCardIds.length === 5 && bonusCardIds.length === 0) {
          bonusCardId = pickAvailableBonusCard(Object.keys(g.cards).map(Number));
          if (bonusCardId !== null) {
            g.cards[String(bonusCardId)] = userId;
            bonusCardIds.push(bonusCardId);
            // Record the free reward for Admin reporting without creating a wallet debit.
            await appendPlatformLedger(txn, {
              id: crypto.randomUUID(), type: "bonus_card_awarded", playerId: userId,
              cards: [bonusCardId], grossAmount: 0, prizeContribution: 0, serviceFee: 0,
              mode: demoMode ? "simulated" : "live", isFree: true,
              createdAt: Date.now(), note: "Free bonus card awarded after five paid cards"
            });
          }
        }
        g.players[userId] = {
          ...currentPlayer, name: userName,
          cards: Object.keys(g.cards).filter(k => g.cards[k] === userId).map(Number),
          paidCardIds, bonusCardIds
        };
        if (g.phase === "waiting") { g.phase = "countdown"; g.countdownEndsAt = Date.now() + 3e4; }
        await txn.put("game", g);
        return { ok: true, game: g, charged: charge, balance: wallet.balance ?? balance, bonusCardId };
      });
      if (result.error) return json(result, result.status || 409);
      await this.reconcileAlarm();
      return json({
        ...result,
        game: this.publicGame(result.game, userId)
      });
    }
    if (url.pathname === "/start") {
      const gameHours = getAddisAbabaGameHours(Date.now());
      if (!gameHours.isOpen) return json({ error: "የጨዋታ ሰዓት ተዘግቷል። ዙሩ በሚቀጥለው የመክፈቻ ሰዓት ይቀጥላል።", gameHours: { opensAt: gameHours.opensAt, closesAt: gameHours.closesAt, nextOpenAt: gameHours.nextOpenAt } }, 423);
      const result = await this.state.storage.transaction(async (txn) => {
        const g = await this.gameInTransaction(txn);
        if (g.phase === "playing") {
          return { ok: true, game: g };
        }
        if (g.phase !== "countdown" || !g.countdownEndsAt || Date.now() < g.countdownEndsAt) {
          return {
            error: "The 30-second card selection countdown is still running."
          };
        }
        g.phase = "playing";
        g.startedAt = Date.now();
        g.nextDrawAt = Date.now() + this.interval();
        g.countdownEndsAt = null;
        await txn.put("game", g);
        return { ok: true, game: g };
      });
      if (result.error) return json(result, 409);
      await this.reconcileAlarm();
      return json({ ...result, game: this.publicGame(result.game, userId) });
    }
    if (url.pathname === "/leave") {
      const ids = Array.isArray(body.cardIds) ? [...new Set(body.cardIds.map(Number))] : [];
      const result = await this.state.storage.transaction(async (txn) => {
        const g = await this.gameInTransaction(txn);
        if (g.roundType === "scheduled_free") return { error: "Free-game cards cannot be removed during this round." };
        if (!["waiting", "countdown"].includes(g.phase)) return { error: "Cards cannot be removed after the game starts." };
        const currentPlayer = g.players?.[userId] || {};
        const owned = Object.keys(g.cards).filter(card => g.cards[card] === userId).map(Number);
        const paidBefore = Array.isArray(currentPlayer.paidCardIds) ? currentPlayer.paidCardIds.map(Number) : owned;
        const bonusBefore = Array.isArray(currentPlayer.bonusCardIds) ? currentPlayer.bonusCardIds.map(Number) : [];
        const removed = ids.filter(card => owned.includes(card));
        const removedPaid = removed.filter(card => paidBefore.includes(card));
        for (const card of removed) delete g.cards[String(card)];
        const paidRemaining = paidBefore.filter(card => !removedPaid.includes(card) && g.cards[String(card)] === userId);
        let bonusRemaining = bonusBefore.filter(card => !removed.includes(card) && g.cards[String(card)] === userId);
        if (paidRemaining.length < 5) {
          for (const card of bonusRemaining) delete g.cards[String(card)];
          bonusRemaining = [];
        } else if (!bonusRemaining.length) {
          const replacementBonusCard = pickAvailableBonusCard(Object.keys(g.cards).map(Number));
          if (replacementBonusCard !== null) {
            g.cards[String(replacementBonusCard)] = userId;
            bonusRemaining.push(replacementBonusCard);
          }
        }
        if (removedPaid.length) {
          const wallets = demoMode ? (await txn.get("demoWallets") || {}) : (await txn.get("wallets") || {});
          const wallet = wallets[userId] || { balance: 0, transactions: [] };
          const refund = calculateCardRemovalRefund(removedPaid);
          wallet.balance = Math.round(((Number(wallet.balance) || 0) + refund) * 100) / 100;
          wallet.transactions = [{ id: crypto.randomUUID(), type: demoMode ? "demo_card_refund" : "card_refund", amount: refund, note: demoMode ? "DEMO card refund; test credits only" : `Bingo card removal refund: ${removedPaid.length} × 10 ETB`, createdAt: Date.now() }, ...(wallet.transactions || [])].slice(0, 1000);
          wallets[userId] = wallet;
          g.prizePool = Math.max(0, Math.round(((Number(g.prizePool) || 0) - removedPaid.length * 8) * 100) / 100);
          await appendPlatformLedger(txn, {
            id: crypto.randomUUID(), type: "card_refund", playerId: userId, cards: removedPaid,
            grossAmount: -(removedPaid.length * 10), prizeContribution: -(removedPaid.length * 8),
            serviceFee: -(removedPaid.length * 2), mode: demoMode ? "simulated" : "live",
            createdAt: Date.now()
          });
          if (!demoMode) await persistWalletMap(txn, "wallets", wallets, [userId]);
          else await persistWalletMap(txn, "demoWallets", wallets, [userId]);
        }
        const remaining = Object.keys(g.cards).filter(k => g.cards[k] === userId).map(Number);
        if (remaining.length) g.players[userId] = { ...currentPlayer, name: userName, cards: remaining, paidCardIds: paidRemaining, bonusCardIds: bonusRemaining };
        else delete g.players[userId];
        if (!Object.keys(g.cards).length) { g.phase = "waiting"; g.countdownEndsAt = null; }
        await txn.put("game", g);
        return { ok: true, game: g, refundedPaidCards: removedPaid.length };
      });
      if (result.error) return json(result, 409);
      await this.reconcileAlarm();
      return json({ ...result, game: this.publicGame(result.game, userId) });
    }
    if (url.pathname === "/pause") {
      const now = Date.now();
      const result = await this.state.storage.transaction(async txn => {
        const g = await this.gameInTransaction(txn);
        if (g.phase !== "playing") return { error: "Only an active round can be paused." };
        g.pausedRemainingMs = remainingDrawDelay(g.nextDrawAt, now, this.interval());
        delete g.nextDrawAt;
        g.phase = "paused";
        g.pausedAt = now;
        await txn.put("game", g);
        return { ok: true, game: g };
      });
      if (result.error) return json(result, 409);
      await this.reconcileAlarm();
      await appendAdminActivity(this.state.storage, { adminId: userId, adminName: userName, action: "game_pause", roundId: result.game.roundId || null });
      return json({ ok: true, game: this.publicGame(result.game, userId) });
    }
    if (url.pathname === "/resume") {
      const result = await this.state.storage.transaction(async txn => {
        const g = await this.gameInTransaction(txn);
        if (g.phase !== "paused") return { error: "The round is not paused." };
        const remainingMs = Number.isFinite(Number(g.pausedRemainingMs))
          ? Math.max(0, Number(g.pausedRemainingMs))
          : this.interval();
        g.phase = "playing";
        g.pausedAt = null;
        g.nextDrawAt = nextDrawDeadline(Date.now(), remainingMs);
        delete g.pausedRemainingMs;
        await txn.put("game", g);
        return { ok: true, game: g, remainingMs };
      });
      if (result.error) return json(result, 409);
      await this.reconcileAlarm();
      await appendAdminActivity(this.state.storage, { adminId: userId, adminName: userName, action: "game_resume", roundId: result.game.roundId || null });
      return json({ ok: true, game: this.publicGame(result.game, userId) });
    }
    if (url.pathname === "/reset") {
      const g = await this.state.storage.transaction(async txn => {
        const previous = await this.gameInTransaction(txn);
        if (Object.keys(previous.players || {}).length && !previous.historyRecorded) {
          const games = await txn.get("gamesHistory") || [];
          const record = {
            id: previous.roundId || String(previous.createdAt || Date.now()),
            roundId: previous.roundId || null,
            roundNumber: previous.roundNumber || null,
            startedAt: previous.phase === "playing" || previous.phase === "paused" || previous.phase === "finished" ? (previous.startedAt || previous.createdAt || null) : null,
            finishedAt: Date.now(),
            endedByAdmin: true,
            phaseAtReset: previous.phase,
            players: Object.entries(previous.players || {}).map(([playerId, p]) => ({
              playerId, name: p.name || "Player", cards: Object.values(previous.cards || {}).filter(ownerId => String(ownerId) === String(playerId)).length
            })),
            calledCount: (previous.calledNumbers || []).length,
            winners: Array.isArray(previous.winners) ? previous.winners : (previous.winner ? [previous.winner] : []),
            roundType: previous.roundType || "normal",
            scheduledSlot: previous.scheduledSlot || null,
            scheduledDate: previous.scheduledDate || null,
            scheduledAt: previous.scheduledAt || null,
            freePrizeAmount: previous.freePrizeAmount || 0,
            sourceRoundId: previous.sourceRoundId || null
          };
          await txn.put("gamesHistory", retainHistory([record, ...games]));
        }
        const next = this.newGame(await this.nextRoundNumber(txn));
        await txn.put("game", next);
        return next;
      });
      await this.reconcileAlarm();
      await appendAdminActivity(this.state.storage, { adminId: userId, adminName: userName, action: "game_reset", roundId: g.roundId || null });
      return json({
        ok: true,
        game: g,
        winnersHistory: await this.history(),
        gamesHistory: await this.gamesHistory()
      });
    }
    return json({ error: "Not found" }, 404);
  }

  async alarm() {
    await this.enqueueDueFreeGames();
    // alarm() runs independently from fetch(), so define the wallet mode in this scope too.
    const liveMoneyAuthorized = String(this.env.DEMO_MODE ?? "true").toLowerCase() === "false" &&
      String(this.env.LICENSE_APPROVED ?? "").toLowerCase() === "true" &&
      String(this.env.LIVE_MONEY_ENABLED ?? "").toLowerCase() === "true";
    const demoMode = !liveMoneyAuthorized;
    const g = await this.game();

    // ዙሩ ከተጠናቀቀ ከ5 ሰከንድ በኋላ አዲስ ዙር
    if (g.phase === "finished") {
      const now = Date.now();
      const restartAt = Number(g.restartAt) || (now + 5e3);
      const transition = await this.state.storage.transaction(async txn => {
        const current = await txn.get("game");
        if (!current || current.phase !== "finished" || current.roundId !== g.roundId) return "stale";
        if (!current.historyRecorded) {
          const games = await txn.get("gamesHistory") || [];
          const record = {
            id: current.roundId || String(current.createdAt || now),
            roundId: current.roundId || null,
            roundNumber: current.roundNumber || null,
            startedAt: current.startedAt || null,
            finishedAt: now,
            players: Object.entries(current.players || {}).map(([playerId, p]) => ({
              playerId, name: p.name || "Player", cards: Object.values(current.cards || {}).filter(ownerId => String(ownerId) === String(playerId)).length
            })),
            calledCount: (current.calledNumbers || []).length,
            winners: Array.isArray(current.winners) ? current.winners : (current.winner ? [current.winner] : []),
            roundType: current.roundType || "normal",
            scheduledSlot: current.scheduledSlot || null,
            scheduledDate: current.scheduledDate || null,
            scheduledAt: current.scheduledAt || null,
            freePrizeAmount: current.freePrizeAmount || 0,
            sourceRoundId: current.sourceRoundId || null
          };
          await txn.put("gamesHistory", retainHistory([record, ...games]));
          current.historyRecorded = true;
        }
        if (!current.restartAt) current.restartAt = restartAt;
        if (current.restartAt > now) {
          await txn.put("game", current);
          return { restartAt: current.restartAt };
        }
        const freeGame = await this.startQueuedFreeGameInTransaction(txn, current, now);
        if (freeGame) return { next: true, freeGame: true };
        if (current.roundType === "scheduled_free") {
          await txn.delete("freeGameSourceSnapshot");
        }
        const next = this.newGame(await this.nextRoundNumber(txn));
        await txn.put("game", next);
        return { next: true };
      });
      if (transition === "stale") return;
      if (transition.restartAt || transition.next) {
        await this.reconcileAlarm();
      }
      return;
    }

    // A countdown that reaches closing time waits until the next opening.
    // An already-playing round is allowed to finish after closing.
    // የመጀመሪያ ቆጠራ
    if (g.phase === "countdown") {
      const countdownHours = getAddisAbabaGameHours(Date.now());
      if (!countdownHours.isOpen) {
        await this.state.storage.setAlarm(countdownHours.nextOpenAt);
        return;
      }
      const remaining2 = Number(g.countdownEndsAt) - Date.now();

      if (remaining2 > 0) {
        await this.reconcileAlarm();
        return;
      }

      const started = await this.state.storage.transaction(async txn => {
        const current = await txn.get("game");
        if (!current || current.phase !== "countdown" ||
            current.roundId !== g.roundId ||
            !sameDrawDeadline(current.countdownEndsAt, g.countdownEndsAt) ||
            Number(current.countdownEndsAt) > Date.now()) return false;
        current.phase = "playing";
        current.startedAt = Date.now();
        current.nextDrawAt = Date.now() + this.interval();
        current.countdownEndsAt = null;
        await txn.put("game", current);
        return true;
      });
      if (!started) return;
      await this.reconcileAlarm();
      return;
    }

    // Waiting and paused rounds do not hold expired scheduled free-game slots.
    // Their due slots are skipped; the next daily slot is scheduled normally.
    if (g.phase === "paused" || g.phase === "waiting") {
      await this.reconcileAlarm();
      return;
    }
    if (g.phase !== "playing") {
      await this.reconcileAlarm();
      return;
    }
    const scheduledDrawAt = Number(g.nextDrawAt);
    if (Number.isFinite(scheduledDrawAt) && scheduledDrawAt > Date.now()) {
      await this.reconcileAlarm();
      return;
    }

    const next = pickNextNumber(g.calledNumbers);

    if (next === null) {
      const finished = await this.state.storage.transaction(async txn => {
        const current = await txn.get("game");
        if (!current || current.phase !== "playing" || current.roundId !== g.roundId ||
            (current.calledNumbers || []).length !== (g.calledNumbers || []).length ||
            current.currentNumber !== g.currentNumber) return false;
        current.phase = "finished";
        delete current.nextDrawAt;
        current.restartAt = Date.now() + 5e3;
        await txn.put("game", current);
        return current.restartAt;
      });
      if (finished) await this.reconcileAlarm();
      return;
    }

    // Preserve the deadline used to authorize this draw before scheduling the next one.
    const expectedDrawAt = g.nextDrawAt;

    g.calledNumbers.push(next);
    g.currentNumber = next;

    // Automatically detect every winning card after each called number.
    // The first eligible call ends the round; cards completed on that same
    // call are all recorded as co-winners.
    const existingWinners = Array.isArray(g.winners) ? g.winners : (g.winner ? [g.winner] : []);
    const winnerCards = new Set(existingWinners.map(w => String(w.cardId)));
    const newlyWon = [];
    for (const [cardKey, ownerId] of Object.entries(g.cards || {})) {
      if (winnerCards.has(String(cardKey))) continue;
      const cardId = Number(cardKey);
      const pattern = checkWin(cardId, g.calledNumbers, this.winMode());
      if (!pattern) continue;
      const winner = {
        id: `${g.roundId || g.createdAt || Date.now()}-${ownerId}-${cardId}`,
        roundId: g.roundId || null,
        roundNumber: g.roundNumber || null,
        playerId: String(ownerId),
        name: g.players?.[ownerId]?.name || "Player",
        cardId,
        pattern,
        callsCount: g.calledNumbers.length,
        wonAt: Date.now()
      };
      newlyWon.push(winner);
      winnerCards.add(String(cardId));
    }
    let gamePersistedAtomically = false;
    if (newlyWon.length) {
      g.winners = [...existingWinners, ...newlyWon];
      g.winner = g.winners[0] || null;
      // Calculate card-level shares in cents, then commit wallet, game and history atomically.
      const payout = calculatePrizePayouts(getRoundPrizePool(g), newlyWon);
      const committed = await this.state.storage.transaction(async txn => {
        const currentGame = await txn.get("game");
        if (!currentGame || currentGame.phase !== "playing" ||
            currentGame.roundId !== g.roundId ||
            (currentGame.calledNumbers || []).length !== g.calledNumbers.length - 1 ||
            currentGame.currentNumber !== (g.calledNumbers.length > 1 ? g.calledNumbers[g.calledNumbers.length - 2] : null) ||
            !sameDrawDeadline(currentGame.nextDrawAt, expectedDrawAt)) {
          return false;
        }
        const wallets = demoMode
          ? (await txn.get("demoWallets") || {})
          : (await txn.get("wallets") || {});
        for (const [playerId, cents] of Object.entries(payout.payoutsByPlayer)) {
          const wallet = wallets[playerId] || { balance: 0, transactions: [] };
          const amount = cents / 100;
          wallet.balance = Math.round(((Number(wallet.balance) || 0) + amount) * 100) / 100;
          const priorWinTotal = Number.isFinite(Number(wallet.totalBingoWinnings))
            ? Number(wallet.totalBingoWinnings)
            : (wallet.transactions || []).filter(t => t.type === "bingo_prize")
                .reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
          const withdrawalHistory = await txn.get("withdrawalRequests") || [];
          const currentWithdrawable = getWithdrawableBalance(wallet, withdrawalHistory, playerId);
          wallet.totalBingoWinnings = Math.round((priorWinTotal + amount) * 100) / 100;
          wallet.withdrawableBalance = Math.round((currentWithdrawable + amount) * 100) / 100;
          wallet.transactions = [{
            id: `bingo-prize-${g.roundId}-${playerId}`,
            type: "bingo_prize", amount,
            note: (demoMode ? "DEMO prize only · " : "BINGO prize payout · ") + payout.paidWinners.filter(w => w.playerId === playerId).length + " winning card(s)",
            createdAt: Date.now()
          }, ...(wallet.transactions || [])].slice(0, 1000);
          wallets[playerId] = wallet;
        }
        await appendPlatformLedger(txn, {
          id: `bingo-prize-${g.roundId}`,
          requestId: g.roundId,
          type: "bingo_prize_paid",
          amount: Object.values(payout.payoutsByPlayer).reduce((sum, cents) => sum + cents, 0) / 100,
          winners: payout.paidWinners.map(w => ({ playerId: w.playerId, cardId: w.cardId, prize: w.prize })),
          roundId: g.roundId,
          mode: demoMode ? "simulated" : "live",
          createdAt: Date.now()
        });
        const saved = await txn.get("winnersHistory") || [];
        const ids = new Set(saved.map(w => w.id));
        const combined = retainHistory([...payout.paidWinners.filter(w => !ids.has(w.id)), ...saved]);
        const finishedGame = {
          ...g,
          winners: [...existingWinners, ...payout.paidWinners],
          winner: existingWinners[0] || payout.paidWinners[0] || null,
          prizePool: 0,
          phase: "finished",
          nextDrawAt: null,
          restartAt: Date.now() + 5e3
        };
        await persistWalletMap(txn, demoMode ? "demoWallets" : "wallets", wallets, Object.keys(payout.payoutsByPlayer || {}));
        await txn.put("winnersHistory", combined);
        await txn.put("game", finishedGame);
        return finishedGame;
      });
      if (!committed) return;
      Object.assign(g, committed);
      gamePersistedAtomically = true;
    }

    if (g.calledNumbers.length >= 75 && g.phase !== "finished") {
      g.phase = "finished";
      g.nextDrawAt = null;
      g.restartAt = Date.now() + 5e3;
    }

    if (g.phase === "playing") g.nextDrawAt = Date.now() + this.interval();

    if (!gamePersistedAtomically) {
      const saved = await this.state.storage.transaction(async txn => {
        const current = await txn.get("game");
        if (!current || current.phase !== "playing" ||
            current.roundId !== g.roundId ||
            (current.calledNumbers || []).length !== g.calledNumbers.length - 1 ||
            current.currentNumber !== (g.calledNumbers.length > 1 ? g.calledNumbers[g.calledNumbers.length - 2] : null) ||
            !sameDrawDeadline(current.nextDrawAt, expectedDrawAt)) return false;
        await txn.put("game", g);
        return true;
      });
      if (!saved) return;
    }

    if (g.phase === "playing") {
      await this.reconcileAlarm();
    } else if (g.restartAt) {
      await this.reconcileAlarm();
    }
  }
};

export { ETHIOPIAN_FREE_GAME_SLOTS, getEthiopianFreeGameSlots, getAddisAbabaGameHours, getRoundPrizePool, buildWithdrawalReconciliationInTransaction, getWithdrawalAuditSnapshots, authenticate, parseReferralInviterId, shouldAwardReferralBonus, BingoRoom, evaluateWin, makeCardGrid, checkWin, prepareCardJoin, calculatePrizePayouts, pickNextNumber, pickAvailableBonusCard, calculateCardRemovalRefund, remainingDrawDelay, nextDrawDeadline, sameDrawDeadline, retainFinancialRequests, summarizePlatformLedger, mergePlatformLedgerEntries, auditPlatformLedgerIntegrity, auditDuplicateWalletTransactions, aggregatePlayerWalletLedger, buildWalletAdjustmentAuditEntry, createWalletAuditHash, verifyWalletAdjustmentAudit, verifyWithdrawalAuditAdjustmentLink, addPlatformLedgerEntry, isAdminOnlyRouteAuthorized, isDemoMoneyRouteBlocked, isValidDepositAmount, isValidWithdrawalAmount, getWithdrawableBalance, calculateWithdrawalRefundBalances, financeReviewAuthorizationError, hasUnresolvedFinancialRequest, canTransitionWithdrawal, findDuplicateActiveWithdrawals, reconcileDepositFinancialRecords, reconcileWithdrawalWalletRecords, reconcileWithdrawalActivityRecords, reconcileWithdrawalLedgerRecords, reconcileWithdrawalAuditReviews, filterAgentAcceptedWithdrawals, reconcilePlayerWalletLedger, reconcileBingoPrizeRecords, reroutePendingAgentRequests, HISTORY_LIMIT, retainHistory, worker_default as default };



