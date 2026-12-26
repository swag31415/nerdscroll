/**
 * Builds the static app into dist/: hashed script and styles, the page that loads
 * them, and a service worker that knows every file it must keep for offline use.
 */
import { cp, mkdir, rm } from 'node:fs/promises';
import { watch } from 'node:fs';
import { join } from 'node:path';

const root = import.meta.dir;
const dist = join(root, 'dist');

async function build() {
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });
  await cp(join(root, 'public'), dist, { recursive: true });

  const app = await Bun.build({
    entrypoints: [join(root, 'src/main.tsx'), join(root, 'src/styles.css')],
    outdir: join(dist, 'assets'),
    naming: '[name]-[hash].[ext]',
    external: ['/fonts/*'],
    target: 'browser',
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const file = (extension: string) => `/assets/${app.outputs.find(({ path }) => path.endsWith(extension))!.path.split('/').at(-1)}`;
  const script = file('.js');
  const styles = file('.css');

  const html = (await Bun.file(join(root, 'src/index.html')).text()).replace('%STYLES%', styles).replace('%SCRIPT%', script);
  await Bun.write(join(dist, 'index.html'), html);

  // Latin fonts only: the rest are fetched, and then kept, when an article needs them.
  const shell = [
    '/', script, styles, '/manifest.webmanifest', '/img/mascot.png', '/icons/mark-96.png', '/icons/favicon-48.png',
    ...['archivo-latin-wdth-normal', 'archivo-latin-wdth-italic', 'literata-latin-opsz-normal', 'jetbrains-mono-latin-wght-normal'].map((name) => `/fonts/${name}.woff2`),
  ];
  const version = Bun.hash(html + (await Promise.all(shell.slice(3).map(async (path) => Bun.hash(await Bun.file(join(dist, path)).arrayBuffer())))).join()).toString(36);
  await Bun.build({
    entrypoints: [join(root, 'src/sw.ts')],
    outdir: dist,
    target: 'browser',
    minify: true,
    define: { SHELL: JSON.stringify(shell), VERSION: JSON.stringify(version) },
  });
  console.log(`Built ${script} and ${styles}, version ${version}`);
}

await build();

if (process.argv.includes('--watch')) {
  let timer: Timer | undefined;
  for (const folder of ['src', 'public']) {
    watch(join(root, folder), { recursive: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(() => build().catch(console.error), 100);
    });
  }
}
