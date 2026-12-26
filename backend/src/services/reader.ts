import { db } from '../utils/db';
import { ApiError, invalid } from '../utils/http';
import { cached } from '../utils/redis';
import { getArticle, requireArticle } from './articles';
import { storeArticle } from './ingestion';
import { enforce } from './rateLimit';
import { filesIn, renderArticle } from './readerHtml';
import { fetchArticleHtml, fetchImageLicences, lookupArticle } from './wikipedia';

const WORDS_PER_MINUTE = 230;
const CACHE_SECONDS = 86_400;

const loading = new Map<string, Promise<Awaited<ReturnType<typeof load>>>>();

async function load(id: string) {
  const { html, revisionId } = await fetchArticleHtml(id);
  const files = filesIn(html);
  const { sections, images, words } = renderArticle(html, files.length > 0 ? await fetchImageLicences(files, true) : new Map());
  return { revisionId, words, readMinutes: Math.max(1, Math.round(words / WORDS_PER_MINUTE)), images, sections };
}

/** Two readers opening one article at once share a fetch. */
function loadOnce(id: string) {
  const current = loading.get(id) ?? load(id).finally(() => loading.delete(id));
  loading.set(id, current);
  return current;
}

export async function readArticle(userId: string, articleId: string) {
  requireArticle(userId, articleId);
  if (!/^\d+$/.test(articleId)) throw new ApiError(404, 'ARTICLE_NOT_FOUND', 'Article not found');
  const content = await cached(`reader:v1:${articleId}`, CACHE_SECONDS, () => {
    enforce({ key: `reader:${userId}`, max: 30, windowSeconds: 60 });
    return loadOnce(articleId);
  });
  const article = getArticle(userId, articleId);
  return { article, ...content };
}

/** For links inside articles. Opening one by name makes it available to this reader. */
export async function readArticleByTitle(userId: string, title: string) {
  if (/[#<>[\]|{}\u0000-\u001f]/.test(title)) throw invalid('title is not a valid article title');
  enforce({ key: `reader-title:${userId}`, max: 30, windowSeconds: 60 });
  const found = await lookupArticle(title);
  if (!found || !(await storeArticle(found.id))) throw new ApiError(404, 'ARTICLE_NOT_FOUND', 'Wikipedia has no such article');
  db.query('insert into user_article_states (user_id, content_item_id) values (?, ?) on conflict do nothing').run(userId, found.id);
  return readArticle(userId, found.id);
}
