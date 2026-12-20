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
