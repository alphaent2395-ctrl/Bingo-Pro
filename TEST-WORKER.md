# Isolated ZEMA Storage Test Worker

This configuration is deliberately separate from the production Worker.

## Deploy only to the test Worker

```bash
npx wrangler deploy --config wrangler.test.jsonc
```

This creates the Worker named `zema-storage-test-worker` and its own Durable Object namespace. It does not bind to or migrate the production Durable Object namespace.

## Required test secrets

Set secrets only after creating a separate Telegram test bot:

```bash
npx wrangler secret put BOT_TOKEN --config wrangler.test.jsonc
npx wrangler secret put ADMIN_TELEGRAM_ID --config wrangler.test.jsonc
```

Use the test bot token and the Telegram ID authorized for the test bot. Never copy the production bot token into this Worker.

## Safety

- `DEMO_MODE=true` is fixed in this test config.
- Do not set `LICENSE_APPROVED=true` or `LIVE_MONEY_ENABLED=true`.
- Do not point the production Mini App at this Worker.
- Do not use production user data or real payment references.
- The test Worker has a separate Durable Object namespace; its storage is not a copy of production data.
