# OpenArt Backend Monolith (`apiOpenArt`)

Strict Zero-Duplication Modular Monolith for the OpenArt AI media and Flow Engine platform.

## Canonical Documentation

Start with these unified reference documents before modifying any code:
- [`AGENTS.md`](AGENTS.md) / [`CLAUDE.md`](CLAUDE.md) — Mandatory agent workflow, iron laws, and command gate.
- [`docs/architecture/SYSTEMS_ARCHITECTURE.md`](docs/architecture/SYSTEMS_ARCHITECTURE.md) — The 5 Business Systems (`models`, `billing` [dormant], `workspace`, `identity`, `flow-engine`), their internal anatomy, and canonical service ownership.
- [`docs/architecture/ARCHITECTURE_RULES.md`](docs/architecture/ARCHITECTURE_RULES.md) — Strict mechanical rules `R1` to `R21` enforced by `scripts/arch-check.cjs`.
- [`docs/agents/GLOSSARY.md`](docs/agents/GLOSSARY.md) — Domain glossary and bounded context terminology.
- [`docs/agents/service-catalog.md`](docs/agents/service-catalog.md) — Auto-generated catalog of all services and system public surfaces (`npm run catalog`).

## Worker Processes

- **Flow Engine Worker**: `npm run start:flow-worker` (or `npm run dev:flow-worker` in development). Entry point: `flow-worker.js` (bootstraps `src/container.js` then starts `workerTools.startFlowWorker()` from `#flow-engine/tools`).
- **Wallet Maintenance Worker (Dormant per ADR-0018)**: `npm run start:wallet-worker` (or `npm run dev:wallet-worker` in development). Entry point: `src/systems/billing/internal/workers/walletWorker.js`.

## Environment Variables

Ensure these are set in your `.env`:
- `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`
- `REDIS_URL`

## Quality & Architecture Gate

Run the full verification gate before finishing any task:

```bash
npm run gate
```

This runs:
1. `node scripts/arch-check.cjs` (`npm run arch`) — Enforces all architectural rules (`R1`–`R21`) with 0 violations.
2. `node scripts/gen-service-catalog.cjs --check` (`npm run catalog`) — Ensures `docs/agents/service-catalog.md` is up to date.
3. `node scripts/gen-openapi.cjs --check` (`npm run openapi -- --check`) — Verifies OpenAPI 3.1 & Postman route parity.
4. `node scripts/check-doc-paths.cjs` — Verifies that every file path referenced in the documentation exists on disk.
5. Secrets scan — Scans for accidentally committed secrets.
6. `npm test` — Runs the full hermetic `node --test` suite.
