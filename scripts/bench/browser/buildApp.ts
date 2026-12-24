/** `node buildApp.ts <outDir>`: the app's production build, without the
 *  machine's env files. A process of its own because the bench runs under
 *  vite-node, whose `NODE_ENV` would select development React. */

import {build} from 'vite'

const [outDir] = process.argv.slice(2)
if (!outDir) throw new Error('Usage: node buildApp.ts <outDir>')

await build({
  envFile: false,
  logLevel: 'error',
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
    reportCompressedSize: false,
    // Component and function names, for the render counts and CPU profiles.
    rollupOptions: {output: {keepNames: true}},
  },
})
