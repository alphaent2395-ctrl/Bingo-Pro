const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Secret"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json" }
  });
}

function seeded(seed) {
  let x = Math.sin(seed * 999.91) * 10000;
  return x - Math.floor(x);
}

function makeCardGrid(id) {
  let cols = [];
  for (let c = 0; c < 5; c++) {
    let start = c * 15 + 1, v = [];
    for (let k = 0; k < 5; k++) {
      let n = start + Math.floor(seeded(id * 37 + c * 11 + k * 19 + k * k) * 15);
      while (v.includes(n)) n = start + (n - start + 1) % 15;
      v.push(n);
    }
    cols.push(v);
  }
  let g = Array.from({ length: 5 }, (_, r) => cols.map(col => col[r]));
  g[2][2] = "FREE";
  return g;
}

function isLineWin(g, hit) {
  for (let i = 0; i < 5; i++) {
    if ([0, 1, 2, 3, 4].every(c => hit(i, c))) return true;
    if ([0, 1, 2, 3, 4].every(r => hit(r, i))) return true;
  }
  if ([0, 1, 2, 3, 4].every(i => hit(i, i))) return true;
  if ([0, 1, 2, 3, 4].every(i => hit(i, 4 - i))) return true;
  return false;
}

function isFourCornersWin(hit) {
  return hit(0, 0) && hit(0, 4) && hit(4, 0) && hit(4, 4);
}

function isFullHouseWin(hit) {
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 5; c++) {
      if (!hit(r, c)) return false;
    }
  }
  return true;
}

function checkWinPattern(cardId, calledNumbers, mode = "any") {
  const g = makeCardGrid(cardId);
  const calledSet = new Set(calledNumbers);
  const hit = (r, c) => g[r][c] === "FREE" || calledSet.has(g[r][c]);

  if (mode === "line") return isLineWin(g, hit) ? "Line" : null;
  if (mode === "corners") return isFourCornersWin(hit) ? "Four Corners" : null;
  if (mode === "full_house") return isFullHouseWin(hit) ? "Full House" : null;

  if (isFullHouseWin(hit)) return "Full House";
  if (isFourCornersWin(hit)) return "Four Corners";
  if (isLineWin(g, hit)) return "Line";
  return null;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);

    if (url.pathname === "/reset") {
      if (request.method !== "POST") {
        return json({ error: "Method not allowed" }, 405);
      }
      if (!env.ADMIN_SECRET) {
        return json({ error: "ADMIN_SECRET is not configured on this Worker" }, 500);
      }
      const suppliedSecret = request.headers.get("X-Admin-Secret") || "";
      if (suppliedSecret !== env.ADMIN_SECRET) {
        return json({ error: "Unauthorized: Admin only" }, 401);
      }
    }

    const id = env.BINGO_ROOM.idFromName("alpha-bingo-main");
    return env.BINGO_ROOM.get(id).fetch(request);
  }
};

export class BingoRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  getIntervalMs() {
    const raw = Number(this.env?.DRAW_INTERVAL_MS);
    if (!Number.isFinite(raw) || raw <= 0) return 3000;
    return Math.min(Math.max(Math.round(raw), 1000), 60000);
  }

  getWinMode() {
    const mode = String(this.env?.WIN_MODE || "any").toLowerCase();
    return ["any", "line", "corners", "full_house"].includes(mode) ? mode : "any";
  }

  async readWinnersHistory() {
    const list = await this.state.storage.get("winnersHistory");
    return Array.isArray(list) ? list : [];
  }

  async appendWinnerHistory(entry) {
    const currentList = await this.readWinnersHistory();
    const updated = [entry, ...currentList].slice(0, 50);
    await this.state.storage.put("winnersHistory", updated);
    return updated;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/state") {
      const game = await this.readGame();
      const winnersHistory = await this.readWinnersHistory();
      return json({ ...game, winnersHistory });
    }

    if (request.method === "GET" && url.pathname === "/winners") {
      const winnersHistory = await this.readWinnersHistory();
      return json({ ok: true, winnersHistory });
    }

    if (request.method === "POST" && url.pathname === "/reset") {
      await this.state.storage.deleteAlarm();
      const game = this.newGame();
      await this.state.storage.put("game", game);
      const winnersHistory = await this.readWinnersHistory();
      return json({ ok: true, game, winnersHistory });
    }

    if (request.method === "POST" && url.pathname === "/start") {
      const result = await this.state.storage.transaction(async txn => {
        const game = await txn.get("game") || this.newGame();
        if (game.phase === "finished") {
          return { error: "Round is finished. Reset required." };
        }
        if (Object.keys(game.cards || {}).length === 0) {
          return { error: "Select at least one card first." };
        }
        game.phase = "playing";
        game.countdownEndsAt = null;
        await txn.put("game", game);
        return { ok: true, game };
      });

      if (result.error) return json(result, 409);
      await this.state.storage.setAlarm(Date.now() + 800);
      const winnersHistory = await this.readWinnersHistory();
      return json({ ...result, winnersHistory });
    }

    if (request.method === "POST" && url.pathname === "/join") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }

      const playerId = String(body.playerId || "").trim();
      const name = String(body.name || "Player").trim().slice(0, 40);
      const requested = Array.isArray(body.cardIds) ? body.cardIds : [];
      const cardIds = [...new Set(requested.map(Number))];

      if (!playerId || !cardIds.length || cardIds.some(n => !Number.isInteger(n) || n < 1 || n > 600)) {
        return json({ error: "Invalid player or card numbers" }, 400);
      }

      const result = await this.state.storage.transaction(async txn => {
        const game = await txn.get("game") || this.newGame();
        if (game.phase === "playing" || game.phase === "finished") {
          return { error: "Round is not accepting cards" };
        }

        for (const card of cardIds) {
          const owner = game.cards[String(card)];
          if (owner && owner !== playerId) {
            return { error: `Card ${card} is already taken` };
          }
        }

        for (const card of cardIds) game.cards[String(card)] = playerId;

        game.players[playerId] = {
          name,
          cards: Object.keys(game.cards).filter(card => game.cards[card] === playerId).map(Number)
        };

        if (game.phase === "waiting" || game.phase === "countdown") {
          game.phase = "playing";
          game.countdownEndsAt = null;
        }

        await txn.put("game", game);
        return { ok: true, game };
      });

      if (result.error) return json(result, 409);

      if (result.game.phase === "playing") {
        await this.state.storage.setAlarm(Date.now() + 800);
      }
      const winnersHistory = await this.readWinnersHistory();
      return json({ ...result, winnersHistory });
    }

    if (request.method === "POST" && url.pathname === "/bingo") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }

      const playerId = String(body.playerId || "").trim();
      const cardId = Number(body.cardId);
      if (!playerId || !Number.isInteger(cardId) || cardId < 1 || cardId > 600) {
        return json({ error: "Invalid bingo claim" }, 400);
      }

      const winMode = this.getWinMode();

      const result = await this.state.storage.transaction(async txn => {
        const game = await txn.get("game") || this.newGame();
        if (game.phase === "finished" && game.winner) {
          return { error: `Round already won by ${game.winner.name}` };
        }
        if (game.cards[String(cardId)] !== playerId) {
          return { error: "This card does not belong to you" };
        }

        const pattern = checkWinPattern(cardId, game.calledNumbers, winMode);
        if (!pattern) {
          return { error: `Not a valid winning pattern yet (${winMode})` };
        }

        const winner = {
          id: `${Date.now()}-${playerId}-${cardId}`,
          playerId,
          name: game.players[playerId]?.name || "Player",
          cardId,
          pattern,
          callsCount: game.calledNumbers.length,
          wonAt: Date.now()
        };
        game.winner = winner;
        game.phase = "finished";
        await txn.put("game", game);
        return { ok: true, winner, game };
      });

      if (result.error) return json(result, 409);
      await this.state.storage.deleteAlarm();
      const winnersHistory = await this.appendWinnerHistory(result.winner);
      return json({ ...result, winnersHistory });
    }

    if (request.method === "POST" && url.pathname === "/leave") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }

      const playerId = String(body.playerId || "").trim();
      const cardIds = Array.isArray(body.cardIds) ? [...new Set(body.cardIds.map(Number))] : [];
      if (!playerId || !cardIds.length) {
        return json({ error: "Player and cards required" }, 400);
      }

      const result = await this.state.storage.transaction(async txn => {
        const game = await txn.get("game") || this.newGame();
        if (game.phase === "playing" || game.phase === "finished") {
          return { error: "Cannot remove cards after game starts" };
        }

        for (const card of cardIds) {
          if (game.cards[String(card)] === playerId) delete game.cards[String(card)];
        }

        const remaining = Object.keys(game.cards).filter(card => game.cards[card] === playerId).map(Number);
        if (remaining.length) {
          game.players[playerId].cards = remaining;
        } else {
          delete game.players[playerId];
        }

        if (Object.keys(game.cards).length === 0) {
          game.phase = "waiting";
          game.countdownEndsAt = null;
        }

        await txn.put("game", game);
        return { ok: true, game };
      });

      if (result.error) return json(result, 409);
      if (result.game.phase === "waiting") await this.state.storage.deleteAlarm();
      const winnersHistory = await this.readWinnersHistory();
      return json({ ...result, winnersHistory });
    }

    return json({ error: "Not found" }, 404);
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
      createdAt: Date.now()
    };
  }

  async readGame() {
    return (await this.state.storage.get("game")) || this.newGame();
  }

  async alarm() {
    const game = await this.readGame();
    const intervalMs = this.getIntervalMs();

    if (game.phase === "countdown") {
      game.phase = "playing";
      game.countdownEndsAt = null;
      await this.state.storage.put("game", game);
      await this.state.storage.setAlarm(Date.now() + intervalMs);
      return;
    }

    if (game.phase !== "playing") return;

    const remaining = [];
    for (let n = 1; n <= 75; n++) {
      if (!game.calledNumbers.includes(n)) remaining.push(n);
    }

    if (!remaining.length) {
      game.phase = "finished";
      await this.state.storage.put("game", game);
      return;
    }

    const next = remaining[Math.floor(Math.random() * remaining.length)];
    game.calledNumbers.push(next);
    game.currentNumber = next;

    if (game.calledNumbers.length === 75) game.phase = "finished";

    await this.state.storage.put("game", game);
    if (game.phase === "playing") await this.state.storage.setAlarm(Date.now() + intervalMs);
  }
}