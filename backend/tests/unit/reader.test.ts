import { beforeEach, describe, expect, test } from 'bun:test';
import { filesIn, renderArticle } from '../../src/services/readerHtml';
import { articleHtml } from '../fixtures/wikimedia';
import { call, reader, resetDatabase, scalar } from '../helpers';
import { wikimedia } from '../setup';

beforeEach(resetDatabase);

const open = (cookie: string, title: string) => call(`/api/reader?title=${encodeURIComponent(title)}`, { cookie });

describe('article HTML', () => {
  const licence = { license: 'CC BY-SA 4.0', licenseUrl: 'https://x.example/l', artist: 'A "quoted" <b>name</b>', credit: '', sourceUrl: 'https://x.example/s' };

  test('keeps the text and drops furniture, references and unlicensed pictures', () => {
    const { sections, images, words } = renderArticle(articleHtml(8), new Map([['Picture 8.png', licence]]));
    expect(sections.map(({ level, title }) => [level, title])).toEqual([[1, ''], [2, 'History'], [3, 'Early <years>']]);
    const all = JSON.stringify(sections);
    for (const gone of ['HATNOTE', 'INFOBOX', 'BOOKLIST', 'NAVBOX', 'UNLICENSED', '[1]', 'color:red', 'evil.example']) expect(all).not.toContain(gone);
    expect(images).toEqual([{ ...licence, url: 'https://thumb.wikimedia.org/fixture/8.png', width: 250, height: 162, caption: 'A bold caption' }]);
    expect(filesIn(articleHtml(8))).toEqual(['Picture 8.png', 'Picture 7.png']);
    expect(words).toBeGreaterThan(460);
  });

  test('leaves no way to run code: every tag and attribute is on the list', () => {
    const { sections } = renderArticle(articleHtml(8), new Map([['Picture 8.png', licence]]));
    const html = sections.map((section) => section.html).join('');
    expect([...new Set([...html.matchAll(/<([a-z0-9]+)/g)].map((match) => match[1]))].sort())
      .toEqual(['a', 'b', 'figcaption', 'figure', 'img', 'math', 'mi', 'mo', 'mtext', 'p', 'small', 'table', 'tbody', 'td', 'th', 'tr']);
    expect([...new Set([...html.matchAll(/ ([a-z-]+)="/g)].map((match) => match[1]))].sort())
      .toEqual(['alt', 'class', 'colspan', 'data-title', 'display', 'height', 'href', 'loading', 'mathvariant', 'rel', 'src', 'target', 'width']);
    expect(html).not.toMatch(/javascript:|onerror=window[^&]*>|<script|<svg|style=/);
    expect(html).toContain('&#60;img src=x onerror=window.__xss=1&#62;');
    expect(html).toContain('A &#34;quoted&#34; &#60;b&#62;name&#60;/b&#62;');
  });

  test('formulas survive as MathML with no HTML inside', () => {
    const html = renderArticle(articleHtml(8), new Map()).sections[2].html;
    expect(html).toContain('<math display="block"><mi mathvariant="normal">E</mi><mo>&#60;</mo><mtext></mtext></math>');
  });

  test('links stay in the app, files are plain text and outside links are marked', () => {
    const [lead] = renderArticle(articleHtml(8), new Map()).sections;
    expect(lead.html).toContain('<a href="#article/Article%2041" data-title="Article 41">another</a>, a file');
    expect(lead.html).toContain('a trap and <a href="https://example.org/?a=1&#38;b=2" target="_blank" rel="noopener noreferrer nofollow">a site</a>');
  });

  test('broken and hostile markup cannot escape', () => {
    const html = renderArticle(`<div class="mw-parser-output"><p title='"><script>x</script>'>a<b>b</p><a href="/wiki/%22%3E%3Cimg onerror=x%3E">l</a><a href="//evil.example">p</a>${'<div>'.repeat(5_000)}deep</div>`, new Map()).sections[0].html;
    expect(html).toStartWith('<p>a<b>b</b></p>');
    expect(html).toContain('data-title="&#34;&#62;&#60;img onerror=x&#62;"');
    expect(html).not.toMatch(/<script|<img/);
  });
});

describe('reader routes', () => {
  test('opening by title gives the article, credits and a read time', async () => {
    const { cookie } = await reader('a@example.com');
    const { status, json } = await open(cookie, 'Article 8');
    expect(status).toBe(200);
    expect(json).toMatchObject({ article: { id: '8', state: { viewed: false, read: false } }, revisionId: 77, readMinutes: 2 });
    expect(json.images).toHaveLength(1);
    expect((await call('/api/articles/8/reader', { cookie })).status).toBe(200);
    // It is now this reader's to save, but nobody else's.
    expect((await call('/api/articles/8/save', { method: 'PUT', cookie })).status).toBe(200);
    const other = await reader('b@example.com');
    expect((await call('/api/articles/8/reader', { cookie: other.cookie })).status).toBe(404);
  });

  test('a stub can be read but never enters a feed', async () => {
    const { cookie } = await reader('a@example.com');
    expect((await open(cookie, 'Article 38')).json.article.grade).toBe('Stub');
    expect(scalar(`select skip_reason from content_items where id = '38'`)).toBe('stub');
  });

  test('missing pages, bad titles and outages have clear errors', async () => {
    const { cookie } = await reader('a@example.com');
    expect((await open(cookie, 'No such page')).json.code).toBe('ARTICLE_NOT_FOUND');
    for (const bad of ['', 'a|b', 'x'.repeat(256)]) expect((await open(cookie, bad)).status).toBe(400);
    wikimedia.failures.push(new Response('', { status: 500 }));
    expect((await open(cookie, 'Article 8')).json.code).toBe('WIKIPEDIA_UNAVAILABLE');
  });
});
