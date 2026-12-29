import test from "node:test";
import assert from "node:assert/strict";
import { BingoRoom, isAdminOnlyRouteAuthorized } from "../worker.js";


test("admin-only route authorization fails closed without the Cloudflare secret", () => {
  assert.equal(isAdminOnlyRouteAuthorized("/admin-agents", "7838251296"), false);
  assert.equal(isAdminOnlyRouteAuthorized("/admin-agents", "7838251296", ""), false);
  assert.equal(isAdminOnlyRouteAuthorized("/admin-agents", "9999000011", "7838251296"), false);
  assert.equal(isAdminOnlyRouteAuthorized("/agent-inbox", "9999000011"), true);
});

test("all sensitive agent-management routes are restricted to the configured admin", () => {
  const adminId = "7838251296";
  const protectedRoutes = [
    "/admin-agent-assign",
    "/admin-agent-transfer-all",
    "/admin-agent-commission-rate",
    "/admin-agent-commission-payout"
  ];
  for (const route of protectedRoutes) {
    assert.equal(isAdminOnlyRouteAuthorized(route, adminId, adminId), true, `${route} should allow the admin`);
    assert.equal(isAdminOnlyRouteAuthorized(route, "9999000011", adminId), false, `${route} should reject a non-admin`);
    assert.equal(isAdminOnlyRouteAuthorized(route, "", adminId), false, `${route} should reject an unauthenticated identity`);
  }
  assert.equal(isAdminOnlyRouteAuthorized("/agent-inbox", "9999000011", adminId), true);
});

function makeRoom(seed) {
  const data = new Map(Object.entries(seed));
  const listByPrefix = async prefix => new Map(
    [...data.entries()].filter(([key]) => key.startsWith(prefix))
  );
  const storage = {
    async get(key) { return data.get(key); },
    async put(key, value) { data.set(key, value); },
    async delete(key) { return data.delete(key); },
    async list({ prefix = "" } = {}) { return listByPrefix(prefix); },
    async getAlarm() { return null; },
    async setAlarm() {},
    async deleteAlarm() {},
    async transaction(callback) {
      return callback({
        get: async key => data.get(key),
        put: async (key, value) => { data.set(key, value); },
        delete: async key => data.delete(key),
        list: async ({ prefix = "" } = {}) => listByPrefix(prefix)
      });
    }
  };
  return { room: new BingoRoom({ storage }, { DRAW_INTERVAL_MS: "4000", DEMO_MODE: "false", LICENSE_APPROVED: "true", LIVE_MONEY_ENABLED: "true", ADMIN_TELEGRAM_ID: "7838251296" }), data };
}

test("deposit approval records the exact agent reviewer in request and audit history", async () => {
  const mock = makeRoom({
    agents: { "12345678": { name: "Agent One", active: true } },
    agentCustomers: { "87654321": { agentId: "12345678" } },
    depositRequests: [{
      id: "dep-1", playerId: "87654321", playerName: "Customer",
      amount: 100, method: "Telebirr", reference: "TX-100",
      normalizedReference: "tx-100", status: "pending", createdAt: 1000,
      agentId: "12345678"
    }],
    depositReferenceIndex: {},
    wallets: { "87654321": { balance: 0, transactions: [] } },
    agentCommissionRate: 10
  });
  const response = await mock.room.fetch(new Request("https://bingo.test/review-deposit", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "12345678",
      "X-Verified-Telegram-Name": "Agent One"
    },
    body: JSON.stringify({ id: "dep-1", decision: "accept" })
  }));
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.request.reviewedBy, "12345678");
  assert.equal(result.request.reviewerName, "Agent One");
  assert.equal(result.request.reviewerRole, "agent");
  assert.equal(result.request.commissionAmount, 10);
  const history = mock.data.get("agentApprovalHistory");
  assert.equal(history.length, 1);
  assert.equal(history[0].reviewerId, "12345678");
  assert.equal(history[0].reviewerRole, "agent");
  assert.equal(mock.data.get("wallet:87654321").balance, 100);
});

test("admin agent approval history is restricted to the configured admin", async () => {
  const mock = makeRoom({
    agentApprovalHistory: [{ id: "audit-1", reviewerId: "12345678" }],
    agentManagementHistory: []
  });
  const agentResponse = await mock.room.fetch(new Request("https://bingo.test/admin-agent-history", {
    headers: { "X-Verified-Telegram-Id": "12345678" }
  }));
  assert.equal(agentResponse.status, 403);
  const adminResponse = await mock.room.fetch(new Request("https://bingo.test/admin-agent-history", {
    headers: { "X-Verified-Telegram-Id": "7838251296" }
  }));
  assert.equal(adminResponse.status, 200);
  const result = await adminResponse.json();
  assert.equal(result.history[0].reviewerId, "12345678");
});


test("agent cannot approve a deposit belonging to another agent's customer", async () => {
  const mock = makeRoom({
    agents: {
      "12345678": { name: "Agent One", active: true },
      "22223333": { name: "Agent Two", active: true }
    },
    agentCustomers: { "87654321": { agentId: "22223333" } },
    depositRequests: [{
      id: "dep-other", playerId: "87654321", amount: 100,
      method: "Telebirr", reference: "TX-OTHER", normalizedReference: "tx-other",
      status: "pending", agentId: "22223333"
    }],
    wallets: { "87654321": { balance: 0, transactions: [] } }
  });
  const response = await mock.room.fetch(new Request("https://bingo.test/review-deposit", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "12345678",
      "X-Verified-Telegram-Name": "Agent One"
    },
    body: JSON.stringify({ id: "dep-other", decision: "accept" })
  }));
  assert.equal(response.status, 409);
  assert.equal(mock.data.has("wallet:87654321"), false);
  assert.equal(mock.data.get("wallets")["87654321"].balance, 0);
  assert.equal(mock.data.get("depositRequests")[0].status, "pending");
});

test("repeated deposit approval cannot credit the wallet twice", async () => {
  const mock = makeRoom({
    agents: { "12345678": { name: "Agent One", active: true } },
    agentCustomers: { "87654321": { agentId: "12345678" } },
    depositRequests: [{
      id: "dep-once", playerId: "87654321", amount: 100,
      method: "Telebirr", reference: "TX-ONCE", normalizedReference: "tx-once",
      status: "pending", agentId: "12345678"
    }],
    depositReferenceIndex: {},
    wallets: { "87654321": { balance: 0, transactions: [] } },
    agentCommissionRate: 10
  });
  const request = () => mock.room.fetch(new Request("https://bingo.test/review-deposit", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "12345678",
      "X-Verified-Telegram-Name": "Agent One"
    },
    body: JSON.stringify({ id: "dep-once", decision: "accept" })
  }));
  const first = await request();
  assert.equal(first.status, 200);
  const second = await request();
  assert.equal(second.status, 409);
  assert.equal(mock.data.get("wallet:87654321").balance, 100);
  assert.equal(mock.data.get("agentApprovalHistory").length, 1);
});


test("agent cannot review another agent's withdrawal request", async () => {
  const mock = makeRoom({
    agents: {
      "12345678": { name: "Agent One", active: true },
      "22223333": { name: "Agent Two", active: true }
    },
    agentCustomers: { "87654321": { agentId: "22223333" } },
    withdrawalRequests: [{
      id: "wd-other", playerId: "87654321", playerName: "Customer",
      amount: 25, status: "pending", agentId: "22223333", createdAt: 1000
    }],
    wallets: { "87654321": { balance: 75, transactions: [{ id: "wd-other", type: "withdrawal_pending", amount: 25 }] } }
  });
  const response = await mock.room.fetch(new Request("https://bingo.test/review-withdrawal", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "12345678",
      "X-Verified-Telegram-Name": "Agent One"
    },
    body: JSON.stringify({ id: "wd-other", decision: "accept" })
  }));
  assert.equal(response.status, 409);
  assert.equal(mock.data.get("withdrawalRequests")[0].status, "pending");
  assert.equal(mock.data.has("wallet:87654321"), false);
  assert.equal(mock.data.get("wallets")["87654321"].balance, 75);
});

test("rejecting an assigned customer's withdrawal refunds once and records the reviewer", async () => {
  const mock = makeRoom({
    agents: { "12345678": { name: "Agent One", active: true } },
    agentCustomers: { "87654321": { agentId: "12345678" } },
    withdrawalRequests: [{
      id: "wd-refund", playerId: "87654321", playerName: "Customer",
      amount: 25, status: "pending", agentId: "12345678", createdAt: 1000
    }],
    wallets: { "87654321": { balance: 75, transactions: [{ id: "wd-refund", type: "withdrawal_pending", amount: 25 }] } }
  });
  const request = () => mock.room.fetch(new Request("https://bingo.test/review-withdrawal", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "12345678",
      "X-Verified-Telegram-Name": "Agent One"
    },
    body: JSON.stringify({ id: "wd-refund", decision: "reject", reason: "Demo review" })
  }));
  const first = await request();
  assert.equal(first.status, 200);
  const result = await first.json();
  assert.equal(result.request.reviewerRole, "agent");
  assert.equal(result.request.reviewedBy, "12345678");
  assert.equal(mock.data.get("wallet:87654321").balance, 100);
  assert.equal(mock.data.get("agentApprovalHistory").length, 1);
  const second = await request();
  assert.equal(second.status, 409);
  assert.equal(mock.data.get("wallet:87654321").balance, 100);
  assert.equal(mock.data.get("agentApprovalHistory").length, 1);
});


test("only admin can assign a registered customer to an active agent and assignment is audited", async () => {
  const seed = {
    agents: { "12345678": { id: "12345678", name: "Agent One", active: true } },
    registeredUsers: { "87654321": { id: "87654321", name: "Customer" } },
    agentCustomers: {},
    agentManagementHistory: []
  };
  const mock = makeRoom(seed);
  const body = JSON.stringify({ playerId: "87654321", agentId: "12345678", reason: "Admin assignment" });
  const denied = await mock.room.fetch(new Request("https://bingo.test/admin-agent-assign", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Verified-Telegram-Id": "12345678" },
    body
  }));
  assert.equal(denied.status, 403);
  assert.equal(Object.keys(mock.data.get("agentCustomers")).length, 0);

  const allowed = await mock.room.fetch(new Request("https://bingo.test/admin-agent-assign", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "7838251296",
      "X-Verified-Telegram-Name": "Admin"
    },
    body
  }));
  assert.equal(allowed.status, 200);
  assert.equal(mock.data.get("agentCustomers")["87654321"].agentId, "12345678");
  const history = mock.data.get("agentManagementHistory");
  assert.equal(history.length, 1);
  assert.equal(history[0].adminId, "7838251296");
  assert.equal(history[0].action, "assign_customer");
});

test("agent customer roster exposes only customers assigned to that active agent", async () => {
  const mock = makeRoom({
    agents: {
      "12345678": { name: "Agent One", active: true },
      "22223333": { name: "Agent Two", active: true }
    },
    agentCustomers: {
      "87654321": { agentId: "12345678", assignedAt: 200 },
      "99998888": { agentId: "22223333", assignedAt: 100 }
    },
    wallets: {
      "87654321": { balance: 45 },
      "99998888": { balance: 80 }
    }
  });
  const response = await mock.room.fetch(new Request("https://bingo.test/agent-customers", {
    headers: { "X-Verified-Telegram-Id": "12345678" }
  }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.customers.length, 1);
  assert.equal(result.customers[0].playerId, "87654321");
  assert.equal(result.customers[0].balance, 45);
  const inactive = await mock.room.fetch(new Request("https://bingo.test/agent-customers", {
    headers: { "X-Verified-Telegram-Id": "44445555" }
  }));
  assert.equal(inactive.status, 403);
});


test("commission payout is admin-only, capped by unpaid commission, and audit-recorded", async () => {
  const mock = makeRoom({
    agents: {
      "12345678": { name: "Agent One", active: true },
      "22223333": { name: "Agent Two", active: true }
    },
    agentCustomers: { "87654321": { agentId: "12345678" } },
    depositRequests: [{
      id: "dep-commission", playerId: "87654321", amount: 100,
      status: "accepted", agentId: "12345678",
      commissionRateApplied: 10, commissionAmount: 10
    }, {
      id: "dep-legacy-null", playerId: "87654321", amount: 500,
      status: "accepted", agentId: "12345678",
      commissionRateApplied: null, commissionAmount: null
    }],
    agentCommissionRate: 10,
    agentCommissionPayouts: []
  });
  const body = JSON.stringify({ agentId: "12345678", amount: 10, reference: "PAY-001" });
  const agentAttempt = await mock.room.fetch(new Request("https://bingo.test/admin-agent-commission-payout", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Verified-Telegram-Id": "12345678" },
    body
  }));
  assert.equal(agentAttempt.status, 403);
  assert.equal((mock.data.get("agentCommissionPayouts") || []).length, 0);

  const overpay = await mock.room.fetch(new Request("https://bingo.test/admin-agent-commission-payout", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "7838251296",
      "X-Verified-Telegram-Name": "Admin"
    },
    body: JSON.stringify({ agentId: "12345678", amount: 10.01, reference: "PAY-OVER" })
  }));
  assert.equal(overpay.status, 400);
  assert.match((await overpay.json()).error, /10\.00 ETB/);
  assert.equal((mock.data.get("agentCommissionPayouts") || []).length, 0);

  const paid = await mock.room.fetch(new Request("https://bingo.test/admin-agent-commission-payout", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "7838251296",
      "X-Verified-Telegram-Name": "Admin"
    },
    body
  }));
  assert.equal(paid.status, 200);
  const result = await paid.json();
  assert.equal(result.outstanding, 0);
  assert.equal(result.payout.paidBy, "7838251296");
  assert.equal(result.payout.reference, "PAY-001");

  const duplicate = await mock.room.fetch(new Request("https://bingo.test/admin-agent-commission-payout", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "7838251296",
      "X-Verified-Telegram-Name": "Admin"
    },
    body: JSON.stringify({ agentId: "22223333", amount: 1, reference: "pay-001" })
  }));
  assert.equal(duplicate.status, 400);
  assert.equal(mock.data.get("agentCommissionPayouts").length, 1);
});

test("agent commission history shows only that agent's own payouts", async () => {
  const mock = makeRoom({
    agents: {
      "12345678": { name: "Agent One", active: true },
      "22223333": { name: "Agent Two", active: true }
    },
    agentCommissionPayouts: [
      { id: "p1", agentId: "12345678", amount: 5, reference: "A-1" },
      { id: "p2", agentId: "22223333", amount: 7, reference: "B-1" }
    ]
  });
  const response = await mock.room.fetch(new Request("https://bingo.test/agent-commission-history", {
    headers: { "X-Verified-Telegram-Id": "12345678" }
  }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.payouts.length, 1);
  assert.equal(result.payouts[0].reference, "A-1");
  const inactive = await mock.room.fetch(new Request("https://bingo.test/agent-commission-history", {
    headers: { "X-Verified-Telegram-Id": "33334444" }
  }));
  assert.equal(inactive.status, 403);
});


test("admin commission report separates accrued, paid, unpaid and legacy deposits", async () => {
  const mock = makeRoom({
    agents: { "12345678": { name: "Agent One", active: true } },
    agentCustomers: { "87654321": { agentId: "12345678" } },
    depositRequests: [
      {
        id: "dep-rated-1", playerId: "87654321", playerName: "Customer One", amount: 100,
        method: "Telebirr", status: "accepted", agentId: "12345678",
        reviewedAt: 1700000000123, reviewedBy: "22223333", reviewerName: "Review Agent", reviewerRole: "agent",
        commissionRateApplied: 10, commissionAmount: 10
      },
      {
        id: "dep-rated-2", playerId: "87654321", amount: 50,
        status: "accepted", agentId: "12345678", commissionRateApplied: 10, commissionAmount: 5
      },
      {
        id: "dep-legacy", playerId: "87654321", amount: 200,
        status: "accepted", agentId: "12345678"
      },
      {
        id: "dep-null-commission", playerId: "87654321", amount: 25,
        status: "accepted", agentId: "12345678", commissionRateApplied: null, commissionAmount: null
      }
    ],
    withdrawalRequests: [{
      id: "wd-accepted", playerId: "87654321", amount: 20,
      status: "accepted", agentId: "12345678"
    }],
    agentCommissionRate: 10,
    agentCommissionPayouts: [{
      id: "payout-1", agentId: "12345678", amount: 4,
      reference: "PAY-REPORT", paidBy: "7838251296", paidAt: 123
    }],
    agentCommissionRateHistory: [{ rate: 10, changedBy: "7838251296", changedAt: 100 }]
  });
  const denied = await mock.room.fetch(new Request("https://bingo.test/admin-agent-report", {
    headers: { "X-Verified-Telegram-Id": "12345678" }
  }));
  assert.equal(denied.status, 403);

  const response = await mock.room.fetch(new Request("https://bingo.test/admin-agent-report", {
    headers: {
      "X-Verified-Telegram-Id": "7838251296",
      "X-Verified-Telegram-Name": "Admin"
    }
  }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.commissionRate, 10);
  assert.equal(result.agents.length, 1);
  assert.equal(result.agents[0].depositCount, 4);
  assert.equal(result.agents[0].depositTotal, 375);
  assert.equal(result.agents[0].withdrawalTotal, 20);
  assert.equal(result.agents[0].commission, 15);
  assert.equal(result.agents[0].paidCommission, 4);
  assert.equal(result.agents[0].unpaidCommission, 11);
  assert.equal(result.agents[0].legacyUnratedDepositCount, 2);
  assert.equal(result.agents[0].legacyUnratedDepositTotal, 225);
  assert.equal(result.agents[0].depositDetails.length, 4);
  assert.equal(result.agents[0].depositDetailTotalCount, 4);
  const ratedDetail = result.agents[0].depositDetails.find(x => x.requestId === "dep-rated-1");
  assert.equal(ratedDetail.commissionRateApplied, 10);
  assert.equal(ratedDetail.commissionAmount, 10);
  assert.equal(ratedDetail.commissionLocked, true);
  assert.equal(ratedDetail.customerName, "Customer One");
  assert.equal(ratedDetail.method, "Telebirr");
  assert.equal(ratedDetail.acceptedAt, 1700000000123);
  assert.equal(ratedDetail.reviewerId, "22223333");
  assert.equal(ratedDetail.reviewerName, "Review Agent");
  assert.equal(ratedDetail.reviewerRole, "agent");
  const legacyDetail = result.agents[0].depositDetails.find(x => x.requestId === "dep-legacy");
  assert.equal(legacyDetail.commissionLocked, false);
  assert.equal(legacyDetail.commissionAmount, null);
  assert.equal(legacyDetail.acceptedAt, null);
  const nullCommissionDetail = result.agents[0].depositDetails.find(x => x.requestId === "dep-null-commission");
  assert.equal(nullCommissionDetail.commissionLocked, false);
  assert.equal(nullCommissionDetail.commissionAmount, null);
  assert.equal(nullCommissionDetail.commissionRateApplied, null);
  assert.equal(result.payouts.length, 1);
  assert.equal(result.rateHistory.length, 1);
});


test("commission payout totals remain accurate after payout history is capped", async () => {
  const oldPayouts = Array.from({ length: 2000 }, (_, i) => ({
    id: "old-" + i, agentId: "12345678", amount: 0.01,
    reference: "OLD-" + i, paidBy: "7838251296", paidAt: i
  }));
  const mock = makeRoom({
    agents: { "12345678": { name: "Agent One", active: true } },
    depositRequests: [{
      id: "dep-long-ledger", playerId: "87654321", amount: 300,
      status: "accepted", agentId: "12345678",
      commissionRateApplied: 10, commissionAmount: 30
    }],
    agentCommissionPayouts: oldPayouts
  });
  const adminHeaders = {
    "Content-Type": "application/json",
    "X-Verified-Telegram-Id": "7838251296",
    "X-Verified-Telegram-Name": "Admin"
  };
  const first = await mock.room.fetch(new Request("https://bingo.test/admin-agent-commission-payout", {
    method: "POST", headers: adminHeaders,
    body: JSON.stringify({ agentId: "12345678", amount: 10, reference: "NEW-001" })
  }));
  assert.equal(first.status, 200);
  assert.equal((mock.data.get("agentCommissionPayouts") || []).length, 2000);
  assert.equal(mock.data.get("agentCommissionPayoutTotals")["12345678"], 30);
  assert.equal(mock.data.get("agentCommissionPayoutReferences")["new-001"].agentId, "12345678");
  assert.equal(mock.data.get("agentCommissionPayoutReferences")["old-0"].agentId, "12345678");

  const reusedOldReference = await mock.room.fetch(new Request("https://bingo.test/admin-agent-commission-payout", {
    method: "POST", headers: adminHeaders,
    body: JSON.stringify({ agentId: "12345678", amount: 1, reference: "OLD-0" })
  }));
  assert.equal(reusedOldReference.status, 400);
  assert.match((await reusedOldReference.json()).error, /already been recorded/);

  const agentReportResponse = await mock.room.fetch(new Request("https://bingo.test/agent-commission-report", {
    headers: { "X-Verified-Telegram-Id": "12345678" }
  }));
  assert.equal(agentReportResponse.status, 200);
  const agentReport = await agentReportResponse.json();
  assert.equal(agentReport.paidCommission, 30);
  assert.equal(agentReport.unpaidCommission, 0);

  const adminReportResponse = await mock.room.fetch(new Request("https://bingo.test/admin-agent-report", {
    headers: adminHeaders
  }));
  assert.equal(adminReportResponse.status, 200);
  const adminReport = await adminReportResponse.json();
  const agentRow = adminReport.agents.find(row => row.agentId === "12345678");
  assert.equal(agentRow.paidCommission, 30);
  assert.equal(agentRow.unpaidCommission, 0);

  const second = await mock.room.fetch(new Request("https://bingo.test/admin-agent-commission-payout", {
    method: "POST", headers: adminHeaders,
    body: JSON.stringify({ agentId: "12345678", amount: 0.01, reference: "NEW-002" })
  }));
  assert.equal(second.status, 400);
  assert.ok((await second.json()).error.includes("(0.00 ETB)"));
});


test("multiple partial commission payouts cannot exceed the remaining balance", async () => {
  const mock = makeRoom({
    agents: { "12345678": { name: "Agent One", active: true } },
    depositRequests: [{
      id: "dep-partial", playerId: "87654321", amount: 200,
      status: "accepted", agentId: "12345678",
      commissionRateApplied: 5, commissionAmount: 10
    }],
    agentCommissionPayouts: [{
      id: "payout-existing", agentId: "12345678", amount: 3,
      reference: "PART-1", paidBy: "7838251296", paidAt: 100
    }]
  });
  const adminHeaders = {
    "Content-Type": "application/json",
    "X-Verified-Telegram-Id": "7838251296",
    "X-Verified-Telegram-Name": "Admin"
  };
  const second = await mock.room.fetch(new Request("https://bingo.test/admin-agent-commission-payout", {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ agentId: "12345678", amount: 4, reference: "PART-2" })
  }));
  assert.equal(second.status, 200);
  const secondResult = await second.json();
  assert.equal(secondResult.outstanding, 3);

  const tooMuch = await mock.room.fetch(new Request("https://bingo.test/admin-agent-commission-payout", {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ agentId: "12345678", amount: 3.01, reference: "PART-3" })
  }));
  assert.equal(tooMuch.status, 400);
  assert.equal(mock.data.get("agentCommissionPayouts").length, 2);
});


test("commission rate changes are admin-only and preserve an audit trail", async () => {
  const mock = makeRoom({
    agents: { "12345678": { name: "Agent One", active: true } },
    agentCommissionRate: 5,
    agentCommissionRateHistory: [{ rate: 5, changedBy: "7838251296", changedAt: 100 }]
  });
  const denied = await mock.room.fetch(new Request("https://bingo.test/admin-agent-commission-rate", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "12345678",
      "X-Verified-Telegram-Name": "Agent One"
    },
    body: JSON.stringify({ rate: 12 })
  }));
  assert.equal(denied.status, 403);
  assert.equal(mock.data.get("agentCommissionRate"), 5);

  const allowed = await mock.room.fetch(new Request("https://bingo.test/admin-agent-commission-rate", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "7838251296",
      "X-Verified-Telegram-Name": "Admin"
    },
    body: JSON.stringify({ rate: 12.5 })
  }));
  assert.equal(allowed.status, 200);
  assert.equal(mock.data.get("agentCommissionRate"), 12.5);
  const history = mock.data.get("agentCommissionRateHistory");
  assert.equal(history.length, 2);
  assert.equal(history[0].rate, 12.5);
  assert.equal(history[0].changedBy, "7838251296");
  assert.equal(history[0].changedByName, "Admin");
});

test("commission rate endpoint rejects values outside zero to one hundred percent", async () => {
  const mock = makeRoom({});
  for (const rate of [-0.01, 100.01, Number.NaN]) {
    const response = await mock.room.fetch(new Request("https://bingo.test/admin-agent-commission-rate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Verified-Telegram-Id": "7838251296",
        "X-Verified-Telegram-Name": "Admin"
      },
      body: JSON.stringify({ rate })
    }));
    assert.equal(response.status, 400);
  }
  assert.equal(mock.data.get("agentCommissionRate"), undefined);
});


test("pending finance requests remain visible only to the agent captured at request creation after reassignment", async () => {
  const mock = makeRoom({
    agents: {
      "11111111": { name: "Former Agent", active: true },
      "22222222": { name: "New Agent", active: true }
    },
    agentCustomers: { "33333333": { agentId: "22222222" } },
    depositRequests: [{
      id: "dep-reassigned", playerId: "33333333", playerName: "Customer",
      amount: 100, method: "Telebirr", reference: "TX-REASSIGNED",
      normalizedReference: "tx-reassigned", status: "pending", createdAt: 1000,
      agentId: "11111111"
    }],
    withdrawalRequests: [{
      id: "wd-reassigned", playerId: "33333333", playerName: "Customer",
      amount: 20, method: "Telebirr", status: "pending", createdAt: 1000,
      agentId: "11111111"
    }]
  });
  for (const agentId of ["11111111", "22222222"]) {
    const response = await mock.room.fetch(new Request("https://bingo.test/agent-inbox", {
      headers: { "X-Verified-Telegram-Id": agentId, "X-Verified-Telegram-Name": "Agent" }
    }));
    assert.equal(response.status, 200);
    const data = await response.json();
    if (agentId === "11111111") {
      assert.deepEqual(data.deposits.map(x => x.id), ["dep-reassigned"]);
      assert.deepEqual(data.withdrawals.map(x => x.id), ["wd-reassigned"]);
    } else {
      assert.equal(data.deposits.length, 0);
      assert.equal(data.withdrawals.length, 0);
    }
  }
});

test("only the originally captured agent can review a pending deposit after customer reassignment", async () => {
  const mock = makeRoom({
    agents: {
      "11111111": { name: "Former Agent", active: true },
      "22222222": { name: "New Agent", active: true }
    },
    agentCustomers: { "33333333": { agentId: "22222222" } },
    depositRequests: [{
      id: "dep-review-reassigned", playerId: "33333333", playerName: "Customer",
      amount: 100, method: "Telebirr", reference: "TX-REVIEW-REASSIGNED",
      normalizedReference: "tx-review-reassigned", status: "pending", createdAt: 1000,
      agentId: "11111111"
    }],
    depositReferenceIndex: {},
    wallets: { "33333333": { balance: 0, transactions: [] } }
  });
  const newAgent = await mock.room.fetch(new Request("https://bingo.test/review-deposit", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "22222222",
      "X-Verified-Telegram-Name": "New Agent"
    },
    body: JSON.stringify({ id: "dep-review-reassigned", decision: "accept" })
  }));
  assert.equal(newAgent.status, 409);

  const formerAgent = await mock.room.fetch(new Request("https://bingo.test/review-deposit", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "11111111",
      "X-Verified-Telegram-Name": "Former Agent"
    },
    body: JSON.stringify({ id: "dep-review-reassigned", decision: "accept" })
  }));
  assert.equal(formerAgent.status, 200);
  assert.equal(mock.data.get("wallet:33333333").balance, 100);
});



test("admin agent management history enriches assignment rows with current agent and customer names", async () => {
  const mock = makeRoom({
    agents: {
      "11111111": { id: "11111111", name: "Former Agent", active: false },
      "22222222": { id: "22222222", name: "Current Agent", active: true }
    },
    agentCustomers: { "33333333": { agentId: "22222222" } },
    registeredUsers: { "33333333": { name: "Customer Three" } },
    depositRequests: [{
      id: "dep-name", playerId: "33333333", playerName: "Customer Three",
      amount: 50, status: "accepted", agentId: "11111111"
    }],
    agentManagementHistory: [{
      id: "assign-name", action: "assign_customer", agentId: "22222222",
      previousAgentId: "11111111", playerId: "33333333",
      adminId: "7838251296", adminName: "Admin", at: 1000
    }]
  });

  const response = await mock.room.fetch(new Request("https://bingo.test/admin-agent-history", {
    headers: { "X-Verified-Telegram-Id": "7838251296" }
  }));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.management[0].agentName, "Current Agent");
  assert.equal(data.management[0].previousAgentName, "Former Agent");
  assert.equal(data.management[0].customerName, "Customer Three");

  const denied = await mock.room.fetch(new Request("https://bingo.test/admin-agent-history", {
    headers: { "X-Verified-Telegram-Id": "11111111" }
  }));
  assert.equal(denied.status, 403);
});

test("agent approval history returns only the authenticated agent's own decisions", async () => {
  const mock = makeRoom({
    agents: {
      "12345678": { name: "Agent One", active: true },
      "22223333": { name: "Agent Two", active: true }
    },
    agentApprovalHistory: [
      { id: "audit-own", reviewerId: "12345678", type: "deposit", decision: "accept" },
      { id: "audit-other", reviewerId: "22223333", type: "withdrawal", decision: "reject" }
    ]
  });
  const response = await mock.room.fetch(new Request("https://bingo.test/agent-approval-history", {
    headers: { "X-Verified-Telegram-Id": "12345678" }
  }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.history.map(item => item.id), ["audit-own"]);

  const inactive = await mock.room.fetch(new Request("https://bingo.test/agent-approval-history", {
    headers: { "X-Verified-Telegram-Id": "99999999" }
  }));
  assert.equal(inactive.status, 403);
});


test("admin and agent commission reports agree on accepted deposit attribution and payouts", async () => {
  const mock = makeRoom({
    agents: {
      "11111111": { name: "Agent One", active: true },
      "22222222": { name: "Agent Two", active: true }
    },
    agentCustomers: {
      "33333333": { agentId: "11111111" },
      "44444444": { agentId: "22222222" }
    },
    depositRequests: [
      { id: "captured-one", playerId: "33333333", amount: 100, status: "accepted", agentId: "11111111", commissionAmount: 10 },
      { id: "legacy-one", playerId: "33333333", amount: 50, status: "accepted" },
      { id: "captured-two", playerId: "33333333", amount: 70, status: "accepted", agentId: "22222222", commissionAmount: 7 },
      { id: "pending-one", playerId: "33333333", amount: 90, status: "pending", agentId: "11111111", commissionAmount: 9 }
    ],
    withdrawalRequests: [],
    agentCommissionPayouts: [
      { id: "pay-one", agentId: "11111111", amount: 4, reference: "PAY-1" }
    ],
    agentCommissionRate: 10
  });

  const agentResponse = await mock.room.fetch(new Request("https://bingo.test/agent-commission-report", {
    headers: { "X-Verified-Telegram-Id": "11111111" }
  }));
  assert.equal(agentResponse.status, 200);
  const agentReport = await agentResponse.json();

  const adminResponse = await mock.room.fetch(new Request("https://bingo.test/admin-agent-report", {
    headers: { "X-Verified-Telegram-Id": "7838251296" }
  }));
  assert.equal(adminResponse.status, 200);
  const adminReport = await adminResponse.json();
  const adminAgent = adminReport.agents.find(row => row.agentId === "11111111");

  assert.equal(adminAgent.depositCount, agentReport.depositCount);
  assert.equal(adminAgent.depositTotal, agentReport.depositTotal);
  assert.equal(adminAgent.commission, agentReport.commission);
  assert.equal(adminAgent.paidCommission, agentReport.paidCommission);
  assert.equal(adminAgent.unpaidCommission, agentReport.unpaidCommission);
  assert.equal(adminAgent.legacyUnratedDepositCount, agentReport.legacyUnratedDepositCount);

  assert.equal(agentReport.depositCount, 2);
  assert.equal(agentReport.depositTotal, 150);
  assert.equal(agentReport.commission, 10);
  assert.equal(agentReport.paidCommission, 4);
  assert.equal(agentReport.unpaidCommission, 6);
  assert.equal(agentReport.legacyUnratedDepositCount, 1);

  const denied = await mock.room.fetch(new Request("https://bingo.test/admin-agent-report", {
    headers: { "X-Verified-Telegram-Id": "11111111" }
  }));
  assert.equal(denied.status, 403);
});


test("customer reassignment locks accepted legacy deposits to the former agent", async () => {
  const mock = makeRoom({
    agents: {
      "11111111": { id: "11111111", name: "Former Agent", active: true },
      "22222222": { id: "22222222", name: "New Agent", active: true }
    },
    registeredUsers: { "33333333": { id: "33333333", name: "Customer" } },
    agentCustomers: { "33333333": { agentId: "11111111" } },
    depositRequests: [
      { id: "legacy-old", playerId: "33333333", amount: 50, status: "accepted", commissionAmount: 5 },
      { id: "captured-old", playerId: "33333333", amount: 100, status: "accepted", agentId: "11111111", commissionAmount: 10 },
      { id: "pending-old", playerId: "33333333", amount: 25, status: "pending" }
    ],
    agentCommissionPayouts: []
  });

  const assigned = await mock.room.fetch(new Request("https://bingo.test/admin-agent-assign", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "7838251296",
      "X-Verified-Telegram-Name": "Admin"
    },
    body: JSON.stringify({ playerId: "33333333", agentId: "22222222", reason: "Customer reassignment" })
  }));
  assert.equal(assigned.status, 200);
  const result = await assigned.json();
  assert.equal(result.previousAgentId, "11111111");

  const deposits = mock.data.get("depositRequests");
  assert.equal(deposits.find(x => x.id === "legacy-old").agentId, "11111111");
  assert.equal(deposits.find(x => x.id === "captured-old").agentId, "11111111");
  assert.equal(deposits.find(x => x.id === "pending-old").agentId, undefined);

  const oldReport = await mock.room.fetch(new Request("https://bingo.test/agent-commission-report", {
    headers: { "X-Verified-Telegram-Id": "11111111" }
  }));
  const oldData = await oldReport.json();
  assert.equal(oldData.depositCount, 2);
  assert.equal(oldData.depositTotal, 150);
  assert.equal(oldData.commission, 15);

  const newReport = await mock.room.fetch(new Request("https://bingo.test/agent-commission-report", {
    headers: { "X-Verified-Telegram-Id": "22222222" }
  }));
  const newData = await newReport.json();
  assert.equal(newData.depositCount, 0);
  assert.equal(newData.depositTotal, 0);
  assert.equal(newData.commission, 0);
});

test("first assignment marks prior accepted legacy deposits as unassigned, not as new agent commission", async () => {
  const mock = makeRoom({
    agents: { "22222222": { id: "22222222", name: "New Agent", active: true } },
    registeredUsers: { "33333333": { id: "33333333", name: "Customer" } },
    agentCustomers: {},
    depositRequests: [
      { id: "old-unassigned", playerId: "33333333", amount: 80, status: "accepted", commissionAmount: 8 }
    ]
  });

  const assigned = await mock.room.fetch(new Request("https://bingo.test/admin-agent-assign", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "7838251296"
    },
    body: JSON.stringify({ playerId: "33333333", agentId: "22222222", reason: "Customer reassignment" })
  }));
  assert.equal(assigned.status, 200);
  assert.equal(mock.data.get("depositRequests")[0].agentId, "unassigned");

  const report = await mock.room.fetch(new Request("https://bingo.test/agent-commission-report", {
    headers: { "X-Verified-Telegram-Id": "22222222" }
  }));
  const data = await report.json();
  assert.equal(data.depositCount, 0);
  assert.equal(data.commission, 0);
});



test("agent lifecycle actions require a reason and record it in admin audit history", async () => {
  const mock = makeRoom({
    agents: { "11111111": { id: "11111111", name: "Agent One", active: true } },
    agentManagementHistory: []
  });
  const request = (reason) => mock.room.fetch(new Request("https://bingo.test/admin-agent", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "7838251296",
      "X-Verified-Telegram-Name": "Admin"
    },
    body: JSON.stringify({ playerId: "11111111", action: "deactivate", reason })
  }));
  const missing = await request("");
  assert.equal(missing.status, 400);
  assert.equal(mock.data.get("agents")["11111111"].active, true);
  assert.equal(mock.data.get("agentManagementHistory").length, 0);

  const accepted = await request("Temporary compliance review");
  assert.equal(accepted.status, 200);
  const history = mock.data.get("agentManagementHistory");
  assert.equal(history.length, 1);
  assert.equal(history[0].reason, "Temporary compliance review");
  assert.equal(history[0].adminName, "Admin");
  assert.equal(mock.data.get("agents")["11111111"].lastActionReason, "Temporary compliance review");
});

test("deactivating and removing an agent preserves assignments, commission, payouts and audit history", async () => {
  const mock = makeRoom({
    agents: {
      "11111111": { id: "11111111", name: "Agent One", active: true },
      "22222222": { id: "22222222", name: "Agent Two", active: true }
    },
    registeredUsers: { "33333333": { id: "33333333", name: "Customer" } },
    agentCustomers: { "33333333": { agentId: "11111111", assignedAt: 1000 } },
    depositRequests: [{
      id: "dep-kept", playerId: "33333333", amount: 200, status: "accepted",
      agentId: "11111111", commissionAmount: 20
    }],
    agentCommissionPayouts: [{
      id: "payout-kept", agentId: "11111111", amount: 5,
      reference: "PAY-KEEP", paidBy: "7838251296", paidByName: "Admin", paidAt: 2000
    }],
    agentApprovalHistory: [{
      id: "approval-kept", reviewerId: "11111111", reviewerRole: "agent",
      playerId: "33333333", type: "deposit", decision: "accept"
    }],
    agentManagementHistory: []
  });

  const adminAction = async (action, reason = "Compliance review") => mock.room.fetch(new Request("https://bingo.test/admin-agent", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "7838251296",
      "X-Verified-Telegram-Name": "Admin"
    },
    body: JSON.stringify({ playerId: "11111111", action, reason })
  }));

  const blocked = await adminAction("deactivate", "Temporary policy review");
  assert.equal(blocked.status, 409);
  assert.equal(mock.data.get("agents")["11111111"].active, true);

  const transfer = await mock.room.fetch(new Request("https://bingo.test/admin-agent-assign", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Verified-Telegram-Id": "7838251296" },
    body: JSON.stringify({ playerId: "33333333", agentId: "22222222", reason: "Transfer before deactivation" })
  }));
  assert.equal(transfer.status, 200);
  assert.equal(mock.data.get("agentCustomers")["33333333"].agentId, "22222222");

  const inactive = await adminAction("deactivate", "Temporary policy review");
  assert.equal(inactive.status, 200);
  assert.equal(mock.data.get("agents")["11111111"].active, false);
  assert.equal(mock.data.get("agentCustomers")["33333333"].agentId, "22222222");
  assert.equal(mock.data.get("depositRequests")[0].agentId, "11111111");
  assert.equal(mock.data.get("agentCommissionPayouts")[0].id, "payout-kept");
  assert.equal(mock.data.get("agentApprovalHistory")[0].id, "approval-kept");

  const deniedReport = await mock.room.fetch(new Request("https://bingo.test/agent-commission-report", {
    headers: { "X-Verified-Telegram-Id": "11111111" }
  }));
  assert.equal(deniedReport.status, 403);

  const adminReport = await mock.room.fetch(new Request("https://bingo.test/admin-agent-report", {
    headers: { "X-Verified-Telegram-Id": "7838251296" }
  }));
  assert.equal(adminReport.status, 200);
  let row = (await adminReport.json()).agents.find(x => x.agentId === "11111111");
  assert.equal(row.active, false);
  assert.equal(row.depositTotal, 200);
  assert.equal(row.commission, 20);
  assert.equal(row.paidCommission, 5);
  assert.equal(row.unpaidCommission, 15);

  const reactivated = await adminAction("activate", "Review completed");
  assert.equal(reactivated.status, 200);
  const restoredReport = await mock.room.fetch(new Request("https://bingo.test/agent-commission-report", {
    headers: { "X-Verified-Telegram-Id": "11111111" }
  }));
  assert.equal(restoredReport.status, 200);
  const restored = await restoredReport.json();
  assert.equal(restored.depositTotal, 200);
  assert.equal(restored.commission, 20);
  assert.equal(restored.paidCommission, 5);

  const removed = await adminAction("remove", "Repeated policy violations");
  assert.equal(removed.status, 200);
  assert.equal(mock.data.get("agents")["11111111"].active, false);
  assert.ok(mock.data.get("agents")["11111111"].removedAt);
  assert.equal(mock.data.get("agentCustomers")["33333333"].agentId, "22222222");
  assert.equal(mock.data.get("depositRequests")[0].agentId, "11111111");
  assert.equal(mock.data.get("agentCommissionPayouts")[0].id, "payout-kept");
  assert.equal(mock.data.get("agentApprovalHistory")[0].id, "approval-kept");
  assert.deepEqual(
    mock.data.get("agentManagementHistory").map(x => x.action),
    ["remove", "activate", "deactivate", "assign_customer"]
  );

  const removedReport = await mock.room.fetch(new Request("https://bingo.test/admin-agent-report", {
    headers: { "X-Verified-Telegram-Id": "7838251296" }
  }));
  assert.equal(removedReport.status, 200);
  row = (await removedReport.json()).agents.find(x => x.agentId === "11111111");
  assert.equal(row.active, false);
  assert.equal(row.commission, 20);
  assert.equal(row.paidCommission, 5);
});


test("reassigning a customer revokes the previous agent's pending-review access and reroutes requests", async () => {
  const mock = makeRoom({
    agents: {
      "12345678": { id: "12345678", name: "Old Agent", active: true },
      "22223333": { id: "22223333", name: "New Agent", active: true }
    },
    registeredUsers: { "87654321": { id: "87654321", name: "Customer" } },
    agentCustomers: { "87654321": { agentId: "12345678", assignedAt: 100 } },
    depositRequests: [{
      id: "dep-reroute", playerId: "87654321", playerName: "Customer",
      amount: 100, method: "Telebirr", reference: "TX-REROUTE",
      normalizedReference: "tx-reroute", status: "pending", createdAt: 1000,
      agentId: "12345678"
    }],
    depositReferenceIndex: {},
    wallets: { "87654321": { balance: 0, transactions: [] } },
    agentCommissionRate: 10
  });
  const assign = await mock.room.fetch(new Request("https://bingo.test/admin-agent-assign", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Verified-Telegram-Id": "7838251296" },
    body: JSON.stringify({ playerId: "87654321", agentId: "22223333", reason: "Customer reassignment" })
  }));
  assert.equal(assign.status, 200);
  assert.equal(mock.data.get("depositRequests")[0].agentId, "12345678");
  assert.equal(mock.data.get("depositRequests")[0].reviewAgentId, "22223333");

  const oldInbox = await mock.room.fetch(new Request("https://bingo.test/agent-inbox", {
    headers: { "X-Verified-Telegram-Id": "12345678" }
  }));
  assert.equal((await oldInbox.json()).deposits.length, 0);
  const newInbox = await mock.room.fetch(new Request("https://bingo.test/agent-inbox", {
    headers: { "X-Verified-Telegram-Id": "22223333" }
  }));
  assert.equal((await newInbox.json()).deposits.length, 1);

  const review = agentId => mock.room.fetch(new Request("https://bingo.test/review-deposit", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Verified-Telegram-Id": agentId },
    body: JSON.stringify({ id: "dep-reroute", decision: "accept" })
  }));
  assert.equal((await review("12345678")).status, 409);
  const accepted = await review("22223333");
  assert.equal(accepted.status, 200);
  assert.equal(mock.data.get("depositRequests")[0].agentId, "22223333");
  assert.equal(mock.data.get("depositRequests")[0].reviewAgentId, "22223333");
  assert.equal(mock.data.get("depositRequests")[0].commissionAmount, 10);
});


test("reassignment freezes accepted legacy deposit attribution and reroutes pending withdrawals", async () => {
  const mock = makeRoom({
    agents: {
      "12345678": { id: "12345678", name: "Old Agent", active: true },
      "22223333": { id: "22223333", name: "New Agent", active: true }
    },
    registeredUsers: { "87654321": { id: "87654321", name: "Customer" } },
    agentCustomers: { "87654321": { agentId: "12345678", assignedAt: 100 } },
    depositRequests: [{
      id: "dep-legacy", playerId: "87654321", playerName: "Customer",
      amount: 80, method: "Telebirr", reference: "TX-LEGACY",
      normalizedReference: "tx-legacy", status: "accepted", createdAt: 500
    }],
    withdrawalRequests: [{
      id: "wd-legacy", playerId: "87654321", playerName: "Customer",
      amount: 15, method: "CBE Bank", status: "accepted", createdAt: 600
    }, {
      id: "wd-reroute", playerId: "87654321", playerName: "Customer",
      amount: 20, method: "CBE Bank", status: "pending", createdAt: 700,
      agentId: "12345678"
    }],
    wallets: { "87654321": { balance: 0, transactions: [] } }
  });
  const assign = await mock.room.fetch(new Request("https://bingo.test/admin-agent-assign", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Verified-Telegram-Id": "7838251296" },
    body: JSON.stringify({ playerId: "87654321", agentId: "22223333", reason: "Customer reassignment" })
  }));
  assert.equal(assign.status, 200);
  const deposit = mock.data.get("depositRequests")[0];
  assert.equal(deposit.agentId, "12345678");
  assert.equal(deposit.commissionAmount, undefined);
  assert.ok(deposit.agentAttributionLockedAt);
  const withdrawalRequests = mock.data.get("withdrawalRequests");
  const legacyWithdrawal = withdrawalRequests.find(item => item.id === "wd-legacy");
  assert.equal(legacyWithdrawal.agentId, "12345678");
  assert.ok(legacyWithdrawal.agentAttributionLockedAt);
  const withdrawal = withdrawalRequests.find(item => item.id === "wd-reroute");
  assert.equal(withdrawal.agentId, "12345678");
  assert.equal(withdrawal.reviewAgentId, "22223333");

  const oldInbox = await mock.room.fetch(new Request("https://bingo.test/agent-inbox", {
    headers: { "X-Verified-Telegram-Id": "12345678" }
  }));
  assert.equal((await oldInbox.json()).withdrawals.length, 0);
  const newInbox = await mock.room.fetch(new Request("https://bingo.test/agent-inbox", {
    headers: { "X-Verified-Telegram-Id": "22223333" }
  }));
  assert.equal((await newInbox.json()).withdrawals.length, 1);

  const reviewWithdrawal = agentId => mock.room.fetch(new Request("https://bingo.test/review-withdrawal", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Verified-Telegram-Id": agentId },
    body: JSON.stringify({ id: "wd-reroute", decision: "accept" })
  }));
  assert.equal((await reviewWithdrawal("12345678")).status, 409);
  const newAgentDecision = await reviewWithdrawal("22223333");
  assert.equal(newAgentDecision.status, 200);
  const reviewedWithdrawal = mock.data.get("withdrawalRequests").find(item => item.id === "wd-reroute");
  assert.equal(reviewedWithdrawal.reviewedBy, "22223333");
  assert.equal(reviewedWithdrawal.reviewerRole, "agent");

  const report = await mock.room.fetch(new Request("https://bingo.test/admin-agent-report", {
    headers: { "X-Verified-Telegram-Id": "7838251296" }
  }));
  assert.equal(report.status, 200);
  const rows = (await report.json()).agents;
  const oldAgent = rows.find(x => x.agentId === "12345678");
  const newAgent = rows.find(x => x.agentId === "22223333");
  assert.equal(oldAgent.legacyUnratedDepositCount, 1);
  assert.equal(oldAgent.commission, 0);
  assert.equal(oldAgent.withdrawalCount, 1);
  assert.equal(oldAgent.withdrawalTotal, 15);
  assert.equal(newAgent.legacyUnratedDepositCount, 0);
  assert.equal(newAgent.withdrawalCount, 1);
  assert.equal(newAgent.withdrawalTotal, 20);
});


test("bulk agent transfer freezes accepted commission history and reroutes pending finance requests", async () => {
  const mock = makeRoom({
    agents: {
      "11111111": { id: "11111111", name: "Old Agent", active: true },
      "22222222": { id: "22222222", name: "New Agent", active: true }
    },
    registeredUsers: { "33333333": { id: "33333333", name: "Customer" } },
    agentCustomers: { "33333333": { agentId: "11111111", assignedAt: 100 } },
    depositRequests: [
      { id: "accepted-old", playerId: "33333333", amount: 100, status: "accepted", commissionAmount: 10 },
      { id: "pending-old", playerId: "33333333", amount: 50, status: "pending" }
    ],
    withdrawalRequests: [
      { id: "pending-withdrawal", playerId: "33333333", amount: 20, status: "pending" }
    ],
    agentCommissionPayouts: [{
      id: "paid-old", agentId: "11111111", amount: 2, reference: "OLD-PAYOUT"
    }]
  });
  const response = await mock.room.fetch(new Request("https://bingo.test/admin-agent-transfer-all", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "7838251296",
      "X-Verified-Telegram-Name": "Admin"
    },
    body: JSON.stringify({
      fromAgentId: "11111111",
      toAgentId: "22222222",
      reason: "Transfer customer portfolio"
    })
  }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.affectedCustomerCount, 1);
  assert.equal(result.lockedHistoricalDepositCount, 1);
  assert.equal(result.reroutedDepositCount, 1);
  assert.equal(result.reroutedWithdrawalCount, 1);

  assert.equal(mock.data.get("agentCustomers")["33333333"].agentId, "22222222");
  const deposits = mock.data.get("depositRequests");
  assert.equal(deposits.find(x => x.id === "accepted-old").agentId, "11111111");
  assert.equal(deposits.find(x => x.id === "accepted-old").commissionAmount, 10);
  assert.equal(deposits.find(x => x.id === "pending-old").reviewAgentId, "22222222");
  assert.equal(mock.data.get("withdrawalRequests")[0].reviewAgentId, "22222222");
  assert.equal(mock.data.get("agentCommissionPayouts")[0].agentId, "11111111");

  const report = await mock.room.fetch(new Request("https://bingo.test/admin-agent-report", {
    headers: { "X-Verified-Telegram-Id": "7838251296" }
  }));
  assert.equal(report.status, 200);
  const rows = (await report.json()).agents;
  const oldAgent = rows.find(x => x.agentId === "11111111");
  const newAgent = rows.find(x => x.agentId === "22222222");
  assert.equal(oldAgent.commission, 10);
  assert.equal(oldAgent.paidCommission, 2);
  assert.equal(oldAgent.unpaidCommission, 8);
  assert.equal(newAgent.commission, 0);
  assert.equal(newAgent.pendingDepositCount, 1);
  assert.equal(newAgent.pendingWithdrawalCount, 1);
});


test("commission payouts support split payments and reject invalid amounts or missing references", async () => {
  const mock = makeRoom({
    agents: { "12345678": { name: "Agent One", active: true } },
    agentCustomers: { "87654321": { agentId: "12345678" } },
    depositRequests: [{
      id: "dep-split", playerId: "87654321", amount: 200,
      status: "accepted", agentId: "12345678",
      commissionRateApplied: 10, commissionAmount: 20
    }],
    agentCommissionPayouts: []
  });
  const headers = {
    "Content-Type": "application/json",
    "X-Verified-Telegram-Id": "7838251296",
    "X-Verified-Telegram-Name": "Admin"
  };
  const pay = (amount, reference) => mock.room.fetch(new Request("https://bingo.test/admin-agent-commission-payout", {
    method: "POST", headers,
    body: JSON.stringify({ agentId: "12345678", amount, reference })
  }));

  const zero = await pay(0, "SPLIT-0");
  assert.equal(zero.status, 400);
  const negative = await pay(-1, "SPLIT-NEG");
  assert.equal(negative.status, 400);
  const missingReference = await pay(5, "   ");
  assert.equal(missingReference.status, 400);
  assert.equal((mock.data.get("agentCommissionPayouts") || []).length, 0);

  const first = await pay(7.25, "SPLIT-001");
  assert.equal(first.status, 200);
  assert.equal((await first.json()).outstanding, 12.75);

  const second = await pay(5, "SPLIT-002");
  assert.equal(second.status, 200);
  assert.equal((await second.json()).outstanding, 7.75);

  const reportResponse = await mock.room.fetch(new Request("https://bingo.test/agent-commission-report", {
    headers: { "X-Verified-Telegram-Id": "12345678" }
  }));
  assert.equal(reportResponse.status, 200);
  const report = await reportResponse.json();
  assert.equal(report.commission, 20);
  assert.equal(report.paidCommission, 12.25);
  assert.equal(report.unpaidCommission, 7.75);
  assert.deepEqual(
    mock.data.get("agentCommissionPayouts").map(p => p.reference),
    ["SPLIT-002", "SPLIT-001"]
  );
  assert.equal(mock.data.get("agentCommissionPayoutTotals")["12345678"], 12.25);
});

test("withdrawal approval remains unpaid until admin confirms the manual transfer", async () => {
  const mock = makeRoom({
    agents: { "12345678": { name: "Agent One", active: true } },
    agentCustomers: { "87654321": { agentId: "12345678" } },
    withdrawalRequests: [{ id: "wd-two-step", playerId: "87654321", playerName: "Customer", amount: 25, method: "Telebirr", status: "pending", agentId: "12345678", createdAt: 1000 }],
    wallets: { "87654321": { balance: 75, transactions: [{ id: "wd-two-step", type: "withdrawal_pending", amount: 25 }] } },
    platformLedger: [{ id: "pending-row", type: "withdrawal_pending", requestId: "wd-two-step", playerId: "87654321", amount: 25, createdAt: 1000 }]
  });
  const approve = await mock.room.fetch(new Request("https://bingo.test/review-withdrawal", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Verified-Telegram-Id": "12345678", "X-Verified-Telegram-Name": "Agent One" },
    body: JSON.stringify({ id: "wd-two-step", decision: "accept" })
  }));
  assert.equal(approve.status, 200);
  assert.equal((await approve.json()).request.status, "approved_pending_payout");
  const ledgerEntries = () => [...mock.data.entries()]
    .filter(([key, value]) => key.startsWith("platformLedgerEntry:") && value?.type)
    .map(([, value]) => value);
  assert.equal(ledgerEntries().some(x => x.type === "withdrawal_accepted"), false);
  assert.equal(mock.data.get("wallet:87654321").balance, 75);
  const agentAttempt = await mock.room.fetch(new Request("https://bingo.test/confirm-withdrawal-paid", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Verified-Telegram-Id": "12345678" },
    body: JSON.stringify({ id: "wd-two-step" })
  }));
  assert.equal(agentAttempt.status, 403);
  const confirmPaid = () => mock.room.fetch(new Request("https://bingo.test/confirm-withdrawal-paid", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Verified-Telegram-Id": "7838251296", "X-Verified-Telegram-Name": "Admin" },
    body: JSON.stringify({ id: "wd-two-step" })
  }));
  const paid = await confirmPaid();
  assert.equal(paid.status, 200);
  const paidRequest = (await paid.json()).request;
  assert.equal(paidRequest.status, "paid");
  assert.equal(paidRequest.paidBy, "7838251296");
  assert.equal(paidRequest.paidByName, "Admin");
  assert.ok(paidRequest.paidAt);
  assert.equal(ledgerEntries().filter(x => x.type === "withdrawal_accepted").length, 1);
  assert.equal(ledgerEntries().find(x => x.type === "withdrawal_accepted").paidBy, "7838251296");
  const duplicate = await confirmPaid();
  assert.equal(duplicate.status, 409);
  assert.equal(ledgerEntries().filter(x => x.type === "withdrawal_accepted").length, 1);
});

test("withdrawal paid confirmation is admin-only and cannot skip approval", async () => {
  assert.equal(isAdminOnlyRouteAuthorized("/confirm-withdrawal-paid", "7838251296", "7838251296"), true);
  assert.equal(isAdminOnlyRouteAuthorized("/confirm-withdrawal-paid", "12345678", "7838251296"), false);
  const mock = makeRoom({ withdrawalRequests: [{ id: "wd-pending", playerId: "87654321", amount: 10, status: "pending" }] });
  const response = await mock.room.fetch(new Request("https://bingo.test/confirm-withdrawal-paid", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Verified-Telegram-Id": "7838251296" },
    body: JSON.stringify({ id: "wd-pending" })
  }));
  assert.equal(response.status, 409);
  assert.equal(mock.data.get("withdrawalRequests")[0].status, "pending");
});


test("legacy wallet migration scales across 1,000 accounts and credits only the approved customer", async () => {
  const legacyWallets = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [
    String(80000000 + i),
    { balance: i + 0.5, transactions: [] }
  ]));
  const targetId = "80000500";
  const beforeTarget = legacyWallets[targetId].balance;
  const mock = makeRoom({
    agents: { "12345678": { name: "Agent One", active: true } },
    agentCustomers: { [targetId]: { agentId: "12345678" } },
    depositRequests: [{
      id: "dep-scale-1000", playerId: targetId, playerName: "Scale Test",
      amount: 25, method: "Telebirr", reference: "TX-SCALE-1000",
      normalizedReference: "tx-scale-1000", status: "pending", createdAt: 1000,
      agentId: "12345678"
    }],
    depositReferenceIndex: {},
    wallets: legacyWallets,
    agentCommissionRate: 0
  });

  const response = await mock.room.fetch(new Request("https://bingo.test/review-deposit", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": "12345678",
      "X-Verified-Telegram-Name": "Agent One"
    },
    body: JSON.stringify({ id: "dep-scale-1000", decision: "accept" })
  }));

  assert.equal(response.status, 200);
  // Each access migrates at most 100 missing wallets. The legacy map remains
  // until every account has a per-player key.
  assert.equal(mock.data.has("wallets"), true);
  let walletKeys = [...mock.data.keys()].filter(key => key.startsWith("wallet:"));
  assert.ok(walletKeys.length <= 101); // 100 migrated plus the credited target wallet.
  assert.equal(mock.data.get("wallet:" + targetId).balance, beforeTarget + 25);

  for (let pass = 0; pass < 12 && mock.data.has("wallets"); pass++) {
    const listResponse = await mock.room.fetch(new Request("https://bingo.test/agent-customers", {
      method: "GET",
      headers: { "X-Verified-Telegram-Id": "12345678" }
    }));
    assert.equal(listResponse.status, 200);
  }
  assert.equal(mock.data.has("wallets"), false);
  walletKeys = [...mock.data.keys()].filter(key => key.startsWith("wallet:"));
  assert.equal(walletKeys.length, 1000);
  assert.equal(mock.data.get("wallet:" + targetId).balance, beforeTarget + 25);
  assert.equal(mock.data.get("wallet:80000000").balance, 0.5);
  assert.equal(mock.data.get("wallet:80000999").balance, 999.5);
  assert.equal(mock.data.get("wallet:80000501").balance, 501.5);
});
