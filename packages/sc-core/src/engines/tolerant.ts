/**
 * The tolerant reads a stored block is loaded with (#50, 50.1; #94): each
 * field falls back on its own, so drift in a file never resets a whole
 * block or sets the file aside. Browser-safe: no imports.
 */

/** `raw`'s own fields if it is a plain object, else none. */
export function record(raw: unknown): Readonly<Record<string, unknown>> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
}

/** `raw` as an array, else an empty one. */
export function list(raw: unknown): readonly unknown[] {
  return Array.isArray(raw) ? raw : []
}

export function oneOf<const T extends string>(
  value: unknown,
  options: readonly T[],
  fallback: T,
): T {
  return (options as readonly unknown[]).includes(value) ? (value as T) : fallback
}

/** A finite number clamped into [min, max] (rounded first when `whole`); anything else is `fallback`. */
export function clamped(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
  whole = false,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const n = whole ? Math.round(value) : value
  return Math.min(max, Math.max(min, n))
}

/** `value` if it is a boolean, else `fallback`. */
export function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}
