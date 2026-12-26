// Match UTF-16 code units, including both halves of a valid surrogate pair.
const surrogate = /[\ud800-\udfff]/;

export function compareUtf8(left: string, right: string): number {
  if (left === right) return 0;
  // Without surrogates, UTF-16 and UTF-8 both sort by code point.
  if (!surrogate.test(left) && !surrogate.test(right)) return left < right ? -1 : 1;
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}
