# ZEMA Withdrawal Audit Repair — Safety Plan

## Scope

This branch is for designing and testing a narrowly scoped, admin-only repair for missing withdrawal audit records. It must not change player balances, withdrawal request statuses, payout state, or trigger a payment.

## Preconditions

Before any repair can be attempted, fetch a fresh read-only `/admin-withdrawal-reconciliation` result and inspect the exact withdrawal request. Confirm the request record, player identifier, amount, status, existing wallet transactions, existing platform-ledger events, and admin-activity events.

If the source records disagree, the request is ambiguous, or the relevant wallet transaction is missing, stop and investigate. Do not infer a missing event from status alone.

## Required safety properties

1. Admin-only authorization must run after verified Telegram initData authentication.
2. The repair must run in a single Durable Object storage transaction.
3. The operation must be idempotent, keyed by request ID and event type.
4. Before appending, re-read the request and ledger inside the transaction.
5. Append only the specifically verified missing audit event.
6. Never update wallet balances or wallet transactions.
7. Never update withdrawal request status or payout state.
8. Never call payment, refund, or payout handlers.
9. Record the acting admin, request ID, reason, event type, and timestamp in an immutable audit trail.
10. Return a clear no-op result if the event already exists or preconditions fail.

## Required tests before implementation is considered safe

- Non-admin cannot invoke the repair route.
- Invalid or missing Telegram initData cannot invoke the repair route.
- Existing event produces a no-op and no duplicate.
- Missing event is appended once.
- Repeating the same repair does not append a second event.
- Wallet balance and wallet transaction records remain byte-for-byte unchanged.
- Withdrawal request status and payout fields remain unchanged.
- Ambiguous or inconsistent source records are rejected without writes.
- Concurrent duplicate repair attempts still produce one event.
- Audit trail identifies the admin and exact repair reason.

## Explicitly out of scope

- Re-crediting or debiting wallets.
- Marking withdrawals accepted, rejected, or paid.
- Sending money or initiating a payout.
- Repairing missing wallet transactions based only on reconciliation output.
- Any production data mutation before review and explicit authorization.

## Current status

Planning only. No repair endpoint has been implemented. No production records have been read or changed by this plan.
