var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// worker.js
var CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Telegram-Init-Data",
  "Access-Control-Max-Age": "86400"
};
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
  const receivedHash = params.get("hash") || "";
  const authDate = Number(params.get("auth_date") || 0);
  if (!receivedHash || !authDate) {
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
  if (!user || !user.id) {
    throw new Error("Telegram user information is missing.");
  }
  return {
    id: String(user.id),
    name: String(user.first_name || "Player").slice(0, 40)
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
function checkWin(cardId, calledNumbers, mode = "any") {
  const grid = makeCardGrid(cardId);
  const called = new Set(calledNumbers);
  const hit = /* @__PURE__ */ __name((r, c) => grid[r][c] === "FREE" || called.has(grid[r][c]), "hit");
  const line = Array.from(
    { length: 5 },
    (_, i) => [0, 1, 2, 3, 4].every((c) => hit(i, c)) || [0, 1, 2, 3, 4].every((r) => hit(r, i))
  ).some(Boolean);
  const rowLines = Array.from({ length: 5 }, (_, r) => [0,1,2,3,4].every(c => hit(r,c))).filter(Boolean).length;
  const colLines = Array.from({ length: 5 }, (_, c) => [0,1,2,3,4].every(r => hit(r,c))).filter(Boolean).length;
  const twoLines = rowLines + colLines >= 2;
  const diagonal = [0,1,2,3,4].every(i => hit(i,i)) || [0,1,2,3,4].every(i => hit(i,4-i));
  const corners = hit(0, 0) && hit(0, 4) && hit(4, 0) && hit(4, 4);
  const full = grid.every(
    (row, r) => row.every((_, c) => hit(r, c))
  );
  if (mode === "line") return line ? "Line" : null;
  if (mode === "two_lines") return twoLines ? "Two Lines" : null;
  if (mode === "diagonal") return diagonal ? "Diagonal" : null;
  if (mode === "corners") return corners ? "Four Corners" : null;
  if (mode === "full_house") return full ? "Full House" : null;
  return full ? "Full House" : twoLines ? "Two Lines" : corners ? "Four Corners" : diagonal ? "Diagonal" : line ? "Line" : null;
}
__name(checkWin, "checkWin");
var worker_default = {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: CORS
      });
    }
    const url = new URL(request.url);
    if (![
      "/state",
      "/admin-history",
      "/my-history",
      "/winners",
      "/join",
      "/start",
      "/bingo",
      "/leave",
      "/reset",
      "/pause",
      "/resume"
    ].includes(url.pathname)) {
      return json({ error: "Not found" }, 404);
    }
    try {
      const user = await authenticate(request, env);
      if (["/reset", "/pause", "/resume", "/admin-history"].includes(url.pathname) && user.id !== String(env.ADMIN_TELEGRAM_ID || "")) {
        return json({ error: "Admin only." }, 403);
      }
      const headers = new Headers(request.headers);
      headers.set("X-Verified-Telegram-Id", user.id);
      headers.set("X-Verified-Telegram-Name", user.name);
      const forwarded = new Request(request, { headers });
      const id = env.BINGO_ROOM.idFromName("bingo-pro-demo-room");
      return env.BINGO_ROOM.get(id).fetch(forwarded);
    } catch (e) {
      return json({
        error: e.message || "Authentication failed."
      }, 401);
    }
  }
};
var BingoRoom = class {
  static {
    __name(this, "BingoRoom");
  }
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }
  interval() {
    const n = Number(this.env.DRAW_INTERVAL_MS);
    return Number.isFinite(n) && n >= 1e3 ? Math.min(n, 6e4) : 4e3;
  }
  winMode() {
    const m = String(this.env.WIN_MODE || "any").toLowerCase();
    return ["any", "line", "two_lines", "diagonal", "corners", "full_house"].includes(m) ? m : "any";
  }
  newGame() {
    return {
      phase: "waiting",
      cards: {},
      players: {},
      calledNumbers: [],
      currentNumber: null,
      countdownEndsAt: null,
      winner: null,
      winners: [],
      createdAt: Date.now()
    };
  }
  async game() {
    const g = await this.state.storage.get("game") || this.newGame();
    if (!Array.isArray(g.winners)) g.winners = g.winner ? [g.winner] : [];
    return g;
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
    const isAdmin = userId === String(this.env.ADMIN_TELEGRAM_ID || "");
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
        callsCount: w.callsCount, wonAt: w.wonAt
      })),
      winner: g.winner ? {
        name: g.winner.name, pattern: g.winner.pattern,
        cardId: g.winner.cardId, callsCount: g.winner.callsCount,
        wonAt: g.winner.wonAt
      } : null
    };
  }
  async fetch(request) {
    const url = new URL(request.url);
    const userId = request.headers.get("X-Verified-Telegram-Id") || "";
    const userName = request.headers.get("X-Verified-Telegram-Name") || "Player";
    const method = request.method;
    if (method === "GET" && url.pathname === "/admin-history") {
      return json({
        ok: true,
        winnersHistory: await this.history(),
        gamesHistory: await this.gamesHistory()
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
    if (method === "GET" && url.pathname === "/state") {
      const g = await this.game();
      return json(this.publicGame(g, userId));
    }
    if (method === "GET" && url.pathname === "/winners") {
      const allWinners = await this.history();
      return json({
        ok: true,
        winnersHistory: allWinners.filter(w => String(w.playerId) === userId)
      });
    }
    if (method !== "POST") {
      return json({ error: "Method not allowed" }, 405);
    }
    let body = {};
    try {
      body = await request.json();
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }
    if (url.pathname === "/join") {
      const ids = Array.isArray(body.cardIds) ? [...new Set(body.cardIds.map(Number))] : [];
      if (!ids.length || ids.some((n) => !Number.isInteger(n) || n < 1 || n > 600)) {
        return json({
          error: "Choose one or more valid cards (1\u2013600)."
        }, 400);
      }
      const result = await this.state.storage.transaction(async (txn) => {
        const g = await txn.get("game") || this.newGame();
        if (!["waiting", "countdown"].includes(g.phase)) {
          return { error: "The round has already started." };
        }
        const alreadyOwned = Object.keys(g.cards)
          .filter((card) => g.cards[card] === userId)
          .map(Number);
        if (new Set([...alreadyOwned, ...ids]).size > 4) {
          return { error: "You can select a maximum of 4 cards per player." };
        }
        for (const card of ids) {
          const owner = g.cards[String(card)];
          if (owner && owner !== userId) {
            return { error: `Card ${card} is already taken.` };
          }
        }
        for (const card of ids) {
          g.cards[String(card)] = userId;
        }
        g.players[userId] = {
          name: userName,
          cards: Object.keys(g.cards).filter((k) => g.cards[k] === userId).map(Number)
        };
        if (g.phase === "waiting") {
          g.phase = "countdown";
          g.countdownEndsAt = Date.now() + 3e4;
        }
        await txn.put("game", g);
        return { ok: true, game: g };
      });
      if (result.error) return json(result, 409);
      if (result.game.phase === "countdown") {
        await this.state.storage.setAlarm(
          result.game.countdownEndsAt
        );
      }
      return json({
        ...result,
        game: this.publicGame(result.game, userId)
      });
    }
    if (url.pathname === "/start") {
      const result = await this.state.storage.transaction(async (txn) => {
        const g = await txn.get("game") || this.newGame();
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
        g.countdownEndsAt = null;
        await txn.put("game", g);
        return { ok: true, game: g };
      });
      if (result.error) return json(result, 409);
      await this.state.storage.setAlarm(
        Date.now() + this.interval()
      );
      return json({ ...result, game: this.publicGame(result.game, userId) });
    }
    if (url.pathname === "/bingo") {
      const cardId = Number(body.cardId);
      if (!Number.isInteger(cardId) || cardId < 1 || cardId > 600) return json({ error: "Invalid card." }, 400);
      const result = await this.state.storage.transaction(async (txn) => {
        const g = await txn.get("game") || this.newGame();
        if (g.phase !== "playing") return { error: "The round is not playing." };
        if (g.cards[String(cardId)] !== userId) return { error: "This card is not yours." };
        g.winners = Array.isArray(g.winners) ? g.winners : (g.winner ? [g.winner] : []);
        if (g.winners.some(w => w.playerId === userId && Number(w.cardId) === cardId)) return { error: "This card has already been registered as a winner." };
        const pattern = checkWin(cardId, g.calledNumbers, this.winMode());
        if (!pattern) return { error: "Bingo pattern is not complete yet." };
        const winner = {
          id: `${Date.now()}-${userId}-${cardId}`, playerId: userId,
          name: g.players[userId]?.name || userName, cardId, pattern,
          callsCount: g.calledNumbers.length, wonAt: Date.now()
        };
        g.winners.push(winner);
        g.winner = g.winners[0] || null; // compatibility with older clients
        const savedHistory = await txn.get("winnersHistory") || [];
        const history = Array.isArray(savedHistory) ? savedHistory : [];
        if (!history.some(w => w.id === winner.id)) history.unshift(winner);
        const trimmed = history.slice(0, 100);
        await txn.put("winnersHistory", trimmed);
        await txn.put("game", g);
        return { ok: true, winner, winners: g.winners, game: g, winnersHistory: trimmed };
      });
      if (result.error) return json(result, 409);
      return json({ ...result, game: this.publicGame(result.game, userId), winnersHistory: undefined });
    }
    if (url.pathname === "/leave") {
      const ids = Array.isArray(body.cardIds) ? [...new Set(body.cardIds.map(Number))] : [];
      const result = await this.state.storage.transaction(async (txn) => {
        const g = await txn.get("game") || this.newGame();
        if (!["waiting", "countdown"].includes(g.phase)) {
          return {
            error: "Cards cannot be removed after the game starts."
          };
        }
        for (const card of ids) {
          if (g.cards[String(card)] === userId) {
            delete g.cards[String(card)];
          }
        }
        const remaining = Object.keys(g.cards).filter((k) => g.cards[k] === userId).map(Number);
        if (remaining.length) {
          g.players[userId] = {
            ...g.players[userId] || {},
            name: userName,
            cards: remaining
          };
        } else {
          delete g.players[userId];
        }
        if (!Object.keys(g.cards).length) {
          g.phase = "waiting";
          g.countdownEndsAt = null;
        }
        await txn.put("game", g);
        return { ok: true, game: g };
      });
      if (result.error) return json(result, 409);
      if (result.game.phase === "waiting") {
        await this.state.storage.deleteAlarm();
      }
      return json({ ...result, game: this.publicGame(result.game, userId) });
    }
    if (url.pathname === "/pause") {
      const g = await this.game();
      if (g.phase !== "playing") return json({ error: "Only an active round can be paused." }, 409);
      g.phase = "paused";
      g.pausedAt = Date.now();
      await this.state.storage.put("game", g);
      await this.state.storage.deleteAlarm();
      return json({ ok: true, game: this.publicGame(g, userId) });
    }
    if (url.pathname === "/resume") {
      const g = await this.game();
      if (g.phase !== "paused") return json({ error: "The round is not paused." }, 409);
      g.phase = "playing";
      g.pausedAt = null;
      await this.state.storage.put("game", g);
      await this.state.storage.setAlarm(Date.now() + this.interval());
      return json({ ok: true, game: this.publicGame(g, userId) });
    }
    if (url.pathname === "/reset") {
      await this.state.storage.deleteAlarm();
      const previous = await this.game();
      if (Object.keys(previous.players || {}).length && !previous.historyRecorded) {
        const games = await this.gamesHistory();
        const record = {
          id: String(previous.createdAt || Date.now()),
          startedAt: previous.phase === "playing" || previous.phase === "paused" || previous.phase === "finished" ? (previous.startedAt || previous.createdAt || null) : null,
          finishedAt: Date.now(),
          endedByAdmin: true,
          phaseAtReset: previous.phase,
          players: Object.entries(previous.players || {}).map(([playerId, p]) => ({
            playerId, name: p.name || "Player", cards: (p.cards || []).length
          })),
          calledCount: (previous.calledNumbers || []).length,
          winners: Array.isArray(previous.winners) ? previous.winners : (previous.winner ? [previous.winner] : [])
        };
        await this.state.storage.put("gamesHistory", [record, ...games].slice(0, 100));
      }
      const g = this.newGame();
      await this.state.storage.put("game", g);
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
    const g = await this.game();

    // ዙሩ ከተጠናቀቀ (አሸናፊ ቢኖርም ባይኖርም) ከ10 ሰከንድ በኋላ አዲስ ዙር
    if (g.phase === "finished") {
      if (!g.historyRecorded) {
        const games = await this.gamesHistory();
        const record = {
          id: String(g.createdAt || Date.now()),
          startedAt: g.startedAt || null,
          finishedAt: Date.now(),
          players: Object.entries(g.players || {}).map(([playerId, p]) => ({
            playerId, name: p.name || "Player", cards: (p.cards || []).length
          })),
          calledCount: (g.calledNumbers || []).length,
          winners: Array.isArray(g.winners) ? g.winners : (g.winner ? [g.winner] : [])
        };
        await this.state.storage.put("gamesHistory", [record, ...games].slice(0, 100));
        g.historyRecorded = true;
        await this.state.storage.put("game", g);
      }
      // restartAt ካልተቀመጠ የ10 ሰከንድ ጊዜ ጀምር
      const restartAt = Number(g.restartAt) || (Date.now() + 1e4);
      const remaining2 = restartAt - Date.now();

      if (remaining2 > 0) {
        if (!g.restartAt) {
          g.restartAt = restartAt;
          await this.state.storage.put("game", g);
        }
        await this.state.storage.setAlarm(restartAt);
        return;
      }

      // አዲስ ዙር፤ አሮጌ ካርዶችና ተጫዋቾች ይጸዳሉ።
      // winnersHistory በተለየ storage key ስለሚቀመጥ አይጠፋም።
      const nextGame = this.newGame();
      await this.state.storage.put("game", nextGame);
      return;
    }

    // የመጀመሪያ ቆጠራ
    if (g.phase === "countdown") {
      const remaining2 = Number(g.countdownEndsAt) - Date.now();

      if (remaining2 > 0) {
        await this.state.storage.setAlarm(Number(g.countdownEndsAt));
        return;
      }

      g.phase = "playing";
      g.startedAt = Date.now();
      g.countdownEndsAt = null;
      await this.state.storage.put("game", g);
      await this.state.storage.setAlarm(
        Date.now() + this.interval()
      );
      return;
    }

    if (g.phase === "paused") return;
    if (g.phase !== "playing") return;

    const remaining = Array.from(
      { length: 75 },
      (_, i) => i + 1
    ).filter((n) => !g.calledNumbers.includes(n));

    if (!remaining.length) {
      g.phase = "finished";
      g.restartAt = Date.now() + 1e4;
      await this.state.storage.put("game", g);
      await this.state.storage.setAlarm(g.restartAt);
      return;
    }

    const next = remaining[
      Math.floor(Math.random() * remaining.length)
    ];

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
      const pattern = checkWin(cardId, g.calledNumbers, "any");
      if (!pattern) continue;
      const winner = {
        id: `${g.createdAt || Date.now()}-${ownerId}-${cardId}`,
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
    if (newlyWon.length) {
      g.winners = [...existingWinners, ...newlyWon];
      g.winner = g.winners[0] || null;
      g.phase = "finished";
      g.restartAt = Date.now() + 1e4;
      const saved = await this.history();
      const ids = new Set(saved.map(w => w.id));
      const combined = [...newlyWon.filter(w => !ids.has(w.id)), ...saved].slice(0, 100);
      await this.state.storage.put("winnersHistory", combined);
    }

    if (g.calledNumbers.length >= 75 && g.phase !== "finished") {
      g.phase = "finished";
      g.restartAt = Date.now() + 1e4;
    }

    await this.state.storage.put("game", g);

    if (g.phase === "playing") {
      await this.state.storage.setAlarm(
        Date.now() + this.interval()
      );
    } else if (g.restartAt) {
      await this.state.storage.setAlarm(g.restartAt);
    }
  }
};

export { BingoRoom, worker_default as default };



