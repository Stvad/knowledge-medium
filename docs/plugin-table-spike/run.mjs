import {createRequire} from 'node:module'; import http from 'node:http'; import {readFileSync, existsSync, statSync} from 'node:fs'; import path from 'node:path'
import {transformWithOxc, moduleRunnerTransform} from 'vite'
const {chromium} = createRequire(process.cwd() + '/package.json')('playwright')
const types = {'.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.webmanifest': 'application/json'}
const serve = dir => new Promise(r => { const s = http.createServer((q, a) => { let p = path.join(dir, decodeURIComponent(new URL(q.url, 'http://x').pathname)); if (p.endsWith('/')) p += 'index.html'; if (!existsSync(p) || statSync(p).isDirectory()) { a.writeHead(404); return a.end() } a.writeHead(200, {'content-type': types[path.extname(p)] ?? 'application/octet-stream', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-embedder-policy': 'credentialless'}); a.end(readFileSync(p)) }).listen(0, '127.0.0.1', () => r({s, url: `http://localhost:${s.address().port}/`})) })
// the user's one-line change, compiled to the table's format
const src = readFileSync('src/plugins/todo/index.tsx', 'utf8').replace(' line-through', ' MY-VERSION'); if (!src.includes('MY-VERSION')) throw 1
const js = (await transformWithOxc(src, 'index.tsx', {jsx: {runtime: 'automatic'}})).code
const f = (await moduleRunnerTransform(js, null, 'index.tsx', js)).code.replace(/await __vite_ssr_import__\("([^"]+)"[^\n]*\);/g, (_, s) => s.startsWith('.') ? `__req("@/plugins/todo/${s.slice(2).replace(/\.tsx?$/, '.js')}");` : `__ext[${JSON.stringify(s)}];`).replaceAll('__vite_ssr_exportName__(', '__exp(')
const good = `globalThis.__kmForks={"@/plugins/todo/index.js":(__req,__ext,__exp)=>{${f}\n}}`
const bad = `globalThis.__kmForks={"@/plugins/todo/index.js":()=>{throw new Error("broken fork")}}`
const pw = createRequire(process.cwd() + '/package.json')('playwright'); const b = process.env.WEBKIT ? await pw.webkit.launch({executablePath: process.env.WEBKIT}) : await chromium.launch()
const boot = async (label, dir, init) => {
  const {s, url} = await serve(dir); const times = []; let note = ''
  for (let i = 0; i < (process.env.N ?? 6); i++) {
    const c = await b.newContext({serviceWorkers: 'block'}); const p = await c.newPage(); const errs = []
    p.on('pageerror', e => errs.push(e.message)); if (init) await p.addInitScript(init)
    await p.addInitScript(() => localStorage.setItem('ftm.localOnly', 'true'))
    const t = Date.now(); await p.goto(url)
    await p.waitForSelector('input, button', {timeout: 20000}).catch(() => {})
    times.push(Date.now() - t)
    if (i === 0) { const inp = p.locator('input').first(); if (await inp.count()) { await inp.fill('spike'); await inp.press('Enter') } await p.waitForSelector('[data-block-id]', {timeout: 30000}).catch(() => {}); await p.waitForTimeout(2500)
      await p.evaluate(async () => { const m = await import('@/plugins/todo/index.js'); const repo = window.__omniliner.repo; const id = [...document.querySelectorAll('[data-block-id]')].at(-1).dataset.blockId; const bl = repo.block(id); await bl.load?.(); await m.cycleTodoState(bl); await m.cycleTodoState(bl) }).catch(e => errs.push('drive: ' + e.message)); await p.waitForTimeout(1500)
      const st = await p.evaluate(async () => { let viaUrl; try { const m = await import('@/plugins/todo/index.js'); viaUrl = typeof m.todoPlugin } catch (e) { viaUrl = String(e) }
        return {blocks: document.querySelectorAll('[data-block-id]').length, mine: globalThis.__kmForksUsed, modules: globalThis.__kmTable?.mods.size, extImport: viaUrl, myClass: document.querySelectorAll('[class*="MY-VERSION"]').length, struck: document.querySelectorAll('.line-through').length, checkboxes: document.querySelectorAll('input[type=checkbox]').length} })
      note = JSON.stringify(st) + ' errors:' + JSON.stringify(errs.slice(0, 3)); await p.screenshot({path: `docs/plugin-table-spike/${label}.png`}) }
    await c.close()
  }
  s.close(); console.log(label, 'login ms', times.join(' '), note)
}
await boot('normal', 'dist'); await boot('table', 'docs/plugin-table-spike/dist'); await boot('fork', 'docs/plugin-table-spike/dist', good); await boot('broken', 'docs/plugin-table-spike/dist', bad)
await b.close()
