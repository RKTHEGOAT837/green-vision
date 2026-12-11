/* Version comparison for the compulsory-update gate (pure, tested). */
/** -1, 0 or 1, comparing dotted numbers ("1.0.10" > "1.0.9"). Missing parts count as 0. */
export function cmpVersion(a: string, b: string): number {
  const pa = String(a).split(".").map(n => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** True when `installed` is below `min`. No minimum, or an unknown installed version, never blocks. */
export function isBelow(installed: string | null | undefined, min: string | null | undefined): boolean {
  if (!installed || !min || !/^\d+(\.\d+)*$/.test(min)) return false;
  return cmpVersion(installed, min) < 0;
}
