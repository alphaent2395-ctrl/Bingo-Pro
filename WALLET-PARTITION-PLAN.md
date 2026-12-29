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
