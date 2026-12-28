import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const worker = readFileSync(new URL("../worker.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

test("referral attribution is read only from the verified Telegram start_param", () => {
  const authStart = worker.indexOf("async function authenticate");
  const authEnd = worker.indexOf("__name(authenticate", authStart);
  const auth = worker.slice(authStart, authEnd);
  assert.match(auth, /calculatedHash[\s\S]*safeEqual\(calculatedHash, receivedHash\.toLowerCase\(\)\)/);
  assert.match(auth, /startParam:\s*String\(params\.get\("start_param"\)\s*\|\|\s*""\)/);
  assert.ok(auth.indexOf("safeEqual(calculatedHash") < auth.indexOf('params.get("start_param")'));
});

test("client-supplied referralCode is not trusted by /register", () => {
  const registerStart = worker.indexOf('if (url.pathname === "/register")');
  const registerEnd = worker.indexOf('if (url.pathname === "/deposit-request")', registerStart);
  const route = worker.slice(registerStart, registerEnd);
  assert.match(route, /request\.headers\.get\("X-Verified-Referral-Start-Param"\)/);
  assert.doesNotMatch(route, /body\.referralCode/);
});

test("verified referral header is overwritten by the Worker and stripped from public history", () => {
  assert.match(worker, /headers\.delete\("X-Verified-Referral-Start-Param"\)[\s\S]*headers\.set\("X-Verified-Referral-Start-Param", user\.startParam\)/);
  assert.match(worker, /headers\.delete\("X-Verified-Referral-Start-Param"\)[\s\S]*bingo-pro-demo-room/);
});

test("referral rewards require an inviter with an existing account footprint", () => {
  const registerStart = worker.indexOf('if (url.pathname === "/register")');
  const registerEnd = worker.indexOf('if (url.pathname === "/deposit-request")', registerStart);
  const route = worker.slice(registerStart, registerEnd);
  assert.match(route, /const inviterExists = !!registered\[inviterId\] \|\| !!wallets\[inviterId\]/);
  assert.match(route, /shouldAwardReferralBonus\(\{ inviteeIsNew: !existedBefore, inviterExists, alreadyRewarded: !!referrals\[userId\], inviterId, inviteeId: userId \}\)/);
});

test("Telegram ID validators use a real digit character class", () => {
  const validators = worker.match(/\\d\{4,20\}/g) || [];
  assert.ok(validators.length >= 3, "expected admin, wallet, and referral ID validators");
  assert.doesNotMatch(worker, /\\\\d\{4,20\}/);
});

test("a valid new referral credits 20 ETB once and records the inviter and invitee", () => {
  const registerStart = worker.indexOf('if (url.pathname === "/register")');
  const registerEnd = worker.indexOf('if (url.pathname === "/deposit-request")', registerStart);
  const route = worker.slice(registerStart, registerEnd);
  assert.match(route, /inviterWallet\.balance[\s\S]*\+ 20/);
  assert.match(route, /id: "referral-bonus-" \+ userId[\s\S]*type: "referral_bonus"[\s\S]*playerId: inviterId[\s\S]*referredPlayerId: userId[\s\S]*amount: 20/);
  assert.match(route, /referrals\[userId\] = \{ inviterId,[\s\S]*reward: 20 \}/);
  assert.match(worker, /if \(item\.type === "referral_bonus"\) next\.referralBonuses \+= amount/);
  assert.match(worker, /item\.type === "referral_bonus"\)/);
});

test("referral ledger entries use the shared idempotent archive writer", () => {
  const registerStart = worker.indexOf('if (url.pathname === "/register")');
  const registerEnd = worker.indexOf('if (url.pathname === "/deposit-request")', registerStart);
  const route = worker.slice(registerStart, registerEnd);
  assert.match(route, /await appendPlatformLedger\(txn,[\s\S]*type: "referral_bonus"/);
  assert.match(worker, /platformLedgerIndex:id:[\s\S]*platformLedgerIndex:request:/);
  assert.match(worker, /await txn\.put\(platformLedgerRecordKey\(item, false\), item\)/);
  assert.match(worker, /await txn\.put\(platformLedgerRecordKey\(item, true\), item\)/);
});

test("referral wallet credit and platform ledger share the same invitee identity and 20 ETB amount", () => {
  const registerStart = worker.indexOf('if (url.pathname === "/register")');
  const registerEnd = worker.indexOf('if (url.pathname === "/deposit-request")', registerStart);
  const route = worker.slice(registerStart, registerEnd);
  assert.match(route, /id: "referral-" \+ userId, type: "referral_bonus", amount: 20/);
  assert.match(route, /id: "referral-bonus-" \+ userId,[\s\S]*requestId: "referral-" \+ userId,[\s\S]*playerId: inviterId,[\s\S]*referredPlayerId: userId,[\s\S]*amount: 20/);
  assert.match(route, /const wallets = await loadWalletMap\(txn, walletStoreKey\)/);
  assert.match(route, /await saveWalletMap\(txn, wallets, walletStoreKey\)/);
  assert.match(route, /await txn\.put\("referrals", referrals\)/);
});

test("referral profile total is summed from recorded reward amounts", () => {
  const routeStart = worker.indexOf('if (method === "GET" && url.pathname === "/referrals")');
  const routeEnd = worker.indexOf('if (method === "GET" && url.pathname === "/wallet")', routeStart);
  const route = worker.slice(routeStart, routeEnd);
  assert.match(route, /entries\.reduce\(\(sum, entry\) => sum \+ \(Number\(entry\.reward\) \|\| 20\), 0\)/);
  assert.doesNotMatch(route, /entries\.length \* 20/);
});

test("ledger summary reconstructs wallet credits and debits including referral bonuses", () => {
  const start = worker.indexOf("function summarizePlatformLedger(ledger)");
  const end = worker.indexOf("__name(summarizePlatformLedger", start);
  const fn = worker.slice(start, end);
  assert.match(fn, /sum\.walletLedgerCredits \+= walletCredits/);
  assert.match(fn, /sum\.walletLedgerDebits \+= walletDebits/);
  assert.match(fn, /totals\.walletLedgerNet = Math\.round\(\(totals\.walletLedgerCredits - totals\.walletLedgerDebits\)/);
  assert.match(fn, /"referral_bonus"/);
});

test("demo mode blocks live payout routes while simulated wallet routes remain enabled", () => {
  assert.match(worker, /const liveMoneyAuthorized = String\(this\.env\.DEMO_MODE \?\? "true"\)\.toLowerCase\(\) === "false" &&[\s\S]*LICENSE_APPROVED[\s\S]*LIVE_MONEY_ENABLED/);
  assert.match(worker, /const demoMode = !liveMoneyAuthorized/);
  assert.match(worker, /const LIVE_MONEY_ROUTES = new Set\(\[[\s\S]*"\/confirm-withdrawal-paid"[\s\S]*"\/admin-agent-commission-payout"/);
  assert.match(worker, /isDemoMoneyRouteBlocked\(demoMode, url\.pathname\)/);
  assert.match(worker, /demoMode: true\s*\}, 403\)/);
});
test("admin Excel report includes signup bonus, agent commission, and reconciled wallet movement metrics", () => {
  const excelStart = html.indexOf('$("exportPlatformLedgerExcel")');
  const excelEnd = html.indexOf("async function loadSinglePlayerLedger", excelStart);
  const exportCode = html.slice(excelStart, excelEnd);
  assert.match(exportCode, /Signup bonuses/);
  assert.match(exportCode, /Agent commission accrued/);
  assert.match(exportCode, /Agent commission paid/);
  assert.match(exportCode, /Wallet credits/);
  assert.match(exportCode, /Wallet debits/);
  assert.match(exportCode, /Net wallet movement/);
  assert.match(exportCode, /Net service income after referral and agent commission/);
  assert.match(exportCode, /Period net prize contributions less prizes paid/);
});

test("first registration awards exactly one 10 ETB signup bonus and stores it in the selected wallet", () => {
  const registerStart = worker.indexOf('if (url.pathname === "/register")');
  const registerEnd = worker.indexOf('if (url.pathname === "/deposit-request")', registerStart);
  const route = worker.slice(registerStart, registerEnd);
  assert.match(route, /if \(!existedBefore\) \{[\s\S]*signupWallet\.balance[\s\S]*\+ 10/);
  assert.match(route, /id: "signup-bonus-" \+ userId, type: "signup_bonus", amount: 10/);
  assert.match(route, /type: "signup_bonus",[\s\S]*playerId: userId,[\s\S]*amount: 10/);
  assert.match(route, /signupBonusAwarded, signupBonus: signupBonusAwarded \? 10 : 0/);
  assert.match(route, /if \(registered\[userId\]\) return \{ ok: true, alreadyRegistered: true, rewarded: false \}/);
  assert.match(route, /const walletStoreKey = demoMode \? "demoWallets" : "wallets"/);
});

test("legacy 1000 ETB test opening balance is removed and recorded as a reversal, not a bonus", () => {
  assert.doesNotMatch(worker, /balance: 1000, transactions: \[\{ id: "demo-opening-/);
  assert.match(worker, /async function removeLegacyOpeningCredit[\s\S]*type: "demo_credit_reversal"/);
  assert.match(worker, /type: "demo_credit_reversal",[\s\S]*amount,/);
});

test("signup bonuses are included in platform wallet-credit totals", () => {
  const start = worker.indexOf("function summarizePlatformLedger(ledger)");
  const end = worker.indexOf("__name(summarizePlatformLedger", start);
  const fn = worker.slice(start, end);
  assert.match(fn, /if \(item\.type === "signup_bonus"\) sum\.signupBonuses \+= amount/);
  assert.match(fn, /"signup_bonus"/);
});

test("admin daily close archives the previous completed Ethiopia-local calendar day", () => {
  assert.match(html, /id="dailyLedgerClose"/);
  assert.match(html, /function ethiopiaCalendarDate\(offsetDays=0\)/);
  assert.match(html, /timeZone:"Africa\/Addis_Ababa"/);
  assert.match(html, /ethiopiaCalendarDate\(-1\)/);
  const start = html.indexOf('$("dailyLedgerClose")?.addEventListener("click"');
  const end = html.indexOf('$("filterLedgerDates")?.addEventListener', start);
  assert.ok(start >= 0 && end > start, "daily close click handler must exist");
  const handler = html.slice(start, end);
  assert.match(handler, /ledgerFromDate/);
  assert.match(handler, /ledgerToDate/);
  assert.match(handler, /loadLedgerDateRange\(\)/);
  assert.match(handler, /api\("\/admin-ledger-close",\{date\}\)/);
});

test("admin monthly and annual filters set inclusive calendar date ranges", () => {
  const monthStart = html.indexOf('$("filterLedgerMonth")?.addEventListener("click"');
  const monthEnd = html.indexOf('$("exportPlatformLedgerCsv")?.addEventListener', monthStart);
  assert.ok(monthStart >= 0 && monthEnd > monthStart, "monthly filter handler must exist");
  const monthHandler = html.slice(monthStart, monthEnd);
  assert.match(monthHandler, /ledgerFromDate/);
  assert.match(monthHandler, /ledgerToDate/);
  assert.match(monthHandler, /new Date\(year,mon,0\)\.getDate\(\)/);
  const yearStart = html.indexOf('$("filterLedgerYear")?.addEventListener("click"');
  const yearEnd = html.indexOf('$("filterLedgerMonth")?.addEventListener', yearStart);
  assert.ok(yearStart >= 0 && yearEnd > yearStart, "annual filter handler must exist");
  const yearHandler = html.slice(yearStart, yearEnd);
  assert.match(yearHandler, /year\+"-01-01"/);
  assert.match(yearHandler, /year\+"-12-31"/);
  assert.match(yearHandler, /ledgerFromDate/);
  assert.match(yearHandler, /ledgerToDate/);
});

test("period financial totals remain stable when a player search filters ledger rows", () => {
  const start = html.indexOf("function renderAdminLedgerEntries(source)");
  const end = html.indexOf('$("filterLedgerYear")?.addEventListener', start);
  assert.ok(start >= 0 && end > start, "admin ledger renderer must exist");
  const renderer = html.slice(start, end);
  assert.match(renderer, /const sum=\(type,key\)=>dateFiltered\.filter/);
  assert.match(renderer, /const sumFiltered=\(type,key\)=>filtered\.filter/);
  assert.match(renderer, /periodOperatingNet/);
  assert.match(renderer, /sumFiltered\("deposit_accepted","amount"\)/);
});

test("daily close archive is admin-only, immutable, and records a completed Ethiopia-local day", () => {
  assert.ok(worker.includes('"/admin-ledger-close"'));
  assert.ok(worker.includes('"/admin-ledger-closes"'));
  assert.match(worker, /if \(url\.pathname === "\/admin-ledger-close" && method === "POST"\)/);
  assert.match(worker, /platformLedgerDailyClose:/);
  assert.match(worker, /alreadyClosed: true/);
  assert.match(worker, /Africa\/Addis_Ababa \(UTC\+03:00\)/);
  assert.match(worker, /to > Date\.now\(\)/);
  assert.match(worker, /closedBy: userId/);
  assert.match(worker, /entryCount: entries\.length, totals/);
  assert.match(worker, /ADMIN_ONLY_ROUTES = new Set\([\s\S]*"\/admin-ledger-close"[\s\S]*"\/admin-ledger-closes"/);
  assert.match(html, /id="dailyLedgerArchiveList"/);
  assert.match(html, /api\("\/admin-ledger-close",\{date\}\)/);
  assert.match(html, /api\("\/admin-ledger-closes"\)/);
  assert.match(html, /ethiopiaCalendarDate\(-1\)/);
  assert.match(html, /አንዴ ከተቀመጠ አይቀየርም/);
});

test("monthly and recent ledger merge preserves separate events for one request", () => {
  const start = worker.indexOf("function mergePlatformLedgerEntries");
  const end = worker.indexOf("__name(mergePlatformLedgerEntries", start);
  assert.ok(start >= 0 && end > start, "ledger merge helper must exist");
  const merge = worker.slice(start, end);
  assert.match(merge, /item\.requestId[\s\S]*item\.type \|\| "unknown"/);
  assert.match(merge, /item\.id \|\|/);
  assert.match(merge, /byIdentity\.has\(identity\)/);
});

test("date-range ledger merge preserves multiple event types for one request", () => {
  const routeStart = worker.indexOf('if (url.pathname === "/admin-platform-ledger")');
  const routeEnd = worker.indexOf('if (url.pathname === "/admin-wallet")', routeStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart, "admin ledger route must exist");
  const route = worker.slice(routeStart, routeEnd);
  assert.ok(route.includes('item.id || (item.requestId ? [item.requestId, item.type || "unknown"].join(":")'));
  assert.ok(!route.includes('item.id || item.requestId ||'));
});


test("wallet migration resumes when only some per-player keys already exist", () => {
  const start = worker.indexOf("async function loadWalletMap");
  const end = worker.indexOf("async function saveWalletMap", start);
  assert.ok(start >= 0 && end > start, "wallet migration helper must exist");
  const migration = worker.slice(start, end);
  assert.match(migration, /const legacy = await storage\.get\(legacyKey\)/);
  assert.match(migration, /if \(!stored\.has\(prefix \+ playerId\)\)\s*\{\s*await storage\.put\(prefix \+ playerId, wallet\)/);
  assert.match(migration, /const migrated = await storage\.list\(\{ prefix \}\)/);
  assert.match(migration, /allLegacyWalletsPresent[\s\S]*migrated\.has\(prefix \+ playerId\)/);
});

test("wallet migration preserves legacy data when an invalid wallet record is found", () => {
  const start = worker.indexOf("async function loadWalletMap");
  const end = worker.indexOf("async function saveWalletMap", start);
  const migration = worker.slice(start, end);
  assert.match(migration, /if \(!playerId \|\| !wallet \|\| typeof wallet !== "object" \|\| Array\.isArray\(wallet\)\)\s*\{\s*migrationComplete = false/);
  assert.match(migration, /if \(migrationComplete && Object\.keys\(legacy\)\.length\)/);
  assert.match(migration, /if \(allLegacyWalletsPresent\) await storage\.delete\(legacyKey\)/);
});


test("ledger archive readers include sharded object records as well as legacy arrays", () => {
  const archiveObjectReader = 'flatMap(value => Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [])';
  assert.ok(
    worker.split(archiveObjectReader).length - 1 >= 7,
    "all archive readers should accept both legacy arrays and sharded object records"
  );
});
