import test from "node:test";
import assert from "node:assert/strict";
import { BingoRoom, remainingDrawDelay, nextDrawDeadline, sameDrawDeadline, HISTORY_LIMIT, retainHistory, prepareCardJoin, makeCardGrid, getEthiopianFreeGameSlots } from "../worker.js";

async function duringOpenGameHours(callback) {
  const originalNow = Date.now;
  Date.now = () => Date.UTC(2026, 11, 31, 12, 0);
  try {
    return await callback();
  } finally {
    Date.now = originalNow;
  }
}

function makeRoom(initialGame, initialAlarm = null, initialRoundCounter = 0) {
  const todayKeys = getEthiopianFreeGameSlots().map(slot => slot.dateKey + ":" + slot.key);
  const data = new Map([["game", initialGame], ["roundCounter", initialRoundCounter], ["scheduledFreeGameKeys", todayKeys]]);
  let alarm = initialAlarm;
  const storage = {
    async get(key) { return data.get(key); },
    async put(key, value) { data.set(key, value); },
    async getAlarm() { return alarm; },
    async setAlarm(value) { alarm = value; },
    async deleteAlarm() { alarm = null; },
    async transaction(callback) {
      const txn = {
        get: async key => data.get(key),
        put: async (key, value) => { data.set(key, value); },
        delete: async key => { data.delete(key); }
      };
      return callback(txn);
    }
  };
  return {
    room: new BingoRoom({ storage }, { DRAW_INTERVAL_MS: "4000" }),
    getAlarm: () => alarm,
    getStoredGame: () => data.get("game"),
    setGame: game => data.set("game", game),
    setStorageValue: (key, value) => data.set(key, value),
    getStorageValue: key => data.get(key)
  };
}

test("reconcileAlarm removes expired queued free games instead of polling every 30 seconds", async () => {
  const mock = makeRoom({
    phase: "finished", restartAt: Date.now() + 60000,
    roundId: "r-expired-queue", roundNumber: 10,
    cards: { "12": "player-1" }, players: {}, winners: []
  });
  mock.setStorageValue("scheduledFreeGameQueue", [{
    key: "expired-slot", dateKey: "2026-12-31", slot: "morning",
    ethiopianTime: "3:00", scheduledAt: Date.now() - 120000, prizeAmount: 2000
  }]);
  await mock.room.reconcileAlarm();
  assert.equal((mock.getStorageValue("scheduledFreeGameQueue") || []).length, 0);
  assert.equal(mock.getAlarm(), mock.getStoredGame().restartAt);
});

test("alarm reconciliation follows latest countdown state", async () => {
  const countdownEndsAt = Date.now() + 30000;
  const mock = makeRoom({
    phase: "countdown", countdownEndsAt, roundId: "r1",
    roundNumber: 1, cards: {}, players: {}, winners: []
  });
  await mock.room.reconcileAlarm();
  assert.equal(mock.getAlarm(), countdownEndsAt);
});

test("alarm reconciliation deletes alarm for waiting or paused games", async () => {
  const mock = makeRoom({
    phase: "paused", roundId: "r2", roundNumber: 2,
    cards: {}, players: {}, winners: []
  }, Date.now() + 5000);
  await mock.room.reconcileAlarm();
  const scheduleNow = Date.now();
  const nextScheduleAlarm = Math.min(...[
    ...getEthiopianFreeGameSlots(scheduleNow),
    ...getEthiopianFreeGameSlots(scheduleNow + 24 * 60 * 60 * 1000)
  ].map(slot => slot.scheduledAt).filter(at => at > scheduleNow));
  assert.equal(mock.getAlarm(), nextScheduleAlarm);
  mock.setGame({
    phase: "waiting", roundId: "r3", roundNumber: 3,
    cards: {}, players: {}, winners: []
  });
  await mock.room.reconcileAlarm();
  assert.ok(mock.getAlarm() > Date.now());
});

test("concurrent reconciliations serialize and leave alarm matching latest game", async () => {
  const mock = makeRoom({
    phase: "countdown", countdownEndsAt: Date.now() + 30000,
    roundId: "r4", roundNumber: 4, cards: {}, players: {}, winners: []
  });
  const first = mock.room.reconcileAlarm();
  mock.setGame({
    phase: "waiting", roundId: "r4", roundNumber: 4,
    cards: {}, players: {}, winners: []
  });
  const second = mock.room.reconcileAlarm();
  await Promise.all([first, second]);
  const scheduleNow = Date.now();
  const nextScheduleAlarm = Math.min(...[
    ...getEthiopianFreeGameSlots(scheduleNow),
    ...getEthiopianFreeGameSlots(scheduleNow + 24 * 60 * 60 * 1000)
  ].map(slot => slot.scheduledAt).filter(at => at > scheduleNow));
  assert.equal(mock.getAlarm(), nextScheduleAlarm);
});

test("playing alarm uses persisted next draw deadline instead of stale alarm", async () => {
  const nextDrawAt = Date.now() + 12000;
  const mock = makeRoom({
    phase: "playing", nextDrawAt, roundId: "r5",
    roundNumber: 5, cards: {}, players: {}, winners: []
  }, Date.now() + 1000);
  await mock.room.reconcileAlarm();
  assert.equal(mock.getAlarm(), nextDrawAt);
});

test("legacy playing game without deadline retains fallback scheduling", async () => {
  const mock = makeRoom({
    phase: "playing", roundId: "r6",
    roundNumber: 6, cards: {}, players: {}, winners: []
  });
  await mock.room.reconcileAlarm();
  assert.ok(mock.getAlarm() >= Date.now() + 3900);
});

test("early stale alarm does not draw before persisted deadline", async () => {
  const room = makeRoom({
    phase: "playing", nextDrawAt: Date.now() + 60000,
    roundId: "r7", roundNumber: 7, cards: {}, players: {},
    winners: [], calledNumbers: [], currentNumber: null
  }, Date.now() + 1000);
  await room.room.alarm();
  assert.deepEqual((await room.room.game()).calledNumbers, []);
  assert.equal(room.getAlarm() > Date.now(), true);
});

test("legacy playing state replaces a stale alarm with a fresh interval", async () => {
  const mock = makeRoom({
    phase: "playing", roundId: "r8",
    roundNumber: 8, cards: {}, players: {}, winners: []
  }, Date.now() + 1000);
  await mock.room.reconcileAlarm();
  assert.ok(mock.getAlarm() >= Date.now() + 3900);
  assert.ok(mock.getAlarm() > Date.now() + 3000);
});

test("pause stores the exact remaining draw delay", () => {
  const now = 50000;
  assert.equal(remainingDrawDelay(53750, now, 4000), 3750);
});

test("pause clamps an overdue draw deadline to zero", () => {
  assert.equal(remainingDrawDelay(49900, 50000, 4000), 0);
});

test("legacy playing state uses configured draw interval", () => {
  assert.equal(remainingDrawDelay(null, 50000, 4000), 4000);
});

test("resume creates a deadline from the preserved remaining delay", () => {
  assert.equal(nextDrawDeadline(80000, 3750), 83750);
});

test("resume with zero remaining delay is immediately due", () => {
  assert.equal(nextDrawDeadline(80000, 0), 80000);
});


test("stale alarm snapshot cannot draw after pause and resume change the deadline", () => {
  const observedDeadline = 90000;
  const resumedDeadline = 120000;
  assert.equal(sameDrawDeadline(resumedDeadline, observedDeadline), false);
  assert.equal(sameDrawDeadline(observedDeadline, observedDeadline), true);
  assert.equal(sameDrawDeadline(undefined, undefined), true);
});


test("alarm refuses to draw when its snapshot deadline is stale", async () => {
  const observedDeadline = Date.now() - 1000;
  const resumedDeadline = Date.now() + 60000;
  const mock = makeRoom({
    phase: "playing", nextDrawAt: observedDeadline,
    roundId: "r-stale", roundNumber: 9, cards: {}, players: {},
    winners: [], calledNumbers: [], currentNumber: null
  });
  const staleSnapshot = {
    phase: "playing", nextDrawAt: observedDeadline,
    roundId: "r-stale", roundNumber: 9, cards: {}, players: {},
    winners: [], calledNumbers: [], currentNumber: null
  };
  mock.setGame({
    ...staleSnapshot,
    nextDrawAt: resumedDeadline
  });
  mock.room.game = async () => structuredClone(staleSnapshot);
  await mock.room.alarm();
  assert.deepEqual(mock.getStoredGame().calledNumbers, []);
  assert.equal(mock.getStoredGame().nextDrawAt, resumedDeadline);
  assert.equal(mock.getAlarm(), null);
});


test("alarm refuses to start countdown when its snapshot deadline is stale", async () => duringOpenGameHours(async () => {
  const observedDeadline = Date.now() - 1000;
  const extendedDeadline = Date.now() + 60000;
  const storedGame = {
    phase: "countdown", countdownEndsAt: extendedDeadline,
    roundId: "r-countdown-stale", roundNumber: 10,
    cards: {}, players: {}, winners: []
  };
  const staleSnapshot = {
    ...storedGame, countdownEndsAt: observedDeadline
  };
  const mock = makeRoom(storedGame);
  mock.room.game = async () => structuredClone(staleSnapshot);
  await mock.room.alarm();
  assert.equal(mock.getStoredGame().phase, "countdown");
  assert.equal(mock.getStoredGame().countdownEndsAt, extendedDeadline);
  assert.equal(mock.getAlarm(), null);
}));

test("finished round records history once and automatically starts a clean next round", async () => {
  const mock = makeRoom({
    phase: "finished",
    roundId: "NB-000103",
    roundNumber: 103,
    restartAt: Date.now() - 1,
    startedAt: 1000,
    cards: { "12": "player-1" },
    players: { "player-1": { name: "One", cards: [] } },
    winners: [{ playerId: "player-1", name: "One", cardId: 12, prize: 80 }],
    winner: { playerId: "player-1", name: "One", cardId: 12, prize: 80 },
    calledNumbers: [7, 19, 42],
    currentNumber: 42,
    prizePool: 0
  }, null, 103);

  await mock.room.alarm();

  const next = mock.getStoredGame();
  assert.equal(next.phase, "waiting");
  assert.equal(next.roundNumber, 104);
  assert.equal(next.roundId, "NB-000104");
  assert.deepEqual(next.cards, {});
  assert.deepEqual(next.players, {});
  assert.deepEqual(next.calledNumbers, []);
  assert.equal(next.currentNumber, null);
  assert.deepEqual(next.winners, []);
  assert.equal(next.winner, null);
  assert.equal(next.prizePool, 0);

  const history = await mock.room.gamesHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].roundId, "NB-000103");
  assert.equal(history[0].calledCount, 3);
  assert.equal(history[0].winners[0].playerId, "player-1");
  assert.equal(history[0].players[0].cards, 1, "history card count must come from the authoritative round card map");
});

test("finished round keeps its scheduled restart when the alarm arrives early", async () => {
  const restartAt = Date.now() + 30000;
  const mock = makeRoom({
    phase: "finished",
    roundId: "NB-000104",
    roundNumber: 104,
    restartAt,
    cards: {},
    players: {},
    winners: [],
    calledNumbers: [],
    currentNumber: null
  }, Date.now() + 1000, 104);

  await mock.room.alarm();

  assert.equal(mock.getStoredGame().phase, "finished");
  assert.equal(mock.getStoredGame().restartAt, restartAt);
  assert.equal(mock.getAlarm(), restartAt);
  assert.equal((await mock.room.gamesHistory()).length, 1);
});

test("expired countdown transitions to playing and schedules first draw after the configured interval", async () => duringOpenGameHours(async () => {
  const mock = makeRoom({
    phase: "countdown",
    countdownEndsAt: Date.now() - 1,
    roundId: "r-countdown-expired",
    roundNumber: 98,
    cards: {},
    players: {},
    winners: [],
    calledNumbers: [],
    currentNumber: null
  });

  await mock.room.alarm();

  const saved = mock.getStoredGame();
  assert.equal(saved.phase, "playing");
  assert.equal(saved.countdownEndsAt, null);
  assert.equal(saved.calledNumbers.length, 0);
  assert.ok(saved.startedAt >= 0);
  assert.ok(saved.nextDrawAt >= Date.now() + 3900);
  assert.equal(mock.getAlarm(), saved.nextDrawAt);
}));


test("due playing alarm draws exactly one uncalled number and schedules the next draw", async () => {
  const mock = makeRoom({
    phase: "playing",
    nextDrawAt: Date.now() - 1,
    roundId: "r-draw-test",
    roundNumber: 99,
    cards: {},
    players: {},
    winners: [],
    calledNumbers: [],
    currentNumber: null,
    prizePool: 0
  });

  await mock.room.alarm();

  const saved = mock.getStoredGame();
  assert.equal(saved.phase, "playing");
  assert.equal(saved.calledNumbers.length, 1);
  assert.ok(Number.isInteger(saved.currentNumber));
  assert.ok(saved.currentNumber >= 1 && saved.currentNumber <= 75);
  assert.equal(saved.calledNumbers[0], saved.currentNumber);
  assert.ok(saved.nextDrawAt > Date.now());
});


test("successive due alarms call distinct numbers and preserve the four-second cadence", async () => {
  const mock = makeRoom({
    phase: "playing",
    nextDrawAt: Date.now() - 1,
    roundId: "r-sequential-draws",
    roundNumber: 100,
    cards: {},
    players: {},
    winners: [],
    calledNumbers: [],
    currentNumber: null,
    prizePool: 0
  });

  await mock.room.alarm();
  const first = mock.getStoredGame();
  assert.equal(first.calledNumbers.length, 1);
  assert.equal(new Set(first.calledNumbers).size, 1);
  assert.ok(first.nextDrawAt >= Date.now() + 3900);

  mock.setGame({ ...first, nextDrawAt: Date.now() - 1 });
  await mock.room.alarm();
  const second = mock.getStoredGame();
  assert.equal(second.calledNumbers.length, 2);
  assert.equal(new Set(second.calledNumbers).size, 2);
  assert.notEqual(second.currentNumber, first.currentNumber);
  assert.ok(second.nextDrawAt >= Date.now() + 3900);
});


test("history endpoints return private player history and safe public summaries", async () => {
  const data = new Map([
    ["game", {
      phase: "waiting", roundId: "NB-000100", roundNumber: 100,
      cards: {}, players: {}, winners: []
    }],
    ["winnersHistory", [
      { playerId: "player-1", name: "One", roundId: "NB-000099", cardId: 12, pattern: "FULL HOUSE", prize: 80 },
      { playerId: "player-2", name: "Two", roundId: "NB-000098", cardId: 8, pattern: "LINE", prize: 20 }
    ]],
    ["gamesHistory", [
      {
        id: "NB-000099", roundId: "NB-000099", startedAt: 1000, finishedAt: 2000,
        calledCount: 35,
        players: [
          { playerId: "player-1", name: "One", cards: 2 },
          { playerId: "player-2", name: "Two", cards: 1 }
        ],
        winners: [
          { playerId: "player-1", name: "One", cardId: 12, pattern: "FULL HOUSE" },
          { playerId: "player-2", name: "Two", cardId: 8, pattern: "LINE" }
        ]
      }
    ]]
  ]);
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
  const room = new BingoRoom({ storage }, { DRAW_INTERVAL_MS: "4000", ADMIN_TELEGRAM_ID: "7838251296" });
  const myResponse = await room.fetch(new Request("https://bingo.test/my-history", {
    headers: { "X-Verified-Telegram-Id": "player-1" }
  }));
  const myHistory = await myResponse.json();
  assert.equal(myResponse.status, 200);
  assert.equal(myHistory.winners.length, 1);
  assert.equal(myHistory.winners[0].playerId, "player-1");
  assert.equal(myHistory.games.length, 1);
  assert.deepEqual(myHistory.games[0].players.map(p => p.playerId), ["player-1"]);
  assert.deepEqual(myHistory.games[0].winners.map(w => w.playerId), ["player-1"]);

  const publicResponse = await room.fetch(new Request("https://bingo.test/public-history"));
  const publicHistory = await publicResponse.json();
  assert.equal(publicResponse.status, 200);
  assert.deepEqual(publicHistory.gamesHistory[0], {
    id: "NB-000099", roundId: "NB-000099", startedAt: 1000, finishedAt: 2000,
    calledCount: 35, playersCount: 2, winnersCount: 2
  });

  const adminResponse = await room.fetch(new Request("https://bingo.test/admin-history", { headers: { "X-Verified-Telegram-Id": "7838251296" } }));
  const adminHistory = await adminResponse.json();
  assert.equal(adminResponse.status, 200);
  assert.equal(adminHistory.gamesHistory.length, 1);
  assert.equal(adminHistory.winnersHistory.length, 2);
});


test("history retention keeps the newest 1000 records", () => {
  const records = Array.from({ length: HISTORY_LIMIT + 25 }, (_, i) => ({ id: i }));
  const retained = retainHistory(records);
  assert.equal(retained.length, HISTORY_LIMIT);
  assert.equal(retained[0].id, 0);
  assert.equal(retained.at(-1).id, HISTORY_LIMIT - 1);
  assert.deepEqual(retainHistory(null), []);
});


test("card registration charges only new cards and enforces ownership and limits", () => {
  const valid = prepareCardJoin([3, 3, 8], [3], { "3": "player-1" }, "waiting", "player-1");
  assert.deepEqual(valid.ids, [3, 8]);
  assert.deepEqual(valid.newCards, [8]);
  assert.equal(valid.charge, 10);

  const duplicateOwner = prepareCardJoin([12], [], { "12": "player-2" }, "waiting", "player-1");
  assert.equal(duplicateOwner.status, 409);

  const overLimit = prepareCardJoin([1, 2], [3, 4, 5, 6, 7, 8, 9], {}, "waiting", "player-1");
  assert.equal(overLimit.status, 409);

  const lateJoin = prepareCardJoin([9], [], {}, "playing", "player-1");
  assert.equal(lateJoin.status, 409);

  const invalidCard = prepareCardJoin([0], [], {}, "waiting", "player-1");
  assert.equal(invalidCard.status, 400);
});


test("state polling advances an expired countdown even if the alarm was delayed", async () => duringOpenGameHours(async () => {
  const mock = makeRoom({
    phase: "countdown",
    countdownEndsAt: Date.now() - 1,
    roundId: "r-state-countdown-fallback",
    roundNumber: 101,
    cards: {},
    players: {},
    winners: [],
    calledNumbers: [],
    currentNumber: null
  });

  const response = await mock.room.fetch(new Request("https://bingo.test/state", {
    headers: { "X-Verified-Telegram-Id": "player-1" }
  }));
  const state = await response.json();

  assert.equal(response.status, 200);
  assert.equal(state.phase, "playing");
  assert.equal(state.countdownEndsAt, null);
  assert.equal(state.calledNumbers.length, 0);
  assert.ok(state.nextDrawAt >= Date.now() + 3900);
  assert.equal(mock.getStoredGame().phase, "playing");
}));

test("state polling draws a due number when the durable object alarm was delayed", async () => {
  const mock = makeRoom({
    phase: "playing",
    nextDrawAt: Date.now() - 1,
    roundId: "r-state-draw-fallback",
    roundNumber: 102,
    cards: {},
    players: {},
    winners: [],
    calledNumbers: [],
    currentNumber: null,
    prizePool: 0
  });

  const response = await mock.room.fetch(new Request("https://bingo.test/state", {
    headers: { "X-Verified-Telegram-Id": "player-1" }
  }));
  const state = await response.json();

  assert.equal(response.status, 200);
  assert.equal(state.phase, "playing");
  assert.equal(state.calledNumbers.length, 1);
  assert.equal(state.currentNumber, state.calledNumbers[0]);
  assert.ok(state.currentNumber >= 1 && state.currentNumber <= 75);
  assert.ok(state.nextDrawAt > Date.now());
  assert.equal(mock.getStoredGame().calledNumbers.length, 1);
});


test("concurrent due alarms commit a winning round payout only once", async () => {
  const grid = makeCardGrid(1);
  const cardNumbers = grid.flat().filter(value => value !== "FREE");
  const missingNumber = cardNumbers[0];
  const calledNumbers = Array.from({ length: 75 }, (_, index) => index + 1)
    .filter(number => number !== missingNumber);
  const initialGame = {
    phase: "playing", nextDrawAt: Date.now() - 1,
    roundId: "NB-DOUBLE-PAYOUT-1", roundNumber: 9001,
    startedAt: Date.now() - 60000,
    cards: { "1": "player-1" },
    players: { "player-1": { name: "Winner", cards: [1] } },
    winners: [], winner: null, calledNumbers,
    currentNumber: calledNumbers.at(-1), prizePool: 40
  };
  const data = new Map([
    ["game", initialGame],
    ["demoWallets", { "player-1": { balance: 5, totalBingoWinnings: 0, withdrawableBalance: 0, transactions: [] } }],
    ["wallets", { "player-1": { balance: 5, totalBingoWinnings: 0, withdrawableBalance: 0, transactions: [] } }],
    ["platformLedger", []],
    ["platformLedgerArchiveBackfilled", true],
    ["winnersHistory", []],
    ["withdrawalRequests", []]
  ]);
  let transactionQueue = Promise.resolve();
  let alarm = null;
  const storage = {
    async get(key) { const value = data.get(key); return value === undefined ? undefined : structuredClone(value); },
    async put(key, value) { data.set(key, structuredClone(value)); },
    async getAlarm() { return alarm; },
    async setAlarm(value) { alarm = value; },
    async deleteAlarm() { alarm = null; },
    async transaction(callback) {
      const run = transactionQueue.then(() => callback({
        get: async key => { const value = data.get(key); return value === undefined ? undefined : structuredClone(value); },
        put: async (key, value) => { data.set(key, structuredClone(value)); },
        list: async ({ prefix }) => new Map([...data.entries()].filter(([key]) => key.startsWith(prefix)))
      }));
      transactionQueue = run.then(() => undefined, () => undefined);
      return run;
    }
  };
  const room = new BingoRoom({ storage }, { DEMO_MODE: "true", DRAW_INTERVAL_MS: "4000" });
  await room.alarm();
  await room.alarm();
  const savedGame = data.get("game");
  assert.equal(savedGame.calledNumbers.length, 75);
  assert.equal(savedGame.phase, "finished");
  assert.equal(savedGame.winners.length, 1);
  const demoWallet = data.get("demoWallets")["player-1"];
  const liveWallet = data.get("wallets")["player-1"];
  assert.equal(demoWallet.balance, 45, JSON.stringify({ demo: demoWallet, live: liveWallet }));
  const wallet = demoWallet;
  assert.equal(wallet.totalBingoWinnings, 40);
  assert.equal(wallet.withdrawableBalance, 40);
  assert.equal(wallet.transactions.filter(entry => entry.id === "bingo-prize-NB-DOUBLE-PAYOUT-1-player-1").length, 1);
  assert.equal(data.get("platformLedger").filter(entry => entry.id === "bingo-prize-NB-DOUBLE-PAYOUT-1").length, 1);
  assert.equal(data.get("winnersHistory").filter(entry => entry.roundId === "NB-DOUBLE-PAYOUT-1").length, 1);
  assert.equal(data.get("game").phase, "finished");
});


test("scheduled free games queue in order and reuse the immediately preceding normal-round card snapshot", async () => {
  const now = Date.now();
  const mock = makeRoom({
    phase: "finished", roundId: "NB-000200", roundNumber: 200,
    restartAt: now - 1, startedAt: now - 60000,
    cards: { "12": "player-1", "34": "player-2" },
    players: {
      "player-1": { name: "One", cards: [12], paidCardIds: [12], bonusCardIds: [] },
      "player-2": { name: "Two", cards: [34], paidCardIds: [34], bonusCardIds: [] }
    },
    winners: [], winner: null, calledNumbers: [], currentNumber: null, prizePool: 0
  }, null, 200);
  mock.setStorageValue("scheduledFreeGameQueue", [
    { key: "2026-12-31:morning", dateKey: "2026-12-31", slot: "morning", ethiopianTime: "3:00", scheduledAt: now - 5000, prizeAmount: 2000 },
    { key: "2026-12-31:day", dateKey: "2026-12-31", slot: "day", ethiopianTime: "8:00", scheduledAt: now - 4000, prizeAmount: 3000 }
  ]);
  mock.setStorageValue("freeGameSourceSnapshot", {
    sourceRoundId: "NB-OLD-SNAPSHOT", sourceRoundNumber: 199,
    cards: { "99": "old-player" },
    players: { "old-player": { name: "Old", cards: [99] } }
  });

  await mock.room.alarm();
  const freeRound = mock.getStoredGame();
  assert.equal(freeRound.roundType, "scheduled_free");
  assert.equal(freeRound.scheduledSlot, "day");
  assert.equal(freeRound.freePrizeAmount, 3000);
  assert.equal(freeRound.sourceRoundId, "NB-000200");
  assert.equal(freeRound.sourceRoundNumber, 200);
  assert.deepEqual(freeRound.cards, { "12": "player-1", "34": "player-2" });
  assert.deepEqual(freeRound.players, {
    "player-1": { name: "One", cards: [12], paidCardIds: [12], bonusCardIds: [] },
    "player-2": { name: "Two", cards: [34], paidCardIds: [34], bonusCardIds: [] }
  });
  assert.deepEqual(mock.getStorageValue("freeGameSourceSnapshot"), {
    sourceRoundId: "NB-000200",
    sourceRoundNumber: 200,
    cards: { "12": "player-1", "34": "player-2" },
    players: {
      "player-1": { name: "One", cards: [12], paidCardIds: [12], bonusCardIds: [] },
      "player-2": { name: "Two", cards: [34], paidCardIds: [34], bonusCardIds: [] }
    }
  });
  assert.equal((mock.getStorageValue("scheduledFreeGameQueue") || []).length, 0);
});


test("waiting and paused rounds retain an alarm while free games are queued", async () => {
  for (const phase of ["waiting", "paused"]) {
    const mock = makeRoom({
      phase, roundId: "NB-QUEUE-WAIT", roundNumber: 9,
      cards: {}, players: {}, winners: []
    });
    mock.setStorageValue("scheduledFreeGameQueue", [{
      key: "queued-slot", dateKey: "2026-12-31", slot: "morning",
      ethiopianTime: "3:00", scheduledAt: Date.now() - 1000, prizeAmount: 2000
    }]);
    await mock.room.alarm();
    assert.ok(mock.getAlarm() > Date.now(), phase + " phase must retain its normal next alarm");
    assert.equal(mock.getStoredGame().phase, phase);
    assert.equal(mock.getStorageValue("scheduledFreeGameQueue").length, 0,
      phase + " phase must skip the due slot instead of carrying it forward");
  }
});


test("Ethiopian free-game slots map to 09:00, 14:00 and 20:00 Addis time", () => {
  // 2026-12-31 00:00 in Addis Ababa is 2026-12-30 21:00 UTC.
  const localMidnight = Date.UTC(2026, 11, 30, 21, 0, 0);
  const slots = getEthiopianFreeGameSlots(localMidnight);
  assert.deepEqual(slots.map(slot => slot.key), ["morning", "day", "evening"]);
  assert.deepEqual(slots.map(slot => slot.dateKey), ["2026-12-31", "2026-12-31", "2026-12-31"]);
  assert.deepEqual(slots.map(slot => slot.scheduledAt), [
    Date.UTC(2026, 11, 31, 6, 0, 0),
    Date.UTC(2026, 11, 31, 11, 0, 0),
    Date.UTC(2026, 11, 31, 17, 0, 0)
  ]);
  assert.deepEqual(slots.map(slot => slot.prizeAmount), [2000, 3000, 2000]);
});

test("Ethiopian free-game slot dates roll over at Addis midnight", () => {
  const beforeMidnight = getEthiopianFreeGameSlots(Date.UTC(2026, 11, 31, 20, 59, 59));
  const atMidnight = getEthiopianFreeGameSlots(Date.UTC(2026, 11, 31, 21, 0, 0));
  assert.equal(beforeMidnight[0].dateKey, "2026-12-31");
  assert.equal(atMidnight[0].dateKey, "2027-01-01");
  assert.equal(atMidnight[0].scheduledAt, Date.UTC(2027, 0, 1, 6, 0, 0));
});


test("scheduled free game is skipped when the immediately preceding normal round has no cards", async () => {
  const originalNow = Date.now;
  const now = Date.UTC(2026, 11, 31, 6, 0, 30); // 3:00:30 AM Addis time
  Date.now = () => now;
  try {
    const mock = makeRoom({
      phase: "finished", roundId: "NB-000300", roundNumber: 300,
      restartAt: now - 1, cards: {}, players: {}, winners: [],
      calledNumbers: [], currentNumber: null, prizePool: 0
    }, null, 300);
    mock.setStorageValue("scheduledFreeGameKeys", []);
    await mock.room.enqueueDueFreeGames(now);
    assert.equal((mock.getStorageValue("scheduledFreeGameQueue") || []).length, 0);
    assert.ok((mock.getStorageValue("scheduledFreeGameKeys") || []).includes("2026-12-31:morning"));

    const nextRound = mock.getStoredGame();
    mock.setGame({
      ...nextRound,
      phase: "finished", restartAt: Date.now() - 1,
      cards: { "45": "player-9" },
      players: { "player-9": { name: "Nine", cards: [45] } }
    });
    await mock.room.alarm();
    assert.notEqual(mock.getStoredGame().roundType, "scheduled_free");
    assert.equal((mock.getStorageValue("scheduledFreeGameQueue") || []).length, 0);
  } finally {
    Date.now = originalNow;
  }
});


test("late morning free game is skipped and the current 8:00 slot keeps its 3000 prize", async () => {
  // 2026-12-31 14:00:30 Addis time = 11:00:30 UTC.
  const now = Date.UTC(2026, 11, 31, 11, 0, 30);
  const mock = makeRoom({
    phase: "finished", roundId: "NB-SKIP-MORNING", roundNumber: 400,
    restartAt: now - 1,
    cards: { "12": "player-1" },
    players: { "player-1": { name: "One", cards: [12] } },
    winners: [], calledNumbers: [], currentNumber: null
  });
  mock.setStorageValue("scheduledFreeGameKeys", []);

  await mock.room.enqueueDueFreeGames(now);
  const queue = mock.getStorageValue("scheduledFreeGameQueue") || [];
  assert.equal(queue.length, 1);
  assert.equal(queue[0].slot, "day");
  assert.equal(queue[0].prizeAmount, 3000);
  assert.ok((mock.getStorageValue("scheduledFreeGameKeys") || []).includes("2026-12-31:morning"));

  await mock.room.state.storage.transaction(async txn => {
    await mock.room.startQueuedFreeGameInTransaction(txn, mock.getStoredGame(), now);
  });
  const freeRound = mock.getStoredGame();
  assert.equal(freeRound.scheduledSlot, "day");
  assert.equal(freeRound.freePrizeAmount, 3000);
});

test("a scheduled free game is skipped when the normal round is still playing at its slot", async () => {
  // 2026-12-31 14:00:30 Addis time = 11:00:30 UTC.
  const now = Date.UTC(2026, 11, 31, 11, 0, 30);
  const mock = makeRoom({
    phase: "playing", roundId: "NB-STILL-PLAYING", roundNumber: 401,
    nextDrawAt: now + 1000,
    cards: { "12": "player-1" },
    players: { "player-1": { name: "One", cards: [12] } },
    winners: [], calledNumbers: [], currentNumber: null
  });
  mock.setStorageValue("scheduledFreeGameKeys", []);

  await mock.room.enqueueDueFreeGames(now);
  assert.equal((mock.getStorageValue("scheduledFreeGameQueue") || []).length, 0);
  assert.ok((mock.getStorageValue("scheduledFreeGameKeys") || []).includes("2026-12-31:day"));
});
