/** An inclusive byte interval of the file. */
export type ByteRange = { start: number; end: number };

/**
 * What a request's `Range` header asks for: the whole file, one interval, or nothing the file can satisfy.
 * Malformed, multi-range and out-of-bounds values all land on `unsatisfiable` (RFC 9110 allows a 416 there).
 */
export type RangeSelection =
  | { kind: 'full' }
  | { kind: 'partial'; range: ByteRange }
  | { kind: 'unsatisfiable' };

/** Longest `Range` value worth parsing; anything longer is a client error, not a byte interval. */
const RANGE_HEADER_LIMIT = 200;

/**
 * Selects the bytes a `Range` header asks for. Only `bytes` and one interval are supported; a suffix range
 * (`-N`) covers the last N bytes, and an end past the file clamps to the last byte.
 */
export function selectByteRange(header: string | undefined, size: number): RangeSelection {
  if (header === undefined) return { kind: 'full' };
  const value = header.trim();
  if (value.length > RANGE_HEADER_LIMIT) return { kind: 'unsatisfiable' };
  const unit = /^bytes=(.*)$/i.exec(value);
  if (!unit) return { kind: 'unsatisfiable' };
  const spec = unit[1]!.trim();
  // A multi-range request would need multipart/byteranges; refuse it instead of answering the first interval.
  if (spec.includes(',')) return { kind: 'unsatisfiable' };
  const bounds = /^(\d*)-(\d*)$/.exec(spec);
  if (!bounds) return { kind: 'unsatisfiable' };
  const start = bounds[1]!;
  const end = bounds[2]!;
  if (size === 0) return { kind: 'unsatisfiable' };
  if (start === '') {
    const suffix = Number(end);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' };
    return { kind: 'partial', range: { start: Math.max(0, size - suffix), end: size - 1 } };
  }
  const first = Number(start);
  if (!Number.isSafeInteger(first) || first >= size) return { kind: 'unsatisfiable' };
  if (end === '') return { kind: 'partial', range: { start: first, end: size - 1 } };
  const last = Number(end);
  if (!Number.isSafeInteger(last) || last < first) return { kind: 'unsatisfiable' };
  return { kind: 'partial', range: { start: first, end: Math.min(last, size - 1) } };
}
