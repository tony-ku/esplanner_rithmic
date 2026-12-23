import fs from 'node:fs';
import path from 'node:path';
import type { RthOpenRegime, RthStudyTargetKey } from './domain/types.js';
import { findProjectRoot } from './paths.js';

export type ProbabilityHitMode = 'single' | 'or' | 'and';
export type ProbabilityTableKind = 'touch-by-open-bucket' | 'level-hit-by-regime' | 'generic';

export interface ConditionalProbabilityTableRow {
  cells: string[];
  targetKeys: RthStudyTargetKey[];
  hitMode: ProbabilityHitMode | null;
}

export interface ConditionalProbabilityTable {
  kind: ProbabilityTableKind;
  headers: string[];
  /** Regime key for each column, or null for non-regime columns. */
  headerRegimeKeys: (RthOpenRegime | null)[];
  /** Index of the cell that names the tracked target, or -1 for generic tables. */
  targetCellIndex: number;
  rows: ConditionalProbabilityTableRow[];
}

export type ConditionalProbabilityBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'table'; table: ConditionalProbabilityTable };

export interface ConditionalProbabilityReport {
  title: string;
  blocks: ConditionalProbabilityBlock[];
}

export interface ConditionalProbabilityReadResult {
  available: boolean;
  source: string;
  report?: ConditionalProbabilityReport;
  error?: string;
}

interface RowMapping {
  keys: RthStudyTargetKey[];
  mode: ProbabilityHitMode;
}

const SECTION1_MAP: Record<string, RowMapping> = {
  'IBH or IBL': { keys: ['ibHigh', 'ibLow'], mode: 'or' },
  'ONH or ONL': { keys: ['ethHigh', 'ethLow'], mode: 'or' },
  ONVPOC: { keys: ['ethPoc'], mode: 'single' },
  ONH: { keys: ['ethHigh'], mode: 'single' },
  '1.5xIBH or IBL': { keys: ['ibHigh15x', 'ibLow15x'], mode: 'or' },
  ONMID: { keys: ['ethMid'], mode: 'single' },
  'pHI or pLO': { keys: ['prevRthHigh', 'prevRthLow'], mode: 'or' },
  pHI: { keys: ['prevRthHigh'], mode: 'single' },
  IBH: { keys: ['ibHigh'], mode: 'single' },
  IBL: { keys: ['ibLow'], mode: 'single' },
  'pVAH or pVAL': { keys: ['prevRthVah', 'prevRthVal'], mode: 'or' },
  pVAH: { keys: ['prevRthVah'], mode: 'single' },
  pCL: { keys: ['prevRthClose'], mode: 'single' },
  '2.0xIBH or IBL': { keys: ['ibHigh2x', 'ibLow2x'], mode: 'or' },
  '1.5xIBL': { keys: ['ibLow15x'], mode: 'single' },
  '1.5xIBH': { keys: ['ibHigh15x'], mode: 'single' },
  ONL: { keys: ['ethLow'], mode: 'single' },
  pPOC: { keys: ['prevRthPoc'], mode: 'single' },
  pMid: { keys: ['prevRthMid'], mode: 'single' },
  'IBH & IBL': { keys: ['ibHigh', 'ibLow'], mode: 'and' },
  '2.0xIBL': { keys: ['ibLow2x'], mode: 'single' },
  'pVAH & pVAL': { keys: ['prevRthVah', 'prevRthVal'], mode: 'and' },
  pVAL: { keys: ['prevRthVal'], mode: 'single' },
  '2.0xIBH': { keys: ['ibHigh2x'], mode: 'single' },
  'ONH & ONL': { keys: ['ethHigh', 'ethLow'], mode: 'and' },
  pLO: { keys: ['prevRthLow'], mode: 'single' },
  'pHI & pLO': { keys: ['prevRthHigh', 'prevRthLow'], mode: 'and' },
  '1.5xIBH & IBL': { keys: ['ibHigh15x', 'ibLow15x'], mode: 'and' },
  '2.0xIBH and IBL': { keys: ['ibHigh2x', 'ibLow2x'], mode: 'and' },
};

const SECTION2_MAP: Record<string, RthStudyTargetKey> = {
  'ETH|overnight vpoc': 'ethPoc',
  'ETH|overnight vah': 'ethVah',
  'ETH|overnight mid': 'ethMid',
  'ETH|overnight val': 'ethVal',
  'ETH|overnight high': 'ethHigh',
  'ETH|overnight open': 'ethOpen',
  'ETH|overnight low': 'ethLow',
  'IB|ib mid': 'ibMid',
  'IB|ib high': 'ibHigh',
  'IB|ib low': 'ibLow',
  'PREV_RTH|previous rth close': 'prevRthClose',
  'PREV_RTH|previous rth vpoc': 'prevRthPoc',
  'PREV_RTH|previous rth vah': 'prevRthVah',
  'PREV_RTH|previous rth mid': 'prevRthMid',
  'PREV_RTH|previous rth high': 'prevRthHigh',
  'PREV_RTH|previous rth val': 'prevRthVal',
  'PREV_RTH|previous rth open': 'prevRthOpen',
  'PREV_RTH|previous rth low': 'prevRthLow',
};

const REGIME_HEADER_MAP: Record<string, RthOpenRegime> = {
  'in value': 'in_value',
  'out value': 'out_value',
  'gap up': 'gap_up',
  'gap down': 'gap_down',
};

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!|])/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function cleanLabel(raw: string): string {
  return stripInlineMarkdown(raw).replace(/\s+/g, ' ').trim();
}

function splitTableLine(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  return inner.split('|').map((cell) => stripInlineMarkdown(cell));
}

function isTableLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('|') && trimmed.endsWith('|') && trimmed.length > 2;
}

function isSeparatorRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function mapSection1Row(label: string): RowMapping | null {
  const normalized = cleanLabel(label);
  return SECTION1_MAP[normalized] ?? null;
}

function mapSection2Row(category: string, level: string): RthStudyTargetKey | null {
  const key = `${category.trim().toUpperCase()}|${level.replace(/\s+/g, ' ').trim().toLowerCase()}`;
  return SECTION2_MAP[key] ?? null;
}

function classifyTable(headers: string[]): {
  kind: ProbabilityTableKind;
  targetCellIndex: number;
} {
  const normalized = headers.map((header) => header.trim().toLowerCase());
  const hasRegimeHeaders = normalized.some((header) => header in REGIME_HEADER_MAP || header.startsWith('hor '));
  if (normalized[0] === 'label' && (hasRegimeHeaders || normalized.some((h) => h === 'hor (n=474)'))) {
    return { kind: 'touch-by-open-bucket', targetCellIndex: 0 };
  }
  if (normalized[0] === 'cat' && normalized[1] === 'level') {
    return { kind: 'level-hit-by-regime', targetCellIndex: 1 };
  }
  // Fallback for Section 1 even if a header was renamed: Label + bucket columns.
  if (normalized[0] === 'label' && normalized.length >= 3) {
    return { kind: 'touch-by-open-bucket', targetCellIndex: 0 };
  }
  return { kind: 'generic', targetCellIndex: -1 };
}

function buildTable(rawLines: string[]): ConditionalProbabilityTable | null {
  if (rawLines.length === 0) return null;
  const parsed = rawLines.map(splitTableLine);
  const headers = parsed[0]?.map((cell) => cleanLabel(cell)) ?? [];
  if (headers.length === 0) return null;
  let rowStart = 1;
  if (parsed.length > 1 && isSeparatorRow(parsed[1])) rowStart = 2;
  const { kind, targetCellIndex } = classifyTable(headers);
  const headerRegimeKeys: (RthOpenRegime | null)[] = headers.map((header) => {
    const key = header.trim().toLowerCase();
    return REGIME_HEADER_MAP[key] ?? null;
  });

  const rows: ConditionalProbabilityTableRow[] = [];
  for (let i = rowStart; i < parsed.length; i += 1) {
    const cells = parsed[i];
    if (cells.every((cell) => cell.trim() === '')) continue;
    let targetKeys: RthStudyTargetKey[] = [];
    let hitMode: ProbabilityHitMode | null = null;
    if (kind === 'touch-by-open-bucket' && targetCellIndex >= 0) {
      const mapped = mapSection1Row(cells[targetCellIndex] ?? '');
      if (mapped) {
        targetKeys = mapped.keys;
        hitMode = mapped.mode;
      }
    } else if (kind === 'level-hit-by-regime' && targetCellIndex >= 0) {
      const target = mapSection2Row(cells[0] ?? '', cells[targetCellIndex] ?? '');
      if (target) {
        targetKeys = [target];
        hitMode = 'single';
      }
    }
    // Keep all cells aligned with headers even if a row is short.
    const normalizedCells = headers.map((_, index) => cells[index] ?? '');
    rows.push({ cells: normalizedCells, targetKeys, hitMode });
  }
  return { kind, headers, headerRegimeKeys, targetCellIndex, rows };
}

/**
 * Parse the local markdown export into headings, paragraphs and annotated
 * tables. Mapping is explicit so unknown future rows remain display-only.
 */
export function parseConditionalProbabilitiesMarkdown(markdown: string): ConditionalProbabilityReport {
  const text = String(markdown ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const blocks: ConditionalProbabilityBlock[] = [];
  let title = '';
  let paragraphLines: string[] = [];

  const flushParagraph = (): void => {
    if (paragraphLines.length === 0) return;
    const textValue = stripInlineMarkdown(paragraphLines.join(' '));
    if (textValue) blocks.push({ type: 'paragraph', text: textValue });
    paragraphLines = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }
    if (isTableLine(line)) {
      flushParagraph();
      const tableLines: string[] = [];
      while (i < lines.length && isTableLine(lines[i])) {
        tableLines.push(lines[i]);
        i += 1;
      }
      const table = buildTable(tableLines);
      if (table) blocks.push({ type: 'table', table });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flushParagraph();
      const level = heading[1].length;
      const textValue = stripInlineMarkdown(heading[2]);
      if (textValue) {
        blocks.push({ type: 'heading', level, text: textValue });
        if (level === 1 && !title) title = textValue;
      }
      i += 1;
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph();
      i += 1;
      continue;
    }
    paragraphLines.push(trimmed.replace(/^[-*]\s+/, ''));
    i += 1;
  }
  flushParagraph();
  return { title, blocks };
}

export function defaultConditionalProbabilitiesPath(): string {
  return path.join(findProjectRoot(), 'docs', 'conditional_probabilities.md');
}

/**
 * Read and parse `docs/conditional_probabilities.md` (or an injected path for
 * tests). Missing/unreadable files are a normal `available: false` result.
 */
export function readConditionalProbabilitiesReport(filePath?: string): ConditionalProbabilityReadResult {
  const resolvedPath = filePath ?? defaultConditionalProbabilitiesPath();
  const source = filePath ?? 'docs/conditional_probabilities.md';
  try {
    const stat = fs.statSync(resolvedPath);
    if (!stat.isFile()) return { available: false, source };
    const markdown = fs.readFileSync(resolvedPath, 'utf8');
    return {
      available: true,
      source,
      report: parseConditionalProbabilitiesMarkdown(markdown),
    };
  } catch {
    return { available: false, source };
  }
}
