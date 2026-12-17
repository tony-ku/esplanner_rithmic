import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, type AppConfig } from '../src/config.js';
import { createLogger } from '../src/logging.js';
import { findProjectRoot, resolveProjectPath } from '../src/paths.js';
import { getMarketSessionContext, VolumeProfileEngine } from '../src/domain/valueArea.js';
import { discoverGateways, discoverSystems } from '../src/providers/rprotocol/discovery.js';
import { RProtocolProvider } from '../src/providers/rprotocol/rprotocolProvider.js';
import type { ProviderEvent } from '../src/providers/provider.js';

function usage(): void {
  process.stdout.write(
    [
      'Usage: npm run probe -- <command> [options]',
      '',
      'Commands:',
      '  --systems                         List Rithmic systems from RITHMIC_WS_URL (template 16/17)',
      '  --gateways [--system NAME]        List gateways for a system (template 20/21)',
      '  --markets [--seconds N]           Log in, subscribe LAST_TRADE|BBO|ORDER_BOOK, print sanitized events',
      '  --profile                         Load the active RTH/evening volume profile + prior session (native 208/209, tick 206/207 fallback)',
      '',
      'Environment: RITHMIC_WS_URL and RITHMIC_CA_FILE for discovery; full R|Protocol .env for --markets/--profile.',
      'Credentials are read from .env only and are never printed.',
      '',
    ].join('\n'),
  );
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function loadCa(): Buffer | undefined {
  const configured = process.env.RITHMIC_CA_FILE?.trim();
  const caPath = configured
    ? resolveProjectPath(configured)
    : path.join(findProjectRoot(), 'certs', 'rithmic_ssl_cert_auth_params');
  return fs.existsSync(caPath) ? fs.readFileSync(caPath) : undefined;
}

async function runDiscovery(command: '--systems' | '--gateways', args: string[]): Promise<void> {
  const wsUrl = process.env.RITHMIC_WS_URL?.trim();
  if (!wsUrl) throw new Error('RITHMIC_WS_URL is required for discovery');
  const ca = loadCa();
  if (command === '--systems') {
    const result = await discoverSystems({ wsUrl, ca });
    process.stdout.write('Available Rithmic systems:\n');
    result.systems.forEach((name, index) => {
      const agg = result.hasAggregatedQuotes[index];
      process.stdout.write(`  ${name}${agg === undefined ? '' : ` (aggregated quotes: ${agg ? 'yes' : 'no'})`}\n`);
    });
    return;
  }
  const systemName = argValue(args, '--system') ?? process.env.RITHMIC_SYSTEM?.trim();
  if (!systemName) throw new Error('System name required: pass --system NAME or set RITHMIC_SYSTEM');
  const gateways = await discoverGateways({ wsUrl, ca, systemName });
  process.stdout.write(`Gateways for ${systemName}:\n`);
  for (const gateway of gateways) {
    process.stdout.write(`  ${gateway.name}: ${gateway.uri}\n`);
  }
}

async function runMarkets(args: string[]): Promise<void> {
  const secondsRaw = argValue(args, '--seconds') ?? '10';
  const seconds = Number(secondsRaw);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 300) {
    throw new Error('--seconds must be a number between 1 and 300');
  }

  const config: AppConfig = loadConfig(process.env);
  if (config.provider !== 'rprotocol' || !config.rprotocol) {
    throw new Error('probe --markets requires DATA_PROVIDER=rprotocol');
  }
  const logger = createLogger(config.logLevel === 'silent' ? 'info' : config.logLevel, 'probe');
  const r = config.rprotocol;
  const provider = new RProtocolProvider({
    wsUrl: r.wsUrl,
    caFile: r.caFile,
    systemName: r.systemName,
    user: r.user,
    password: r.password,
    appName: r.appName,
    appVersion: r.appVersion,
    symbolMode: r.symbolMode,
    symbol: r.symbol,
    exchange: r.exchange,
    fallbackTickSize: r.fallbackTickSize,
    historyHours: config.historyHours,
    periodSec: config.barPeriodSec,
    logger,
    reconnectBaseMs: r.reconnectBaseMs,
    reconnectMaxMs: r.reconnectMaxMs,
    historyWaitMs: r.historyWaitMs,
    historyPageLimit: 10000,
    historyMaxPages: 2,
  });

  const counts = { trade: 0, snapshotTrade: 0, quote: 0, book: 0, officialBar: 0, status: 0 };
  const bookStates = new Map<string, number>();
  const updateTypes = new Map<string, number>();
  let lastStatusKey = '';
  const unsubscribe = provider.on((event: ProviderEvent) => {
    if (event.type === 'trade') {
      if (event.trade.isSnapshot) counts.snapshotTrade += 1;
      else {
        counts.trade += 1;
        if (counts.trade <= 5) {
          process.stdout.write(
            `  trade #${event.trade.seq} ${event.trade.price} x ${event.trade.size} ${event.trade.aggressor} ${new Date(event.trade.eventTimeMs).toISOString()}\n`,
          );
        }
      }
    } else if (event.type === 'quote') {
      counts.quote += 1;
      if (counts.quote <= 3) {
        process.stdout.write(
          `  quote bid ${event.quote.bid?.price ?? '—'} x ${event.quote.bid?.size ?? '—'} / ask ${event.quote.ask?.price ?? '—'} x ${event.quote.ask?.size ?? '—'}\n`,
        );
      }
    } else if (event.type === 'book') {
      counts.book += 1;
      bookStates.set(event.book.state, (bookStates.get(event.book.state) ?? 0) + 1);
      if (event.book.updateType !== undefined) {
        const key = String(event.book.updateType);
        updateTypes.set(key, (updateTypes.get(key) ?? 0) + 1);
      }
      if (counts.book <= 3) {
        process.stdout.write(
          `  book state=${event.book.state} type=${event.book.updateType ?? '—'} bids=${event.book.bids.length} asks=${event.book.asks.length}\n`,
        );
      }
    } else if (event.type === 'officialBar') {
      counts.officialBar += 1;
      if (counts.officialBar <= 3) {
        process.stdout.write(
          `  official bar ${event.bar.source} openTime=${event.bar.time} O=${event.bar.open} H=${event.bar.high} L=${event.bar.low} C=${event.bar.close} V=${event.bar.volume}\n`,
        );
      }
    } else if (event.type === 'status') {
      counts.status += 1;
      const key = `${event.status.state}|${event.status.detail ?? ''}|${event.status.error?.message ?? ''}`;
      if (key !== lastStatusKey) {
        lastStatusKey = key;
        process.stdout.write(
          `[status] ${event.status.state} ticker=${event.status.plants.ticker ?? '—'} history=${event.status.plants.history ?? '—'}${event.status.detail ? ` — ${event.status.detail}` : ''}\n`,
        );
      }
    }
  });

  const stopTimer = setTimeout(() => {
    void shutdown();
  }, seconds * 1000);
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(stopTimer);
    unsubscribe();
    await provider.stop().catch(() => undefined);
    process.stdout.write(
      [
        'Summary:',
        `  trades: ${counts.trade} (plus ${counts.snapshotTrade} snapshot seed(s))`,
        `  quotes: ${counts.quote}`,
        `  book updates: ${counts.book} states=${JSON.stringify(Object.fromEntries(bookStates))} updateTypes=${JSON.stringify(Object.fromEntries(updateTypes))}`,
        `  official bars: ${counts.officialBar}`,
        '',
      ].join('\n'),
    );
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());

  process.stdout.write(`Connecting with ${config.rprotocol.symbol}/${config.rprotocol.exchange} for ${seconds}s...\n`);
  const instrument = await provider.start();
  process.stdout.write(
    `Instrument: ${instrument.symbol}/${instrument.exchange} tickSize=${instrument.tickSize} precision=${instrument.pricePrecision} source=${instrument.source}\n`,
  );
  const nowSec = Math.floor(Date.now() / 1000);
  const history = await provider.loadHistory({
    symbol: instrument.symbol,
    exchange: instrument.exchange,
    periodSec: config.barPeriodSec,
    fromSec: nowSec - Math.round(config.historyHours * 3600),
    toSec: nowSec,
  });
  process.stdout.write(
    `History: ${history.bars.length} bar(s), pages=${history.pages}, complete=${history.complete}${history.bars.length ? `, first=${history.bars[0].time}, last=${history.bars[history.bars.length - 1].time}` : ''}\n`,
  );
}

async function runProfile(): Promise<void> {
  const config: AppConfig = loadConfig(process.env);
  if (config.provider !== 'rprotocol' || !config.rprotocol) {
    throw new Error('probe --profile requires DATA_PROVIDER=rprotocol');
  }
  const logger = createLogger(config.logLevel === 'silent' ? 'info' : config.logLevel, 'probe');
  const r = config.rprotocol;
  const provider = new RProtocolProvider({
    wsUrl: r.wsUrl,
    caFile: r.caFile,
    systemName: r.systemName,
    user: r.user,
    password: r.password,
    appName: r.appName,
    appVersion: r.appVersion,
    symbolMode: r.symbolMode,
    symbol: r.symbol,
    exchange: r.exchange,
    fallbackTickSize: r.fallbackTickSize,
    historyHours: config.historyHours,
    periodSec: config.barPeriodSec,
    logger,
    reconnectBaseMs: r.reconnectBaseMs,
    reconnectMaxMs: r.reconnectMaxMs,
    historyWaitMs: r.historyWaitMs,
  });

  try {
    const instrument = await provider.start();
    const nowMs = Date.now();
    const context = getMarketSessionContext(nowMs);
    const active = context.active;
    const session = active ?? context.previous;
    if (!session) throw new Error('No RTH/evening profile session is available');
    const fromSec = Math.floor(session.sessionStartMs / 1000);
    const toSec = active ? Math.floor(nowMs / 1000) : Math.floor(session.sessionEndMs / 1000) - 1;
    process.stdout.write(
      `Profile session ${session.kind} ${session.sessionDate} ${active ? '(accumulating)' : '(last completed)'} ${new Date(session.sessionStartMs).toISOString()} .. ${new Date(session.sessionEndMs).toISOString()}\n`,
    );
    const slice = await provider.loadVolumeProfile({
      symbol: instrument.symbol,
      exchange: instrument.exchange,
      fromSec,
      toSec,
      mode: 'native-first',
    });
    const engine = new VolumeProfileEngine({ tickSize: instrument.tickSize, now: () => nowMs });
    const seedNowMs = active ? nowMs : session.sessionEndMs - 1;
    engine.seed({
      levels: slice.levels,
      buckets: slice.buckets,
      nowMs: seedNowMs,
      session,
      complete: slice.complete,
      source: slice.source,
      coverageStartMs: slice.complete ? session.sessionStartMs : undefined,
    });
    if (active && context.previous) {
      const prev = context.previous;
      try {
        const prevSlice = await provider.loadVolumeProfile({
          symbol: instrument.symbol,
          exchange: instrument.exchange,
          fromSec: Math.floor(prev.sessionStartMs / 1000),
          toSec: Math.floor(prev.sessionEndMs / 1000) - 1,
          mode: 'native-first',
        });
        engine.seedPrevious({
          levels: prevSlice.levels,
          session: prev,
          complete: prevSlice.complete,
          source: prevSlice.source,
          nowMs,
        });
      } catch {
        // Optional diagnostic; active profile output is still useful.
      }
    }
    const snapshot = engine.getSnapshot();
    const previous = engine.getPreviousValueArea();
    const topLevels = [...slice.levels].sort((a, b) => b.volume - a.volume).slice(0, 8);
    process.stdout.write(
      [
        `Source: ${slice.source} complete=${slice.complete} priceLevels=${slice.levels.length} totalVolume=${snapshot.totalVolume}`,
        `VPOC=${snapshot.vpoc ?? '—'} VAH=${snapshot.vah ?? '—'} VAL=${snapshot.val ?? '—'}`,
        previous
          ? `Previous ${previous.sessionKind} ${previous.sessionDate}: VPOC=${previous.vpoc ?? '—'} VAH=${previous.vah ?? '—'} VAL=${previous.val ?? '—'}`
          : 'Previous session: —',
        `Top price levels: ${topLevels.map((level) => `${level.price}x${level.volume}`).join(', ') || '—'}`,
        '',
      ].join('\n'),
    );
  } finally {
    await provider.stop().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    usage();
    return;
  }
  if (args.includes('--systems')) {
    await runDiscovery('--systems', args);
    return;
  }
  if (args.includes('--gateways')) {
    await runDiscovery('--gateways', args);
    return;
  }
  if (args.includes('--markets')) {
    await runMarkets(args);
    return;
  }
  if (args.includes('--profile')) {
    await runProfile();
    return;
  }
  usage();
  process.exitCode = 2;
}

main().catch((error: unknown) => {
  process.stderr.write(`Probe failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
