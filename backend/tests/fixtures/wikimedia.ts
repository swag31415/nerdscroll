/**
 * A local stand-in for the MediaWiki Action API. It applies the same limits
 * that broke the old ingester: 20 extracts per response, a category budget
 * shared by the whole batch, and `continue` for the rest.
 */
const CATEGORY_BUDGET = 30;
const HOSTILE = '<img src=x onerror="window.__xss=1">';

export const SPARSE = {
  noSummary: (id: number) => id % 13 === 0,
  noImage: (id: number) => id % 3 === 0,
  noLicence: (id: number) => id % 7 === 0,
  noViews: (id: number) => id % 11 === 0,
  stub: (id: number) => id % 19 === 0,
};

const CATEGORIES: Record<string, { pages: number[]; subcats: string[] }> = {
  'Roman law': { pages: range(900_001, 45), subcats: ['Roman jurists', 'Roman law stubs'] },
  'Roman jurists': { pages: range(901_001, 15), subcats: ['Roman law'] },
  'Roman law stubs': { pages: range(902_001, 5), subcats: [] },
  'Tiny category': { pages: range(903_001, 3), subcats: [] },
};

function range(start: number, length: number) {
  return Array.from({ length }, (_, index) => start + index);
}

function hash(text: string) {
  return Number(Bun.hash.wyhash(text) % 800n);
}

function searchIds(search: string) {
  if (search.includes('nothing matches')) return [];
  return range((search.startsWith('articletopic:') ? 1_000_000 : 100_000) + hash(search) * 1_000 + 1, 170);
}

export function fixtureTitle(id: number) {
  return id % 17 === 0 ? `Article ${id} ${HOSTILE}` : `Article ${id}`;
}

/** The shapes real article HTML has, plus things that must never reach a reader. */
export function articleHtml(id: number) {
  const figure = (file: string, caption: string) => `<figure typeof="mw:File/Thumb"><a href="/wiki/File:${file}" class="mw-file-description"><img src="//thumb.wikimedia.org/fixture/${id}.png" width="250" height="162" onload="window.__xss=1"></a><figcaption>${caption}</figcaption></figure>`;
  return `<div class="mw-content-ltr mw-parser-output" lang="en">
    <div role="note" class="hatnote">HATNOTE</div>
    <table class="infobox"><tbody><tr><td>INFOBOX</td></tr></tbody></table>
    <style>.x{color:red}</style><script>window.__xss=1</script>
    <p onclick="window.__xss=1">Article ${id} links to <a href="/wiki/Article_41" title="Article 41">another</a>, a <a href="/wiki/File:X.png">file</a>,
      a <a href="javascript:window.__xss=1">trap</a> and <a class="external text" href="https://example.org/?a=1&amp;b=2">a site</a>.<sup class="reference"><a href="#cite_1">[1]</a></sup></p>
    ${figure(`Picture_${id === 210 ? 211 : id}.png`, 'A <b>bold</b> caption')}
    ${figure('Picture_7.png', 'UNLICENSED')}
    <div class="mw-heading mw-heading2"><h2 id="History">History</h2></div>
    <p>${'word '.repeat(460)}</p>
    <div class="mw-heading mw-heading3"><h3 id="Early">Early &lt;years&gt;</h3></div>
    <p>It says &lt;img src=x onerror=window.__xss=1&gt; and <svg><desc><img src=x onerror=window.__xss=1></desc></svg>
      <iframe src="https://evil.example"></iframe><span class="mwe-math-element"><img src="https://wikimedia.org/api/rest_v1/media/math/render/svg/abc" alt="{\\displaystyle x}"></span>
      <math class="mwe-math-element" display="block" onclick="x"><mi mathvariant="normal" href="javascript:x">E</mi><mo>&lt;</mo><mtext><img src=x onerror=window.__xss=1><b>B</b></mtext><annotation-xml encoding="text/html"><style><img src=x onerror=window.__xss=1></style></annotation-xml></math></p>
    <table class="wikitable" style="position:fixed"><tbody><tr><th colspan="2" onmouseover="x">Head</th></tr><tr><td>1</td><td>2</td></tr></tbody></table>
    <div class="mw-heading mw-heading2"><h2 id="References">References</h2></div>
    <div class="mw-heading mw-heading3"><h3 id="Books">Books</h3></div><p>BOOKLIST</p>
    <div role="navigation" class="navbox">NAVBOX</div>
  </div>`;
}

export function startFakeWikimedia(port = 0) {
  const requests: Array<{ params: Record<string, string>; userAgent: string }> = [];
  const failures: Response[] = [];

  function page(id: number) {
    return { pageid: id, ns: 0, title: fixtureTitle(id) };
  }

  function details(params: URLSearchParams) {
    const props = (params.get('prop') || '').split('|');
    const ids = (params.get('pageids') || '').split('|').filter(Boolean).map(Number);
    const excontinue = Number(params.get('excontinue') || 0);
    const clcontinue = Number(params.get('clcontinue') || 0);
    const next: Record<string, string> = {};
    const pages = ids.map((id, index) => {
      if (id >= 99_000_000) return { pageid: id, missing: true } as any;
      const result: any = page(id);
      if (props.includes('info')) {
        result.canonicalurl = `https://en.wikipedia.org/wiki/Article_${id}`;
        result.length = SPARSE.stub(id) ? 900 : 20_000;
      }
      if (props.includes('pageassessments')) {
        const grade = SPARSE.stub(id) ? 'Stub' : id % 23 === 0 ? 'FA' : id % 10 === 0 ? 'GA' : 'C';
        result.pageassessments = { 'WikiProject One': { class: 'C' }, 'WikiProject Two': { class: grade }, 'WikiProject Three': { class: grade } };
      }
      if (props.includes('extracts') && index >= excontinue && index < excontinue + 20) {
        result.extract = SPARSE.noSummary(id) ? '' : `Article ${id} is a fixture about subject ${id % 9}. It has a <b>second</b> sentence with enough detail to be useful to a reader.`;
      }
      if (props.includes('pageimages') && !SPARSE.noImage(id)) {
        result.pageimage = `Picture_${id}.png`;
        result.thumbnail = { source: `https://thumb.wikimedia.org/fixture/${id}.png`, width: 500, height: 300 };
      }
      if (props.includes('pageviews')) {
        result.pageviews = Object.fromEntries(range(1, 30).map((day) => [`2026-11-${String(day).padStart(2, '0')}`, SPARSE.noViews(id) ? null : id % 97]));
      }
      return result;
    });
    if (props.includes('extracts') && ids.length > excontinue + 20) next.excontinue = String(excontinue + 20);
    if (props.includes('categories')) {
      const all = pages.flatMap((entry) => (entry.missing ? [] : [0, 1, 2].map((n) => ({ entry, title: `Category:Subject ${(entry.pageid + n) % 9}` }))));
      for (const { entry, title } of all.slice(clcontinue, clcontinue + CATEGORY_BUDGET)) {
        (entry.categories ||= []).push({ ns: 14, title });
      }
      if (all.length > clcontinue + CATEGORY_BUDGET) next.clcontinue = String(clcontinue + CATEGORY_BUDGET);
    }
    return { ...(Object.keys(next).length > 0 ? { continue: { ...next, continue: '||' } } : {}), query: { pages } };
  }

  function categoryInfo(title: string) {
    const name = title.replace(/^Category:/, '');
    const entry = CATEGORIES[name];
    if (!entry) return { ns: 14, title, missing: true };
    return {
      ns: 14, title, pageid: hash(name) + 1, index: 1,
      categoryinfo: { size: entry.pages.length + entry.subcats.length, pages: entry.pages.length, files: 0, subcats: entry.subcats.length, hidden: false },
    };
  }

  function answer(params: URLSearchParams): any {
    if (params.get('action') === 'parse') {
      const id = Number(params.get('pageid'));
      return { parse: { title: fixtureTitle(id), pageid: id, revid: 77, text: articleHtml(id) } };
    }
    if (params.get('generator') === 'search') {
      const text = (params.get('gsrsearch') || '').toLowerCase();
      return {
        query: {
          pages: Object.keys(CATEGORIES).filter((name) => name.toLowerCase().includes(text)).map((name) => categoryInfo(`Category:${name}`)),
          searchinfo: { totalhits: searchIds(text).length }, search: [],
        },
      };
    }
    if (params.get('list') === 'search') {
      const ids = searchIds(params.get('srsearch') || '');
      const limit = Number(params.get('srlimit'));
      const offset = params.get('srsort') === 'random' ? 40 : Number(params.get('sroffset') || 0);
      return {
        ...(offset + limit < ids.length ? { continue: { sroffset: offset + limit, continue: '-||' } } : {}),
        query: { searchinfo: { totalhits: ids.length }, search: ids.slice(offset, offset + limit).map(page) },
      };
    }
    if (params.get('list') === 'categorymembers') {
      const title = params.get('cmtitle') || '';
      const entry = CATEGORIES[title.replace(/^Category:/, '')];
      const members = entry ? [
        ...entry.pages.map((id) => ({ ...page(id), type: 'page' })),
        ...entry.subcats.map((name) => ({ pageid: 1, ns: 14, title: `Category:${name}`, type: 'subcat' })),
      ] : [];
      const offset = Number(params.get('cmcontinue') || 0);
      const limit = Number(params.get('cmlimit'));
      return {
        ...(offset + limit < members.length ? { continue: { cmcontinue: String(offset + limit), continue: '-||' } } : {}),
        query: {
          categorymembers: members.slice(offset, offset + limit),
          ...(params.get('prop') === 'categoryinfo' ? { pages: [categoryInfo(title)] } : {}),
        },
      };
    }
    if (params.get('prop') === 'imageinfo') {
      // Asked about one file, Wikimedia also walks its old versions, one per request.
      const oneFile = !(params.get('titles') || '').includes('|');
      return {
        ...(oneFile ? { continue: { iistart: '2010-01-20T15:26:39Z', continue: '||' } } : {}),
        query: {
          pages: (params.get('titles') || '').split('|').map((title) => {
            const id = Number(/(\d+)\.png$/.exec(title)?.[1]);
            return {
              ns: 6, title, missing: true, known: true,
              imageinfo: [{
                descriptionurl: `https://commons.wikimedia.org/wiki/${encodeURIComponent(title)}`,
                extmetadata: SPARSE.noLicence(id) ? {} : {
                  LicenseShortName: { value: 'CC BY-SA 4.0' },
                  LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/4.0' },
                  Artist: { value: '<a href="//commons.wikimedia.org/wiki/User:Ex">Ex &amp; Ample</a>' },
                  Credit: { value: '<span>Own work</span>' },
                },
              }],
            };
          }),
        },
      };
    }
    if (params.get('prop') === 'categoryinfo') return { query: { pages: [categoryInfo(params.get('titles') || '')] } };
    if (params.get('titles')) {
      const id = Number(/^Article (\d+)$/.exec(params.get('titles')!)?.[1]);
      return { query: { pages: [id ? page(id) : { ns: 0, title: params.get('titles'), missing: true }] } };
    }
    return details(params);
  }

  const server = Bun.serve({
    port,
    fetch(request) {
      const url = new URL(request.url);
      requests.push({ params: Object.fromEntries(url.searchParams), userAgent: request.headers.get('user-agent') || '' });
      return failures.shift() ?? Response.json(answer(url.searchParams));
    },
  });
  return { url: `http://localhost:${server.port}/w/api.php`, requests, failures, stop: () => server.stop(true) };
}

if (import.meta.main) {
  const { url } = startFakeWikimedia(Number(process.env.FAKE_WIKIMEDIA_PORT || 0));
  console.log(`Fake Wikimedia at ${url}`);
}
