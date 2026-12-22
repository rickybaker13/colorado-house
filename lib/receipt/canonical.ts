// Canonical JSON (RFC 8785): one exact text for a given value, whatever order
// its keys arrive in, so the same entry always gives the same hash.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json | undefined };

export function canonicalize(value: Json): string {
  if (value === null || typeof value === 'boolean') return String(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('A receipt cannot hold NaN or Infinity.');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') {
    if (!value.isWellFormed()) throw new Error('A receipt cannot hold broken Unicode text.');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalize(v)).join(',')}]`;
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new Error('A receipt can hold only plain data.');
    // The default sort compares UTF-16 code units, which is what RFC 8785 asks for.
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${canonicalize(k)}:${canonicalize(value[k] as Json)}`)
      .join(',')}}`;
  }
  throw new Error(`A receipt cannot hold a ${typeof value}.`);
}
