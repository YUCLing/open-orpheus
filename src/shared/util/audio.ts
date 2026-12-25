/** Convert dB to linear gain. */
export function dbToGain(db: number): number {
  return 10 ** (db / 20);
}

/**
 * Convert volume (0-1) to linear gain, logarithmic mapping.
 *
 * @param input
 * @returns
 */
export function volumeToGain(input: number, minDb = 40) {
  if (input === 0) return 0;

  // Convert volume to dB (negative = attenuation)
  const db = -minDb * (1 - input);

  return dbToGain(db);
}
