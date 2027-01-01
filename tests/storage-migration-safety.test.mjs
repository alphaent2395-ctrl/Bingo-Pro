import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const worker = readFileSync(new URL("../worker.js", import.meta.url), "utf8");

test("wallet migration endpoints remain admin-only", () => {
  assert.match(worker, /"\/admin-wallet-storage-status"[\s\S]*"\/admin-wallet-migration"/);
  const start = worker.indexOf('if (url.pathname === "/admin-wallet-migration")');
  const end = worker.indexOf('if (url.pathname === "/admin-ledger-migration")', start);
  assert.ok(start >= 0 && end > start);
  const route = worker.slice(start, end);
  assert.match(route, /if \(userId !== this\.adminId\(\)\) return json\(\{ error: "Admin access required\." \}, 403\)/);
});

test("wallet migration copies in bounded batches and verifies every source record", () => {
  const start = worker.indexOf('if (url.pathname === "/admin-wallet-migration")');
  const end = worker.indexOf('if (url.pathname === "/admin-ledger-migration")', start);
  const route = worker.slice(start, end);
  assert.match(route, /\.slice\(0, 50\)/);
  assert.match(route, /walletRecord:v1:/);
  assert.match(route, /missingCount === 0 && mismatchCount === 0/);
  assert.match(route, /readCutover: false/);
});

test("wallet writes are mirrored only while the migration is active", () => {
  const start = worker.indexOf("async function persistWalletMap");
  const end = worker.indexOf("__name(persistWalletMap", start);
  const fn = worker.slice(start, end);
  assert.match(fn, /await txn\.put\(storeKey, wallets\)/);
  assert.match(fn, /\["running", "copied", "verified"\]\.includes\(migration\.status\)/);
  assert.match(fn, /walletRecord:v1:/);
});

test("platform ledger migration reads archive sources and keeps cutover disabled", () => {
  const start = worker.indexOf('if (url.pathname === "/admin-ledger-migration")');
  const end = worker.indexOf('if (url.pathname === "/admin-wallet-storage-status" && method === "GET")', start);
  assert.ok(start >= 0 && end > start);
  const route = worker.slice(start, end);
  assert.match(route, /platformLedgerArchive:/);
  assert.match(route, /platformLedgerRecord:v1:/);
  assert.match(route, /readCutover: false/);
});

test("new platform ledger events are shadow-written only during migration", () => {
  const start = worker.indexOf("async function persistPlatformLedgerShadow");
  const end = worker.indexOf("__name(persistPlatformLedgerShadow", start);
  const fn = worker.slice(start, end);
  assert.match(fn, /\["running", "copied", "verified"\]\.includes\(state\.status\)/);
  assert.match(fn, /platformLedgerRecord:v1:/);
});
