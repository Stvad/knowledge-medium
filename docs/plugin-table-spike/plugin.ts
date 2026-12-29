// @ts-nocheck — a throwaway spike, not production code. See README.md.
import {moduleRunnerTransform, type Plugin} from 'vite'
import path from 'node:path'
const F = '\0factory:'
const TABLE = '\0plugin-table'
export const pluginTable = (root: string, stats: Record<string, number>): Plugin => {
  const dir = path.join(root, 'src/plugins') + '/'
  const clean = (id: string) => id.split('?')[0]
  const isPlugin = (id: string) => clean(id).startsWith(dir) && !id.includes('?') && /\.(tsx?|js)$/.test(id)
  const key = (id: string) => '@/plugins/' + clean(id).slice(dir.length).replace(/\.(tsx?|js)$/, '.js')
  const factories = new Map<string, string>()
  return {
    name: 'plugin-table', enforce: 'post', apply: 'build',
    resolveId(id) { if (id === TABLE || id.startsWith(F)) return id },
    async load(id) {
      if (id === TABLE) return `
        const defs = new Map(), mods = new Map(), forks = globalThis.__kmForks ?? {}
        export const define = (k, f, ext) => { defs.set(k, {f, ext}) }
        export const require = k => {
          let m = mods.get(k); if (m) return m
          m = Object.create(null); mods.set(k, m)
          const {f, ext} = defs.get(k)
          const run = g => g(require, ext, (n, get) => Object.defineProperty(m, n, {enumerable: true, configurable: true, get}))
          const fork = forks[k]
          if (fork) { try { run(fork); (globalThis.__kmForksUsed ??= []).push(k); return m } catch (e) { console.warn('fork failed, using the built-in', k, e); for (const n of Object.keys(m)) delete m[n] } }
          run(f); return m
        }
        globalThis.__kmTable = {defs, mods}`
      if (id.startsWith(F)) { const real = id.slice(F.length, -3); if (!factories.has(real)) await this.load({id: real}); return {code: factories.get(real)!, moduleType: 'js'} as never }
    },
    async transform(code, id) {
      if (!isPlugin(id)) return
      const ast = this.parse(code) as any
      const named = new Map<string, Set<string>>(), ns = new Set<string>(), names: string[] = [], side = new Set<string>()
      const add = (s: string, n: string) => { if (!named.has(s)) named.set(s, new Set()); named.get(s)!.add(n) }
      const id_ = (x: any) => x.name ?? x.value
      const pat = (p: any): void => { if (p.type === 'Identifier') names.push(p.name); else if (p.type === 'ObjectPattern') p.properties.forEach((q: any) => pat(q.value ?? q.argument)); else if (p.type === 'ArrayPattern') p.elements.forEach((q: any) => q && pat(q)); else if (p.type === 'AssignmentPattern') pat(p.left) }
      for (const s of ast.body) {
        if (s.type === 'ImportDeclaration') { if (!s.specifiers.length) side.add(s.source.value); for (const p of s.specifiers) p.type === 'ImportNamespaceSpecifier' ? ns.add(s.source.value) : add(s.source.value, p.type === 'ImportDefaultSpecifier' ? 'default' : id_(p.imported)) }
        else if (s.type === 'ExportNamedDeclaration') { for (const p of s.specifiers) { names.push(id_(p.exported)); if (s.source) add(s.source.value, id_(p.local)) } if (s.declaration) s.declaration.declarations ? s.declaration.declarations.forEach((d: any) => pat(d.id)) : names.push(s.declaration.id.name) }
        else if (s.type === 'ExportDefaultDeclaration') names.push('default')
        else if (s.type === 'ExportAllDeclaration') throw new Error('export * in ' + id)
      }
      const r = (await moduleRunnerTransform(code, null, id, code))!
      let head = `import {define} from ${JSON.stringify(TABLE)}\n`, ext = '', n = 0
      const edge = new Map<string, string>()
      for (const s of new Set([...named.keys(), ...ns, ...side])) {
        const t = await this.resolve(s, id)
        const from = JSON.stringify(s.startsWith('.') && t ? t.id : s)
        if (t && isPlugin(t.id)) { edge.set(s, key(t.id)); head += `import ${JSON.stringify(F + t.id + '.js')}\n`; stats.pluginEdges++; continue }
        if (side.has(s) && !named.has(s) && !ns.has(s)) { head += `import ${from}\n`; ext += `${JSON.stringify(s)}: {},`; continue }
        if (ns.has(s)) { head += `import * as __x${n} from ${from}\n`; ext += `${JSON.stringify(s)}: __x${n},`; n++; continue }
        const ls = [...named.get(s)!].map((x, i) => [x, `__x${n}_${i}`]); n++
        head += `import {${ls.map(([a, b]) => `${a} as ${b}`).join(', ')}} from ${from}\n`
        ext += `${JSON.stringify(s)}: {${ls.map(([a, b]) => `get ${JSON.stringify(a)}() { return ${b} }`).join(', ')}},`
      }
      let body = r.code.replace(/await __vite_ssr_import__\(("(?:[^"\\]|\\.)*")[^\n]*\);/g, (_, q) => { const s = JSON.parse(q); return edge.has(s) ? `__req(${JSON.stringify(edge.get(s))});` : `__ext[${q}];` })
        .replaceAll('__vite_ssr_import_meta__', 'import.meta').replaceAll('__vite_ssr_exportName__(', '__exp(')
      for (const d of r.dynamicDeps ?? []) { const t = await this.resolve(d, id); body = body.replace(new RegExp(`__vite_ssr_dynamic_import__\\((['"\`])${d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1`), t && d.startsWith('.') ? `import(${JSON.stringify(t.id)}` : `import(${JSON.stringify(d)}`) }
      body = body.replaceAll('__vite_ssr_dynamic_import__(', 'import(')
      factories.set(id, `${head}define(${JSON.stringify(key(id))}, (__req, __ext, __exp) => {\n${body}\n}, {${ext}})\n`); stats.files++
      const u = [...new Set(names)]
      return {code: `import ${JSON.stringify(F + id + '.js')}\nimport {require as __r} from ${JSON.stringify(TABLE)}\nconst __m = __r(${JSON.stringify(key(id))})\n${u.map((x, i) => `const __e${i} = __m[${JSON.stringify(x)}]`).join('\n')}\nexport {${u.map((x, i) => `__e${i} as ${x}`).join(', ')}}\n`, map: {mappings: ''}, moduleSideEffects: true} as never
    },
  }
}
