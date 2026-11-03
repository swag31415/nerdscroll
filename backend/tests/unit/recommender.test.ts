import { describe, expect, test } from 'bun:test';
import { rankContent } from '../../src/services/recommender';

describe('rankContent', () => {
  test('rewards topic matches and penalizes repeated themes', () => {
    const strongMatch = rankContent(
      {
        id: '1',
        title: 'Graph theory',
        canonicalUrl: 'https://example.com/1',
        summary: 'Intro',
        thumbnail: '',
        qualityScore: 0.8,
        topics: ['mathematics', 'graph theory'],
        keywords: ['graph', 'algorithm'],
        collections: ['Math'],
      },
      { mathematics: 3, 'graph theory': 2 },
      { graph: 2 },
      { history: 5 },
    );

    const weakMatch = rankContent(
      {
        id: '2',
        title: 'Early modern history',
        canonicalUrl: 'https://example.com/2',
        summary: 'Intro',
        thumbnail: '',
        qualityScore: 0.8,
        topics: ['history'],
        keywords: ['empire'],
        collections: ['History'],
      },
      { mathematics: 3, 'graph theory': 2 },
      { graph: 2 },
      { history: 5 },
    );

    expect(strongMatch.final).toBeGreaterThan(weakMatch.final);
    expect(weakMatch.novelty).toBeLessThan(1);
  });
});
