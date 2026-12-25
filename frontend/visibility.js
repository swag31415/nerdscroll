const VIEW_MS = 1000;

/**
 * Reports each card once, after a second on screen: at least half of it (or, for a
 * card taller than the window, half the window) in a visible tab.
 */
export class VisibilityTracker {
  constructor({ onViewed }) {
    this.onViewed = onViewed;
    this.cards = new Map();
    this.observer = new IntersectionObserver((entries) => entries.forEach((entry) => this.update(entry)), {
      threshold: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.75, 1],
    });
    document.addEventListener('visibilitychange', () => {
      for (const card of this.cards.values()) {
        if (document.hidden) this.pause(card);
        else if (card.inView) this.resume(card);
      }
    });
  }

  watch(node, id) {
    this.cards.set(node, { id, inView: false, startedAt: 0, viewed: false, timer: 0 });
    this.observer.observe(node);
  }

  reset() {
    for (const [node, card] of this.cards) {
      this.pause(card);
      this.observer.unobserve(node);
    }
    this.cards.clear();
  }

  update(entry) {
    const card = this.cards.get(entry.target);
    if (!card) return;
    card.inView = entry.isIntersecting
      && (entry.intersectionRatio >= 0.5 || entry.intersectionRect.height >= window.innerHeight * 0.5);
    if (card.inView) this.resume(card);
    else this.pause(card);
  }

  resume(card) {
    if (card.startedAt || document.hidden) return;
    card.startedAt = performance.now();
    if (!card.viewed) {
      card.timer = setTimeout(() => {
        card.viewed = true;
        this.onViewed(card.id, Math.max(VIEW_MS, Math.round(performance.now() - card.startedAt)));
      }, VIEW_MS);
    }
  }

  pause(card) {
    if (!card.startedAt) return;
    clearTimeout(card.timer);
    card.startedAt = 0;
  }
}
