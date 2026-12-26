import test from "node:test";
import assert from "node:assert/strict";
import { BingoRoom } from "../worker.js";

function makeRoom({ phase = "countdown", cards = { "12": "player-1", "13": "player-1", "14": "player-2" } } = {}) {
  const data = new Map([
    ["game", {
      phase, roundId: "round-test", roundNumber: 1,
      cards: { ...cards },
      players: {
        "player-1": { name: "Player One", cards: Object.keys(cards).filter(id => cards[id] === "player-1").map(Number) },
        "player-2": { name: "Player Two", cards: Object.keys(cards).filter(id => cards[id] === "player-2").map(Number) }
      },
      prizePool: Object.values(cards).filter(id => id === "player-1" || id === "player-2").length * 8,
      winners: [], calledNumbers: [], currentNumber: null,
      countdownEndsAt: phase === "countdown" ? Date.now() + 30000 : null
    }],
    ["wallets", {
      "player-1": { balance: 70, transactions: [] },
      "player-2": { balance: 50, transactions: [] }
    }]
  ]);
  let alarm = null;
  const storage = {
    async get(key) { return data.get(key); },
    async put(key, value) { data.set(key, value); },
    async getAlarm() { return alarm; },
    async setAlarm(value) { alarm = value; },
    async deleteAlarm() { alarm = null; },
    async transaction(callback) {
      const txn = {
        get: async key => data.get(key),
        put: async (key, value) => { data.set(key, value); }
      };
      return callback(txn);
    }
  };
  return {
    room: new BingoRoom({ storage }, { DRAW_INTERVAL_MS: "4000", DEMO_MODE: "false", LICENSE_APPROVED: "true", LIVE_MONEY_ENABLED: "true" }),
    data
  };
}

async function remove(room, cardIds, playerId = "player-1") {
  return room.fetch(new Request("https://bingo.test/leave", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Verified-Telegram-Id": playerId,
      "X-Verified-Telegram-Name": "Player One"
    },
    body: JSON.stringify({ cardIds })
  }));
}

test("removing an owned card refunds its fee once and reverses only its prize-pool contribution", async () => {
  const mock = makeRoom();
  const response = await remove(mock.room, [12]);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.game.players["player-1"].cards, [13]);
  assert.equal(result.game.prizePool, 16);
  assert.equal(mock.data.get("wallets")["player-1"].balance, 80);
  assert.equal(mock.data.get("wallets")["player-1"].transactions[0].amount, 10);
  assert.equal(mock.data.get("game").cards["12"], undefined);
});

test("repeating removal cannot issue a second refund", async () => {
  const mock = makeRoom();
  assert.equal((await remove(mock.room, [12])).status, 200);
  assert.equal((await remove(mock.room, [12])).status, 200);
  assert.equal(mock.data.get("wallets")["player-1"].balance, 80);
  assert.equal(mock.data.get("wallets")["player-1"].transactions.length, 1);
});

test("a player cannot remove or receive a refund for another player's card", async () => {
  const mock = makeRoom();
  const response = await remove(mock.room, [14]);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.game.cards["14"], "taken");
  assert.equal(mock.data.get("wallets")["player-1"].balance, 70);
  assert.equal(mock.data.get("wallets")["player-2"].balance, 50);
});

test("card removal is rejected after the round starts", async () => {
  const mock = makeRoom({ phase: "playing" });
  const response = await remove(mock.room, [12]);
  assert.equal(response.status, 409);
  assert.equal(mock.data.get("wallets")["player-1"].balance, 70);
  assert.equal(mock.data.get("game").cards["12"], "player-1");
});
