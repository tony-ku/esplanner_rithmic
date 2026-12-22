import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { Logger } from '../logging.js';
import {
  HEATMAP_BUCKET_MS,
  type HeatmapBucket,
  type HeatmapFlowCell,
  type HeatmapLevel,
  type HeatmapSource,
  type HeatmapTradeCell,
} from '../domain/heatmap.js';

const HOUR_MS = 60 * 60 * 1000;
const STORE_VERSION = 1;

interface StoredHeatmapRecord {
  v: 1;
  t: number;
  s: 'm' | 'l';
  /** Recorded price band (optional for records written before band metadata). */
  bl?: number;
  bh?: number;
  /** Last traded price in the bucket. */
  p?: number;
  l: Array<[number, number, number]>;
  tr: Array<[number, number, number, number, number]>;
  fl: Array<[number, number, number, number, number, number, number, number, number]>;
}

interface SegmentFile {
  name: string;
  path: string;
  hourMs: number;
  size: number;
}

export interface HeatmapDiskStoreOptions {
  rootDir: string;
  retentionHours?: number;
  maxBytes?: number;
  logger?: Logger;
}

export interface HeatmapStoreInfo {
  enabled: boolean;
  namespace: string;
  segmentCount: number;
  totalBytes: number;
  retainedFromMs?: number;
  retainedToMs?: number;
  retentionHours: number;
  maxBytes: number;
}

function finiteNumber(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function encodeHeatmapBucket(bucket: HeatmapBucket): StoredHeatmapRecord {
  return {
    v: STORE_VERSION,
    t: bucket.timeMs,
    s: bucket.source === 'mbo' ? 'm' : 'l',
    ...(bucket.bandLow !== undefined ? { bl: bucket.bandLow } : {}),
    ...(bucket.bandHigh !== undefined ? { bh: bucket.bandHigh } : {}),
    ...(bucket.lastTradePrice !== undefined ? { p: bucket.lastTradePrice } : {}),
    l: bucket.levels.map((level) => [level.price, level.bid, level.ask]),
    tr: bucket.trades.map((cell) => [cell.price, cell.buy, cell.sell, cell.unknown, cell.trades]),
    fl: bucket.flow.map((cell) => [
      cell.price,
      cell.bidConsumed,
      cell.bidReplenished,
      cell.bidPulled,
      cell.bidCycles,
      cell.askConsumed,
      cell.askReplenished,
      cell.askPulled,
      cell.askCycles,
    ]),
  };
}

export function decodeHeatmapRecord(raw: unknown): HeatmapBucket | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Partial<StoredHeatmapRecord>;
  if (record.v !== STORE_VERSION) return null;
  const timeMs = finiteNumber(record.t);
  if (timeMs === null || timeMs < 0) return null;
  const source: HeatmapSource = record.s === 'm' ? 'mbo' : 'l2';

  const levels: HeatmapLevel[] = [];
  for (const entry of Array.isArray(record.l) ? record.l : []) {
    if (!Array.isArray(entry) || entry.length < 3) continue;
    const price = finiteNumber(entry[0]);
    const bid = finiteNumber(entry[1]);
    const ask = finiteNumber(entry[2]);
    if (price === null || price <= 0 || bid === null || ask === null) continue;
    if (bid <= 0 && ask <= 0) continue;
    levels.push({ price, bid: Math.max(0, bid), ask: Math.max(0, ask) });
  }
  levels.sort((a, b) => a.price - b.price);

  const trades: HeatmapTradeCell[] = [];
  for (const entry of Array.isArray(record.tr) ? record.tr : []) {
    if (!Array.isArray(entry) || entry.length < 5) continue;
    const values = entry.slice(0, 5).map(finiteNumber);
    if (values.some((value) => value === null)) continue;
    const [price, buy, sell, unknown, count] = values as number[];
    if (price <= 0 || buy + sell + unknown <= 0) continue;
    trades.push({
      price,
      buy: Math.max(0, buy),
      sell: Math.max(0, sell),
      unknown: Math.max(0, unknown),
      trades: Math.max(0, count),
    });
  }
  trades.sort((a, b) => a.price - b.price);

  const flow: HeatmapFlowCell[] = [];
  if (source === 'mbo') {
    for (const entry of Array.isArray(record.fl) ? record.fl : []) {
      if (!Array.isArray(entry) || entry.length < 9) continue;
      const values = entry.slice(0, 9).map(finiteNumber);
      if (values.some((value) => value === null)) continue;
      const [price, bidConsumed, bidReplenished, bidPulled, bidCycles, askConsumed, askReplenished, askPulled, askCycles] =
        values as number[];
      if (price <= 0) continue;
      if (
        bidConsumed +
          bidReplenished +
          bidPulled +
          bidCycles +
          askConsumed +
          askReplenished +
          askPulled +
          askCycles <=
        0
      ) {
        continue;
      }
      flow.push({
        price,
        bidConsumed: Math.max(0, bidConsumed),
        bidReplenished: Math.max(0, bidReplenished),
        bidPulled: Math.max(0, bidPulled),
        bidCycles: Math.max(0, bidCycles),
        askConsumed: Math.max(0, askConsumed),
        askReplenished: Math.max(0, askReplenished),
        askPulled: Math.max(0, askPulled),
        askCycles: Math.max(0, askCycles),
      });
    }
    flow.sort((a, b) => a.price - b.price);
  }

  const bandLow = finiteNumber(record.bl);
  const bandHigh = finiteNumber(record.bh);
  const lastTradePrice = finiteNumber(record.p);
  return {
    timeMs,
    durationMs: HEATMAP_BUCKET_MS,
    source,
    ...(bandLow !== null && bandHigh !== null && bandHigh >= bandLow ? { bandLow, bandHigh } : {}),
    ...(lastTradePrice !== null && lastTradePrice > 0 ? { lastTradePrice } : {}),
    levels,
    trades,
    flow,
  };
}

function sanitizeNamespace(symbol: string, exchange: string): string {
  const raw = `${symbol}_${exchange}`;
  return raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'market';
}

/**
 * Append-only local history for compact heatmap buckets. The active UTC hour
 * is stored as newline-delimited JSON; completed/leftover hours are gzipped.
 * Corrupt or truncated trailing lines are skipped when reading.
 */
export class HeatmapDiskStore {
  private readonly rootDir: string;
  private readonly retentionHours: number;
  private readonly maxBytes: number;
  private readonly logger?: Logger;
  private namespaceKey = '';
  private namespaceDir = '';
  private activeHourMs: number | null = null;
  private activePath = '';
  private activeBytes = 0;
  private writeWarned = false;
  private finalizeCounter = 0;

  constructor(options: HeatmapDiskStoreOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.retentionHours =
      Number.isFinite(Number(options.retentionHours)) && Number(options.retentionHours) > 0
        ? Number(options.retentionHours)
        : 48;
    this.maxBytes =
      Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) >= 1024 * 1024
        ? Math.floor(Number(options.maxBytes))
        : 1024 * 1024 * 1024;
    this.logger = options.logger?.child('heatmap-store');
  }

  get enabled(): boolean {
    return this.namespaceDir !== '';
  }

  get namespace(): string {
    return this.namespaceKey;
  }

  /** Switch to (or initialize) the instrument history directory. */
  setNamespace(symbol: string, exchange: string): void {
    const key = sanitizeNamespace(symbol, exchange);
    if (key === this.namespaceKey && this.namespaceDir) return;
    this.finalizeActive();
    this.namespaceKey = key;
    this.namespaceDir = path.join(this.rootDir, key);
    try {
      fs.mkdirSync(this.namespaceDir, { recursive: true });
      this.compressLeftoverFiles();
      this.cleanup();
    } catch (error) {
      this.logger?.warn('Unable to initialize heatmap history directory', {
        namespace: key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  append(bucket: HeatmapBucket): void {
    if (!this.namespaceDir || !bucket || !Number.isFinite(bucket.timeMs)) return;
    try {
      const hourMs = Math.floor(bucket.timeMs / HOUR_MS) * HOUR_MS;
      if (this.activeHourMs !== hourMs || !this.activePath) {
        this.finalizeActive();
        this.activeHourMs = hourMs;
        this.activePath = path.join(this.namespaceDir, `heatmap-${hourMs}.ndjson`);
        this.activeBytes = fs.existsSync(this.activePath) ? fs.statSync(this.activePath).size : 0;
        this.cleanup();
      }
      const line = `${JSON.stringify(encodeHeatmapBucket(bucket))}\n`;
      fs.appendFileSync(this.activePath, line, 'utf8');
      this.activeBytes += Buffer.byteLength(line, 'utf8');
    } catch (error) {
      if (!this.writeWarned) {
        this.writeWarned = true;
        this.logger?.warn('Heatmap history append failed', {
          namespace: this.namespaceKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /** Read buckets in [fromMs, toMs), merging memory-durable segments and gzips. */
  loadRange(fromMs: number, toMs: number): HeatmapBucket[] {
    if (!this.namespaceDir || !Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return [];
    const seen = new Map<number, HeatmapBucket>();
    for (const segment of this.listSegments()) {
      if (segment.hourMs + HOUR_MS <= fromMs || segment.hourMs >= toMs) continue;
      try {
        const raw = fs.readFileSync(segment.path);
        const text = segment.name.endsWith('.gz') ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          const bucket = decodeHeatmapRecord(parsed);
          if (!bucket || bucket.timeMs < fromMs || bucket.timeMs >= toMs) continue;
          seen.set(bucket.timeMs, bucket);
        }
      } catch (error) {
        this.logger?.debug('Unable to read heatmap history segment', {
          segment: segment.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return [...seen.values()].sort((a, b) => a.timeMs - b.timeMs);
  }

  getInfo(): HeatmapStoreInfo {
    const segments = this.listSegments();
    const totalBytes = segments.reduce((sum, segment) => sum + segment.size, 0);
    const hours = segments.map((segment) => segment.hourMs).sort((a, b) => a - b);
    return {
      enabled: this.namespaceDir !== '',
      namespace: this.namespaceKey,
      segmentCount: segments.length,
      totalBytes,
      ...(hours.length > 0 ? { retainedFromMs: hours[0], retainedToMs: hours[hours.length - 1] + HOUR_MS } : {}),
      retentionHours: this.retentionHours,
      maxBytes: this.maxBytes,
    };
  }

  /** Flush and compress the active segment; safe to call on shutdown. */
  close(): void {
    this.finalizeActive();
    this.namespaceDir = '';
    this.namespaceKey = '';
  }

  private listSegments(): SegmentFile[] {
    if (!this.namespaceDir) return [];
    let names: string[];
    try {
      names = fs.readdirSync(this.namespaceDir);
    } catch {
      return [];
    }
    const segments: SegmentFile[] = [];
    for (const name of names) {
      const match = /^heatmap-(\d+)(?:-[a-z0-9]+)*\.ndjson(?:\.gz)?$/.exec(name);
      if (!match) continue;
      const hourMs = Number(match[1]);
      if (!Number.isFinite(hourMs)) continue;
      const fullPath = path.join(this.namespaceDir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        segments.push({ name, path: fullPath, hourMs, size: stat.size });
      } catch {
        // Segment may have been rotated between listing and stat.
      }
    }
    return segments.sort((a, b) => a.hourMs - b.hourMs || a.name.localeCompare(b.name));
  }

  private compressLeftoverFiles(): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.namespaceDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!/^heatmap-\d+\.ndjson$/.test(name)) continue;
      this.compressPlainFile(path.join(this.namespaceDir, name));
    }
  }

  private compressPlainFile(fullPath: string): void {
    try {
      if (!fs.existsSync(fullPath)) return;
      const stat = fs.statSync(fullPath);
      if (stat.size <= 0) {
        fs.unlinkSync(fullPath);
        return;
      }
      const gz = zlib.gzipSync(fs.readFileSync(fullPath), { level: 6 });
      const base = fullPath.slice(0, -'.ndjson'.length);
      let target = `${base}.ndjson.gz`;
      if (fs.existsSync(target)) {
        this.finalizeCounter += 1;
        target = `${base}-${Date.now().toString(36)}${this.finalizeCounter.toString(36)}.ndjson.gz`;
        while (fs.existsSync(target)) {
          this.finalizeCounter += 1;
          target = `${base}-${Date.now().toString(36)}${this.finalizeCounter.toString(36)}.ndjson.gz`;
        }
      }
      const temp = `${target}.tmp`;
      fs.writeFileSync(temp, gz);
      fs.renameSync(temp, target);
      fs.unlinkSync(fullPath);
    } catch (error) {
      this.logger?.warn('Unable to compress heatmap history segment', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private finalizeActive(): void {
    if (!this.activePath) return;
    const pendingPath = this.activePath;
    this.activePath = '';
    this.activeHourMs = null;
    this.activeBytes = 0;
    this.compressPlainFile(pendingPath);
  }

  private cleanup(): void {
    if (!this.namespaceDir) return;
    const active = this.activePath ? path.resolve(this.activePath) : '';
    const now = Date.now();
    const retentionMs = this.retentionHours * HOUR_MS;
    let segments = this.listSegments();
    for (const segment of [...segments]) {
      if (path.resolve(segment.path) === active) continue;
      if (segment.hourMs + retentionMs < now) {
        try {
          fs.unlinkSync(segment.path);
          segments = segments.filter((candidate) => candidate.path !== segment.path);
        } catch {
          // Best-effort retention cleanup.
        }
      }
    }
    let total = segments.reduce((sum, segment) => sum + segment.size, 0);
    if (total <= this.maxBytes) return;
    for (const segment of segments) {
      if (total <= this.maxBytes) break;
      if (path.resolve(segment.path) === active) continue;
      try {
        fs.unlinkSync(segment.path);
        total -= segment.size;
      } catch {
        // Best-effort capacity cleanup.
      }
    }
  }
}
