# AGENTS.md

Guidance for AI coding agents working in this repository.

## Project summary

Local, read-only real-time chart for Rithmic futures data. A Node/TypeScript server connects to Rithmic (direct R | Protocol over WSS/ProtoBuf, or a local R | API+ Plugin Mode bridge), builds canonical market state and 1-minute bars, and pushes updates to a vanilla-JS browser UI via REST + WebSocket. `README.md` is the source of truth for behavior, protocol details, and known limitations; `bridge/README.md` documents the Plugin Mode bridge contract.

## Commands

- `npm run build` — compile TypeScript (`src/`, `scripts/`) to `dist/` with `tsc`.
- `npm test` — all unit + integration tests (`node --import tsx --test`).
- `npm run test:unit` / `npm run test:integration` — narrower test runs.
- `npm run dev` — run server directly from TypeScript with `tsx`.
- `npm start` — run the built server (`dist/src/server.js`).
- `npm run probe -- <args>` — live Rithmic discovery/market probe (`scripts/probe.ts`). Requires real credentials in `.env`; only run when explicitly asked.

On Windows PowerShell, if `npm.ps1` is blocked by execution policy, use `npm.cmd` (as `start.bat` does).

Always run `npm run build` and the relevant tests after code changes.

## Repository layout

- `src/domain/` — pure domain logic: `QuoteState`, `TradeState`, `BookEngine`, `BarEngine`, `MarketState`, price helpers.
- `src/market/` — `MarketService` (backfill, buffering, status) and `UiHub` (coalescing, WS fan-out, slow-client snapshots).
- `src/providers/` — provider interface (`provider.ts`), reconnect logic, `rprotocol/` (proto loading, framing, requests, decoders, plant connections, history, discovery) and `plugin/` (bridge protocol constants + Node adapter).
- `src/app.ts`, `src/server.ts`, `src/config.ts`, `src/logging.ts`, `src/paths.ts` — app wiring, HTTP/WS server, env config.
- `public/` — dependency-free browser UI (`app.js`, `chart-core.js`, `index.html`, `style.css`) and vendored Lightweight Charts (`public/vendor/`, Apache-2.0).
- `proto/rithmic/`, `certs/` — local-only Rithmic SDK `.proto` files and TLS trust file. Not committed/gitignored; users supply their own copies (see the READMEs there). Proprietary; never commit or redistribute them.
- `scripts/probe.ts` — discovery/live probe CLI.
- `test/unit/`, `test/integration/`, `test/helpers/` — `node:test` suites and fake Rithmic server / fake bridge.
- `bridge/` — Plugin Mode bridge contract and C# implementation checklist (C# bridge is not implemented here).

## Conventions

- ESM TypeScript with `module: NodeNext`: relative imports in `.ts` files use `.js` extensions (e.g. `import { createApp } from './app.js'`).
- `strict` TypeScript is enabled; keep types explicit and avoid `any` where practical.
- Frontend is plain JS with no build step; keep `chart-core.js` pure/testable helpers and keep Lightweight Charts vendored locally (no CDN).
- Tests use `node:test` and `node:assert/strict`. Automated tests must stay self-contained using `test/helpers/fakeRithmicServer.ts` and `test/helpers/fakeBridge.ts`; do not connect to real Rithmic endpoints in tests.
- Keep timestamps UTC epoch seconds/milliseconds internally; format chart labels in America/Chicago (CT).

## Hard rules / invariants

- **Read-only market data only.** Never add order-entry, account, or PnL plant connections/code.
- **Secrets stay server-side.** Never log, return via API/WS, or commit credentials/tokens. `.env` is gitignored; update `.env.example` for new config keys, never `.env`.
- **TLS verification is always enabled** with `certs/rithmic_ssl_cert_auth_params` (user-supplied local SDK file); never disable certificate verification.
- **Never commit or redistribute Rithmic SDK files.** `proto/rithmic/*` and `certs/*` are gitignored local-only inputs; do not add them to git history.
- **Loopback binding by default** (`127.0.0.1`); the app has no authentication.
- Preserve protocol fidelity described in `README.md` (one WS binary message = one protobuf frame with no length prefix; `user_msg` request correlation; heartbeat/reject/forced-logout handling; auth failure/forced logout do not auto-retry; bar `time` = open time; official bars immutable against later ticks; transient book crosses converge rather than becoming stale).
- Do not commit generated `dist/` output or `node_modules/`.

## Commit rules

- Keep commits focused; use a concise imperative subject line summarizing the change.
- Every commit message must include a co-author trailer naming OpenCode and the model that authored the commit, in this form:

  ```text
  Co-Authored by: OpenCode (<model name>)
  ```

  Replace `<model name>` with the model's name (for example `DeepSeek V4.1 Flash 1214`). Put the trailer at the end of the commit message, separated from the body by a blank line.
