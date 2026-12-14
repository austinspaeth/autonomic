export function int(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

export function one(n: number): string {
  return n >= 100 ? int(n) : n.toFixed(1);
}

/** Money is never abbreviated: $10,500 stays $10,500, not "11k". Whole
 *  dollars from $100 up (grouped), cents below that. */
export function money(n: number, currency = '$'): string {
  const abs = Math.abs(n);
  const body = abs >= 100 ? int(abs) : abs.toFixed(2);
  return `${n < 0 ? '−' : ''}${currency}${body}`;
}

export function pct(n: number, d: number): string {
  return d ? `${Math.round((n / d) * 100)}%` : '—';
}
