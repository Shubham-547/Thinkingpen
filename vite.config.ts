import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      // Emits deterministic build-meta.json and injects sp-build-id into dist/index.html
      // so active browser tabs can detect newly deployed releases and recover stale chunks safely.
      {
        name: 'scholarpress-build-meta',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(import.meta.dirname, 'dist');
          const indexPath = path.join(distDir, 'index.html');
          const assetsDir = path.join(distDir, 'assets');
          if (!fs.existsSync(indexPath) || !fs.existsSync(assetsDir)) {
            return;
          }
          const assetFiles = fs
            .readdirSync(assetsDir)
            .filter((name) => /\.(?:js|mjs|css)$/i.test(name))
            .sort();
          const buildId = crypto
            .createHash('sha256')
            .update(assetFiles.join('|'))
            .digest('hex')
            .slice(0, 12);

          let html = fs.readFileSync(indexPath, 'utf8');
          const metaTag = `<meta name="sp-build-id" content="${buildId}" />`;
          if (html.includes('name="sp-build-id"')) {
            html = html.replace(/<meta\s+name="sp-build-id"\s+content="[^"]*"\s*\/?>/i, metaTag);
          } else {
            html = html.replace('</head>', `    ${metaTag}\n  </head>`);
          }
          fs.writeFileSync(indexPath, html, 'utf8');

          const entryJsMatch = html.match(/<script[^>]+src="(\/assets\/[^"]+\.js)"/i);
          const entryCssMatch = html.match(/<link[^>]+href="(\/assets\/[^"]+\.css)"/i);
          const metaPayload = {
            buildId,
            builtAt: new Date().toISOString(),
            entryJs: entryJsMatch ? entryJsMatch[1] : null,
            entryCss: entryCssMatch ? entryCssMatch[1] : null,
            chunkCount: assetFiles.length,
          };
          fs.writeFileSync(
            path.join(distDir, 'build-meta.json'),
            JSON.stringify(metaPayload, null, 2),
            'utf8'
          );
        },
      },
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(import.meta.dirname, 'dist');
          const srcAssets = path.resolve(import.meta.dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    build: {
      manifest: true,
      rollupOptions: {
        output: {
          manualChunks(id: string) {
            if (id.includes('node_modules/firebase') || id.includes('node_modules/@firebase')) {
              return 'vendor-firebase';
            }
          },
        },
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
