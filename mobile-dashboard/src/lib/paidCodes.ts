/**
 * Stripe-bought Pro codes (kind 'paid', sls/lambdas/pay): up to `maxUses`
 * redemptions, the clock starting at the first one (`expiresAt` is unset
 * until then). Mirrors `paidCode` / `paidSummary` in landing/master/app.js;
 * move both. Every field may be missing on a row from an older server, so
 * each one falls back rather than throwing.
 *
 * No imports, so `npm test` can run it under Node's type stripping.
 */

export type PaidCodeRow = {
  kind?: string;
  days?: number;
  plan?: string | null;
  amountCents?: number | null;
  email?: string | null;
  uses?: number | null;
  maxUses?: number | null;
  activatedAt?: string | null;
  expiresAt?: string | null;
};

export type PaidStatus = "unused" | "active" | "expired" | "used up";

export type PaidCodeView = {
  plan: string;
  amount: string;
  email: string;
  uses: string;
  first: string;
  expires: string;
  status: PaidStatus;
};

const PLANS: Record<string, string> = {
  m1: "1 month",
  m3: "3 months",
  y1: "1 year",
};
const MON = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

export const isPaidCode = (r: { kind?: string }) => r.kind === "paid";

export function cents(c: number | null | undefined): string {
  if (typeof c !== "number" || !isFinite(c)) return "";
  return "$" + (c % 100 ? (c / 100).toFixed(2) : String(c / 100));
}

export function shortDate(iso: string | null | undefined): string {
  const ms = iso ? Date.parse(iso) : NaN;
  if (!isFinite(ms)) return "";
  const d = new Date(ms);
  return `${MON[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

export function paidCode(r: PaidCodeRow, now = Date.now()): PaidCodeView {
  const uses = Number(r.uses) || 0;
  const max = Number(r.maxUses) || 5;
  const exp = r.expiresAt ? Date.parse(r.expiresAt) : NaN;
  const status: PaidStatus =
    uses >= max
      ? "used up"
      : isFinite(exp) && exp <= now
        ? "expired"
        : uses > 0 || r.activatedAt
          ? "active"
          : "unused";
  const days = Number(r.days) || 0;
  return {
    plan:
      (r.plan && PLANS[r.plan]) ||
      (days ? `${days} day${days === 1 ? "" : "s"}` : "Pro"),
    amount: cents(r.amountCents),
    email: r.email || "",
    uses: `${uses} of ${max}`,
    first: shortDate(r.activatedAt),
    expires: shortDate(r.expiresAt),
    status,
  };
}

/** One line for under the code: plan · paid · uses · when. */
export function paidLine(v: PaidCodeView): string {
  return [
    v.amount ? `${v.plan} · ${v.amount}` : v.plan,
    `${v.uses} uses`,
    v.first
      ? `first ${v.first}${v.expires ? ` · expires ${v.expires}` : ""}`
      : "Not redeemed yet",
  ].join(" · ");
}

export function paidSummary(rows: PaidCodeRow[]) {
  const paid = rows.filter(isPaidCode);
  return {
    sold: paid.length,
    revenue: cents(paid.reduce((a, r) => a + (Number(r.amountCents) || 0), 0)),
    redeemed: paid.filter((r) => (Number(r.uses) || 0) > 0 || !!r.activatedAt)
      .length,
  };
}
