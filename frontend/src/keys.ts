import { useEffect, useRef } from 'preact/hooks';
import { keysOn } from './state';

type Keys = Record<string, () => void>;
const layers: Array<{ current: Keys }> = [];

/** Letters must never fire while typing or behind a dialog, and leave the browser's own shortcuts alone. */
function isTyping(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable || /^(input|textarea|select)$/i.test(target.tagName));
}

window.addEventListener('keydown', (event: KeyboardEvent) => {
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.defaultPrevented) return;
  if (event.repeat && !/^[jk]$/i.test(event.key)) return;
  if (isTyping(event.target) || document.querySelector('dialog[open]')) return;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (keysOn.value === 'off' && key !== 'Escape') return;
  const layer = layers.findLast(({ current }) => current[key]);
  if (!layer) return;
  event.preventDefault();
  layer.current[key]();
});

/** The most recently mounted screen wins when two want the same key. */
export function useKeys(keys: Keys) {
  const layer = useRef(keys);
  layer.current = keys;
  useEffect(() => {
    layers.push(layer);
    return () => { layers.splice(layers.indexOf(layer), 1); };
  }, [layer]);
}

