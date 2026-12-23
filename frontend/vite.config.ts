import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { zipSync } from 'fflate';

// Ship the same reviewed sources in the downloadable extension and bookmark.
function downloads(): Plugin {
  const names = [
    'manifest.json',
    'icons/icon-16.png',
    'icons/icon-48.png',
    'icons/icon-128.png',
    'popup.html',
    'popup.css',
    'popup.js',
    'license.js',
    'entitlements.js',
    'export.js',
    'task.js',
    'archive.js',
    'content/floating-dock.js',
    'content/selection.js',
    'theme.css',
    'workbench.js',
    'print.html',
    'print.js',
    'adapters/schema.js',
    'adapters/dom.js',
    'adapters/gemini.js',
    'adapters/tree.js',
    'adapters/upstream.js',
    'adapters/chatgpt.js',
    'popup-html.js',
    'action.js',
    'audit.js',
    'page.js',
    'archive-worker.js',
    'branches.js',
    'trace.html',
    'trace.js',
    'trace-store.js',
    'media.js',
    'live.js',
    'route.json',
    'lineage.js',
    'verify-trace.js',
    'bundle.js',
    'recovery.js',
    'checkpoints.js',
    'start-audit.js',
    'scan.js',
    'reader.js',
    'handoff.js',
    'handoff-worker.js',
    'inspect.html',
    'inspect.css',
    'inspect.js',
  ];
  function assets() {
    const files = Object.fromEntries(
      names.map((name) => [
        name,
        readFileSync(fileURLToPath(new URL('../extension/' + name, import.meta.url))),
      ]),
    );
    return new Map([
      ['/threadpick-extension.zip', zipSync(files, { level: 8 })],
      ['/bookmark.js', new Uint8Array(files['scan.js'])],
    ]);
  }
  return {
    name: 'threadpick-downloads',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url?.split('?')[0];
        if (url !== '/bookmark.js' && url !== '/threadpick-extension.zip') return next();
        res.setHeader(
          'Content-Type',
          url.endsWith('zip') ? 'application/zip' : 'text/javascript; charset=utf-8',
        );
        res.end(assets().get(url));
      });
    },
    generateBundle() {
      for (const [path, source] of assets())
        this.emitFile({ type: 'asset', fileName: path.slice(1), source });
    },
  };
}
const backend = { target: 'http://127.0.0.1:8787', changeOrigin: false };
const proxy = { '/api': backend, '/healthz': backend };
export default defineConfig({
  plugins: [react(), downloads()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy,
    fs: {
      allow: [
        fileURLToPath(new URL('.', import.meta.url)),
        fileURLToPath(new URL('../extension/', import.meta.url)),
      ],
    },
  },
  preview: { host: '127.0.0.1', port: 4173, strictPort: true, proxy },
  build: { target: 'es2022' },
});
