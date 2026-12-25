export function isMaintenanceCategory(name: string) {
  return /\b(stubs|templates|redirects|navigational boxes|user pages)\b/i.test(name)
    || /^(Wikipedia|WikiProject|Portal|Articles|Pages|CS1)\b/.test(name);
}

const BOOKKEEPING = new RegExp([
  '\\d{3,}', // Years and decades.
  '\\b(centur(y|ies)|millenni(um|a))\\b',
  '\\b(births|deaths|burials|people|alumni|faculty|staff|expatriates|emigrants|descent|establishments|disestablishments)\\b',
  '\\b(introduced|described|named|written|published|recipients|members|fellows|winners|inductees) (in|by|of|after|at)\\b',
  '\\b(taxa|lists?|wikidata|commons|articles?|pages)\\b',
].join('|'), 'i');

/**
 * Whether a category says something about taste and would make a sensible deck.
 * "Quantum mechanics" does. "1885 births", "Alumni of …" and seven-word
 * categories with a handful of pages do not.
 */
export function isUsefulCategory(name: string) {
  return !isMaintenanceCategory(name) && !BOOKKEEPING.test(name) && name.length <= 45 && name.split(' ').length <= 5;
}
