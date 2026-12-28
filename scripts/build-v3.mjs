import { mkdirSync, statSync } from 'node:fs'
import { resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const outDir = resolve(root, 'dist')
mkdirSync(resolve(outDir, 'contracts'), { recursive: true })
mkdirSync(resolve(outDir, 'server'), { recursive: true })
mkdirSync(resolve(outDir, 'client'), { recursive: true })

const clientExternals = ['react', 'react-dom', 'react/jsx-runtime', '@deepseek-ai/*']
const serverExternals = ['ws', 'mdast-util-from-markdown', 'node:*']

const jobs = [
  {
    label: 'contracts',
    outfile: resolve(outDir, 'contracts/index.js'),
    options: {
      entryPoints: [resolve(root, 'src/contracts/index.ts')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node24',
      outfile: resolve(outDir, 'contracts/index.js'),
      sourcemap: false,
      minify: false,
      legalComments: 'none',
    },
  },
  {
    label: 'server',
    outfile: resolve(outDir, 'server/index.js'),
    options: {
      entryPoints: [resolve(root, 'src/index.ts')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node24',
      outfile: resolve(outDir, 'server/index.js'),
      external: serverExternals,
      sourcemap: false,
      // Keep identifiers, stack frame names and syntax intact. Bound generated
      // lines so a production traceback still points to a small piece of code.
      minifyWhitespace: true,
      lineLimit: 140,
      legalComments: 'none',
    },
  },
  {
    label: 'client/entry',
    outfile: resolve(outDir, 'client/entry.js'),
    options: {
      entryPoints: [resolve(root, 'src/web/entry.tsx')],
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      target: 'es2024',
      outfile: resolve(outDir, 'client/entry.js'),
      external: clientExternals,
      jsx: 'automatic',
      minify: true,
      legalComments: 'none',
      banner: {
        js: "window.__ModuleLoader__.load({id:'dsh-channel-octo',factory:function(require){var module={exports:{}};var exports=module.exports;",
      },
      footer: {
        js: 'return module.exports;}});',
      },
    },
  },
  {
    label: 'client/studio',
    outfile: resolve(outDir, 'client/studio.js'),
    options: {
      entryPoints: [resolve(root, 'src/web/studio.tsx')],
      bundle: true,
      format: 'cjs',
      platform: 'browser',
      target: 'es2024',
      outfile: resolve(outDir, 'client/studio.js'),
      // The gateway already serves Studio as UTF-8. Keep localized strings
      // in that encoding rather than expanding each character into an escape.
      charset: 'utf8',
      external: clientExternals,
      jsx: 'automatic',
      minify: true,
      legalComments: 'none',
      banner: {
        js: 'export function __loadStudio(require){var module={exports:{}};var exports=module.exports;',
      },
      footer: {
        js: 'return module.exports;}',
      },
    },
  },
]

for (const job of jobs) {
  await build(job.options)
}

const outputs = [
  resolve(outDir, 'contracts/index.js'),
  resolve(outDir, 'server/index.js'),
  resolve(outDir, 'client/entry.js'),
  resolve(outDir, 'client/studio.js'),
  resolve(outDir, 'client/studio.css'),
]

console.log('build-v3 artifacts:')
for (const file of outputs) {
  const bytes = statSync(file).size
  console.log(`  - ${relative(root, file).replaceAll('\\', '/').padEnd(28)} ${(bytes / 1024).toFixed(2).padStart(7)} KB (${bytes} bytes)`)
}
