# SMFB

A local development preview of a flower shop workspace. The staff interface is in Russian. The TypeScript application combines a Fastify API, a React UI and SQLite storage.

## What to explore

- `src/orders` and `src/customers` cover orders, customer records and recipient handling.
- `src/stock`, `src/bouquets` and `src/fulfillment` cover inventory, assembly and fulfilment.
- `src/cash`, `src/money` and `src/sales` cover cash accounting and sales.
- `src/ui` contains the staff interface. `src/access` contains session and permission checks.
- `src/chat`, `src/catalog` and `src/store-pair` include integration code. The AI administration example uses a synthetic provider.

## Check the preview

Use Node.js 24.14.0, npm and an empty working directory containing this source tree. Use a fresh environment without application credentials or database paths. Keep the synthetic test data separate from live systems.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run verify
```

The check prepares pinned UI dependencies, checks TypeScript, builds the browser bundle and runs a loopback smoke test followed by the included tests. The smoke test creates a fresh synthetic SQLite database and checks API readiness and worker preflight. It leaves local test output in ignored paths. No external account or channel is needed.

For a small first check, `npm run test:unit` exercises the fixture and monetary arithmetic tests without starting an API. The preview includes selected suites for commands, customers, the database foundation, orders, the outbox and stock. It excludes deployment automation and operational records. Use synthetic data only. This snapshot has no production setup guide.

## Licensing

SMFB is available under the [MIT License](LICENSE). Third-party components retain their own licenses. Onest and Tabler notices are in [the asset directory](src/ui/tokens/assets/). The browser build checks its dependency inventory and embeds notices using [the license helper](tools/ui-licenses.mjs). Additional notices are in [tools/licenses](tools/licenses/).
