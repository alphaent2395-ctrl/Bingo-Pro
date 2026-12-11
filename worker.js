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

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);

    // Protect the admin reset endpoint before it reaches the Durable Object.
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
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/state") {
      return json(await this.readGame());
    }

    if (request.method === "POST" && url.pathname === "/reset") {
      // The outer Worker has already checked X-Admin-Secret.
      await this.state.storage.deleteAlarm();
      const game = this.newGame();
      await this.state.storage.put("game", game);
      return json({ ok: true, game });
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

        if (game.phase === "waiting") {
          game.phase = "countdown";
          game.countdownEndsAt = Date.now() + 30000;
        }

        await txn.put("game", game);
        return { ok: true, game };
      });

      if (result.error) return json(result, 409);
      if (result.game.phase === "countdown") {
        await this.state.storage.setAlarm(result.game.countdownEndsAt);
      }
      return json(result);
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
      return json(result);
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
      createdAt: Date.now()
    };
  }

  async readGame() {
    return (await this.state.storage.get("game")) || this.newGame();
  }

  async alarm() {
    const game = await this.readGame();

    if (game.phase === "countdown") {
      game.phase = "playing";
      game.countdownEndsAt = null;
      await this.state.storage.put("game", game);
      await this.state.storage.setAlarm(Date.now() + 3000);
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
    if (game.phase === "playing") await this.state.storage.setAlarm(Date.now() + 3000);
  }
}
