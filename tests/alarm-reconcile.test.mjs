import test from "node:test";
import assert from "node:assert/strict";
import { BingoRoom, remainingDrawDelay, nextDrawDeadline, sameDrawDeadline, HISTORY_LIMIT, retainHistory, prepareCardJoin, makeCardGrid } from "../worker.js";

function makeRoom(initialGame, initialAlarm = null, initialRoundCounter = 0) {
  const data = new Map([["game", initialGame], ["roundCounter", initialRoundCounter]]);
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
        put: async (key, value) => { data.set(key, value); }
      };
      return callback(txn);
    }
  };
  return {
    room: new BingoRoom({ storage }, { DRAW_INTERVAL_MS: "4000" }),
    getAlarm: () => alarm,
    getStoredGame: () => data.get("game"),
    setGame: game => data.set("game", game),
    storage
  };
}

test("transient alarm failure schedules a retry and the next alarm advances the round", async () => {
  const mock = makeRoom({
    phase: "playing",
    nextDrawAt: Date.now() - 1,
    roundId: "retry-round",
    roundNumber: 10,
    cards: {}, players: {}, winners: [],
    calledNumbers: [], currentNumber: null
  });
  const originalGame = mock.room.game.bind(mock.room);
  let failOnce = true;
  mock.room.game = async () => {
    if (failOnce) {
      failOnce = false;
      throw new Error("temporary storage failure");
    }
    return originalGame();
  };

  await assert.rejects(mock.room.alarm(), /temporary storage failure/);
  assert.ok(mock.getAlarm() >= Date.now() + 4900);
  assert.ok(mock.getAlarm() <= Date.now() + 5100);

  await mock.room.alarm();
  assert.equal(mock.getStoredGame().calledNumbers.length, 1);
  assert.equal(mock.getStoredGame().phase, "playing");
  assert.ok(mock.getStoredGame().nextDrawAt > Date.now());
});

test("a recreated Durable Object instance resumes the same persisted round", async () => {
  const mock = makeRoom({
    phase: "playing",
    nextDrawAt: Date.now() - 1,
    roundId: "restart-round",
    roundNumber: 11,
    cards: { "17": "player-1" },
    players: { "player-1": { name: "Player One", cards: [17] } },
    winners: [],
    calledNumbers: [4, 22, 51],
    currentNumber: 51
  });

  const restarted = new BingoRoom({ storage: mock.storage }, { DRAW_INTERVAL_MS: "4000" });
  const before = await restarted.game();
  assert.equal(before.roundId, "restart-round");
  assert.deepEqual(before.calledNumbers, [4, 22, 51]);
  assert.equal(before.cards["17"], "player-1");

  await restarted.alarm();
  const after = await restarted.game();
  assert.equal(after.roundId, "restart-round");
  assert.equal(after.phase, "playing");
  assert.equal(after.calledNumbers.length, 4);
  assert.equal(new Set(after.calledNumbers).size, 4);
  assert.ok(after.calledNumbers.includes(4));
  assert.ok(after.calledNumbers.includes(22));
  assert.ok(after.calledNumbers.includes(51));
  assert.equal(after.cards["17"], "player-1");
  assert.ok(after.nextDrawAt > Date.now());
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

test("paused round survives Durable Object recreation without drawing until resumed", async () => {
  const calledNumbers = [3, 18, 42, 67];
  const mock = makeRoom({
    phase: "paused",
    roundId: "paused-restart-round",
    roundNumber: 12,
    cards: { "21": "player-1" },
    players: { "player-1": { name: "Player One", cards: [21] } },
    winners: [],
    calledNumbers,
    currentNumber: 67,
    pausedAt: Date.now() - 5000,
    pausedRemainingMs: 2750
  }, Date.now() + 1000);
  await mock.room.reconcileAlarm();
  assert.equal(mock.getAlarm(), null);

  const restarted = new BingoRoom({ storage: mock.storage }, { DRAW_INTERVAL_MS: "4000" });
  await restarted.alarm();
  const paused = await restarted.game();
  assert.equal(paused.phase, "paused");
  assert.deepEqual(paused.calledNumbers, calledNumbers);
  assert.equal(paused.currentNumber, 67);
  assert.equal(paused.pausedRemainingMs, 2750);
  assert.equal(mock.getAlarm(), null);

  // Mirror the persisted state written by the authorized resume route.
  const resumedAt = Date.now();
  const remainingMs = Math.max(0, Number(paused.pausedRemainingMs));
  const resumed = {
    ...paused,
    phase: "playing",
    pausedAt: null,
    nextDrawAt: nextDrawDeadline(resumedAt, remainingMs)
  };
  delete resumed.pausedRemainingMs;
  mock.setGame(resumed);
  await restarted.reconcileAlarm();
  assert.ok(mock.getAlarm() >= resumedAt + 2700);
  assert.ok(mock.getAlarm() <= resumedAt + 2800);
  await restarted.alarm();
  assert.deepEqual((await restarted.game()).calledNumbers, calledNumbers);
  assert.equal((await restarted.game()).phase, "playing");
});

test("alarm reconciliation deletes alarm for waiting or paused games", async () => {
  const mock = makeRoom({
    phase: "paused", roundId: "r2", roundNumber: 2,
    cards: {}, players: {}, winners: []
  }, Date.now() + 5000);
  await mock.room.reconcileAlarm();
  assert.equal(mock.getAlarm(), null);
  mock.setGame({
    phase: "waiting", roundId: "r3", roundNumber: 3,
    cards: {}, players: {}, winners: []
  });
  await mock.room.reconcileAlarm();
  assert.equal(mock.getAlarm(), null);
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
  assert.equal(mock.getAlarm(), null);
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


test("alarm refuses to start countdown when its snapshot deadline is stale", async () => {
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
});

test("finished round records history once and automatically starts a clean next round", async () => {
  const mock = makeRoom({
    phase: "finished",
    roundId: "NB-000103",
    roundNumber: 103,
    restartAt: Date.now() - 1,
    startedAt: 1000,
    cards: { "12": "player-1" },
    players: { "player-1": { name: "One", cards: [12] } },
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

test("expired countdown transitions to playing and schedules first draw after the configured interval", async () => {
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
});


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


test("state polling advances an expired countdown even if the alarm was delayed", async () => {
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
});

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


test("state polling starts the next clean round when a finished-round restart alarm was delayed", async () => {
  const restartAt = Date.now() - 1;
  const mock = makeRoom({
    phase: "finished",
    roundId: "NB-STATE-RESTART-1",
    roundNumber: 103,
    cards: { "7": "player-1" },
    players: { "player-1": { name: "Player One", cards: [7] } },
    winners: [{ playerId: "player-1", cardId: 7, prize: 5 }],
    calledNumbers: [7, 19, 44],
    currentNumber: 44,
    restartAt,
    historyRecorded: true
  }, restartAt, 103);

  const response = await mock.room.fetch(new Request("https://bingo.test/state", {
    headers: { "X-Verified-Telegram-Id": "player-1" }
  }));
  const state = await response.json();

  assert.equal(response.status, 200);
  assert.equal(state.phase, "waiting");
  assert.equal(state.roundNumber, 104);
  assert.equal(state.roundId, "NB-000104");
  assert.deepEqual(state.calledNumbers, []);
  assert.deepEqual(state.winners, []);
  assert.deepEqual(state.cards, {});
  assert.deepEqual(state.players, {});
  assert.equal(mock.getStoredGame().phase, "waiting");
  assert.equal(mock.getStoredGame().roundNumber, 104);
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
  // Both alarms race for the same due draw; the serialized Durable Object
  // transaction must let only one commit the number, payout, ledger and history.
  await Promise.all([room.alarm(), room.alarm()]);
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

  // A recreated Durable Object must resume the finished-round transition,
  // without applying the same wallet payout or ledger/history records again.
  await storage.deleteAlarm(); // Cloudflare consumes the one-shot alarm before callback.
  const restartedRoom = new BingoRoom({ storage }, { DEMO_MODE: "true", DRAW_INTERVAL_MS: "4000" });
  await restartedRoom.alarm();
  assert.equal(data.get("demoWallets")["player-1"].balance, 45);
  assert.equal(data.get("demoWallets")["player-1"].totalBingoWinnings, 40);
  assert.equal(data.get("demoWallets")["player-1"].transactions.filter(entry => entry.id === "bingo-prize-NB-DOUBLE-PAYOUT-1-player-1").length, 1);
  assert.equal(data.get("platformLedger").filter(entry => entry.id === "bingo-prize-NB-DOUBLE-PAYOUT-1").length, 1);
  assert.equal(data.get("winnersHistory").filter(entry => entry.roundId === "NB-DOUBLE-PAYOUT-1").length, 1);
  assert.equal(data.get("game").phase, "finished");
});


test("alarm retries after a transient storage transaction failure without losing the pending draw", async () => {
  const mock = makeRoom({
    phase: "playing",
    nextDrawAt: Date.now() - 1,
    roundId: "retry-commit-round",
    roundNumber: 12,
    cards: {},
    players: {},
    winners: [],
    calledNumbers: [6, 31],
    currentNumber: 31,
    prizePool: 0
  });

  const originalTransaction = mock.storage.transaction.bind(mock.storage);
  let failCommitOnce = true;
  mock.storage.transaction = async callback => {
    if (failCommitOnce) {
      failCommitOnce = false;
      throw new Error("temporary transaction failure");
    }
    return originalTransaction(callback);
  };

  await assert.rejects(mock.room.alarm(), /temporary transaction failure/);
  assert.deepEqual(mock.getStoredGame().calledNumbers, [6, 31]);
  assert.ok(mock.getAlarm() >= Date.now() + 4900);
  assert.ok(mock.getAlarm() <= Date.now() + 5100);

  await mock.room.alarm();
  const saved = mock.getStoredGame();
  assert.equal(saved.calledNumbers.length, 3);
  assert.equal(new Set(saved.calledNumbers).size, 3);
  assert.ok(saved.calledNumbers.includes(6));
  assert.ok(saved.calledNumbers.includes(31));
  assert.ok(saved.nextDrawAt > Date.now());
});


test("finished round survives Durable Object restart and records history only once before next round", async () => {
  const finishedAt = Date.now() - 5000;
  const restartAt = Date.now() + 60000;
  const mock = makeRoom({
    phase: "finished",
    roundId: "NB-RECOVER-FINISHED-1",
    roundNumber: 20,
    startedAt: finishedAt - 30000,
    finishedAt,
    restartAt,
    historyRecorded: false,
    cards: { "7": "player-7" },
    players: { "player-7": { name: "Player Seven", cards: [7] } },
    winners: [{ playerId: "player-7", name: "Player Seven", cardId: 7, prize: 40 }],
    winner: { playerId: "player-7", name: "Player Seven", cardId: 7, prize: 40 },
    calledNumbers: [3, 18, 44],
    currentNumber: 44,
    prizePool: 40
  }, null, 20);

  await mock.room.alarm();
  let saved = mock.getStoredGame();
  assert.equal(saved.phase, "finished");
  assert.equal(saved.historyRecorded, true);
  assert.equal(mock.getAlarm(), restartAt);
  assert.equal((await mock.storage.get("gamesHistory")).length, 1);
  assert.equal((await mock.storage.get("gamesHistory"))[0].roundId, "NB-RECOVER-FINISHED-1");

  // Simulate the Durable Object being recreated while the completed round waits to restart.
  const restarted = new BingoRoom({ storage: mock.storage }, { DRAW_INTERVAL_MS: "4000" });
  // Cloudflare consumes a one-shot alarm before invoking alarm(); mirror that runtime behavior.
  await mock.storage.deleteAlarm();
  await restarted.alarm();
  saved = mock.getStoredGame();
  assert.equal(saved.phase, "finished");
  assert.equal((await mock.storage.get("gamesHistory")).length, 1);
  assert.equal(mock.getAlarm(), restartAt);

  // Once the persisted restart deadline is due, exactly one clean next round is created.
  saved.restartAt = Date.now() - 1;
  await mock.storage.put("game", saved);
  await mock.storage.deleteAlarm();
  await restarted.alarm();
  const next = mock.getStoredGame();
  assert.equal(next.phase, "waiting");
  assert.equal(next.roundNumber, 21);
  assert.equal(next.roundId, "NB-000021");
  assert.deepEqual(next.calledNumbers, []);
  assert.deepEqual(next.winners, []);
  assert.equal((await mock.storage.get("gamesHistory")).length, 1);
  assert.equal((await mock.storage.get("roundCounter")), 21);
  assert.equal(mock.getAlarm(), null);
});


test("simultaneous winning cards split the prize pool once across both wallets and history", async () => {
  const firstCard = makeCardGrid(1);
  const secondCard = makeCardGrid(2);
  const firstNumbers = new Set(firstCard.flat().filter(value => value !== "FREE").map(Number));
  const sharedNumber = secondCard.flat().filter(value => value !== "FREE").map(Number).find(number => firstNumbers.has(number));
  assert.ok(sharedNumber, "test cards should share at least one number");
  const calledNumbers = Array.from({ length: 75 }, (_, index) => index + 1).filter(number => number !== sharedNumber);
  const initialGame = {
    phase: "playing", nextDrawAt: Date.now() - 1,
    roundId: "NB-CO-WINNERS-1", roundNumber: 9002,
    startedAt: Date.now() - 60000,
    cards: { "1": "player-a", "2": "player-b" },
    players: {
      "player-a": { name: "Player A", cards: [1] },
      "player-b": { name: "Player B", cards: [2] }
    },
    winners: [], winner: null, calledNumbers,
    currentNumber: calledNumbers.at(-1), prizePool: 10
  };
  const data = new Map([
    ["game", initialGame],
    ["demoWallets", {
      "player-a": { balance: 1, totalBingoWinnings: 0, withdrawableBalance: 0, transactions: [] },
      "player-b": { balance: 2, totalBingoWinnings: 0, withdrawableBalance: 0, transactions: [] }
    }],
    ["wallets", {}],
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
  await Promise.all([room.alarm(), room.alarm()]);

  const saved = data.get("game");
  assert.equal(saved.phase, "finished");
  assert.equal(saved.winners.length, 2);
  assert.deepEqual(saved.winners.map(winner => winner.playerId).sort(), ["player-a", "player-b"]);
  const wallets = data.get("demoWallets");
  assert.equal(wallets["player-a"].balance, 6);
  assert.equal(wallets["player-b"].balance, 7);
  assert.equal(wallets["player-a"].totalBingoWinnings, 5);
  assert.equal(wallets["player-b"].totalBingoWinnings, 5);
  assert.equal(wallets["player-a"].withdrawableBalance, 5);
  assert.equal(wallets["player-b"].withdrawableBalance, 5);
  for (const playerId of ["player-a", "player-b"]) {
    assert.equal(wallets[playerId].transactions.filter(item => item.id === "bingo-prize-NB-CO-WINNERS-1-" + playerId).length, 1);
  }
  const ledger = data.get("platformLedger").filter(item => item.id === "bingo-prize-NB-CO-WINNERS-1");
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].amount, 10);
  assert.equal(ledger[0].winners.length, 2);
  assert.equal(data.get("winnersHistory").filter(item => item.roundId === "NB-CO-WINNERS-1").length, 2);
});
