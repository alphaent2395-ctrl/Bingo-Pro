import test from "node:test";
import assert from "node:assert/strict";
import { BingoRoom } from "../worker.js";

function makeRoom(seed) {
  const data = new Map(Object.entries(seed));
  const storage = {
    async get(key) { return data.get(key); },
    async put(key, value) { data.set(key, value); },
    async getAlarm() { return null; },
    async setAlarm() {},
    async deleteAlarm() {},
    async transaction(callback) {
      return callback({
        get: async key => data.get(key),
        put: async (key, value) => { data.set(key, value); }
      });
    }
  };
  return { room: new BingoRoom({ storage }, { DRAW_INTERVAL_MS: "4000" }), data };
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
  assert.equal(mock.data.get("wallets")["87654321"].balance, 100);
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
  assert.equal(mock.data.get("wallets")["87654321"].balance, 100);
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
  assert.equal(mock.data.get("wallets")["87654321"].balance, 100);
  assert.equal(mock.data.get("agentApprovalHistory").length, 1);
  const second = await request();
  assert.equal(second.status, 409);
  assert.equal(mock.data.get("wallets")["87654321"].balance, 100);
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
  const body = JSON.stringify({ playerId: "87654321", agentId: "12345678" });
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
