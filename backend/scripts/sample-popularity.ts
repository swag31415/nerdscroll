// Prints new thresholds for src/services/popularity.ts from a uniform random
// sample of English Wikipedia. It keeps to the normal request budget, so 1,000
// articles take about an hour and a half without WIKIMEDIA_CONTACT:
//   bun run scripts/sample-popularity.ts 1000
import { fetchMonthlyViews, fetchRandomIds, UpstreamError } from '../src/services/wikipedia';

const wanted = Number(Bun.argv[2] || 1000);
const views = new Map<string, number>();
while (views.size < wanted) {
  try {
    // No recorded views in 30 days is a real, low value here.
    for (const [id, count] of await fetchMonthlyViews(await fetchRandomIds())) views.set(id, count ?? 0);
    console.error(`${views.size}/${wanted}`);
  } catch (error) {
    if (!(error instanceof UpstreamError)) throw error;
    await Bun.sleep(Math.max(error.retryAfterMs, 10_000));
  }
}
const sorted = [...views.values()].sort((a, b) => a - b);
const thresholds = Array.from({ length: 99 }, (_, index) => sorted[Math.floor(((index + 1) / 100) * sorted.length)]);
console.log(JSON.stringify({ date: new Date().toISOString().slice(0, 10), articles: sorted.length, thresholds }));
process.exit(0);
