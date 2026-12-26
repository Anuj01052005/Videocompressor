import { defineConfig } from 'vite';

// Relative base so the build works on GitHub Pages under /<repo>/.
// The worker and lazily loaded code keep the same file names in every version:
// an app left open on the phone across an update still finds them (with hashed
// names the old ones are gone after a deploy and the compressor fails to start).
const stable = { entryFileNames: 'assets/[name].js', chunkFileNames: 'assets/[name].js' };
export default defineConfig({
  base: './',
  worker: { format: 'es', rollupOptions: { output: stable } },
  build: {
    target: 'es2022',
    // The stylesheet keeps its name too, so an old open copy never asks for a file a deploy removed.
    rollupOptions: { output: { chunkFileNames: 'assets/[name].js', assetFileNames: 'assets/[name][extname]' } },
  },
});
