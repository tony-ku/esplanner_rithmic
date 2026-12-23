// Pure helpers for the conditional-probabilities panel and chart strike-through.

export const REGIME_LABELS = Object.freeze({
  gap_up: 'Gap Up',
  gap_down: 'Gap Down',
  in_value: 'In Value',
  out_value: 'Out Value',
});

export const STUDY_PHASE_LABELS = Object.freeze({
  pre: 'Pre-RTH (ETH)',
  live: 'RTH live',
  post: 'RTH closed',
});

const LABEL_HIT_KEYS = Object.freeze({
  'eth-high': 'ethHigh',
  'eth-low': 'ethLow',
  'eth-mid': 'ethMid',
  onvpoc: 'ethPoc',
  ibh: 'ibHigh',
  ibl: 'ibLow',
  'ib-2x-high': 'ibHigh2x',
  'ib-2x-low': 'ibLow2x',
  'prev-rth-close': 'prevRthClose',
});

/** Map a right-side session label kind to its canonical RTH-study target key. */
export function chartLabelHitKey(kind) {
  return LABEL_HIT_KEYS[kind] ?? null;
}

/** Evaluate a parsed probability row against the live touched-target map. */
export function evaluateReportRowHit(targetKeys, hitMode, touched) {
  if (!Array.isArray(targetKeys) || targetKeys.length === 0 || !touched || typeof touched !== 'object') {
    return false;
  }
  const values = targetKeys.map((key) => Boolean(touched[key]));
  if (hitMode === 'or') return values.some(Boolean);
  if (hitMode === 'and' || hitMode === 'single') return values.every(Boolean);
  return false;
}

/** Human-readable status line for the probability panel. */
export function describeProbabilityStudy(study) {
  if (!study || typeof study !== 'object') return 'Waiting for RTH study…';
  const parts = [];
  if (study.rthSessionDate) parts.push(`RTH ${study.rthSessionDate}`);
  parts.push(STUDY_PHASE_LABELS[study.phase] || 'RTH study');
  const regimeLabel = study.regime ? REGIME_LABELS[study.regime] : null;
  parts.push(study.phase === 'pre' ? 'Regime pending RTH open' : regimeLabel ? `Regime: ${regimeLabel}` : 'Regime pending RTH open');
  return parts.join(' · ');
}
