import test from "node:test";
import assert from "node:assert/strict";
import { BingoRoom } from "../worker.js";

test("an already-playing round continues drawing after 22:00 Addis Ababa time", async () => {
  const originalNow = Date.now;
  // 19:00 UTC is exactly 22:00 in Africa/Addis_Ababa.
  Date.now = () => Date.UTC(2026, 11, 31, 19, 0, 0);
  try {
    const now = Date.now();
    const game = {
      phase: "playing",
      nextDrawAt: now - 1,
      roundId: "r-playing-after-close",
      roundNumber: 700,
      cards: {},
      players: {},
      winners: [],
      calledNumbers: [],
      currentNumber: null,
      prizePool: 0
    };
    const data = new Map([
      ["game", game],
      ["scheduledFreeGameQueue", []],
      ["scheduledFreeGameKeys", []]
    ]);
    let alarm = null;
    const storage = {
      async get(key) { return data.get(key); },
      async put(key, value) { data.set(key, value); },
      async getAlarm() { return alarm; },
      async setAlarm(value) { alarm = value; },
      async deleteAlarm() { alarm = null; },
      async transaction(callback) {
        return callback({
          get: async key => data.get(key),
          put: async (key, value) => { data.set(key, value); },
          delete: async key => { data.delete(key); }
        });
      }
    };
    const room = new BingoRoom({ storage }, { DEMO_MODE: "true", DRAW_INTERVAL_MS: "4000" });

    await room.alarm();

    const saved = data.get("game");
    assert.equal(saved.phase, "playing");
    assert.equal(saved.calledNumbers.length, 1);
    assert.ok(Number.isInteger(saved.currentNumber));
    assert.ok(saved.currentNumber >= 1 && saved.currentNumber <= 75);
    assert.equal(saved.calledNumbers[0], saved.currentNumber);
    assert.ok(saved.nextDrawAt > Date.now());
    // The alarm is reconciled asynchronously by the Durable Object runtime.
  } finally {
    Date.now = originalNow;
  }
});
