import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const worker = readFileSync(new URL("../worker.js", import.meta.url), "utf8");

function section(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing source marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

test("withdrawal audit repair is not exposed before its safety implementation exists", () => {
  assert.ok(!worker.includes('url.pathname === "/admin-withdrawal-audit-repair"'));
  assert.ok(!worker.includes('"/admin-withdrawal-audit-repair"'));
});

test("existing platform ledger append is idempotent by request ID and event type", () => {
  const append = section(worker, "async function appendPlatformLedger(txn, item)", '__name(addPlatformLedgerEntry');
  assert.ok(append.includes('const requestKey = item.requestId ? "platformLedgerIndex:request:" + String(item.requestId) + ":" + String(item.type) : null'));
  assert.ok(append.includes('entry.requestId === item.requestId && entry.type === item.type'));
  assert.ok(append.includes('await txn.get(requestKey)'));
  assert.ok(append.includes('await txn.put(requestKey, true)'));
  assert.ok(append.includes("return false"));
});

test("ledger appends use the provided storage transaction and do not access wallet state", () => {
  const append = section(worker, "async function appendPlatformLedger(txn, item)", '__name(addPlatformLedgerEntry');
  assert.ok(append.includes('txn.get("platformLedger")'));
  assert.ok(append.includes('txn.put("platformLedger"'));
  assert.ok(append.includes("persistPlatformLedgerShadow(txn, item)"));
  assert.ok(!append.includes('txn.get("wallets")'));
  assert.ok(!append.includes('txn.put("wallets"'));
  assert.ok(!append.includes('txn.put("demoWallets"'));
});

test("withdrawal audit repair, when added, must remain behind verified Telegram authentication and admin authorization", () => {
  const routes = section(worker, "var ADMIN_ONLY_ROUTES = new Set([", "]);");
  const fetchHandler = section(worker, "async fetch(request, env)", "class BingoRoom");
  const authAt = fetchHandler.indexOf("const user = await authenticate(request, env)");
  const guardAt = fetchHandler.indexOf("isAdminOnlyRouteAuthorized(url.pathname, user.id, env.ADMIN_TELEGRAM_ID)");
  assert.ok(authAt >= 0);
  assert.ok(guardAt > authAt);
  assert.ok(routes.includes('"/admin-withdrawal-reconciliation"'));
  assert.ok(!routes.includes('"/admin-withdrawal-audit-repair"'), "repair route must not be allowlisted until implemented and reviewed");
});

test("live-money payout restrictions remain unchanged while audit repair is being developed", () => {
  const liveRoutes = section(worker, "const LIVE_MONEY_ROUTES = new Set([", "]);");
  assert.ok(liveRoutes.includes('"/confirm-withdrawal-paid"'));
  assert.ok(liveRoutes.includes('"/admin-agent-commission-payout"'));
  assert.ok(worker.includes("function isDemoMoneyRouteBlocked(demoMode, pathname)"));
});
