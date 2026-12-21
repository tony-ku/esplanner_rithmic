// Pure settings schema, defaults and validation shared by the UI and Node tests.

export const SETTINGS_STORAGE_KEY = 'rithmic-chart-settings-v1';
export const SETTINGS_VERSION = 2;

export const DEFAULT_SETTINGS = {
  version: SETTINGS_VERSION,
  footprint: {
    source: 'rotation',
    rotationTicks: 4,
    rotationMode: 'confirmed',
    minLegTicks: 8,
    retracePct: 33,
    historySessions: 1,
    ticksPerRow: 1,
    rightMarginBars: 2,
    showProfile: true,
    profileColor: 'bidAsk',
    textColor: 'bidAsk',
    imbalancePercent: 175,
    weakSideMin: 25,
    showCandle: true,
    highlightPoc: true,
    showBarTitle: true,
    maxFontSize: 12,
    scaling: 'bar',
    contrast: 'linear',
    showMboOverlay: true,
    mboMinVolume: 10,
    showStopRuns: true,
    stopRejectedOnly: false,
    stopMinContracts: 10,
    stopLookbackBars: 3,
    stopProximityTicks: 4,
  },
  tpo: {
    sessions: 'all',
    maxSessions: 2,
    bracketMinutes: 30,
    letterTicks: 4,
    display: 'letters',
    splitColumns: false,
    colorMode: 'bracket',
    valueAreaPercent: 70,
    valueAreaMethod: 'A',
    showPOC: true,
    showVA: true,
    showVolumeBars: true,
    showVolumeVA: false,
    showSingles: true,
    showIB: true,
    ibMinutes: 60,
    showOR: true,
    orMinutes: 1,
  },
};

function intIn(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.round(n);
  if (i < min || i > max) return fallback;
  return i;
}

function numberIn(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

function oneOf(value, fallback, choices) {
  return choices.includes(value) ? value : fallback;
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

export function normalizeSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const fpIn = input.footprint && typeof input.footprint === 'object' ? input.footprint : {};
  const tpoIn = input.tpo && typeof input.tpo === 'object' ? input.tpo : {};
  const fp = DEFAULT_SETTINGS.footprint;
  const tpo = DEFAULT_SETTINGS.tpo;
  const rotationTicks = intIn(fpIn.rotationTicks, fp.rotationTicks, 1, 200);
  const rotationMode = oneOf(fpIn.rotationMode, fp.rotationMode, ['confirmed', 'fast']);
  const rawMinLegTicks = intIn(fpIn.minLegTicks, fp.minLegTicks, 1, 400);
  const minLegTicks = Math.min(400, Math.max(rotationTicks, rawMinLegTicks));
  return {
    version: SETTINGS_VERSION,
    footprint: {
      source: oneOf(fpIn.source, fp.source, ['rotation', 'rithmic']),
      rotationTicks,
      rotationMode,
      minLegTicks,
      retracePct: intIn(fpIn.retracePct, fp.retracePct, 0, 100),
      historySessions: oneOf(Number(fpIn.historySessions), fp.historySessions, [1, 2, 3, 6]),
      ticksPerRow: oneOf(Number(fpIn.ticksPerRow), fp.ticksPerRow, [1, 2, 4, 8]),
      rightMarginBars: intIn(fpIn.rightMarginBars, fp.rightMarginBars, 0, 8),
      showProfile: bool(fpIn.showProfile, fp.showProfile),
      profileColor: oneOf(fpIn.profileColor, fp.profileColor, ['bidAsk', 'strongSide', 'imbalance', 'volume']),
      textColor: oneOf(fpIn.textColor, fp.textColor, ['bidAsk', 'strongSide', 'imbalance', 'mono']),
      imbalancePercent: numberIn(fpIn.imbalancePercent, fp.imbalancePercent, 100, 1000),
      weakSideMin: intIn(fpIn.weakSideMin, fp.weakSideMin, 0, 100000),
      showCandle: bool(fpIn.showCandle, fp.showCandle),
      highlightPoc: bool(fpIn.highlightPoc, fp.highlightPoc),
      showBarTitle: bool(fpIn.showBarTitle, fp.showBarTitle),
      maxFontSize: intIn(fpIn.maxFontSize, fp.maxFontSize, 8, 20),
      scaling: oneOf(fpIn.scaling, fp.scaling, ['bar', 'visible', 'chart']),
      contrast: oneOf(fpIn.contrast, fp.contrast, ['linear', 'low', 'lower', 'lowest']),
      showMboOverlay: bool(fpIn.showMboOverlay, fp.showMboOverlay),
      mboMinVolume: intIn(fpIn.mboMinVolume, fp.mboMinVolume, 1, 100000),
      showStopRuns: bool(fpIn.showStopRuns, fp.showStopRuns),
      stopRejectedOnly: bool(fpIn.stopRejectedOnly, fp.stopRejectedOnly),
      stopMinContracts: intIn(fpIn.stopMinContracts, fp.stopMinContracts, 1, 100000),
      stopLookbackBars: intIn(fpIn.stopLookbackBars, fp.stopLookbackBars, 1, 50),
      stopProximityTicks: intIn(fpIn.stopProximityTicks, fp.stopProximityTicks, 1, 200),
    },
    tpo: {
      sessions: oneOf(tpoIn.sessions, tpo.sessions, ['all', 'rth', 'evening']),
      maxSessions: intIn(tpoIn.maxSessions, tpo.maxSessions, 1, 30),
      bracketMinutes: intIn(tpoIn.bracketMinutes, tpo.bracketMinutes, 1, 240),
      letterTicks: oneOf(Number(tpoIn.letterTicks), tpo.letterTicks, [1, 2, 4]),
      display: oneOf(tpoIn.display, tpo.display, ['letters', 'blocks']),
      splitColumns: bool(tpoIn.splitColumns, tpo.splitColumns),
      colorMode: oneOf(tpoIn.colorMode, tpo.colorMode, ['bracket', 'mono', 'count', 'volume']),
      valueAreaPercent: numberIn(tpoIn.valueAreaPercent, tpo.valueAreaPercent, 50, 95),
      valueAreaMethod: oneOf(tpoIn.valueAreaMethod, tpo.valueAreaMethod, ['A', 'B']),
      showPOC: bool(tpoIn.showPOC, tpo.showPOC),
      showVA: bool(tpoIn.showVA, tpo.showVA),
      showVolumeBars: bool(tpoIn.showVolumeBars, tpo.showVolumeBars),
      showVolumeVA: bool(tpoIn.showVolumeVA, tpo.showVolumeVA),
      showSingles: bool(tpoIn.showSingles, tpo.showSingles),
      showIB: bool(tpoIn.showIB, tpo.showIB),
      ibMinutes: intIn(tpoIn.ibMinutes, tpo.ibMinutes, 1, 240),
      showOR: bool(tpoIn.showOR, tpo.showOR),
      orMinutes: intIn(tpoIn.orMinutes, tpo.orMinutes, 1, 120),
    },
  };
}

export function loadSettings(storage) {
  if (!storage || typeof storage.getItem !== 'function') return normalizeSettings(null);
  try {
    const raw = storage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return normalizeSettings(null);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return normalizeSettings(null);
    if (parsed.version === undefined || Number(parsed.version) < SETTINGS_VERSION) {
      // Migrate legacy defaults that made TPO unreadable (6 sessions at 1 tick
      // per row). Keep any non-default footprint/TPO choices.
      const tpo =
        parsed.tpo && typeof parsed.tpo === 'object' ? { ...parsed.tpo } : {};
      if (tpo.maxSessions === undefined || Number(tpo.maxSessions) === 6) tpo.maxSessions = 2;
      if (tpo.letterTicks === undefined || Number(tpo.letterTicks) === 1) tpo.letterTicks = 4;
      return normalizeSettings({ ...parsed, tpo, version: SETTINGS_VERSION });
    }
    return normalizeSettings(parsed);
  } catch {
    return normalizeSettings(null);
  }
}

export function saveSettings(storage, settings) {
  const normalized = normalizeSettings(settings);
  if (storage && typeof storage.setItem === 'function') {
    try {
      storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Storage may be unavailable (private mode); settings remain in memory.
    }
  }
  return normalized;
}
