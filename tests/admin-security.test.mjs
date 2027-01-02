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

test("admin analytics endpoint is included in the Worker route allowlist", () => {
  const allowlistStart = worker.indexOf("if (![");
  const allowlistEnd = worker.indexOf("].includes(url.pathname))", allowlistStart);
  assert.ok(allowlistStart >= 0 && allowlistEnd > allowlistStart, "Worker route allowlist must exist");
  assert.ok(worker.slice(allowlistStart, allowlistEnd).includes('"/admin-analytics"'), "admin analytics must reach the Durable Object router");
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

test("platform ledger archive backfill preserves distinct lifecycle events for one withdrawal request", () => {
  const appendStart = worker.indexOf("async function appendPlatformLedger");
  const appendEnd = worker.indexOf("__name(appendPlatformLedger", appendStart);
  const append = worker.slice(appendStart, appendEnd);
  assert.ok(append.includes('[entry.requestId, entry.type || "unknown"].join(":")'),
    "archive backfill identity must include both requestId and event type");
  assert.ok(!append.includes("entry.id || entry.requestId || [entry.type, entry.playerId"),
    "requestId alone must not collapse distinct lifecycle events");
});

test("wallet storage diagnostics are admin-only and expose aggregate metadata only", () => {
  const routesStart = worker.indexOf("var ADMIN_ONLY_ROUTES = new Set([");
  const routesEnd = worker.indexOf("]);", routesStart);
  assert.ok(worker.slice(routesStart, routesEnd).includes('"/admin-wallet-storage-status"'));
  const routeStart = worker.indexOf('if (url.pathname === "/admin-wallet-storage-status" && method === "GET")');
  const routeEnd = worker.indexOf('// The ledger migration status endpoint is read-only and accepts GET.', routeStart);
  const route = worker.slice(routeStart, routeEnd);
  assert.ok(routeStart >= 0 && routeEnd > routeStart);
  assert.ok(routeStart < worker.indexOf("// The ledger migration status endpoint is read-only and accepts GET."));
  assert.ok(route.includes('if (userId !== this.adminId())'));
  assert.ok(route.includes('new TextEncoder().encode(JSON.stringify(wallets)).byteLength'));
  assert.ok(route.includes("transactionCount"));
  assert.ok(route.includes("largestWalletSuffix"));
  assert.ok(route.includes('storageLayout: "legacy-map"'));
  assert.ok(route.includes("schemaVersion: 6"));
  assert.ok(route.includes("archivedEntryCount"));
  assert.ok(route.includes("duplicateEntryCount"));
  assert.ok(route.includes("archivedDuplicateEntryCount"));
  assert.ok(route.includes("recentDuplicateEntryCount"));
  assert.ok(route.includes("overlapEntryCount"));
  assert.ok(route.includes("collectLedgerIdentities"));
  assert.ok(route.includes("archiveStats.identities.has(identity)"));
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
