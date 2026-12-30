/**
 * Together AI's billing usage report, read for /usage.
 *
 * Dependency-free on purpose, like fireworksBillingParser.ts: providerUsage.ts
 * pulls in every provider module, which a test of the sums should not need.
 *
 * With a project key, GET /billing/usage lists what that project used in the
 * current month. Whole days end with yesterday, hours with the last full one,
 * so Tau asks for hours. It is spend only: Together's API has no endpoint for
 * the credit balance.
 * https://docs.together.ai/reference/billing-usage
 */

export type TogetherSpend = {
  /** Dollars since the 1st of the month, UTC. */
  month: number
  /** Dollars since midnight UTC, up to the last full hour. */
  today: number
}

/** A page holds up to 1,000 windows, so a month of hours (744) is one page. */
export function togetherUsageUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/billing/usage?granularity=hour&limit=1000`
}

/** Costs arrive as decimal strings in US dollars. Null when it is no report. */
export function parseTogetherSpend(data: unknown, now: Date): TogetherSpend | null {
  const windows = (data as { data?: unknown } | null)?.data
  if (!Array.isArray(windows)) return null
  const today = now.toISOString().slice(0, 10)
  const spend: TogetherSpend = { month: 0, today: 0 }
  for (const window of windows as Array<{ date?: unknown; line_items?: unknown } | null>) {
    if (!Array.isArray(window?.line_items)) continue
    let cost = 0
    for (const item of window.line_items as Array<{ cost?: unknown } | null>) {
      const value = Number(item?.cost)
      if (Number.isFinite(value)) cost += value
    }
    spend.month += cost
    if (window.date === today) spend.today += cost
  }
  return spend
}
