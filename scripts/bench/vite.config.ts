/** The tests' config with the React Compiler added, as `vite.config.ts` ships
 *  it: without it every component re-renders with its parent, and a render
 *  count says nothing about the app. */

import babel from '@rolldown/plugin-babel'
import {reactCompilerPreset} from '@vitejs/plugin-react'
import {mergeConfig} from 'vitest/config'
import base from '../../vitest.config.js'

const preset = reactCompilerPreset()

export default mergeConfig(base, {
  root: process.cwd(),
  plugins: [babel({
    // The preset compiles browser code only, and vite-node asks for server code.
    presets: [{...preset, rolldown: {...preset.rolldown, applyToEnvironmentHook: () => true}}],
  })],
})
