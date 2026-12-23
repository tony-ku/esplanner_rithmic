import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseConditionalProbabilitiesMarkdown,
  readConditionalProbabilitiesReport,
} from '../../src/conditionalProbabilities.js';

const SECTION1_ROWS: Array<[string, 'single' | 'or' | 'and', string[]]> = [
  ['IBH or IBL', 'or', ['ibHigh', 'ibLow']],
  ['ONH or ONL', 'or', ['ethHigh', 'ethLow']],
  ['ONVPOC', 'single', ['ethPoc']],
  ['ONH', 'single', ['ethHigh']],
  ['1.5xIBH or IBL', 'or', ['ibHigh15x', 'ibLow15x']],
  ['ONMID', 'single', ['ethMid']],
  ['pHI or pLO', 'or', ['prevRthHigh', 'prevRthLow']],
  ['pHI', 'single', ['prevRthHigh']],
  ['IBH', 'single', ['ibHigh']],
  ['IBL', 'single', ['ibLow']],
  ['pVAH or pVAL', 'or', ['prevRthVah', 'prevRthVal']],
  ['pVAH', 'single', ['prevRthVah']],
  ['pCL', 'single', ['prevRthClose']],
  ['2.0xIBH or IBL', 'or', ['ibHigh2x', 'ibLow2x']],
  ['1.5xIBL', 'single', ['ibLow15x']],
  ['1.5xIBH', 'single', ['ibHigh15x']],
  ['ONL', 'single', ['ethLow']],
  ['pPOC', 'single', ['prevRthPoc']],
  ['pMid', 'single', ['prevRthMid']],
  ['IBH & IBL', 'and', ['ibHigh', 'ibLow']],
  ['2.0xIBL', 'single', ['ibLow2x']],
  ['pVAH & pVAL', 'and', ['prevRthVah', 'prevRthVal']],
  ['pVAL', 'single', ['prevRthVal']],
  ['2.0xIBH', 'single', ['ibHigh2x']],
  ['ONH & ONL', 'and', ['ethHigh', 'ethLow']],
  ['pLO', 'single', ['prevRthLow']],
  ['pHI & pLO', 'and', ['prevRthHigh', 'prevRthLow']],
  ['1.5xIBH & IBL', 'and', ['ibHigh15x', 'ibLow15x']],
  ['2.0xIBH and IBL', 'and', ['ibHigh2x', 'ibLow2x']],
];

const SECTION2_ROWS: Array<[string, string, string]> = [
  ['ETH', 'Overnight VPOC', 'ethPoc'],
  ['ETH', 'Overnight VAH', 'ethVah'],
  ['ETH', 'Overnight Mid', 'ethMid'],
  ['ETH', 'Overnight VAL', 'ethVal'],
  ['IB', 'IB Mid', 'ibMid'],
  ['ETH', 'Overnight High', 'ethHigh'],
  ['IB', 'IB High', 'ibHigh'],
  ['ETH', 'Overnight Open', 'ethOpen'],
  ['PREV_RTH', 'Previous RTH Close', 'prevRthClose'],
  ['IB', 'IB Low', 'ibLow'],
  ['ETH', 'Overnight Low', 'ethLow'],
  ['PREV_RTH', 'Previous RTH VPOC', 'prevRthPoc'],
  ['PREV_RTH', 'Previous RTH VAH', 'prevRthVah'],
  ['PREV_RTH', 'Previous RTH Mid', 'prevRthMid'],
  ['PREV_RTH', 'Previous RTH High', 'prevRthHigh'],
  ['PREV_RTH', 'Previous RTH VAL', 'prevRthVal'],
  ['PREV_RTH', 'Previous RTH Open', 'prevRthOpen'],
  ['PREV_RTH', 'Previous RTH Low', 'prevRthLow'],
];

function makeFixture(): string {
  const lines: string[] = [];
  lines.push('# Opening statistics: touch rates (conditional on open bucket)');
  lines.push('');
  lines.push('**Source:** Test fixture. **Sample:** 10 days.');
  lines.push('');
  lines.push('## Section 1 — P(touch | open bucket)');
  lines.push('');
  lines.push('| Label | HOR (n=10) | LOR (n=10) | HIR (n=10) | LIR (n=10) |');
  lines.push('|-------|------------|------------|------------|------------|');
  for (const [label, , keys] of SECTION1_ROWS) {
    lines.push(`| ${label} | ${keys.length}% (1) | 1% (1) | 1% (1) | 1% (1) |`);
  }
  lines.push('| Future unknown row | 1% (1) | 1% (1) | 1% (1) | 1% (1) |');
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## Section 2 — Level hit probabilities (conditional on value-area open regime)');
  lines.push('');
  lines.push('**Open regimes:** see test fixture.');
  lines.push('');
  lines.push('| CAT | LEVEL | In Value | Out Value | Gap Up | Gap Down |');
  lines.push('|-----|-------|----------|-----------|--------|----------|');
  for (const [cat, level] of SECTION2_ROWS) {
    lines.push(`| ${cat} | ${level} | 50% | 60% | 70% | 40% |`);
  }
  lines.push('');
  lines.push('*Historical frequencies only.*');
  lines.push('');
  return lines.join('\n');
}

test('parseConditionalProbabilitiesMarkdown parses blocks and maps every current table row', () => {
  const report = parseConditionalProbabilitiesMarkdown(makeFixture());
  assert.equal(report.title, 'Opening statistics: touch rates (conditional on open bucket)');
  const headings = report.blocks.filter((block) => block.type === 'heading');
  assert.deepEqual(
    headings.map((block: any) => [block.level, block.text]),
    [
      [1, 'Opening statistics: touch rates (conditional on open bucket)'],
      [2, 'Section 1 — P(touch | open bucket)'],
      [2, 'Section 2 — Level hit probabilities (conditional on value-area open regime)'],
    ],
  );
  const paragraphs = report.blocks.filter((block) => block.type === 'paragraph');
  assert.ok(paragraphs.some((block: any) => block.text === 'Source: Test fixture. Sample: 10 days.'));
  assert.ok(paragraphs.some((block: any) => block.text === 'Open regimes: see test fixture.'));
  assert.ok(paragraphs.some((block: any) => block.text === 'Historical frequencies only.'));

  const tables = report.blocks.filter((block) => block.type === 'table');
  assert.equal(tables.length, 2);
  const section1 = tables[0].table;
  assert.equal(section1.kind, 'touch-by-open-bucket');
  assert.equal(section1.targetCellIndex, 0);
  assert.deepEqual(section1.headerRegimeKeys, [null, null, null, null, null]);
  assert.deepEqual(
    section1.rows.slice(0, SECTION1_ROWS.length).map((row: any) => [row.cells[0], row.targetKeys, row.hitMode]),
    SECTION1_ROWS.map(([label, mode, keys]) => [label, keys, mode]),
  );
  assert.equal(section1.rows[section1.rows.length - 1].cells[0], 'Future unknown row');
  assert.deepEqual(section1.rows[section1.rows.length - 1].targetKeys, []);
  assert.equal(section1.rows[section1.rows.length - 1].hitMode, null);

  const section2 = tables[1].table;
  assert.equal(section2.kind, 'level-hit-by-regime');
  assert.equal(section2.targetCellIndex, 1);
  assert.deepEqual(section2.headers, ['CAT', 'LEVEL', 'In Value', 'Out Value', 'Gap Up', 'Gap Down']);
  assert.deepEqual(section2.headerRegimeKeys, [null, null, 'in_value', 'out_value', 'gap_up', 'gap_down']);
  assert.deepEqual(
    section2.rows.map((row: any) => [row.cells[0], row.cells[1], row.targetKeys, row.hitMode]),
    SECTION2_ROWS.map(([cat, level, key]) => [cat, level, [key], 'single']),
  );
});

test('readConditionalProbabilitiesReport handles existing and missing files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rithmic-prob-parser-'));
  try {
    const file = path.join(dir, 'conditional_probabilities.md');
    fs.writeFileSync(file, makeFixture());
    const result = readConditionalProbabilitiesReport(file);
    assert.equal(result.available, true);
    assert.equal(result.source, file);
    assert.equal(result.report?.blocks.some((block) => block.type === 'table'), true);

    const missing = readConditionalProbabilitiesReport(path.join(dir, 'missing.md'));
    assert.equal(missing.available, false);
    assert.equal(missing.report, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
