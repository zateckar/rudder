export const DEFAULT_SCALE_TO_ZERO_IDLE_MINUTES = 15;
export const MAX_SCALE_TO_ZERO_IDLE_MINUTES = 7 * 24 * 60;
export const SCALE_TO_ZERO_SETTINGS_ERROR =
  `Choose whether to enable scale to zero and enter a whole number from 1 to ${MAX_SCALE_TO_ZERO_IDLE_MINUTES} minutes.`;

interface ScaleToZeroPolicyPatch {
  scaleToZeroIdleMinutes?: number | null;
}

/** Editors without the scale-to-zero field leave the requested policy alone. */
export function parseScaleToZeroFormSettings(formData: FormData): ScaleToZeroPolicyPatch | null {
  const enabled = formData.get('scaleToZeroEnabled');
  if (enabled === null) return {};
  if (enabled === 'false') return { scaleToZeroIdleMinutes: null };
  if (enabled !== 'true') return null;

  const raw = formData.get('scaleToZeroIdleMinutes');
  if (raw === null || raw === '') {
    return { scaleToZeroIdleMinutes: DEFAULT_SCALE_TO_ZERO_IDLE_MINUTES };
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;

  const minutes = Number(raw);
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > MAX_SCALE_TO_ZERO_IDLE_MINUTES) return null;

  return { scaleToZeroIdleMinutes: minutes };
}
