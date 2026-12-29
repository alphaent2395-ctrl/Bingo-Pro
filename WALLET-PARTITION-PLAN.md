# ZEMA Wallet Storage Partitioning Plan

## Current state

The Worker still uses one large `demoWallets` or `wallets` object as the authoritative map. The existing `walletMigration:v1:<store>` process copies records into `walletRecord:v1:<store>:<playerId>` and dual-writes changed wallet records while migration is active, but normal reads and writes still load and rewrite the full legacy map.

**Do not treat the existing copy/verify status as a completed partition cutover.** It is a shadow-copy safety stage only.

## Target layout

- Per-player wallet: `walletRecord:v2:<store>:<playerId>`
- Per-player transaction history remains inside that wallet record initially, with a separate transaction archive considered only if a single player's history becomes too large.
- Store-level metadata: `walletPartition:v2:<store>` containing schema version, migration status, source count, copied/verified counters, cursor, and timestamps.
- Optional directory/index records must be bounded and must not recreate a single unbounded wallet map.

## Required rollout phases

1. **Inventory and compatibility tests**
   - Enumerate every wallet read/write path: player wallet, registration/referral credits, card purchase/refund, round payout, deposit acceptance, withdrawal request/review/payment, admin adjustment, agent/customer views, reconciliation, audit and storage diagnostics.
   - Add contract tests for each path before changing the storage adapter.
2. **Dual-write shadow**
   - Add `getWalletRecord` / `putWalletRecord` transaction helpers.
   - For each changed player, write both legacy map and partition record in the same Durable Object transaction.
   - Preserve idempotency keys and ledger/audit entries in the same transaction.
3. **Backfill**
   - Copy a bounded batch (for example 25–50 players) per transaction, using a stable cursor.
   - Do not delete or shrink the legacy map during backfill.
4. **Verify**
   - Compare every player ID and canonical wallet JSON, count, balances, transaction IDs, and aggregate totals.
   - Verify concurrent wallet mutations are mirrored and not lost.
   - Require zero missing/mismatch counts across a complete pass.
5. **Read cutover**
   - Enable partition reads behind an explicit storage-schema flag only after verification.
   - During a guarded transition, compare partition reads against legacy values and fail closed on missing/mismatched wallet data; never silently initialize a zero-balance wallet when a record is missing.
6. **Write cutover and legacy retirement**
   - Continue atomic per-player writes. Stop writing the legacy map only after all routes and jobs use the adapter.
   - Retain a read-only legacy backup through an agreed observation period. Do not delete it automatically.
7. **Rollback**
   - Roll back application code only if it can still read the partitioned records. Reverting to an old Worker that reads only the legacy map after writes have moved to partitions can hide new balances and transactions.

## Safety gates

- Test against a separate Worker and its own Durable Object namespace first.
- Use a separate Telegram test bot and test admin identity; never reuse production bot secrets or player data.
- Keep `DEMO_MODE=true`. Do not enable `LICENSE_APPROVED` or `LIVE_MONEY_ENABLED`.
- No production migration, read cutover, Worker deployment, or legacy-data deletion without explicit approval.

## Acceptance criteria

- Every wallet mutation path has concurrency, idempotency, and ledger consistency tests.
- Backfill is resumable and bounded; verification is complete and repeatable.
- Partition read/write tests pass for both simulated wallet stores.
- Admin storage diagnostics report partition counts and mismatches without exposing full Telegram IDs.
- A tested rollback procedure can recover all committed balances and transaction histories.


## Audited Worker access inventory (2026-12-29)

The current \`zema/storage-capacity-test\` Worker still contains legacy whole-map access. This inventory is based on the current \`worker.js\`; it is a migration checklist, not proof that the routes have already been converted.

### Player and game flows

- \`GET /wallet\`: transactionally reads the full wallet map, creates a missing player wallet, performs legacy opening-credit cleanup, then persists the full map.
- \`POST /register\`: creates signup/referral credits for the registering player and inviter; both wallet records are currently obtained through the legacy map.
- \`POST /join\`: reads a full wallet map, debits card fees, updates the wallet transaction history, and commits game/prize-pool/ledger state in the same transaction.
- \`POST /leave\`: reads a full wallet map, refunds removed cards, and commits game/prize-pool/ledger state in the same transaction.
- Scheduled round settlement (\`tick\` / payout transaction): credits every winner, updates withdrawable and lifetime-win totals, and persists the full map atomically with winners history and finished game state.
- \`GET /delete-account\`: checks wallet balance before deleting player/game history. Audit the active wallet store selection here; the current code reads the literal \`wallets\` key.

### Admin, agent, reconciliation and reporting flows

- \`GET /agent-customers\`, \`GET /admin-agents\`: read wallet balances for customer/agent views.
- \`GET /admin-analytics\`, \`GET /admin-players\`: read all wallets to compute totals, player lists and balances.
- \`POST /admin-agent-assign\`: reads wallet existence while validating a customer assignment.
- \`POST /admin-ledger-close\`: reads wallets to calculate close/reconciliation figures.
- \`GET /admin-deposit-reconciliation\`: reads wallets alongside deposit/withdrawal request state.
- \`POST /admin-wallet\`: changes a player's balance and writes the wallet plus ledger/activity evidence.
- \`POST /review-deposit\`: credits an accepted deposit and writes request, wallet, ledger and review evidence atomically.
- \`POST /withdraw-request\`: reserves/debits the player's wallet and writes request plus ledger evidence atomically.
- \`POST /review-withdrawal\`: accepts or rejects a withdrawal; rejection refunds the wallet, and both outcomes update request, ledger and approval history.
- \`POST /confirm-withdrawal-paid\`: updates the wallet transaction record and request/ledger/admin activity.
- \`buildWithdrawalReconciliationInTransaction\`: aggregates wallet and withdrawal state for reconciliation.
- \`GET /wallet-history\` and the admin ledger/audit routes read ledger archives; they should not need to load the full wallet map once the adapter is complete.

### Required storage adapter contract

- \`getWalletRecord(txn, store, playerId)\` must read only one player's record and must distinguish a genuinely absent wallet from a storage read failure. Callers must not silently create a zero-balance wallet when an existing player is missing during migration/cutover.
- \`putWalletRecord(txn, store, playerId, wallet)\` must write one player record inside the caller's existing Durable Object transaction. It must not start a nested transaction.
- Multi-player changes (registration referral credit, winner payouts, admin transfer/adjustment) must read and write all affected player keys within the same transaction.
- The adapter must preserve the existing wallet shape, transaction ordering/caps, balance rounding, withdrawable balance, lifetime winnings, idempotency IDs, and the corresponding platform-ledger/admin-audit writes.
- List/report endpoints must page or bounded-scan player keys. Do not rebuild a large in-memory map merely to display an admin list or analytics total.
- Reconciliation must compare partitioned wallet totals with ledger/request totals without relying on a single \`demoWallets\`/\`wallets\` object.

### Contract-test matrix before any read/write cutover

| Flow | Minimum regression assertions |
|---|---|
| Register + referral | Signup bonus exactly once; inviter reward exactly once; both wallet records and referral record commit atomically |
| Wallet read | Existing balance/history preserved; missing wallet initialized only for a genuinely new player |
| Join + leave | Concurrent requests cannot double-charge/refund; card ownership, prize pool, wallet and ledger remain consistent |
| Deposit review | Proof/request idempotency; accepted deposit credits once; reject does not credit; wallet and ledger commit together |
| Withdrawal request/review/paid | Reserve once; rejection refunds once; approval and paid status do not duplicate debit or transaction history |
| Admin wallet | Authorization, required reason, bounded adjustment, one ledger/audit event and one balance change |
| Agent/admin views | Correct balances with bounded pagination; no full-map reads |
| Round payout | Multiple winners credited exactly once; wallet, game, winners history and ledger atomic |
| Delete account | Checks correct demo/live store and unresolved requests; no positive balance or financial history is silently orphaned |
| Migration/rollback | Resume after interruption; concurrent writes preserved; verify zero mismatches; old code cannot hide partition-only writes |

### Known issue to fix before cutover

\`/delete-account\` currently reads the literal \`wallets\` key rather than selecting \`demoWallets\` when demo mode is active. Treat this as a correctness bug to fix with a dedicated regression test before the wallet adapter cutover; do not combine an untested fix with a production migration.


## Implementation progress — 2026-12-29

- Added v2 per-player key helpers: `walletRecord:v2:<store>:<playerId>`.
- Added `getWalletRecord` and `putWalletRecord` primitives with store/player validation.
- `persistWalletMap` now shadow-writes only changed player IDs to v2 in the same transaction as the legacy map write. The legacy map remains authoritative; no route reads from v2 yet.
- Added regression tests for key isolation, invalid records, changed-player-only shadow writes, and latest-balance mirroring.
- GitHub Actions run `52527443219` passed: **228 tests passed / 0 failed**, Worker syntax passed, and all inline frontend scripts passed.
- Fixed `/delete-account` to check the mode-selected wallet store and added a regression test (included in the 228 passing tests).

### Remaining gates before cutover

1. Add a resumable, bounded v2 backfill and verification status for both stores.
2. Test shadow writes across every wallet mutation path, including registration/referrals, card charge/refund, deposit/withdrawal, admin adjustments, and round payouts.
3. Add bounded per-player read/list adapters and migrate one read path at a time behind an explicit migration state.
4. Run the isolated test Worker with a separate Telegram test bot and test-only admin identity; verify screenshot deposit proof and all wallet flows.
5. Reconcile counts, balances, transaction IDs, and ledger totals; require zero missing/mismatched records.
6. Only then consider read cutover. Keep legacy data intact through a monitored rollback window.

The old `/delete-account` store-selection bug is fixed. Do not enable v2 reads or delete the legacy map before all gates pass.
