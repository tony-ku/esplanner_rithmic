# R | API+ Plugin Mode Bridge — Contract and Status

> **Status: contract + Node adapter are implemented and tested against a fake bridge. The C# bridge itself is NOT implemented in this repository because the official R | API+ SDK is not included in the supplied materials.**

The Node app already contains `PluginBridgeProvider` (`src/providers/plugin/pluginBridgeProvider.ts`), the shared protocol constants (`bridgeProtocol.ts`), and fake-bridge contract tests (`test/integration/pluginBridgeProvider.test.ts`, `test/helpers/fakeBridge.ts`). This document defines exactly what the Windows bridge must expose so the chart works unchanged in Plugin Mode.

## 1. Why a bridge is needed

Rithmic Trader Pro's **Allow Plugins** mode is an **R | API+ (OMNE)** endpoint, not R | Protocol:

- Market data: `127.0.0.1:3010` (secondary `3011`), raw TCP, R | API+ plugin encoding `4`
- History: `127.0.0.1:3012` (secondary `3013`), encoding `4`
- Environment for R | API+ apps: `RAPI_MD_ENCODING=4`, `RAPI_IH_ENCODING=4`
- Requirements: Trader Pro running, **Allow Plugins** enabled before login, logged in and kept running for the whole session. Credentials/system/gateway used by the bridge must match Trader Pro's market-data login.
- Do **not** use the old `rapiplus.dll` bundled in NinjaTrader 8. Obtain the official R | API+ .NET dev kit from Rithmic and confirm licensing.

## 2. Bridge process configuration

Loopback-only (default):

```dotenv
BRIDGE_BIND=127.0.0.1
BRIDGE_PORT=39001
BRIDGE_TOKEN=<shared local secret>
RITHMIC_USER=<same as Trader Pro>
RITHMIC_PASSWORD=<same as Trader Pro>
RITHMIC_SYSTEM=<same as Trader Pro>
RITHMIC_GATEWAY=<same gateway as Trader Pro>
RITHMIC_MD_PLUGIN_PORT=3010
RITHMIC_IH_PLUGIN_PORT=3012
SYMBOL=ESH7
EXCHANGE=CME
```

The bridge must reject any HTTP/WS request whose `Authorization` header is not `Bearer <BRIDGE_TOKEN>` with 401/403. It must never expose credentials in responses or logs.

## 3. HTTP contract (`bridge-protocol v1`)

All responses are JSON. Timestamps are Unix epoch milliseconds (`timeMs`, `eventTimeMs`, `gatewayTimeMs`, `serverTime`) except bar `time` which is **bar open UTC epoch seconds**.

### `GET /health`

```json
{
  "ok": true,
  "protocol": 1,
  "version": "0.1.0",
  "pluginConnected": true,
  "traderProDetected": true,
  "source": "plugin"
}
```

- `protocol` must be `1`.
- `pluginConnected: false` means the bridge is up but Trader Pro plugin login/subscription is not ready. `PluginBridgeProvider` treats this as retryable and keeps polling.
- Non-2xx other than auth failures are retried.
- A different `protocol` value is non-retryable (`BRIDGE_PROTOCOL_MISMATCH`).

### `GET /v1/bars?symbol=ESH7&exchange=CME&periodSec=60&fromSec=...&toSec=...`

Returns closed historical/live bars supplied by R | API+ history callbacks:

```json
{
  "bars": [
    {
      "time": 1797488040,
      "open": 7000.0,
      "high": 7002.0,
      "low": 6999.0,
      "close": 7001.0,
      "volume": 100,
      "trades": 5,
      "buyVolume": 60,
      "sellVolume": 40,
      "status": "official",
      "source": "rithmic-history"
    }
  ],
  "complete": true,
  "pages": 1
}
```

- `time` is the bar **open** time (R | API+ history bars that are marked by close time must be converted: `openTime = closeMarker - periodSec`).
- `status` is `official`; `source` is `rithmic-history` for historical bars.
- `complete: false` marks degraded/incomplete backfill.
- The Node provider calls this on startup and again after a bridge WebSocket reconnect to backfill gap bars from the last official close.

### `GET /v1/snapshot?symbol=&exchange=`

Optional for diagnostics; the WebSocket subscription flow below is what the chart uses. If implemented, return the same canonical fields as the WebSocket `snapshot` message.

## 4. WebSocket contract (`WS /v1/stream`)

### Handshake

1. Client connects with `Authorization: Bearer <token>`.
2. Bridge immediately sends:

```json
{ "type": "hello", "protocol": 1, "source": "plugin", "version": "0.1.0" }
```

3. Client sends:

```json
{ "type": "subscribe", "symbol": "ESH7", "exchange": "CME", "periodSec": 60 }
```

4. Bridge sends the resolved instrument, then a snapshot of current state, then live events:

```json
{ "type": "instrument", "instrument": {
  "symbol": "ESH7", "exchange": "CME", "displaySymbol": "ESH7",
  "description": "E-mini S&P 500", "currency": "USD",
  "tickSize": 0.25, "tickValue": 12.5, "pricePrecision": 2,
  "expirationDate": "20270319"
} }
```

```json
{ "type": "snapshot",
  "lastTrade": { "seq": 1, "symbol": "ESH7", "exchange": "CME", "price": 7002.0, "size": 1,
                 "aggressor": "buy", "eventTimeMs": 1797488040000, "gatewayTimeMs": 1797488040000,
                 "cumulativeVolume": 1500, "netChange": 5.5, "percentChange": 0.08, "vwap": 7001.25 },
  "quote": { "symbol": "ESH7", "exchange": "CME",
             "bid": { "price": 7002.0, "size": 5, "orders": 2 },
             "ask": { "price": 7002.25, "size": 4, "orders": 1 },
             "leanPrice": 7002.1, "timeMs": 1797488040100 },
  "book": { "symbol": "ESH7", "exchange": "CME",
            "bids": [{ "price": 7002.0, "size": 5, "orders": 2, "implicitSize": 0 }],
            "asks": [{ "price": 7002.25, "size": 4, "orders": 1, "implicitSize": 0 }],
            "timeMs": 1797488040150, "state": "synced" }
}
```

`lastTrade` in `snapshot` is treated by Node as a non-aggregating seed (`isSnapshot: true`) so it does not create phantom bar volume. Include it only when a real last trade/snapshot is known.

### Live events

- **Trade** — every real print:

```json
{ "type": "trade", "trade": {
  "seq": 2, "symbol": "ESH7", "exchange": "CME", "price": 7002.5, "size": 3,
  "aggressor": "buy", "eventTimeMs": 1797488040500, "gatewayTimeMs": 1797488040500,
  "sourceTimeMs": 1797488040499, "cumulativeVolume": 1503
} }
```

- **Quote** — full merged BBO after each change (`bid`/`ask` may be omitted when cleared):

```json
{ "type": "quote", "quote": {
  "symbol": "ESH7", "exchange": "CME",
  "bid": { "price": 7002.0, "size": 7, "orders": 2 },
  "ask": { "price": 7002.5, "size": 5, "orders": 3 },
  "timeMs": 1797488040700
} }
```

- **Book** — full aggregated book snapshot after each atomic update (top N levels is fine, e.g. 50). `state` is `synced`, `stale`, or `unavailable`:

```json
{ "type": "book", "book": {
  "symbol": "ESH7", "exchange": "CME",
  "bids": [{ "price": 7002.0, "size": 9, "orders": 3, "implicitSize": 0 }],
  "asks": [{ "price": 7002.5, "size": 5, "orders": 3, "implicitSize": 0 }],
  "timeMs": 1797488040800, "state": "synced"
} }
```

- **Official closed bar** (R | API+ completed 1-minute bar; `time` = open time):

```json
{ "type": "officialBar", "bar": {
  "time": 1797488040, "open": 7001.0, "high": 7010.0, "low": 7000.0, "close": 7005.0,
  "volume": 500, "trades": 20, "buyVolume": 300, "sellVolume": 200,
  "status": "official", "source": "rithmic-live"
} }
```

- **Error** (non-fatal notification):

```json
{ "type": "error", "error": { "code": "PLUGIN_DEGRADED", "message": "…", "retryable": true } }
```

- **Status** (optional informational): `{ "type": "status", "state": "live|degraded", "detail": "…" }`.

On reconnect/new subscription the bridge must send `hello`, respond to `subscribe` with `instrument` + fresh `snapshot`, then resume events. Node resets quote/book on disconnect and runs `/v1/bars` gap backfill from the last official close.

## 5. R | API+ implementation checklist (when SDK is available)

1. Create a .NET Framework console/service project referencing the official R | API+ assemblies (matching the installed Trader Pro/plugin version). Keep it 64-bit if Trader Pro/plugin is 64-bit.
2. Set plugin environment before engine creation: `RAPI_MD_ENCODING=4`, `RAPI_IH_ENCODING=4`; configure market-data connection point `127.0.0.1:3010` and history `127.0.0.1:3012` (overridable).
3. Log in with the same user/password/system/gateway as Trader Pro's market-data session. **Do not** open a direct market-data connection when plugin mode is configured.
4. Subscribe read-only market data for `SYMBOL/EXCHANGE`: trade prints, best bid/offer, aggregated order book/depth. Map to the canonical trade/quote/book fields above. Aggressor mapping: buy/sell/unknown. Use exchange timestamps when available, else R | API+ timestamps.
5. Maintain the aggregated order book internally; emit full sorted snapshots (top N, e.g. 50). Handle image, new/change/delete, clear/no-book. Never emit a crossed or partial book as `synced`; emit `state: "stale"`/`"unavailable"` as appropriate.
6. Subscribe/replay 1-minute history bars; convert close marker to open time; serve `/v1/bars` and stream closed `officialBar` events. Respect R | API+ history limits and pagination.
7. Keep all order/account/PnL callbacks unsubscribed and never call order methods. This is a market-data-only bridge.
8. Implement `/health`, bearer-token auth, loopback binding, internal reconnect/backoff, and graceful shutdown. Never log passwords/tokens.
9. Run parity tests against the Node adapter: start the real bridge, set `DATA_PROVIDER=plugin` in the app, and compare trades/quotes/books/bars/status against the direct provider for the same instrument. Trader Pro must remain logged in with **Allow Plugins** on for the entire session.

## 6. Executable references

- Node adapter: `src/providers/plugin/pluginBridgeProvider.ts`
- Protocol constants: `src/providers/plugin/bridgeProtocol.ts`
- Fake bridge used by automated tests (serves this contract): `test/helpers/fakeBridge.ts`
- Contract tests: `test/integration/pluginBridgeProvider.test.ts`
