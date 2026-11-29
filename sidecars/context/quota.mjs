// Pure helpers for extracting the Gemini models 5-hour quota from the
// GetAvailableModels response already fetched by main.mjs.

const GEMINI_PREFIX = /^gemini-/i;
const GEMINI_PREFERRED = /^gemini-4-/i;

function normalizeQuotaInfo(info) {
  if (!info || typeof info !== 'object') return null;
  const raw = Number(info.remainingFraction);
  if (!Number.isFinite(raw)) return null;
  const remainingFraction = Math.max(0, Math.min(1, raw));
  const resetTime = typeof info.resetTime === 'string' && info.resetTime.trim()
    ? info.resetTime.trim()
    : null;
  return {
    remainingFraction,
    remainingPct: Math.round(remainingFraction * 1000) / 10,
    resetTime,
  };
}

/**
 * Extract the shared Gemini models quota snapshot from GetAvailableModels.
 * Prefers the active Gemini model (if provided), then Gemini 4 models with a
 * resetTime, then any Gemini model with a valid remainingFraction.
 */
export function extractGeminiQuota(models, preferredModelId = '', fetchedAt = new Date().toISOString()) {
  if (!models || typeof models !== 'object') return null;

  const entries = [];
  for (const [id, model] of Object.entries(models)) {
    if (!GEMINI_PREFIX.test(id)) continue;
    const q = normalizeQuotaInfo(model?.quotaInfo);
    if (!q) continue;
    entries.push({
      id,
      recommended: Boolean(model?.recommended),
      ...q,
    });
  }
  if (!entries.length) return null;

  const preferred = preferredModelId && GEMINI_PREFIX.test(preferredModelId)
    ? entries.find((e) => e.id === preferredModelId)
    : null;

  const chosen = preferred
    || entries.find((e) => e.resetTime && GEMINI_PREFERRED.test(e.id))
    || entries.find((e) => e.resetTime && e.recommended)
    || entries.find((e) => e.resetTime)
    || entries[0];

  return {
    group: 'Gemini models',
    remaining_fraction: chosen.remainingFraction,
    remaining_pct: chosen.remainingPct,
    used_pct: Math.round((100 - chosen.remainingPct) * 10) / 10,
    reset_time: chosen.resetTime,
    fetched_at: fetchedAt,
  };
}
