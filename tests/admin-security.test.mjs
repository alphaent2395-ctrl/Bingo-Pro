import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const worker = readFileSync(new URL("../worker.js", import.meta.url), "utf8");

test("privileged admin endpoints are protected by the Worker ADMIN_TELEGRAM_ID guard", () => {
  const routesStart = worker.indexOf("var ADMIN_ONLY_ROUTES = new Set([");
  const routesEnd = worker.indexOf("]);", routesStart);
  assert.ok(routesStart >= 0 && routesEnd > routesStart, "admin route allowlist must exist");
  const routes = worker.slice(routesStart, routesEnd);
  for (const route of [
    "/reset", "/pause", "/resume", "/admin-history", "/admin-activity",
    "/admin-deposits", "/admin-bans", "/admin-ban", "/admin-wallet",
    "/admin-platform-ledger", "/admin-ledger-close", "/admin-ledger-closes",
    "/admin-withdrawals", "/admin-agents", "/admin-agent",
    "/admin-agent-history", "/admin-agent-report", "/admin-agent-assign",
    "/admin-agent-transfer-all", "/admin-agent-commission-rate",
    "/admin-agent-commission-payout", "/admin-agent-commission-evidence",
    "/admin-players", "/admin-analytics", "/admin-wallet-audit",
    "/admin-wallet-audit-integrity", "/admin-wallet-storage-status", "/admin-withdrawal-reconciliation",
    "/admin-withdrawal-audit-review", "/admin-withdrawal-audit-snapshot",
    "/admin-deposit-reconciliation", "/confirm-withdrawal-paid"
  ]) assert.ok(routes.includes(JSON.stringify(route)), route + " must be admin-only");
});

test("wallet migration is admin-only, resumable in batches, and keeps legacy reads active", () => {
  const routesStart = worker.indexOf("var ADMIN_ONLY_ROUTES = new Set([");
  const routesEnd = worker.indexOf("]);", routesStart);
  assert.ok(worker.slice(routesStart, routesEnd).includes('"/admin-wallet-migration"'));
  const helperStart = worker.indexOf("async function persistWalletMap");
  const helperEnd = worker.indexOf("__name(persistWalletMap", helperStart);
  const helper = worker.slice(helperStart, helperEnd);
  assert.ok(helper.includes('txn.put(storeKey, wallets)'));
  assert.ok(helper.includes('"walletRecord:v1:" + storeKey + ":" + playerId'));
  assert.ok(helper.includes('["running", "copied", "verified"]'));
  const routeStart = worker.indexOf('if (url.pathname === "/admin-wallet-migration")');
  const routeEnd = worker.indexOf('if (url.pathname === "/admin-wallet-storage-status"', routeStart);
  const route = worker.slice(routeStart, routeEnd);
  assert.ok(route.includes('if (userId !== this.adminId())'));
  assert.ok(route.includes('.slice(0, 50)'));
  assert.ok(route.includes('status: "running"'));
  assert.ok(route.includes(': "copied"'));
  assert.ok(route.includes('status: ok ? "verified" : "needs_review"'));
  assert.ok(route.includes('readCutover: false'));
  assert.ok(route.includes('txn.get(storeKey)'));
  assert.ok(!worker.includes('txn.put(walletStoreKey, wallets)'));
  assert.ok(!worker.includes('txn.put("wallets", wallets)'));
  assert.ok(!worker.includes('txn.put("demoWallets", wallets)'));
  assert.ok(worker.includes('persistWalletMap(txn, demoMode ? "demoWallets" : "wallets", wallets, Object.keys(payout.payoutsByPlayer || {}))'));
});

test("platform ledger shadow migration is admin-only, resumable, and batch verified", () => {
  const routesStart = worker.indexOf("var ADMIN_ONLY_ROUTES = new Set([");
  const routesEnd = worker.indexOf("]);", routesStart);
  assert.ok(worker.slice(routesStart, routesEnd).includes('"/admin-ledger-migration"'));
  const identityStart = worker.indexOf("function platformLedgerShadowIdentity");
  const identityEnd = worker.indexOf("__name(platformLedgerShadowIdentity", identityStart);
  assert.ok(worker.slice(identityStart, identityEnd).includes('item.requestId'));
  const mirrorStart = worker.indexOf("async function persistPlatformLedgerShadow");
  const mirrorEnd = worker.indexOf("__name(persistPlatformLedgerShadow", mirrorStart);
  assert.ok(worker.slice(mirrorStart, mirrorEnd).includes('"platformLedgerRecord:v1:"'));
  const appendStart = worker.indexOf("async function appendPlatformLedger");
  const appendEnd = worker.indexOf("__name(appendPlatformLedger", appendStart);
  assert.ok(worker.slice(appendStart, appendEnd).includes("persistPlatformLedgerShadow(txn, item)"));
  const routeStart = worker.indexOf('if (url.pathname === "/admin-ledger-migration")');
  const routeEnd = worker.indexOf('if (url.pathname === "/admin-wallet-storage-status"', routeStart);
  const route = worker.slice(routeStart, routeEnd);
  assert.ok(route.includes('if (userId !== this.adminId())'));
  assert.ok(route.includes('batchCount < 50'));
  assert.ok(route.includes("sourceCursor"));
  assert.ok(route.includes("verifySourceCursor"));
  assert.ok(route.includes("uniqueRows(rows).filter(([identity]) => identity > sourceCursor)"));
  assert.ok(!route.includes("sourceOffset"));
  assert.ok(route.includes('status: hasMore ? "running" : "copied"'));
  assert.ok(route.includes('status: hasMore ? "verifying" : ok ? "verified" : "needs_review"'));
  assert.ok(route.includes('readCutover: false'));
  assert.ok(route.includes('platformLedgerArchive:'));
});

test("wallet storage diagnostics are admin-only and expose aggregate metadata only", () => {
  const routesStart = worker.indexOf("var ADMIN_ONLY_ROUTES = new Set([");
  const routesEnd = worker.indexOf("]);", routesStart);
  assert.ok(worker.slice(routesStart, routesEnd).includes('"/admin-wallet-storage-status"'));
  const routeStart = worker.indexOf('if (url.pathname === "/admin-wallet-storage-status" && method === "GET")');
  const routeEnd = worker.indexOf('if (url.pathname === "/admin-wallet-audit")', routeStart);
  const route = worker.slice(routeStart, routeEnd);
  assert.ok(route.includes('if (userId !== this.adminId())'));
  assert.ok(route.includes('new TextEncoder().encode(JSON.stringify(wallets)).byteLength'));
  assert.ok(route.includes("transactionCount"));
  assert.ok(route.includes("largestWalletSuffix"));
  assert.ok(route.includes('storageLayout: "legacy-map"'));
  assert.ok(route.includes("schemaVersion: 6"));
  assert.ok(route.includes("archivedEntryCount"));
  assert.ok(route.includes("duplicateEntryCount"));
  assert.ok(route.includes("archiveMonthCount"));
  assert.ok(route.includes("archiveBackfilled"));
  assert.ok(route.includes("largestArchiveBytes"));
  assert.ok(!route.includes("entries:"));
  assert.ok(!route.includes("playerId:"));
  assert.ok(route.includes("readOnly: true"));
});

test("Telegram identity is HMAC-verified before the admin guard runs", () => {
  const authStart = worker.indexOf("async function authenticate");
  const authEnd = worker.indexOf('__name(authenticate', authStart);
  const auth = worker.slice(authStart, authEnd);
  assert.ok(auth.includes('request.headers.get("X-Telegram-Init-Data")'));
  assert.ok(auth.includes("safeEqual(calculatedHash, receivedHash.toLowerCase())"));
  assert.ok(auth.includes("String(user.id ||"));
  assert.ok(auth.includes("Telegram user information is missing."));

  const fetchStart = worker.indexOf("async fetch(request, env)");
  const fetchEnd = worker.indexOf("class BingoRoom", fetchStart);
  const handler = worker.slice(fetchStart, fetchEnd);
  const authenticateAt = handler.indexOf("const user = await authenticate(request, env)");
  const guardAt = handler.indexOf("isAdminOnlyRouteAuthorized(url.pathname, user.id, env.ADMIN_TELEGRAM_ID)");
  assert.ok(authenticateAt >= 0 && guardAt > authenticateAt, "admin check must follow verified Telegram auth");
  assert.ok(handler.slice(guardAt, guardAt + 220).includes('return json({ error: "Admin only." }, 403)'));
});

test("Telegram initData rejects duplicate parameters and malformed authentication fields", () => {
  const authStart = worker.indexOf("async function authenticate");
  const authEnd = worker.indexOf('__name(authenticate', authStart);
  const auth = worker.slice(authStart, authEnd);
  assert.ok(auth.includes("const parameterNames = new Set()"));
  assert.ok(auth.includes('if (parameterNames.has(key))'));
  assert.ok(auth.includes('/^[a-f0-9]{64}$/i.test(receivedHash)'));
  assert.ok(auth.includes("rawAuthDate"));
  assert.ok(auth.includes("Number.isSafeInteger(authDate)"));
  assert.ok(auth.includes("String(user.id ||"));
  assert.ok(auth.includes("Telegram user information is missing."));
});

test("client identity headers are stripped from public history", () => {
  const start = worker.indexOf('if (request.method === "GET" && url.pathname === "/public-history")');
  const end = worker.indexOf("try {", start);
  const publicHistory = worker.slice(start, end);
  assert.ok(publicHistory.includes('headers.delete("X-Verified-Telegram-Id")'));
  assert.ok(publicHistory.includes('headers.delete("X-Verified-Telegram-Name")'));
  assert.ok(publicHistory.includes('headers.delete("X-Verified-Referral-Start-Param")'));
  assert.ok(worker.includes("isAdminOnlyRouteAuthorized(url.pathname, user.id, env.ADMIN_TELEGRAM_ID)"));
});

test("deposit and withdrawal review retain scoped agent authorization", () => {
  for (const route of ["/review-deposit", "/review-withdrawal"]) {
    const start = worker.indexOf('if (url.pathname === "' + route + '")');
    assert.ok(start >= 0, route + " handler must exist");
    const snippet = worker.slice(start, start + 1800);
    assert.ok(snippet.includes("financeReviewAuthorizationError(userId, req, assignments, agents, this.adminId())"));
  }
});


import { webcrypto } from "node:crypto";

async function makeTelegramInitData(botToken, user, authDate = Math.floor(Date.now() / 1000), extra = []) {
  const params = new URLSearchParams([
    ["auth_date", String(authDate)],
    ["query_id", "AAExampleQuery"],
    ["user", JSON.stringify(user)],
    ...extra
  ]);
  const checkString = [...params.entries()]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => key + "=" + value)
    .join("\n");
  const encoder = new TextEncoder();
  const secretKey = await webcrypto.subtle.importKey(
    "raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const derived = await webcrypto.subtle.sign("HMAC", secretKey, encoder.encode(botToken));
  const signingKey = await webcrypto.subtle.importKey(
    "raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = new Uint8Array(await webcrypto.subtle.sign("HMAC", signingKey, encoder.encode(checkString)));
  const hash = [...signature].map(byte => byte.toString(16).padStart(2, "0")).join("");
  params.set("hash", hash);
  return params.toString();
}

test("Telegram authenticate accepts valid signed initData and returns verified identity", async () => {
  const botToken = "123456:TEST_BOT_TOKEN";
  const initData = await makeTelegramInitData(botToken, { id: 7838251296, first_name: "Zema Admin" });
  const user = await (await import("../worker.js")).authenticate(
    new Request("https://zema.test/", { headers: { "X-Telegram-Init-Data": initData } }),
    { TELEGRAM_BOT_TOKEN: botToken }
  );
  assert.deepEqual(user, { id: "7838251296", name: "Zema Admin", startParam: "" });
});

test("Telegram authenticate rejects a modified initData payload", async () => {
  const botToken = "123456:TEST_BOT_TOKEN";
  const initData = await makeTelegramInitData(botToken, { id: 111111, first_name: "Player" });
  const tampered = initData.replace("first_name", "last_name");
  await assert.rejects(
    (await import("../worker.js")).authenticate(
      new Request("https://zema.test/", { headers: { "X-Telegram-Init-Data": tampered } }),
      { TELEGRAM_BOT_TOKEN: botToken }
    ),
    /Telegram login verification failed/
  );
});

test("Telegram authenticate rejects expired initData", async () => {
  const botToken = "123456:TEST_BOT_TOKEN";
  const expired = await makeTelegramInitData(botToken, { id: 111111 }, Math.floor(Date.now() / 1000) - 86401);
  await assert.rejects(
    (await import("../worker.js")).authenticate(
      new Request("https://zema.test/", { headers: { "X-Telegram-Init-Data": expired } }),
      { TELEGRAM_BOT_TOKEN: botToken }
    ),
    /Telegram login expired/
  );
});

test("Telegram authenticate rejects duplicate parameters even when signature is otherwise valid", async () => {
  const botToken = "123456:TEST_BOT_TOKEN";
  const initData = await makeTelegramInitData(botToken, { id: 111111 }, Math.floor(Date.now() / 1000), [["auth_date", String(Math.floor(Date.now() / 1000))]]);
  await assert.rejects(
    (await import("../worker.js")).authenticate(
      new Request("https://zema.test/", { headers: { "X-Telegram-Init-Data": initData } }),
      { TELEGRAM_BOT_TOKEN: botToken }
    ),
    /Invalid Telegram login data/
  );
});


function makeAdminRouteEnv(adminId = "7838251296") {
  const forwarded = [];
  const env = {
    TELEGRAM_BOT_TOKEN: "123456:TEST_BOT_TOKEN",
    ADMIN_TELEGRAM_ID: adminId,
    BINGO_ROOM: {
      idFromName: name => name,
      get: id => ({
        fetch: async request => {
          forwarded.push({ id, userId: request.headers.get("X-Verified-Telegram-Id"), name: request.headers.get("X-Verified-Telegram-Name") });
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
      })
    }
  };
  return { env, forwarded };
}

test("Worker admin route accepts only the signed configured Telegram admin and forwards verified identity", async () => {
  const botToken = "123456:TEST_BOT_TOKEN";
  const adminId = "7838251296";
  const initData = await makeTelegramInitData(botToken, { id: Number(adminId), first_name: "Zema Admin" });
  const { env, forwarded } = makeAdminRouteEnv(adminId);
  const response = await (await import("../worker.js")).default.fetch(
    new Request("https://zema.test/admin-history", { headers: {
      "X-Telegram-Init-Data": initData,
      "X-Verified-Telegram-Id": "attacker-controlled-id",
      "X-Verified-Telegram-Name": "Forged Admin"
    } }),
    env
  );
  assert.equal(response.status, 200);
  assert.deepEqual(forwarded, [{ id: "bingo-pro-demo-room", userId: adminId, name: "Zema Admin" }]);
});

test("Worker rejects a validly signed non-admin identity on admin routes before Durable Object access", async () => {
  const botToken = "123456:TEST_BOT_TOKEN";
  const initData = await makeTelegramInitData(botToken, { id: 111111, first_name: "Regular Player" });
  const { env, forwarded } = makeAdminRouteEnv("7838251296");
  const response = await (await import("../worker.js")).default.fetch(
    new Request("https://zema.test/admin-history", { headers: { "X-Telegram-Init-Data": initData } }),
    env
  );
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "Admin only." });
  assert.equal(forwarded.length, 0);
});

test("Worker rejects forged verified identity headers when Telegram initData is absent", async () => {
  const { env, forwarded } = makeAdminRouteEnv("7838251296");
  const response = await (await import("../worker.js")).default.fetch(
    new Request("https://zema.test/admin-history", { headers: {
      "X-Verified-Telegram-Id": "7838251296",
      "X-Verified-Telegram-Name": "Forged Admin"
    } }),
    env
  );
  assert.equal(response.status, 401);
  assert.equal(forwarded.length, 0);
});

test("Worker fails closed on admin routes when ADMIN_TELEGRAM_ID is not configured", async () => {
  const botToken = "123456:TEST_BOT_TOKEN";
  const initData = await makeTelegramInitData(botToken, { id: 7838251296, first_name: "Zema Admin" });
  const { env, forwarded } = makeAdminRouteEnv("");
  const response = await (await import("../worker.js")).default.fetch(
    new Request("https://zema.test/admin-history", { headers: { "X-Telegram-Init-Data": initData } }),
    env
  );
  assert.equal(response.status, 403);
  assert.equal(forwarded.length, 0);
});

test("Worker blocks non-admin access to pause, resume, and reset routes", async () => {
  const botToken = "123456:TEST_BOT_TOKEN";
  const initData = await makeTelegramInitData(botToken, { id: 111111, first_name: "Regular Player" });
  for (const route of ["/pause", "/resume", "/reset"]) {
    const { env, forwarded } = makeAdminRouteEnv("7838251296");
    const response = await (await import("../worker.js")).default.fetch(
      new Request("https://zema.test" + route, {
        method: "POST",
        headers: { "X-Telegram-Init-Data": initData }
      }),
      env
    );
    assert.equal(response.status, 403, route + " must reject non-admin identities");
    assert.deepEqual(await response.json(), { error: "Admin only." });
    assert.equal(forwarded.length, 0, route + " must be blocked before Durable Object access");
  }
});


test("player wallet history GET endpoint is allowed through the request method guard", () => {
  const guardStart = worker.indexOf("const getRoutes = [");
  const guardEnd = worker.indexOf("];", guardStart);
  assert.ok(guardStart >= 0 && guardEnd > guardStart);
  const getRoutes = worker.slice(guardStart, guardEnd);
  assert.ok(getRoutes.includes('"/wallet-history"'));
  assert.match(worker, /if \(method === "GET" && url\.pathname === "\/wallet-history"\)/);
});


test("account deletion checks the active demo or live wallet store", () => {
  const start = worker.indexOf('if (url.pathname === "/delete-account")');
  const end = worker.indexOf('if (url.pathname === "/join")', start);
  assert.ok(start >= 0 && end > start, "delete-account handler must exist");
  const route = worker.slice(start, end);
  assert.ok(route.includes('const walletStoreKey = demoMode ? "demoWallets" : "wallets"'));
  assert.ok(route.includes("txn.get(walletStoreKey)"));
  assert.ok(!route.includes('txn.get("wallets")'), "must not ignore demoWallets balance");
});
