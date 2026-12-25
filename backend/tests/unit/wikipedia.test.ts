import { beforeEach, describe, expect, test } from 'bun:test';
import {
  fetchArticles, fetchImageLicences, fetchMonthlyViews, fetchSourceBatch, htmlToText, httpUrl, plainSearch,
  suggestTopics, trimSummary, UpstreamError, userAgent,
} from '../../src/services/wikipedia';
import { resetDatabase } from '../helpers';
import { wikimedia } from '../setup';

beforeEach(resetDatabase);

describe('Wikimedia client', () => {
  test('requests at most 20 articles at a time and follows continue', async () => {
    const ids = Array.from({ length: 45 }, (_, index) => String(500_001 + index));
    const articles = await fetchArticles(ids);
    expect(articles).toHaveLength(45);
    expect(articles.every((article) => article.categories.length === 3)).toBe(true);
    expect(articles.filter((article) => !article.summary).every((article) => Number(article.id) % 13 === 0)).toBe(true);
    const batches = wikimedia.requests.map((request) => request.params.pageids.split('|').length);
    expect(Math.max(...batches)).toBe(20);
    expect(wikimedia.requests.some((request) => request.params.clcontinue)).toBe(true);
    expect(wikimedia.requests.every((request) => request.params.maxlag === '5')).toBe(true);
  });

  test('category batches cover every page once, including subcategories', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const batch = await fetchSourceBatch('category', 'Roman law', cursor);
      seen.push(...batch.ids);
      cursor = batch.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(60); // 45 + 15; stub categories and the cycle are skipped.
    expect(new Set(seen).size).toBe(60);
    expect((await fetchSourceBatch('category', 'No such category', null)).exists).toBe(false);
  });

  test('image credits become plain text and unlicensed files are left out', async () => {
    const licences = await fetchImageLicences(['Picture 10.png', 'Picture 14.png']);
    expect(licences.get('Picture 10.png')).toMatchObject({ license: 'CC BY-SA 4.0', artist: 'Ex & Ample', credit: 'Own work' });
    expect(licences.has('Picture 14.png')).toBe(false);
  });

  test('a single image is looked up once, without walking its old versions', async () => {
    const licences = await fetchImageLicences(['Picture 10.png']);
    expect(licences.get('Picture 10.png')?.license).toBe('CC BY-SA 4.0');
    expect(wikimedia.requests).toHaveLength(1);
  });

  test('missing pageviews are null, not zero', async () => {
    const views = await fetchMonthlyViews(['22', '97', '98']);
    expect(views.get('22')).toBeNull();
    expect(views.get('97')).toBe(0);
    expect(views.get('98')).toBe(30);
  });

  test('429 and maxlag pause every call until Retry-After passes', async () => {
    wikimedia.failures.push(new Response('slow down', { status: 429, headers: { 'retry-after': '120' } }));
    const error = await fetchArticles(['1']).catch((caught) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(error.retryAfterMs).toBe(120_000);
    await expect(suggestTopics('anything')).rejects.toThrow('slow down');
    expect(wikimedia.requests).toHaveLength(1);

    resetDatabase();
    wikimedia.failures.push(Response.json({ error: { code: 'maxlag' } }));
    await expect(fetchArticles(['1'])).rejects.toMatchObject({ kind: 'rate_limited' });
  });

  test('the default User-Agent carries no personal details', async () => {
    await fetchArticles(['1']);
    expect(wikimedia.requests[0].userAgent).toMatch(/^NerdScrollBot\/1\.0 \(self-hosted; no contact configured\) Bun\//);
    expect(userAgent('https://example.org/bot')).toContain('(https://example.org/bot)');
  });

  test('text helpers', () => {
    expect(plainSearch('insource:/a.*b/ "quantum" -mechanics OR C++')).toBe('insource a. b quantum mechanics or C++');
    expect(plainSearch('***')).toBe('');
    expect(htmlToText('<style>a{}</style><b>A</b>&#39;s &lt;i&gt;')).toBe("A 's <i>");
    expect(httpUrl('javascript:alert(1)')).toBe('');
    expect(httpUrl('//upload.wikimedia.org/a.png')).toBe('https://upload.wikimedia.org/a.png');
    expect(trimSummary(`${'Word '.repeat(80)}end. ${'More '.repeat(100)}`)).toEndWith('end.');
  });
});
