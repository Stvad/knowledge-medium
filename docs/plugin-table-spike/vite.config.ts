// @ts-nocheck
import base from '../../vite.config'
import path from 'node:path'
import {pluginTable} from './plugin'
const root = path.resolve(import.meta.dirname, '../..')
export default (env: any) => { const c: any = (base as any)(env); const stats = {files: 0, pluginEdges: 0}; c.root = root; c.plugins.push(pluginTable(root, stats), {name: 's', closeBundle() { console.log('table stats', stats) }}); c.build.outDir = path.join(root, 'docs/plugin-table-spike/dist'); c.build.emptyOutDir = true; return c }
