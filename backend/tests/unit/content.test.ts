import { describe, expect, test } from 'bun:test';
import { extractKeywords } from '../../src/services/content';

describe('extractKeywords', () => {
  test('keeps high-signal words and drops short filler tokens', () => {
    const keywords = extractKeywords(
      'Graph theory studies graphs, networks, vertices, and edges. Graph algorithms and graph structure matter.',
    );

    expect(keywords).toContain('graph');
    expect(keywords).toContain('theory');
    expect(keywords).not.toContain('and');
  });
});
