import {dirname, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import react from '@vitejs/plugin-react'
import {defineConfig} from 'vitest/config'

const configDir = dirname(fileURLToPath(import.meta.url))

/** `@/` is the real app source, not the declaration-only kernel stubs the
 *  typecheck uses, so `test/integration` can run the dialogs over a real Repo.
 *  Those files import the app's test harness, which the stubs do not declare,
 *  so `tsconfig.json` leaves them out. */
export default defineConfig({
  plugins: [react()],
  // The app source and its installs sit above this package.
  server: {fs: {strict: false}},
  test: {
    environment: 'node',
    include: ['test/**/*.test.{ts,tsx}'],
    setupFiles: [resolve(configDir, '../../src/test/setup.ts')],
    // Node's own localStorage global hides the DOM environment's (see the root config).
    execArgv: ['--no-experimental-webstorage'],
  },
  resolve: {
    alias: {
      '@': resolve(configDir, '../../src'),
    },
  },
})
