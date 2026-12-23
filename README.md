# Rithmic Live Chart

A local, read-only real-time chart for Rithmic futures data. It streams **LastTrade**, **BestBidOffer**, and **aggregated OrderBook** updates, builds 1-minute candles from real trades, backfills history from the History Plant, and renders a single-page chart in the dark-purple visual style of the reference `rtl_export_minute` design.

- **UI:** one chart page with a **Candle / Footprint / TPO / Heatmap** mode selector and per-mode settings panel - header, compact live quote strip, TradingView Lightweight Charts candlestick + volume chart (Candle mode), crosshair OHLCV tooltip, CT session badge, last-bar strip, left-anchored **session volume-profile histograms** with per-session developing VPOC lines, and dynamic RTH/evening **VPOC/VAH/VAL** overlays with prior-session reference levels. Footprint bars can display inferred **pivot stop estimates** (`STOP↑` short stops at a confirmed pivot high / `STOP↓` long stops at a confirmed pivot low with estimated contract counts) counting only aggressive volume within N ticks of the pivot extreme on the pivot bar.
- **Heatmap mode:** Bookmap-style real-time liquidity heatmap on a time × price canvas. Visible resting contracts (full MBO book when synced, otherwise aggregated L2 fallback) color each price/time cell **dark blue → blue → light blue → yellow → red**, scaled from the minimum positive liquidity detected (not zero) to the 98th percentile by default; zero/absent liquidity stays undrawn background. The mode includes an on-chart **brightness slider**, auto/fixed liquidity scale, configurable depth, live-follow/pan/zoom, hover details and explicit hatched no-data gaps. Trades aggregate into price/time buckets and draw green/red **net-delta bubbles** (green when net buying ≥ `N`, red when net selling ≤ −N; radius grows with |net delta|). MBO-derived **inferred markers** add fine-grained stop-like sweep clusters (`STOP↑`/`STOP↓`, contract filters, optional rejected-only) and iceberg-like replenishment (`▼/▲ ICEBERG contracts`) with clearly labelled heuristic tooltips. Compact 250 ms heatmap buckets are persisted under `data/heatmap/` (48 h / 1 GiB defaults) so mode switches and server restarts keep recorded history; Rithmic itself does not supply historical order-book/MBO replay.
- **Footprint mode:** price-rotation bars — **confirmed swing** by default (pivot-anchored legs requiring a minimum leg extension plus a retracement threshold, with failed-pivot merging) or legacy **fast rotation** (N-tick trigger split) — built from 207 tick replay + live prints, with mandatory raw `bid x ask` volume at every price row, split bid/ask profile background, VolumeScope-style imbalance highlighting (default 175% / 25 weak-side contracts), POC, optional candle and bar Volume/Delta/Delta%/time titles. Bid/ask classification defaults to the tick-rule rotation classifier with Rithmic per-print bid/ask as an optional source. Settings persist in browser localStorage.
- **MBO (Depth-by-Order) stream + analytics:** optional Ticker Plant MBO support via Rithmic templates 115/116/117/118/160 (`RequestDepthByOrderSnapshot`, `ResponseDepthByOrderSnapshot`, `RequestDepthByOrderUpdates`, `ResponseDepthByOrderUpdates`, `DepthByOrder`). Subscribes to updates first, requests the order-by-order snapshot, buffers updates during snapshot streaming (filtering duplicates via sequence), then applies live NEW/CHANGE/DELETE order events keyed by `exchange_order_id` with FIFO priority (64-bit-safe strings). Server-side rolling analytics track per-level added/removed/consumed/pulled size, refill counts and aggressive volume; 1-second activity buckets power **MBO absorption/exhaustion overlays on Footprint bars** plus an enhanced **MBO Ladder** toolbar panel (FIFO order chips, depth shading, largest-order walls and event markers/flashes). The same order-flow signals feed **Heatmap mode** (aggregated liquidity buckets, consumption/refill-cycle features and inferred sweep/iceberg markers). Enabled by default via `MBO_ENABLED=true`; requires Rithmic DBO entitlement and falls back to `unavailable` status without affecting L1/L2/trades. Full book is available via `GET /api/mbo?levels=N&depthTicks=T`, activity via `GET /api/mbo-activity?fromSec=&toSec=`, and WS `mbo-subscribe` → `mbo-snapshot` / coalesced `mbo` messages; status appears in `/api/health` and state snapshots. See §5 for the analytics and heuristic signal definitions; resting stop orders and hidden iceberg quantities are not published in MBO.
- **TPO mode:** dedicated Market Profile canvas with letters (`A–Z`, `a–z`, `AA…`) or blocks, configurable minutes per letter (default 30), TPO letter price granularity of **1, 2 or 4 ticks** (default 4 ticks / `1.00` on ES, shown in instrument prices), split bracket columns, TPO POC/value area (Methods A and B, 70% default), singles, Initial Balance, Opening Range, volume bars and optional volume POC/VA lines; hover info shows session/row/letter statistics. Defaults show the **2 most recent sessions**; readable letter row heights are preserved instead of shrinking the whole price range into unlabeled stripes, with vertical scrolling (wheel), Ctrl/Alt+wheel price zoom, Shift+wheel/drag horizontal pan, drag pan, and double-click reset.
- **Data:** all market data comes from Rithmic. No markdown plans, level CSVs, or one-minute file polling.
- **Transport:** provider adapter architecture:
  - `rprotocol` — direct **R | Protocol API 0.91.0.0** over WSS (implemented).
  - `plugin` — **R | API+ Plugin Mode** adapter + bridge contract (Node adapter implemented and tested against a fake bridge; the Windows C# bridge itself requires the official R | API+ SDK and is not included — see [`bridge/README.md`](bridge/README.md)).

> **Read-only:** this app never logs into the Order or PnL plants and has no order-entry code.

![Rithmic Live Chart](docs/volume-profile.png)

*Live chart showing the developing VPOC step line and prior-session VAH/VPOC reference levels.*

### Footprint example

![Footprint chart with confirmed swing bars and pivot stop estimates](docs/footprint-example.png)

*Footprint mode showing confirmed swing rotation bars, raw `bid x ask` volume ladders, diagonal imbalance highlighting, and inferred `STOP↑`/`STOP↓` pivot stop estimates at confirmed rotation extremes.*

### TPO example

![TPO chart with Market Profile letters and volume profile](docs/tpo-example.png)

*TPO mode showing RTH/ON Market Profile letters, value areas, POC, volume bars, and the per-session developing volume profile.*

---

## 1. Direct vs Plugin Mode (read this first)

`R | Protocol API` and Rithmic Trader Pro's Plugin Mode are different interfaces:

| | Direct (`rprotocol`) | Plugin Mode (`plugin`) |
|---|---|---|
| App talks to | Rithmic Ticker/History plants over WSS + ProtoBuf | Local `R \| API+` bridge, which talks to Trader Pro |
| Trader Pro required | No | Yes, with **Allow Plugins** on and logged in |
| Own market-data session | Yes | No — reuses Trader Pro's session |
| Protocol | R \| Protocol (templates + protobufs) | R \| API+ / OMNE (not R \| Protocol) |
| Access requirements | Rithmic API-entitled credentials (not ordinary 14-day demo) | R \| API+ SDK for a custom bridge; Trader Pro entitlement |

Consequences:

- A direct R | Protocol login is an independent client. Using the same Rithmic login that is active in Trader Pro can be rejected or can displace Trader Pro's market-data session. Use a dedicated login, close Trader Pro's conflicting session, or use Plugin Mode.
- R | Protocol **cannot** connect to Trader Pro's plugin ports (`127.0.0.1:3010-3013`); those speak R | API+ / OMNE. That is why Plugin Mode uses a separate bridge adapter.
- Do not test the direct provider during live trading if displacing Trader Pro would be a problem.

---

## 2. Requirements

- Node.js **20 or newer** (developed/tested on Node 24).
- Windows 10/11, macOS, or Linux for direct R | Protocol.
- Rithmic credentials with R | Protocol access, a system name, and an endpoint (`wss://...`) from your Rithmic dev kit/account.
- **Rithmic SDK files (not included in this repo):**
  - Official R | Protocol API 0.91.0.0 `.proto` files copied into `proto/rithmic/` (see [`proto/rithmic/README.md`](proto/rithmic/README.md)).
  - The TLS trust file `rithmic_ssl_cert_auth_params` copied into `certs/` (see [`certs/README.md`](certs/README.md)).
  - Both paths are gitignored and must be obtained from your own Rithmic package. TLS verification is never disabled.

---

## 3. Quick start — direct R | Protocol

```powershell
cd C:\path\to\esplanner_rithmic
# First copy your local Rithmic SDK .proto files into proto/rithmic/
# and rithmic_ssl_cert_auth_params into certs/ (see Requirements above).
npm install
Copy-Item .env.example .env
# Edit .env: RITHMIC_WS_URL, RITHMIC_SYSTEM, RITHMIC_USER, RITHMIC_PASSWORD,
# RITHMIC_SYMBOL, RITHMIC_EXCHANGE (and confirm the endpoint with your Rithmic materials).
npm run build
npm start
```

Open <http://127.0.0.1:3000>.

On Windows you can also double-click **`start.bat`**, which uses `npm.cmd` (so it is unaffected by PowerShell execution-policy blocks on `npm.ps1`), installs dependencies if needed, builds, and starts the server. If PowerShell refuses `npm` with “npm.ps1 cannot be loaded”, use `npm.cmd` in PowerShell, Command Prompt, or `start.bat`.

Development mode with auto-reload: `npm run dev` (or `npm.cmd run dev`).

On startup the server binds loopback first, then connects the Ticker and History plants. The UI shows `CONNECTING`, `LOADING`, `LIVE`, `DEGRADED`, `RECONNECTING`, `AUTH FAILED`, or `DISPLACED` with a banner explaining non-live states.

### Required `.env` keys for direct mode

| Key | Purpose | Example |
|---|---|---|
| `DATA_PROVIDER` | `rprotocol` or `plugin` | `rprotocol` |
| `RITHMIC_WS_URL` | Rithmic WebSocket endpoint. Use `wss://rprotocol.rithmic.com:443` for firm/production systems (Apex, Rithmic 01, paper, etc.). `wss://rituz00100.rithmic.com:443` is **test-only** and only serves `Rithmic Test` (other systems get error 1067). | `wss://rprotocol.rithmic.com:443` |
| `RITHMIC_CA_FILE` | TLS trust file from your Rithmic SDK (not bundled; see `certs/README.md`) | `certs/rithmic_ssl_cert_auth_params` |
| `RITHMIC_SYSTEM` | System name from your broker/firm or `probe --systems` | `Apex`, `Rithmic 01`, `Rithmic Paper Trading`, … |
| `RITHMIC_USER` / `RITHMIC_PASSWORD` | Server-only Rithmic credentials. If the password contains `#`, `$`, spaces, or quotes, wrap it in **single quotes** (`RITHMIC_PASSWORD='pa#ss$word'`); an unquoted `#` is treated by dotenv as a comment and truncates the password. | never sent to browser |
| `RITHMIC_SYMBOL_MODE` | `explicit` (recommended) or `front-month` | `explicit` |
| `RITHMIC_SYMBOL` | Contract (`explicit`) or root symbol (`front-month`) | `ESH7` or `ES` |
| `RITHMIC_EXCHANGE` | Exchange code | `CME` |

Optional keys: `HOST` (default `127.0.0.1`), `PORT` (3000), `LOG_LEVEL`, `BAR_PERIOD` (60; supports divisors of 60 or multiples of 60), `HISTORY_HOURS` (48), `UI_PUSH_HZ` (10), `TOP_BOOK_LEVELS` (10), `MAX_BARS`, `MBO_ENABLED` (true; set false to skip Depth-by-Order requests), `HEATMAP_PERSIST` (true; record compact heatmap buckets under `data/heatmap/`), `HEATMAP_DIR` (`data/heatmap`, gitignored), `HEATMAP_RETENTION_HOURS` (48), `HEATMAP_MAX_BYTES` (1073741824), `RITHMIC_TICK_SIZE` (fallback only if reference data fails), `RITHMIC_APP_NAME`, `RITHMIC_APP_VERSION`, `RITHMIC_RECONNECT_BASE_MS`, `RITHMIC_RECONNECT_MAX_MS`, `RITHMIC_HISTORY_WAIT_MS`.

---

## 4. Probe CLI and live verification

Use the probe before running the UI, especially to confirm the endpoint, system name, account entitlement, and real OrderBook behaviour:

```powershell
npm run probe -- --systems
npm run probe -- --gateways --system "Rithmic Test"
npm run probe -- --markets --seconds 15
npm run probe -- --profile
```

- `--systems` sends template 16 and prints system names from 17 (no login). Requires `RITHMIC_WS_URL` and CA.
- `--gateways` sends template 20/21 for `--system` or `RITHMIC_SYSTEM`.
- `--markets` loads the current `.env`, logs into Ticker and History plants, subscribes `LAST_TRADE | BBO | ORDER_BOOK`, loads history, and prints sanitized event counts, first trades/quotes/book images, live TimeBars, and book state/`update_type` counts. Credentials are never printed.
- `--profile` loads the active RTH/evening session profile (or the most recent completed session when between sessions) using native minute profiles (templates 208/209) with automatic 1-tick replay fallback (templates 206/207, including `RequestResumeBars` truncation continuation) and prints source, completeness, total volume, VPOC, VAH, VAL and previous-session levels. Live-probe only when you are authorized to open a direct Rithmic session.
- **Endpoint vs system:** `wss://rituz00100.rithmic.com:443` is the Rithmic **Test** gateway and only lists `Rithmic Test`. Firm/production systems such as `Apex`, `Rithmic 01`, and `Rithmic Paper Trading` are served by production endpoints: for example Rithmic lists **Chicago Area** as `wss://rprotocol-mobile.rithmic.com:443`, with other regional gateways (`rprotocol-nyc`, `rprotocol-ie`, `rprotocol-de`, …) and the global `wss://rprotocol.rithmic.com:443`. R|Protocol login has no gateway field — the WebSocket endpoint selects the gateway. A mismatch returns Rithmic code `1067` (“System name received is invalid”).

The probe is the quickest way to validate the live-capture assumptions listed in §10.

---

## 5. Configuration and architecture

```
Browser (vanilla JS + local Lightweight Charts 4.1.3)
   │  WS /ws (snapshot, coalesced state, bar upserts) + REST /api/*
   ▼
Node/TypeScript server
   ├── MarketService        backfill + buffer/flush, status, events
   ├── MarketState          canonical trades, quote, book, BarEngine
   ├── UiHub                10 Hz coalescing, slow-client snapshots, WS fan-out
   └── MarketDataProvider
         ├── RProtocolProvider  (Ticker Plant + History Plant, WSS/ProtoBuf)
         └── PluginBridgeProvider (localhost WS/HTTP to R|API+ bridge)
```

Key source files:

- `src/providers/rprotocol/` — ProtoBuf loading (`proto.ts`), framing (`framing.ts`), request builders (`messages.ts`), plant connection/RPC/heartbeats/reconnect (`plantConnection.ts`), message decoders (`decoder.ts`), history replay (`history.ts`), provider orchestration (`rprotocolProvider.ts`), system/gateway discovery (`discovery.ts`).
- `src/providers/plugin/` — bridge contract (`bridgeProtocol.ts`) and Node adapter (`pluginBridgeProvider.ts`).
- `src/domain/` — `QuoteState`, `TradeState`, `BookEngine`, `BarEngine`, `MarketState`, `MboBookEngine` (`mboBook.ts`: order-by-order book + rolling level analytics + 1-second activity buckets + normalized flow signals), `HeatmapEngine` (`heatmap.ts`: 250 ms liquidity/trade/flow buckets + history aggregation), `RotationBarEngine`/`RotationClassifier` (`footprint.ts`), `VolumeProfileEngine` (`valueArea.ts`), canonical session-level/Initial-Balance summaries (`sessionLevels.ts`), RTH touch-study rules (`rthStudy.ts`), price helpers.
- `src/conditionalProbabilities.ts` — server-side reader/parser for the local gitignored conditional-probabilities Markdown report and its target mappings.
- `src/market/` — `MarketService`, `RotationFootprintService` (lazy 207 tick tape cache + live rotation-bar engines), `HeatmapDiskStore` (`heatmapStore.ts`: compressed hourly history segments, retention/cap cleanup), `UiHub`.
- `src/app.ts`, `src/server.ts`, `src/config.ts` — HTTP/WS server and configuration.
- `public/` — chart page, `chart-core.js`, `probability-core.js`, `footprint-core.js`, `mbo-core.js`, `stop-run-core.js`, `tpo-core.js`, `heatmap-core.js`, `settings-core.js` pure helpers, `footprint-chart.js` / `tpo-chart.js` / `heatmap-chart.js` canvas renderers, `app.js`, `style.css`, vendored Lightweight Charts.
- `proto/rithmic/` - local-only directory for the official 0.91.0.0 `.proto` files + `base.proto` from your Rithmic SDK (gitignored; only `README.md` tracked).
- `certs/` - local-only directory for the Rithmic TLS trust file `rithmic_ssl_cert_auth_params` (gitignored; only `README.md` tracked).
- `scripts/probe.ts` — discovery/live probe.
- `bridge/` — Plugin Mode bridge contract, requirements and implementation checklist (C# bridge gated on R | API+ SDK).
- `test/` — unit and integration suites with a fake Rithmic server and fake bridge.

### Protocol facts implemented

- Package `0.91.0.0`, template version `5.55`.
- **One WebSocket binary message = one protobuf frame, no 4-byte length prefix** (official 0.81+ v2.0 payload format; not copied from older third-party clients).
- Separate plants: Ticker (`infra_type=1`) and History (`infra_type=3`), own heartbeat/lifecycle.
- Login sets `aggregated_quotes=false`; subscribe sends `update_bits=7`.
- Requests correlate by `user_msg`; no `ws.once('message')` RPC shortcuts.
- Heartbeats use the server-provided `heartbeat_interval`; template 75 reject and template 77 forced logout are handled. Auth failure and forced logout do **not** auto-retry.
- LastTrade/BBO are merged with `presence_bits` and `clear_bits`; 64-bit `_64` size/volume fields are preferred; initial snapshots seed state without becoming trade prints/bars.
- OrderBook: `SNAPSHOT_IMAGE` replaces the book; `SOLO` updates are independent per-side deltas with zero-size levels deleting a price; `BEGIN/MIDDLE/END` batches commit atomically at `END`; `CLEAR_ORDER_BOOK`/`NO_BOOK`/unknown/invalid updates fail safe to `stale`/`unavailable`; depth and update timestamps are preserved. A live Apex/CME capture showed that a `SOLO` bid at the old best-ask price can arrive a few messages before the opposite-side zero-size delete, so transient crosses are applied and converge instead of marking the book stale.
- History: template 202 replay (`MINUTE_BAR`, period 1, `resume_bars=true`), `marker` is **close** time → converted to bar open time; data vs terminal frames detected via `rq_handler_rp_code`/`rp_code`; 10,000-bar cap handled by pagination + dedupe + no-progress stop.
- Live 1-minute TimeBars (template 200 request / 201 response, template 250 data) replace tick-aggregated bars for the same bucket and never add volume on top.
- Tick-level aggregation: exchange source time preferred when valid and within 5s of gateway time; late trades correct live buckets; official bars are immutable against later ticks.
- Ticker drop: reset quote/book, re-login, re-subscribe, refetch missed bars from the last official close. History drop: live ticks continue; gap backfill runs when History returns.
- History replay failure: chart remains live from ticks onward and status reports degraded with the Rithmic error text.
- Volume profile: live session volume-at-price from non-snapshot `LastTrade` prints, seeded from Rithmic `RequestVolumeProfileMinuteBars` (208/209) for completed minutes plus current-minute `RequestTickBarReplay` (206/207), with full-session 1-tick replay fallback if native profiles are denied/empty/invalid. Tracks `profile+ticks`/`ticks`/`live` source, completeness, and coverage start. Supports replay truncation continuation via `RequestResumeBars` (210/211).

### Time and sessions

- All timestamps are UTC epoch seconds/milliseconds. Chart labels/tooltips format in **America/Chicago (CT)** via `Intl.DateTimeFormat`, DST-safe.
- **ETH** is Sunday–Thursday 17:00 → next day 08:30 CT (the overnight/evening session), **RTH** is Monday–Friday 08:30–16:00 CT, and **Closed** covers 16:00–17:00 plus weekends (Friday 16:00 → Sunday 17:00). The session badge and faint chart session bands use this clock classification; it is not an exchange holiday/early-close calendar.

### VPOC / VAH / VAL (RTH + evening volume profile)

- **Sessions (CT):**
  - **RTH:** weekdays `08:30-16:00`
  - **Evening:** Sunday-Thursday `17:00` -> next weekday `08:30` (spans midnight)
  - **Between:** `16:00-17:00` daily and Friday `16:00` -> Sunday `17:00` have no accumulating session.
- **Accumulation:** tick-normalized volume at each price only during the active session. Only real `LastTrade` prints count; initial snapshot seeds never count; trades outside the active session window are ignored.
- **VPOC:** price with the highest accumulated volume. Ties go to the price nearest the profile's volume-weighted average price, then the lower price.
- **VAH/VAL:** standard 70% value-area expansion from POC; each step compares the next two ticks above VA high vs the next two below VA low, adds the heavier side, and includes zero-volume ticks inside the traded range. Ties prefer the heavier adjacent single tick, then the upper side. This is the app's fixed, documented 70% method, not a claim to match every platform's proprietary value-area convention.
- **Session reset / previous levels:** at each session end (`16:00` for RTH, `08:30` for evening) the active VAH/VAL/VPOC, developing path, and histogram clear immediately; the finished session's final levels are archived as `previousValueArea` and displayed as dashed references confined to that prior session's time range plus `prev VAH` / `prev VAL` / `prev VPOC` labels. At the next session start the new profile starts empty while the previous session remains visible until the next rollover. Weekend keeps Friday RTH as the prior session until Sunday evening.
- **Seeding/reconnect:** on startup the app seeds the active session from session start to a one-second cutoff and separately loads the immediately preceding completed session for the previous-session references, before flushing buffered live prints. On reconnect it rebuilds the active and previous sessions atomically while buffering live prints, then applies only prints after the new cutoff. If native profile and tick fallback both fail, it uses live prints only and marks the profile **partial** (`VPOC (partial)` / labels with `*`).
- **Developing VPOC:** a yellow `#ffd400` **step-function line** traces how the VPOC moved through the active session. It starts from the first bucket/trade, stays flat at each VPOC price and steps vertically when the VPOC changes, carrying the current level forward across later bars. History is seeded from chronological native-profile minutes / tick-replay buckets (`vpocHistory` transitions `{ timeMs, price }`); live VPOC changes append new steps. Intra-bar changes collapse to that bar's latest level on the 1-minute chart.
- **Volume profile histograms (one per session):** every loaded session (active, previous, and older sessions overlapping chart history) has its own `{price, volume}` histogram drawn on the **left/start of that session**, extending right from the session's first bar. Each histogram is normalized to its own heaviest level; bars inside that session's value area are amber, outside are muted violet, and its VPOC level is highlighted. Completed sessions are slightly dimmer than the active session.
- **Per-session developing VPOC:** every session profile carries its own `vpocHistory`, and the yellow step-function VPOC line is drawn within each session's bars. Only the active session's VPOC line extends to the right price scale/axis label; completed/previous sessions' lines stop at the end of their own session (no right-side extension). The active VPOC price renders as a bright yellow `VPOC <price>` tag in the shared right-axis label stack (no separate in-plot title), so the yellow extension line never crosses its label.
- **Chart:** current VAH and VAL are color-coded labels on the native right price axis only (no lines); prior-session labels use muted blue/gold axis tags and prior final VAH/VAL/VPOC dashed lines stay within the prior session's range. All right-axis labels participate in collision nudging with price ticks, VPOC, last price, and the crosshair. Current overlays disappear on session end and return with the first trade; completed-session histograms and developing VPOC lines remain on their historical sessions.
- **API:** `valueArea` (including `vpocHistory`), `valueAreaLevels` (current histogram levels), `previousValueArea`, and `sessionProfiles` (per-session levels + developing VPOC history + flags) are included in `/api/snapshot` and every `/ws` snapshot/state payload. `GET /api/value-area` returns `{ valueArea, previousValueArea, serverTime }`; `?levels=1` also returns sorted `{price, volume}` current profile levels.

### ETH/RTH session levels, Initial Balance and RTH VWAP (Candle mode)

- **Definitions (CT):** `ETH HIGH` / `ETH LOW` are the traded high/low of the 17:00–08:30 ETH session, `ETH MID` is their midpoint, and `ONVPOC` is that session's volume point of control (same VWAP-distance/lower-price tie-break as VPOC). `FULL VWAP` is the cumulative volume-weighted average from 17:00 continuously through the 16:00 RTH close (across ETH and RTH). RTH levels cover 08:30–16:00: `RTH OPEN` (first trade), `RTH HIGH`, `RTH LOW`, `RTH MID` (high/low midpoint), and `RTH VWAP` (Day VWAP from 08:30). The running RTH close is not labeled because it changes on every trade; `prev RTH CLOSE` instead shows the prior RTH session's close from the RTH study reference. VWAP uses actual traded volume at each price from canonical minute cells plus live prints.
- **Initial Balance:** `IBH`/`IBL` are the high/low traded during the first hour of RTH, **08:30–09:30 CT**. They move during that window and freeze at 09:30; later RTH highs/lows do not alter them. `2xIBH = IBH + (IBH − IBL)` and `2xIBL = IBL − (IBH − IBL)`; both 2x labels appear once the IB range is positive and freeze with IB.
- **Display/lifecycle:** levels render as color-coded tags on the native right price axis (12px axis font, grouped ETH purple / RTH green / IB mint / Full VWAP blue / RTH VWAP white) merged with the existing VAH/VAL and prior-session labels in one collision-nudged stack. A short blue dotted stub immediately left of the `FULL VWAP` tag marks its price without drawing a full-width line. During ETH, the developing ETH levels, ONVPOC, and Full VWAP show while RTH labels are hidden. During RTH, frozen ETH levels stay visible, Full VWAP continues accumulating, and RTH/IB labels develop. At 16:00 final RTH/ETH values remain through the break/weekend; at 17:00 RTH labels hide and ETH/Full VWAP reset for the new cycle. Incomplete seeded coverage appends `*`.
- **RTH VWAP line:** the Day VWAP is also drawn as a solid white line over each loaded RTH session's bars (active session brighter/thicker, completed sessions dimmer), clipped to that RTH session; there is no extra line label because `RTH VWAP` is already in the label stack.
- **Data/API:** values are derived from the same canonical minute data/trades used by the volume profile, so startup seeding, reconnect rebuilds, and live prints share one source of truth. `/api/snapshot` and every `/ws` snapshot/state payload include `sessionLevels` (`activeKind`, `eth`, `rth`, `fullVwap`, and `rthVwapSeries` minute curves). No additional per-tick requests are made.

### Conditional probabilities panel (local report, RTH-only touch tracking)

- **Local-only report:** `docs/conditional_probabilities.md` is user-supplied and **gitignored** (never committed). When the file exists, the toolbar shows a **Conditional Probabilities** button; when missing/unreadable the button stays hidden and the server continues normally. The file is re-checked at page load and WebSocket reconnect.
- **Panel:** renders the parsed report (headings, notes, and all tables) in a scrollable side panel. Both tables and all columns are shown; Section 2's column for today's RTH open regime is highlighted. Regime derivation uses the first RTH trade vs the previous RTH high/low/VAH/VAL: `Gap Up` (open > previous high), `Gap Down` (open < previous low), `In Value` (inside previous high/low and previous VAH/VAL), otherwise `Out Value`; it stays pending until the RTH open. Section 1's HOR/LOR/HIR/LIR open-bucket column is not auto-selected because its derivation rules are not bundled with the app.
- **Tracked targets (RTH only):** overnight open/high/low/mid/VPOC/VAH/VAL, Initial Balance high/low/mid/1.5x/2x (`1.5xIBH = IBH + 0.5×range`, `2xIBH = IBH + range`, mirrored for lows), and previous RTH open/high/low/close/mid/VPOC/VAH/VAL. The previous RTH session is seeded even when it falls outside `HISTORY_HOURS` (for example on Mondays).
- **Hit rules:** tracking starts at 08:30 CT, freezes at 16:00, and resets at the next cycle (17:00 ETH start); it never counts ETH prints. Upper targets (overnight/previous-RTH highs and VAHs, IBH, 1.5xIBH, 2xIBH) cross when RTH high ≥ level; lower targets (lows/VALs/IBL/1.5xIBL/2xIBL) cross when RTH low ≤ level; open/mid/close/VPOC targets require RTH to trade through the level. IB-family targets only count **after 09:30 CT** using the post-09:30 RTH high/low, so IBH/IBL are not crossed during their own formation hour. Grouped rows (`or`, `&`, `and`) derive from member hits.
- **Display:** hit rows in the panel are struck through and dimmed; matching right-axis chart labels (`ETH HIGH`, `ETH LOW`, `ETH MID`, `ONVPOC`, `IBH`, `IBL`, `2xIBH`, `2xIBL`, `prev RTH CLOSE`) switch to a muted gray tag with strikethrough text. File-only targets are struck through in the panel only. During the 16:00–17:00/weekend break final hits remain; the next ETH start resets them.
- **API:** `/api/conditional-probabilities` returns `{ available, source, report?, rthStudy, serverTime }` (parsed blocks/tables with row target keys and hit modes). `/api/snapshot` and every `/ws` snapshot/state payload include the compact `rthStudy` (`phase: pre|live|post`, regime, references, RTH/post-09:30 ranges, and the canonical `touched` map).

### Footprint rotation bars and TPO data (chart modes)

- **Bar formation (price-based, not time-based):**
  - Two modes (`footprint.rotationMode`, API/WS `rotationMode`): **`confirmed`** (default, pivot-anchored anti-chop swing bars) and **`fast`** (legacy N-tick trigger split). Tick prices are normalized to integer tick indexes. The first trade of a session starts the initial bar; direction is established by the first trade at a different price from the bar open. Bars reset at the RTH/evening session boundaries.
  - **Confirmed swing (default):**
    - A leg must first extend at least `minLegTicks` from its origin pivot before a reversal can confirm (**arm**; setting `footprint.minLegTicks`, default `2 × rotationTicks` = 8 ticks, clamped to at least `rotationTicks`, max 400). This prevents threshold ping-pong and sub-leg bars.
    - Once armed, a retracement of at least `max(rotationTicks, retracePct% of leg range)` confirms the pivot (`footprint.rotationTicks` default 4; `footprint.retracePct` default 33%, range 0–100). The bar splits at the exact pivot extreme print: the pivot print ends the old bar (so its high/low/close is the true extreme, e.g. 24.00) and the retracement prints become the first prints of the new opposite bar.
    - The last leg is provisional: if price takes out the pivot before the new leg arms, the failed pivot is merged back into the preceding bar (that bar's seq is extended and the provisional seq is reported in `removedSeqs` / removed from the UI). A later genuine reversal allocates a fresh seq.
    - Equal-price extremes keep the last extreme print as the pivot; a gap through the threshold creates exactly one bar at actual print prices with no synthetic fills.
  - **Fast rotation (legacy):** in an **up** bar, prints at new highs extend the bar; the first print at or below `high − N ticks` ends it and starts a new **down** bar with that triggering print as its first trade (symmetric for down bars). Equal-price prints never split; gaps create one bar at the print price. Default `N = 4` ticks (1–200).
- **Bid/ask classification:** rotation (tick rule) is the default — higher price tick than previous print -> ask (buy), lower -> bid (sell), equal -> inherit previous side; state is continuous across bars and warm-up ticks. The first print with no prior direction uses Rithmic's aggressor if present, otherwise neutral volume (tracked separately and never merged into bid/ask). `source=rithmic` instead uses Rithmic's per-print bid/ask volumes from 207 replay (and live aggressor). Bid and ask volumes are always preserved per price in every bar cell.
- **History loading:** `RotationFootprintService` lazily loads a 207 1-trade tick replay with a 900-second warm-up lookback on the first Footprint request. Failed/transient replays are retried in the background with backoff while live bars continue; a successful retry emits a reset so clients refetch the full historical bars. To make first paint fast it defaults to the **current/most recent session only** (`sessions=1`; the Footprint setting "History sessions to load" selects 1, 2, 3 or 6 sessions and reloads a wider range on demand). Replay ends at the **last already-closed second** (no wait-for-second-close); live trades arriving during replay are buffered and applied only after the replay boundary so there is no overlap/gap. The 207 request deliberately omits `user_max_count` (Rithmic treats it as a hard tick cap and can terminate successfully at that cap, silently truncating the tape; its own truncation-notice/resume flow is still handled), and the server logs replay duration/tick counts plus exposes `loadMs` in status. The compact tick tape is cached in memory; engines are cached by `(source, rotationTicks, rotationMode, minLegTicks, retracePct)`, so changing any formation setting rebuilds bars from the cached tape without another replay. Replay failure or providers without tick-history support (Plugin Mode) fall back to live-only bars with explicit status; ticker reconnect rebuilds the loaded tape. Rotation bars are computed per session from replay ticks (209 minute data cannot reconstruct tick order).
- **Footprint display:** dedicated canvas renderer with bar-ordinal x-axis, price y-axis, horizontal/vertical pan and zoom (plain wheel = horizontal zoom around the cursor/right edge, Shift+wheel = horizontal scroll, Ctrl/Alt+wheel = vertical price zoom around cursor, drag = pan, double-click = reset), a configurable **right margin** in bar widths (default 2) so the latest bar has breathing room from the price axis, and a wider price-axis gutter. Every price row in a bar's range always renders raw integer `bid x ask` text (empty rows dim `0 x 0`), with minimum readable row height; neutral volume is shown explicitly (`+N?`) when present. Background profile can be Bid/Ask, Strong Side, Strong Side (Imbalance) or Volume shaded, scaled to Bar/Visible/Chart max with linear/low/lower/lowest contrast. VolumeScope diagonal imbalance rules: ask at a row >= `imbalancePercent` × bid one row below (weak bid >= `weakSideMin`), bid at a row >= `imbalancePercent` × ask one row above (weak ask >= `weakSideMin`); defaults 175% and 25 contracts. Bar title shows direction, CT start–end time, Volume, Delta and Delta%.
- **Canonical minute footprint data:** 209 volume-profile minute frames now retain per-price bid/ask/no-aggressor volumes, per-side trade counts, minute OHLC, trades and volume; 207 tick replay remainder/fallback also retains per-print bid/ask split and minute OHLC. `VolumeProfileEngine` stores these canonical minutes per session, updates the active minute from live trades (using Rithmic aggressor when available; unknown -> neutral), and exposes `getFootprintMinutes` for TPO mode. Existing VPOC/VAH/VAL calculations are unchanged.
- **TPO calculations:** profiles follow the existing CT RTH/evening session split with an All/RTH-only/Evening-only setting and max-session limit. Letters are assigned per time bracket (default 30 minutes, aligned to session start) in sequence `A–Z`, `a–z`, `AA…`. Letter price granularity groups ticks into rows of 1, 2 or 4 ticks aligned to zero; each bracket prints once per aggregated row it traded, and TPO counts/POC/value areas/singles/volume bars operate on those rows. POC ties go to the row closest to profile range midpoint then lower price. Method A adds two rows at a time from POC toward the side with more TPOs (ties upper); Method B adds the larger pair, both on pair ties, then switches to single rows when a pair would exceed the target. Singles are 1-TPO rows with at least one 2+-TPO row above and below. IB and OR use actual minute high/low prices; volume bars aggregate row volume and optional volume POC/VA lines are computed on the same rows.
- **Endpoints / WS additions:** `GET /api/footprint-bars?rotationTicks=N&source=rotation|rithmic&rotationMode=confirmed|fast&minLegTicks=K&retracePct=P` (all optional after `rotationTicks`/`source`; defaults confirmed, `2×N`, 33) returns `{ rotationTicks, rotationMode, minLegTicks, retracePct, source, bars, status, serverTime }` (status `ready|partial|live-only|error`, coverage, tick count; bars carry the same formation fields); `GET /api/footprint-minutes` returns canonical minute cells with session metadata. Clients send `{"type":"footprint-subscribe","rotationTicks":N,"rotationMode":"confirmed|fast","minLegTicks":K,"retracePct":P,"source":"rotation|rithmic"}` and/or `{"type":"tpo-subscribe"}` to receive `footprint-bars` (including `removedSeqs` for merged failed pivots), `footprint-reset`, `mbo-activity`, `minutes` and `minutes-reset` messages; subscriptions are matched on the full formation key and other clients are unaffected.

### MBO Depth-by-Order analytics, ladder markers and footprint overlays

- **Stream semantics:** direct R|Protocol only (Plugin Mode has no MBO endpoint yet). Sends `RequestDepthByOrderUpdates` (117) and waits for ack template 118, requests the snapshot (115), buffers `DepthByOrder` (160) updates while template 116 snapshot frames stream, applies buffered updates after the terminal frame (`rq_handler_rp_code` empty + `rp_code`), then applies live NEW/CHANGE/DELETE order events. Sequence numbers and priorities are decimal strings safe beyond 2^53. Entitlement denial/errors set MBO state to `unavailable`/`stale` without affecting L1/L2/trades; reconnect resets and resyncs. Per-level activity values expire from snapshots after a 5-second rolling window.
- **Server-side order-flow analytics:** `MboBookEngine` matches order removals/reductions against recent aggressor trades at the same price (up to 2-second attribution window, in either arrival order: a fill print arriving shortly after the delete/change reclassifies pulled size to consumed) to distinguish passive **consumed** size from **pulled** size. A new/increased order at a level that recently lost size within 5 seconds increments the **refill** count. Activity is aggregated into **1-second UTC buckets** per price and side: `{ price, bidAddedSize, bidRemovedSize, bidConsumedSize, bidPulledSize, bidRefillCount, askAddedSize, askRemovedSize, askConsumedSize, askPulledSize, askRefillCount, buyVolume, sellVolume, unknownVolume, trades, lastAtMs }`. Up to 48 hours of buckets are retained in memory. Analytics are live-only from process/provider connection (no historical MBO replay), so older historical footprint bars have no MBO annotations.
- **REST/WS:** `GET /api/mbo?levels=N&depthTicks=T&orders=K` returns `{ mbo, serverTime }`; `orders` caps each level's FIFO `orders` preview (default 12, clamped 1..500) to keep payloads manageable for the full CME book, while `orderCount`/`size` remain exact, `ordersTruncated` flags a capped preview, and `largestOrders` always carries the top 4 largest resting orders at the level. Levels also include `activity` when recent (added/removed/consumed/pulled size, `pullRatio`, refill count, aggressive buy/sell volume, largest order size, last event type/time). `GET /api/mbo-activity?fromSec=&toSec=` returns `{ buckets, mbo, serverTime }` (1-second bucket times in epoch seconds). WS clients send `{"type":"mbo-subscribe","levels":N,"depthTicks":T,"orders":K}` to receive an immediate `mbo-snapshot` and coalesced `mbo` updates, and `{"type":"mbo-unsubscribe"}` to stop them. Footprint subscribers receive `{"type":"mbo-activity","buckets":[...]}` coalesced at `UI_PUSH_HZ`. `/api/health` and every `/ws` snapshot/state include the summary `mbo` status.
- **Enhanced MBO Ladder:** the toolbar panel requests 10 levels per side with compact previews (`orders=8`). Each row shows price, total size, order count and up to 3 activity markers (`+N` overflow). Queue chips are readable at every book depth: levels with ≤6 orders show FIFO order chips, while busier levels show a `LARGEST` label with the top 4 largest resting orders and `+N` remaining count (widths proportional to order size; full FIFO previews remain available via `orders=K`). Markers: `ABS` (consumed + refill/replenish), `FILL n` (passive size consumed by aggressive trades), `PULL n` (size removed without matching trades), `REFILL n`, `ADD n`, `CHG n`, and `WALL` (single or outsized large order highlighted in gold). Rows outline/flash briefly for recent add/change/consume/pull/refill events; markers expire automatically when activity ages out. Hovering a row shows full activity totals and top order sizes.
- **Footprint absorption/exhaustion overlay:** enabled by default (`footprint.showMboOverlay`, threshold `footprint.mboMinVolume` default 10 contracts per row/time window). Footprint rows aggregate 1-second MBO buckets overlapping the bar's `[startTimeMs, endTimeMs]` into display rows (respecting `ticksPerRow`). Markers are high-contrast solid badges (`ABS`/`EXH` codes when the bar slot is wide enough, otherwise bold `A`/`X` badges) with a color legend in the chart footer; hover details show:
  - `A` / **Bid absorption** (aggressive sells traded into bid orders that were consumed and replenished/refilled) or **Ask absorption** (aggressive buys into replenished offers).
  - `X` / **Seller exhaustion** at a low row when sell-heavy flow consumed/pulled bid liquidity with no refill and the bar closes away from its low; **Buyer exhaustion** symmetrically at a high row when the bar closes away from its high.
  - **Pulls are deliberately not marked on Footprint:** cancels/pulls happen constantly and are too noisy for a visual signal. Raw pulled/cancel size remains in server activity metrics, the MBO ladder's `PULL` marker and row hover flow details, and is used internally in the absorption/exhaustion heuristics.
  - These are transparent **heuristics** based on displayed resting orders and recent trades. Resting stop orders, hidden/iceberg quantities and the identity of market participants are not published in MBO; treat `X` as inferred exhaustion near a rejected extreme, not as a literal stop-run detector. MBO activity uses the live connection's second buckets only; historical bars before connect have no overlay.
- **Footprint pivot stop estimates (heuristic):** `public/stop-run-core.js` marks only confirmed rotation pivots, and counts only aggressive volume within a tick band of the pivot extreme on the **pivot bar** (the last bar before the opposite rotation; with confirmed swing bars this bar ends exactly at the pivot price):
  - **Upper / short stops:** requires the pivot bar to be followed by a **down** rotation bar in the same session and `pivotBar.high > priorHigh` (max high of the previous `stopLookbackBars` bars). Estimated contracts = sum of `askVolume` on the pivot bar for cells with `priorHigh < price` and `price >= pivotHigh − stopProximityTicks × tickSize`. Volume earlier in the advance (below the proximity band) is **not** counted.
  - **Lower / long stops:** symmetric — requires a following **up** rotation bar and `pivotBar.low < priorLow`; counts `bidVolume` on the pivot bar for cells with `price < priorLow` and `price <= pivotLow + stopProximityTicks × tickSize`.
  - **Rotation-only display:** nothing is shown while the pivot is unresolved or the next bar continues the same direction. An estimate attaches to the **pivot bar's seq** (not the rotation bar) once the opposite rotation is confirmed; a session boundary never confirms a pivot.
  - **Display:** red `STOP↑ N @ pivot` pill anchored at the pivot bar's high and blue `STOP↓ N @ pivot` pill at its low (compact `STOP↑ N` when the slot is narrow), plus a footer legend and hover tooltip with pivot price, prior trigger, proximity window, rotated/rejected classification, pivot bar number, and MBO exhaustion confirmation. Bars are annotated only when a side's estimate meets `footprint.stopMinContracts` (default 10; applied per side).
  - **Settings:** `footprint.showStopRuns` (default on), `footprint.stopRejectedOnly` (default off; show only sweeps where the rotation bar closes back inside the prior range or MBO exhaustion is present), `footprint.stopMinContracts` (default 10), `footprint.stopLookbackBars` (default 3, max 50), `footprint.stopProximityTicks` (default 4 ticks, range 1–200; the band counted inward from the pivot extreme).
  - **Limitation:** resting stop orders are not published in Rithmic feeds, so these are **inferred stop-run estimates**. Counts include all aggressive contracts in the pivot tick band that traded beyond the prior high/low (ordinary breakout flow and stop runs cannot be separated from public market data). Historical bars use footprint bid/ask cell volumes; MBO live exhaustion adds confirmation on recent bars.

### Heatmap mode, liquidity history and inferred MBO markers

- **Recording (`HeatmapEngine`):** compact **250 ms buckets** are recorded continuously once the Ticker feed is available, regardless of which chart mode is open. Each bucket contains a sparse end-of-bucket liquidity snapshot within **±160 ticks** of the current reference price (L2 best-bid/ask mid preferred, else last trade/MBO touch) plus the captured `bandLow`/`bandHigh` interval and `lastTradePrice`, aggressive trade volume by price (buy/sell/unknown, trade count; Rithmic aggressor preferred, tick-rule fallback for unknown prints) and MBO per-price flow features:
  - passive **consumed** size, **replenished** size, **pulled** size and completed consumption/refill **cycles** per side and price;
  - flow comes from normalized `MboBookEngine` signals (including late trade reclassification of pulls into consumption); replenishment counts as a cycle only when it follows consumption of displayed size within the 5-second refill window, so a pull followed by a new order does not qualify by itself.
- **Liquidity source, band edges and gaps:** buckets use the full aggregated **MBO book** when MBO state is `synced`, otherwise the aggregated **L2 book** (`source: "l2"`). If neither book is synced, no buckets are synthesized; the chart renders missing intervals as hatched `no data` gaps. Inside a bucket's recorded band, an absent price is a genuine zero (undrawn background). When a displayed price lies outside a bucket's recorded band (the DOM/recording window had moved away), the renderer **carries forward the last recorded value for that price** until it is recorded again — so band edges stay filled while prices move up and down instead of showing staircase gaps; carried cells are labelled in hover details. Legacy persisted buckets without band metadata infer the band from their recorded level span. An instrument change resets the heatmap series and starts a separate history namespace.
- **Local persistence (`HeatmapDiskStore`):** enabled by default (`HEATMAP_PERSIST=true`); the active UTC hour is appended as newline-delimited JSON under `data/heatmap/<symbol>_<exchange>/`, and completed/leftover hours are gzip-compressed with built-in `zlib` (`heatmap-<hourMs>.ndjson.gz`). Corrupt or truncated trailing records are skipped on load. Retention defaults to **48 hours** and **1 GiB per instrument** (`HEATMAP_RETENTION_HOURS`, `HEATMAP_MAX_BYTES`, `HEATMAP_DIR`); oldest finalized segments are removed first. Only derived heatmap/trade/flow features are stored — no raw MBO orders, order IDs, credentials or tokens. Rithmic does not provide historical order-book/MBO replay, so history is limited to what this app recorded; active iceberg/stop candidates do not continue across a restart gap.
- **Transport:** `GET /api/heatmap` accepts `historyMs` (60 s–30 min, default 15 min), `beforeMs`+`limitMs`+`targetMs` for an older page (up to a **2-hour** page), or explicit `fromMs`/`toMs`+`targetMs`. Allowed column widths are `250|500|1000|2000|5000|10000|15000|30000|60000` ms. Recent snapshots use **1-second columns** (last liquidity snapshot, summed trades/flow), live WS updates arrive as **250 ms buckets**, and zoomed-out history pages request coarser 5 s or 15 s columns so wide time ranges stay compact (at most ~480–600 columns per page):
  - client sends `{"type":"heatmap-subscribe","historyMs":900000}` → immediate `heatmap-snapshot` (with buckets, coverage, persistence info, MBO status, `hasMore`, instrument metadata);
  - coalesced `heatmap-update` messages deliver new 250 ms buckets; `heatmap-history` request messages page older recorded columns; `heatmap-reset` + a fresh snapshot follow an instrument change; slow clients resynchronize through the normal snapshot path;
  - `heatmap-unsubscribe` stops live pushes.
- **Heatmap rendering:** the dedicated canvas renderer maps visible resting contracts to a Bookmap-like **dark blue → blue → light blue → yellow → red** ramp. The color range spans **all prices across all currently loaded data**, not just the visible price rows, so panning or zooming the price view never shifts colors. The dark-blue floor is the **minimum positive liquidity detected** across that loaded data, not zero — zero/absent cells are not drawn and remain the dark chart background. Auto scale maps that minimum to dark blue and the **98th percentile** of loaded positive cell totals to full red. Normalized liquidity then passes through a fixed nonlinear contrast curve (gamma **2.2**) before the ramp: low/mid depth stays dark blue/blue, light blue starts at roughly 83% of the scaled range, yellow around 94%, and only the top levels reach red. The on-chart gradient legend uses the same curve. Fixed mode keeps the detected dark-blue floor and uses the configured contract count as the full-red upper bound. The on-chart **brightness slider** (25–200%, persisted) scales rendered color intensity while preserving hue — above 100% channels are scaled together at full brightness instead of clipping independently into pastel/white. Trade prints, the price path and bubbles use dark halos and opaque fills so they stay readable over saturated liquidity cells. The vertical range is a sticky depth band: it stays where it is while price moves inside the visible range, and scrolls only when price actually leaves the top or bottom edge (shifting just enough to bring it back inside with a small edge margin). Every historical column renders all levels inside that band (no per-column moving-depth clipping), with prior-value carry-forward at recorded-band edges as described above. Settings include display depth (10–80 ticks each side), initial history minutes (1–30), plus show toggles for bubbles/stops/icebergs.

  **Zoom and pan controls:** **Price − / Price +** buttons zoom the vertical axis (0.25×–32×, down to a 4-tick visible span); **Time − / Time +** buttons zoom the horizontal axis (2 s up to **2 hours**). Mouse wheel over the plot zooms time; mouse wheel directly over the right-hand price axis zooms price (Ctrl/Alt/Meta+wheel does the same over the plot); Shift+wheel or horizontal wheel pans time, drag pans time and price, and double-click resets. **Live / Go Live** controls follow mode. When the view leaves a blank region to the left (including when zooming far out), the app requests an older page sized to fill it with adaptive 1 s/5 s/15 s columns; empty recorded gaps are skipped server-side, bounded by retention. The chart header badge reports `MBO liquidity` vs `L2 FALLBACK · inferred markers off`.

  **Bounded follow buffer:** in Live mode, data older than the current zoomed-out span plus one history-page margin (15 minutes minimum) is pruned. Live 250 ms columns are compacted to 1-second columns after 10 minutes and to 5-second columns after 30 minutes (only complete aligned live windows, never recorded history columns), keeping a 2-hour zoomed-out live view to a few thousand columns. Paused history browsing keeps its loaded pages; empty-page/gap logic applies when more history is requested.
- **Trade path and net-delta bubbles:** the traded price is drawn as a **continuous thick white line with a dark halo, on top of the bubbles**, so it stays clearly visible. Each bucket records its last traded price (`lastTradePrice`, persisted and preserved through aggregation); the trace carries the last price through quiet buckets and gaps, and falls back to the highest-volume trade price for legacy buckets without it. Every recorded traded price cell is also drawn as a bright outlined buy/sell/neutral print dot underneath; the horizontal last-price line and `LAST` axis label are white as well. Trades also aggregate per price and time window (`heatmap.bubbleWindowMs` = 250/500/1000/2000/5000 ms, default 1 s). `netDelta = aggressive buys − aggressive sells` (unknown volume excluded, shown in tooltip). A **green** bubble appears when `netDelta ≥ +N` and a **red** bubble when `netDelta ≤ −N` (`heatmap.bubbleMinContracts`, default 10, N ≥ 1); radius grows with `|netDelta|` and is capped to row height. Tooltip lists buy, sell, unknown, trade count and net delta.
- **Stop-sweep markers (inferred):** heuristic sweep clusters over the loaded MBO buckets (defaults in parentheses):
  - a trailing burst window (`stopBurstMs` 1000 ms) must show one-sided aggressive volume beyond a prior traded extreme from the lookback window (`stopLookbackSec` 60 s): buys at asks beyond the prior high (`STOP↑` above highs, suspected short stops) or sells at bids beyond the prior low (`STOP↓` below lows, suspected long stops);
  - price must extend at least `stopMinTicks` (2) beyond the prior extreme; aggregate sweep-zone contracts must satisfy `stopMinContracts` (25) and optional `stopMaxContracts` (0 = no max); filters apply to the merged cluster so a larger sweep cannot leak through as a qualifying prefix;
  - in the sweep zone, MBO **consumed** liquidity must be at least 20% of the sweep contracts and replenished/consumed must be at most 80% (pull-only or heavily replenished moves do not qualify); windows overlapping the same sweep merge and a 2-second same-side cooldown suppresses duplicates;
  - a cluster is **rejected** if price trades at least 1 tick back through the extreme within 5 seconds; `stopRejectedOnly` filters to rejected clusters. Tooltip shows contracts, trigger/extreme prices, duration, consumed/replenished/pulled size and ratios.
  - Resting stop orders are not published by Rithmic: values are inferred sweep contracts, not literal stop-order quantities.
- **Iceberg markers (inferred):** per price/side candidates accumulate consumed size, replenished size, cycles and pulled size from MBO flow buckets while the level remains within `icebergMaxDistanceTicks` (default 2) of the touch. A candidate qualifies when `cycles ≥ icebergMinCycles` (3), consumed size `≥ icebergMinAbsorbed` (50 contracts) and `pulled / (pulled + consumed) ≤ 0.6`; consumption-linked replenishment without pulls is the strongest case. Candidates end when price trades through the level, the level drifts away from the touch, flow stops for 15 seconds or an L2 fallback/gap begins. Blue **▼ ICEBERG contracts** is drawn above ask-side candidates; **▲ ICEBERG contracts** below bid-side candidates. The number is cumulative contracts absorbed at that level during the candidate; tooltip shows cycles, absorbed/replenished/pulled totals, pull ratio and max visible size. Hidden iceberg size and participant identity are not published by Rithmic — these are inferred refill patterns, not actual hidden-order records.
- **L2 fallback limitation:** L2 buckets support the heatmap and bubbles only; they contain no order-level consumption/refill flow, so stop/iceberg detection is disabled for L2 periods.

---

## 6. UI and HTTP/WebSocket API

### Simple chart UI

- Palette and chart styling follow the reference design: backgrounds `#120a1e`/`#150a24`/`#1a0f2a`/`#1d1030`, borders `#3a1f3a`/`#4a2352`, grid `#2a163f`, green `#7ee787`, pink `#ff6b8a`, amber `#f5a623`, lavender `#c9a0ff`.
- Candles + volume histogram, dotted amber last-price line, crosshair OHLCV tooltip, ETH/RTH/Closed session badge with faint ETH/RTH session bands, top-right live/disconnected banner, last-bar strip.
- Right-side level labels: `ETH HIGH`, `ETH LOW`, `ETH MID`, `ONVPOC`, `FULL VWAP`, `RTH OPEN`, `RTH HIGH`, `RTH LOW`, `RTH MID`, `RTH VWAP`, `IBH`, `IBL`, `2xIBH`, `2xIBL`, plus `prev RTH CLOSE` and existing VAH/VAL and prior-session references in one collision-nudged stack. Each loaded RTH session's Day VWAP is drawn as a solid white line. When the local conditional-probabilities report exists, hit levels are struck through and a **Conditional Probabilities** toolbar button opens the report panel.
- Quote strip: Last + change (Rithmic `net_change`/`percent_change` preferred, else first chart bar open), Bid × size, Ask × size, Spread in price and ticks, cumulative volume and VWAP when Rithmic supplies them. Missing values show `—`.
- Value-area overlays: left/start-anchored volume-profile histogram and developing VPOC step line for each RTH/evening session, current VPOC price line/axis label, **VAH/VAL** right-side labels only (no lines), and dashed prior-session VPOC/VAH/VAL references/labels within the prior session. Dynamic during RTH `08:30-16:00` and evening `17:00-08:30` CT, reset at each session end. Labels expose session/window/phase/source details on hover (`title`).
- Order book is **not** drawn as a ladder in v1; normalized top-N book state is streamed to the browser and available over REST for the next iteration.
- Lightweight Charts is vendored locally at `public/vendor/` (license alongside); no CDN dependency.

### Endpoints

- `GET /api/health` — liveness, provider, state, status details, instrument, MBO status, server time. No credentials.
- `GET /api/snapshot` — full canonical snapshot: instrument, bars, lastTrade, quote, book, mbo status, status, barPeriod, serverTime, seq.
- `GET /api/book?depth=N` — current book snapshot (clamped 1..500) and state; `null` before subscription.
- `GET /api/mbo?levels=N&depthTicks=T&orders=K` — MBO order-by-order snapshot with capped FIFO previews, `largestOrders`, and per-level activity when within the rolling window.
- `GET /api/mbo-activity?fromSec=&toSec=` — 1-second MBO activity buckets and MBO status.
- `GET /api/heatmap` — recorded heatmap columns, coverage, persistence info and MBO status. Query with `historyMs=900000` (recent snapshot), `beforeMs=...&limitMs=...&targetMs=...` (older page, limit up to 2 h) or `fromMs=...&toMs=...&targetMs=1000` (explicit range; target 250/500/1000/2000/5000/10000/15000/30000/60000 ms).
- `GET /api/value-area` — current `valueArea` summary and `previousValueArea`; add `?levels=1` for full sorted price→volume profile levels.
- `GET /api/config` — public provider/symbol/period/push settings only.
- `WS /ws` — server pushes:
  - `{ type: "snapshot", snapshot: MarketSnapshot }` on connect (and when resynchronizing a slow client)
  - `{ type: "bars", bars: Bar[], seq }` for upserts (chunked; same open time replaces)
  - `{ type: "state", state: PublicState }` at most `UI_PUSH_HZ` times per second (lastTrade, quote, top book, MBO status, status, barPeriod, time, seq)
  - After `mbo-subscribe`: `{ type: "mbo-snapshot", mbo, seq }` immediately and coalesced `{ type: "mbo", mbo, seq }` updates. After `footprint-subscribe`: `{ type: "footprint-bars", ... }`, `{ type: "mbo-activity", buckets, seq }` and `{ type: "footprint-reset" }`.
  - After `heatmap-subscribe`: `{ type: "heatmap-snapshot", buckets, coverage, persistence, mbo, hasMore, historyMs, seq }` immediately, coalesced `{ type: "heatmap-update", buckets, seq }` for new 250 ms buckets, `{ type: "heatmap-reset", seq }` + fresh snapshot on instrument change, and `{ type: "heatmap-history", buckets, hasMore, seq }` in response to `{ type: "heatmap-history", beforeMs, limitMs, targetMs }` (limit up to 2 hours, adaptive target width). `{ type: "heatmap-unsubscribe" }` stops pushes.
  - Client may send `{ "type": "ping" }` → `{ "type": "pong", serverTime }`.
- Slow browser clients: when `bufferedAmount` exceeds the high-water mark, incremental state/book updates are skipped for that client and a fresh snapshot is sent once the buffer drains. Feed ingestion is never blocked by a browser.

---

## 7. Plugin Mode / `R | API+` bridge

Plugin Mode requires a Windows bridge built with the official R | API+ SDK. The Node adapter, local contract, and contract tests are included; **the C# bridge is not implemented in this repository** because the R | API+ SDK is not part of the supplied RProtocolAPI package.

To use Plugin Mode once a bridge exists:

```dotenv
DATA_PROVIDER=plugin
PLUGIN_BRIDGE_HTTP_URL=http://127.0.0.1:39001
PLUGIN_BRIDGE_WS_URL=ws://127.0.0.1:39001/v1/stream
PLUGIN_BRIDGE_TOKEN=<shared local secret>
PLUGIN_SYMBOL=ESH7
PLUGIN_EXCHANGE=CME
```

The bridge attaches to Trader Pro's local plugin host (market data `127.0.0.1:3010`, history `127.0.0.1:3012`, encoding `4`) with the same credentials as Trader Pro, while Trader Pro runs with **Allow Plugins** enabled. It exposes the `bridge-protocol v1` HTTP/WS contract documented in [`bridge/README.md`](bridge/README.md). The Node adapter supports live status/degraded handling, bridge reconnect, and gap-bar backfill for reconnect parity.

---

## 8. Tests

```powershell
npm test                # all unit + integration tests
npm run test:unit
npm run test:integration
npm run build
```

Coverage highlights:

- **Unit:** tick/price formatting; trade/quote presence/clear-bit merges; OrderBook state machine (snapshot/solo/batch/clear/no-book/transient-cross convergence/off-tick); BarEngine OHLCV/late trades/official override/retention; CT/DST formatting and session classification; quote view/status mapping; volume profile engine (RTH 08:30-16:00 and evening 17:00-08:30 CT sessions, session list/history ranges, DST/weekends/Sunday evening, 16:00-17:00 break, archival to previous at session end, reset and auto-reset, POC tie-break, 70% VA expansion, zero-volume gaps, seed dedupe, local tick normalization, per-session developing VPOC step history and sessionProfiles); VPOC/VA/prior label layout/merge/collision and developing VPOC step-series bar alignment/carry-forward/session clipping; ProtoBuf builders/framing/template IDs/64-bit helpers; LastTrade/BBO/OrderBook/TimeBar/volume-profile-minute-bars/tick-replay/resume/reference/front-month decoders; truncation-notice detection; history pagination/dedupe/no-progress/page-cap; backoff/heartbeat timing; config validation.
- **Integration:** fake Rithmic WSS server (Ticker + History plants) exercising login, reference data, subscribe bits 7, snapshots/deltas, OrderBook batches, history replay, live TimeBar, graceful unsubscribe/logout, auth failure without retries, ticker reconnect + resubscribe + gap backfill, history replay failure degradation, front-month resolution, system/gateway discovery, native volume profile (208/209) + tick remainder (206/207) merging, full tick fallback on profile denial, truncation continuation via `RequestResumeBars` (210/211); fake `R | API+` bridge exercising canonical events, history, bad-token non-retry, transient plugin-not-connected recovery, WebSocket drop/resubscribe/backfill; full app server tests (VPOC/VA seed for active + previous sessions + sessionProfiles levels/developing histories + cutoff double-count protection + developing VPOC history steps + live VPOC updates + histogram levels in REST/WS + prior-session VAH/VAL/VPOC, 08:30 CT evening->RTH rollover/archive/reset timer, REST + browser WS + official bar immutability + no credential leaks + local assets); UiHub coalescing/chunking/slow-client snapshot fallback.
- **Footprint / TPO unit + integration coverage:** fast rule exact N-tick reversals and triggering print in new bar; confirmed swing arm/retrace thresholds, pivot-anchored re-slicing (tail prints excluded from the pivot bar), sub-arm oscillation absorption, failed-pivot merge/removal and fresh seq allocation, first-leg flips, gaps/equal prices/N=1/session resets/warm-up, rotation vs Rithmic split sources across re-slices, lazy tape caching + rebuilds per rotationTicks and formation key + cutoff buffering + live-only fallback, canonical minute split/OHLC retention and live updates, VolumeScope diagonal imbalance thresholds, footprint row grouping/ladder/POC/stats, TPO letter sequence/1-2-4-tick granularity/POC tie/VA Methods A and B/singles/IB-OR/session filtering, settings normalization/persistence, and full app REST/WS delivery for `/api/footprint-bars` (including formation defaults/echo and confirmed pivot splits/removedSeqs), `/api/footprint-minutes`, `footprint-bars` and `minutes` messages.
- **MBO / order-flow coverage:** DBO request builders and decoders, snapshot/update provider buffering/resync and entitlement denial fallback, `MboBookEngine` FIFO ordering/snapshot replay/change-reduction consumption attribution/refill detection/1-second activity buckets/order-preview caps + `largestOrders`, ladder marker classification (absorption/fill/pull/refill/wall) including truncated previews, footprint absorption/exhaustion annotation including grouped rows, min-volume thresholds, rejected extremes, time-window alignment and suppression of pull-only signals, pivot stop estimates (proximity-band aggressive volume at the pivot extreme, strict prior-high/low sweeps, lookback windows, min-contract thresholds, pivot-bar attachment only after an opposite rotation in the same session, rejected-only/MBO confirmation, tooltip formatting and settings normalization), `/api/mbo` order caps, `/api/mbo-activity`, `/api/health` MBO status, WS `mbo-subscribe`/`mbo`/`mbo-unsubscribe`, and `mbo-activity` delivery to footprint subscribers.
- **Heatmap coverage:** `HeatmapEngine` 250 ms bucket sampling, MBO flow signals (consume/add/pull/reclassification), consumption-linked refill cycles, tick-rule unknown-aggressor fallback, L2 fallback buckets, gaps/reset behavior and 1-second history aggregation; `HeatmapDiskStore` append/compress/reload, corrupt-tail skipping, retention/capacity cleanup and restart replay; `/api/heatmap` and WS `heatmap-subscribe`/snapshot/update/history/reset flows through a mock MBO provider, including persistence and instrument namespace changes; pure `heatmap-core.js` tests for the dark-blue→light-blue→yellow→red detected-min brightness ramp and nonlinear contrast curve, prior-value carry-forward across recorded-band edges, adaptive history page planning and live-column aggregation, per-price/time-window net-delta bubble thresholds/radii, stop-sweep detection (prior extremes, burst windows, min/max contract filters, consumed/refill gates, pull-only rejection, rejection status, tie/merge/cooldown behavior), iceberg detection (bid/ask cycles, absorbed/pull thresholds, touch/trade-through/L2 termination), bucket reference analysis and settings normalization/migration.
- **Not covered by automation:** actual Rithmic account connectivity. Follow §4 with your credentials in a safe session.

---

## 9. Known limitations (v1)

- **Automated tests use fake servers.** A live probe was run against an Apex/CME `ESH7` session and verified Ticker + History login, 64-bit LastTrade/BBO streams, a 600-level OrderBook (`SNAPSHOT_IMAGE` 3 followed by `SOLO` 7 deltas), 1-minute history replay, and live TimeBar subscription. The **volume-profile native endpoints (208/209) / tick fallback (206/207) have only been exercised against fake servers** so far; run `npm.cmd run probe -- --profile` on your own session before relying on live VPOC values. The provider validates native profile frames and automatically falls back to 1-tick replay when they are denied/empty/invalid.
- **OrderBook live semantics (verified in a live capture):** `SNAPSHOT_IMAGE` is the initial full replacement; `SOLO` carries independent per-side deltas with size `0` deletes; transient crossing between opposite-side deltas is normal and allowed to converge. `BEGIN/MIDDLE/END` still commit at `END`; updates before a synced image are rejected as stale.
- **Value-area method:** VPOC/VAH/VAL use the fixed 70% two-tick expansion documented above; other platforms may use different value-area tie/expansion rules. Session boundaries use a CT clock (weekdays RTH, Sunday-Thursday evening, Sunday 17:00 open) with no exchange holiday/half-day calendar. Mid-session tick fallback can take a while and draws on the history allowance; native profile minutes are attempted first.
- **Plugin Mode value area / chart modes:** the Node plugin adapter has no historical profile/tick endpoint in `bridge-protocol v1` yet, so Plugin Mode accumulates VPOC/VA, TPO minutes and rotation Footprint bars live from connect only (marked partial/live-only); the C# bridge remains unimplemented.
- **Footprint rotation history:** replaying 207 tick history for the selected session window may still take time on a busy market and is held in server memory for the process lifetime (not yet persisted to disk); the REST request waits for the lazy replay and UI shows loading/coverage/partial status. Default history is the current/most recent session; selecting more sessions reloads a wider tick range. A failed or truncated replay falls back to live-only/reported status rather than inventing missing bars. Footprint bars are session-anchored from the replay window start for the first partial session.
- **Confirmed swing last leg is provisional:** the active leg can re-slice at a newly confirmed pivot (removing prints from the previous bar into the new opposite bar) and an unarmed failed pivot is merged back into the preceding bar (its seq is removed via `removedSeqs`). Closed history is deterministic, but live clients must honor `removedSeqs`; a few ticks after a live turn can briefly show the retracement prints in the still-active bar until confirmation/merge. Fast rotation keeps the legacy trigger-split behavior without removals.
- **TPO value-area Methods A/B** follow the documented Investor/RT-style rules above; other platforms may differ in tie/expansion conventions. TPO charts use the app's clock-based CT RTH/evening session split (no exchange holiday/half-day calendar).
- **Plugin Mode C# bridge is gated** on obtaining the official R | API+ SDK; do not use the older DLL bundled with NinjaTrader. See `bridge/README.md`.
- **One-minute timeframe in the UI.** The server/bar engine is parameterized for other periods (`BAR_PERIOD` divisor/multiple of 60) but v1 UI has no timeframe/timezone selector.
- **Standard decimal tick products only.** Exotic tick-size/price-display formats are flagged unsupported rather than rendered with wrong precision.
- **No local tick/bar persistence.** Restart rehydrates from History Plant; if History is unavailable the chart starts from live ticks and shows degraded status.
- **Visual session classification** is clock-based, not an exchange holiday calendar.
- **No aggregated OrderBook ladder yet** in the UI; data is available through `/ws`, `/api/book`, `/api/snapshot`. A separate **MBO Ladder** panel renders the order-by-order Depth-by-Order stream when the Rithmic account has DBO entitlement; Plugin Mode bridge does not expose MBO yet. MBO footprint `A`/`X` absorption/exhaustion markers, `STOP↑`/`STOP↓` sweep estimates, ladder `ABS`/`PULL` markers and Heatmap `ICEBERG`/`STOP` markers are **heuristics** derived from displayed resting orders and recent trades. Resting stop orders and hidden/iceberg orders are not published in MBO; inferred exhaustion/stop-run/iceberg behavior must be treated cautiously and is not a literal stop-order or hidden-order view.
- **Heatmap history and fallback:** Rithmic provides no historical order-book/MBO replay, so heatmap history exists only from local recordings under `data/heatmap/` (default active-hour NDJSON compressed to hourly gzip segments; loss of the final sub-second after a hard crash is possible). With MBO disabled/unavailable or in Plugin Mode without MBO, the heatmap uses aggregated L2 liquidity and bubbles only; stop/iceberg markers are disabled during those periods. Fine-grained burst/refill heuristics are bounded by feed event timestamps (order updates often carry server receipt time) and should be tuned against a live recording. Initial columns use 1-second aggregation, live columns 250 ms; older loaded columns are not merged when live data extends the same period.
- **Single external symbol/provider per process.** No symbol picker/watchlist.

---

## 10. Security and licensing

- `.env` is gitignored; credentials are read server-side only, never returned by APIs/WS/logs. Test fixtures use fake credentials.
- TLS verification is always enabled with the Rithmic CA file; the sample's `rejectUnauthorized: false` is not used.
- HTTP/WS bind `127.0.0.1` by default and have no authentication; do not expose the app to untrusted networks.
- Rithmic `.proto` files and certificate are proprietary, not included in this repository, and gitignored under `proto/rithmic/` and `certs/`. Supply your own copies from your Rithmic SDK kit; do not commit or redistribute them or Rithmic market data. Lightweight Charts is Apache-2.0 with its license in `public/vendor/LIGHTWEIGHT_CHARTS_LICENSE`.
- Project code is source-available under the **MIT + NO CLAUDE License (MITNC-1.0)**; see [`LICENSE`](LICENSE). This is a custom license derived from MIT (not OSI-approved open source because it excludes Anthropic, PBC and its affiliates). Third-party dependencies and vendored Lightweight Charts retain their own licenses.
