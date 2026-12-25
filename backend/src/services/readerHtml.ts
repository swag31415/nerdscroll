import { defaultTreeAdapter as tree, parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { httpUrl, type ImageLicence } from './wikipedia';

/**
 * Turns Wikipedia's rendered HTML into a small, safe subset. Nothing is copied
 * through: tags come from an allowlist, every attribute is rebuilt here, and all
 * text is escaped again. Anything unknown is reduced to its text or dropped.
 */
type Node = DefaultTreeAdapterTypes.ChildNode;
type Element = DefaultTreeAdapterTypes.Element;

const KEPT = new Set([
  'p', 'b', 'strong', 'i', 'em', 's', 'del', 'ins', 'sub', 'sup', 'small', 'abbr', 'cite', 'q', 'blockquote', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'code', 'pre', 'kbd', 'samp', 'var', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'h3', 'h4', 'h5', 'h6',
]);
/** Kept as text only, without the tag. */
const UNWRAPPED = new Set(['div', 'span', 'section', 'center', 'font', 'big', 'u', 'bdi', 'time', 'data', 'mark', 'tt', 'ruby', 'rb', 'rt', 'rp', 'h1']);
const MATH = new Set([
  'math', 'mfrac', 'mi', 'mn', 'mo', 'mover', 'mpadded', 'mphantom', 'mrow', 'mspace', 'msqrt', 'mroot', 'mstyle', 'msub', 'msubsup', 'msup',
  'mtable', 'mtr', 'mtd', 'mtext', 'munder', 'munderover', 'mmultiscripts', 'mprescripts', 'none', 'semantics',
]);
const MATH_ATTRIBUTES = [
  'display', 'displaystyle', 'scriptlevel', 'mathvariant', 'stretchy', 'movablelimits', 'fence', 'separator', 'lspace', 'rspace',
  'width', 'height', 'depth', 'minsize', 'maxsize', 'linethickness', 'accent', 'accentunder', 'columnalign', 'columnspacing', 'rowspacing',
];
const DROPPED_CLASSES = new Set([
  'infobox', 'navbox', 'navbox-styles', 'navbar', 'vertical-navbox', 'sidebar', 'ambox', 'metadata', 'hatnote', 'noprint', 'reference', 'references',
  'mw-references-wrap', 'reflist', 'mw-editsection', 'mw-empty-elt', 'mw-cite-backlink', 'shortdescription', 'sistersitebox', 'side-box',
  'portalbox', 'portal-bar', 'Inline-Template', 'gallery', 'thumb', 'tmulti', 'toc', 'authority-control', 'geo-nondefault', 'sr-only', 'error',
]);
const DROPPED_SECTIONS = /^(references|notes|footnotes|citations|sources|bibliography|works cited|further reading|external links|notes and references|references and notes|explanatory notes)$/i;
const OTHER_NAMESPACE = /^(File|Image|Category|Help|Wikipedia|WP|Template|Portal|Special|Talk|User|User talk|Module|Draft|MediaWiki|TimedText|Book)\s*:/i;
const MAX_IMAGES = 20;
const MAX_DEPTH = 200;

export interface ReaderImage extends ImageLicence {
  url: string;
  width: number | null;
  height: number | null;
}

export interface ReaderSection {
  level: number;
  title: string;
  html: string;
}

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
const attribute = (node: Element, name: string) => node.attrs.find((entry) => entry.name === name)?.value ?? '';
const classes = (node: Element) => attribute(node, 'class').split(/\s+/);

function textOf(node: Node): string {
  if (tree.isTextNode(node)) return node.value;
  return tree.isElementNode(node) && !isDropped(node) ? node.childNodes.map(textOf).join('') : '';
}

function isDropped(node: Element) {
  return classes(node).some((name) => DROPPED_CLASSES.has(name)) || attribute(node, 'role') === 'navigation';
}

function find(node: Element, tag: string): Element | null {
  for (const child of node.childNodes) {
    if (!tree.isElementNode(child)) continue;
    const match = child.tagName === tag ? child : find(child, tag);
    if (match) return match;
  }
  return null;
}

function size(node: Element, name: string) {
  const value = attribute(node, name);
  return /^\d{1,4}$/.test(value) ? Number(value) : null;
}

/** Only pictures Wikimedia itself hosts. */
function wikimediaUrl(source: string) {
  const url = httpUrl(source);
  if (!url) return '';
  const { protocol, hostname } = new URL(url);
  return protocol === 'https:' && (hostname === 'wikimedia.org' || hostname.endsWith('.wikimedia.org')) ? url : '';
}

function decodeTitle(path: string) {
  try {
    return decodeURIComponent(path).replace(/_/g, ' ').trim();
  } catch {
    return '';
  }
}

function fileOf(figure: Element) {
  const link = find(figure, 'a');
  const href = link ? attribute(link, 'href') : '';
  return /^\/wiki\/File:/.test(href) ? decodeTitle(href.slice('/wiki/File:'.length)) : '';
}

class Renderer {
  words = 0;
  readonly images: Array<ReaderImage & { caption: string }> = [];
  constructor(private readonly licences: Map<string, ImageLicence>) {}

  render(nodes: Node[], depth = 0): string {
    return depth > MAX_DEPTH ? '' : nodes.map((node) => this.one(node, depth)).join('');
  }

  private one(node: Node, depth: number): string {
    if (tree.isTextNode(node)) {
      this.words += node.value.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
      return escape(node.value);
    }
    if (!tree.isElementNode(node) || isDropped(node)) return '';
    const tag = node.tagName;
    if (tag === 'math') return this.math(node, depth);
    if (classes(node).includes('mwe-math-element')) return this.formula(node, depth);
    if (tag === 'br' || tag === 'hr') return `<${tag}>`;
    if (tag === 'figure') return this.figure(node, depth);
    const inner = () => this.render(node.childNodes, depth + 1);
    if (tag === 'a') return this.link(node, inner());
    if (UNWRAPPED.has(tag)) return inner();
    if (!KEPT.has(tag)) return '';
    let attributes = '';
    if (tag === 'td' || tag === 'th') {
      for (const name of ['colspan', 'rowspan']) if (size(node, name)) attributes += ` ${name}="${size(node, name)}"`;
    }
    const html = inner();
    return html.trim() || tag === 'td' || tag === 'th' ? `<${tag}${attributes}>${html}</${tag}>` : '';
  }

  private link(node: Element, inner: string) {
    const href = attribute(node, 'href');
    if (href.startsWith('/wiki/')) {
      const title = decodeTitle(href.slice('/wiki/'.length).split(/[?#]/)[0]);
      if (!title || OTHER_NAMESPACE.test(title)) return inner;
      return `<a href="#article/${escape(encodeURIComponent(title))}" data-title="${escape(title)}">${inner}</a>`;
    }
    const url = /^(https?:)?\/\//i.test(href) ? httpUrl(href) : '';
    return url ? `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer nofollow">${inner}</a>` : inner;
  }

  /**
   * Formulas arrive as MathML. Inside one, only MathML tags and text come out:
   * HTML nested in MathML is what lets sanitised markup change meaning when it
   * is parsed again.
   */
  private math(node: Element, depth: number): string {
    if (!MATH.has(node.tagName) || depth > MAX_DEPTH) return '';
    let attributes = '';
    for (const name of MATH_ATTRIBUTES) {
      const value = attribute(node, name);
      if (/^[a-z0-9.+ -]{1,40}$/i.test(value)) attributes += ` ${name}="${value}"`;
    }
    const inner = node.childNodes.map((child) => {
      if (tree.isTextNode(child)) return escape(child.value);
      return tree.isElementNode(child) ? this.math(child, depth + 1) : '';
    }).join('');
    return `<${node.tagName}${attributes}>${inner}</${node.tagName}>`;
  }

  /** The older form: a wrapper with hidden MathML and a picture. */
  private formula(node: Element, depth: number) {
    const math = find(node, 'math');
    if (math) return this.math(math, depth);
    const image = find(node, 'img');
    const url = image ? wikimediaUrl(attribute(image, 'src')) : '';
    return url ? `<img class="formula" src="${escape(url)}" alt="${escape(attribute(image!, 'alt').slice(0, 1_000))}" loading="lazy">` : '';
  }

  /** A picture with no known free licence cannot be credited, so it is left out. */
  private figure(node: Element, depth: number) {
    const image = find(node, 'img');
    const licence = this.licences.get(fileOf(node));
    const url = image ? wikimediaUrl(attribute(image, 'src')) : '';
    if (!image || !licence || !url || this.images.length >= MAX_IMAGES) return '';
    const captionNode = find(node, 'figcaption');
    const words = this.words;
    const caption = captionNode ? this.render(captionNode.childNodes, depth + 1) : '';
    this.words = words;
    const captionText = captionNode ? textOf(captionNode).replace(/\s+/g, ' ').trim() : '';
    this.images.push({ url, width: size(image, 'width'), height: size(image, 'height'), ...licence, caption: captionText });
    const named = (href: string, label: string) => (
      href ? `<a href="${escape(href)}" target="_blank" rel="noopener noreferrer">${escape(label)}</a>` : escape(label)
    );
    const dimensions = ['width', 'height'].map((name) => (size(image, name) ? ` ${name}="${size(image, name)}"` : '')).join('');
    return `<figure><img src="${escape(url)}" alt="${escape(attribute(image, 'alt') || captionText)}"${dimensions} loading="lazy">`
      + `<figcaption>${caption} <small>${escape(licence.artist || licence.credit || 'See source')}, `
      + `${named(licence.licenseUrl, licence.license)} · ${named(licence.sourceUrl, 'source')}</small></figcaption></figure>`;
  }
}

function topLevel(html: string) {
  const root = parseFragment(html);
  const only = root.childNodes.filter(tree.isElementNode);
  const wrapper = only.find((node) => classes(node).includes('mw-parser-output'));
  return (wrapper ?? root).childNodes as Node[];
}

function headingOf(node: Node) {
  if (!tree.isElementNode(node)) return null;
  const heading = /^h[2-6]$/.test(node.tagName) ? node
    : classes(node).includes('mw-heading') ? node.childNodes.filter(tree.isElementNode).find((child) => /^h[2-6]$/.test(child.tagName)) : null;
  return heading ? { level: Number(heading.tagName[1]), title: textOf(heading).replace(/\s+/g, ' ').trim() } : null;
}

/** Splits the article at its headings, leaving out reference and link lists. */
function split(html: string) {
  const sections: Array<{ level: number; title: string; nodes: Node[] }> = [{ level: 1, title: '', nodes: [] }];
  let droppedLevel = 0;
  for (const node of topLevel(html)) {
    const heading = headingOf(node);
    if (!heading) {
      if (!droppedLevel) sections.at(-1)!.nodes.push(node);
      continue;
    }
    if (droppedLevel && heading.level > droppedLevel) continue;
    droppedLevel = DROPPED_SECTIONS.test(heading.title) ? heading.level : 0;
    if (!droppedLevel) sections.push({ ...heading, nodes: [] });
  }
  return sections;
}

/** Files whose licences renderArticle needs. */
export function filesIn(html: string) {
  const files: string[] = [];
  const walk = (node: Node) => {
    if (!tree.isElementNode(node) || isDropped(node)) return;
    if (node.tagName === 'figure') files.push(fileOf(node));
    else node.childNodes.forEach(walk);
  };
  split(html).forEach((section) => section.nodes.forEach(walk));
  return [...new Set(files.filter(Boolean))].slice(0, MAX_IMAGES);
}

export function renderArticle(html: string, licences: Map<string, ImageLicence>) {
  const renderer = new Renderer(licences);
  const rendered = split(html).map<ReaderSection>(({ level, title, nodes }) => ({ level, title, html: renderer.render(nodes).trim() }));
  // An empty section stays only when it introduces a subsection.
  const sections = rendered.filter((section, index) => section.html || (section.title && (rendered[index + 1]?.level ?? 0) > section.level));
  return { sections, images: renderer.images, words: renderer.words };
}
