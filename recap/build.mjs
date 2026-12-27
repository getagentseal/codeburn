import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { fillPage } from './fill.mjs'

const at = path => fileURLToPath(new URL(path, import.meta.url))
const read = path => readFileSync(at(path), 'utf8')
const base64 = (type, bytes) => `data:${type};base64,${Buffer.from(bytes).toString('base64')}`

// Without a width and a height some browsers draw an SVG tiny or not at all.
const sizedSvg = {
  name: 'sized-svg',
  setup({ onLoad }) {
    onLoad({ filter: /\.svg$/ }, ({ path }) => {
      const svg = readFileSync(path, 'utf8').trim()
      const [, width, height] = svg.match(/viewBox="[-\d.]+ [-\d.]+ ([\d.]+) ([\d.]+)"/)
      const hasSize = / width=/.test(svg.slice(0, svg.indexOf('>')))
      const contents = hasSize ? svg : svg.replace('<svg', `<svg width="${4 * width}" height="${4 * height}"`)
      return { contents: `export default ${JSON.stringify(base64('image/svg+xml', contents))}`, loader: 'js' }
    })
  },
}
async function bundle(entry, define = {}) {
  const { outputFiles } = await build({
    entryPoints: [at(entry)],
    bundle: true,
    minify: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    legalComments: 'none',
    loader: { '.png': 'dataurl', '.jpg': 'dataurl' },
    plugins: [sizedSvg],
    define,
  })
  return outputFiles[0].text
}

const { resolve } = createRequire(import.meta.url)
const font = letters => base64('font/woff2', readFileSync(resolve(`@fontsource-variable/geist/files/geist-${letters}-wght-normal.woff2`)))
const css = read('src/page/page.css').replace('__LATIN__', () => font('latin')).replace('__CYRILLIC__', () => font('cyrillic'))
const inPage = js => js.replaceAll('</script', '<\\/script')
function write(path, html) {
  mkdirSync(dirname(at(path)), { recursive: true })
  writeFileSync(at(path), html)
  console.log(path, Math.round(html.length / 1024), 'KB')
}

// The tracks are not in the repository. Without them the films are silent.
const tracks = readdirSync(at('music')).filter(file => file.endsWith('.mp3'))
const __TRACKS__ = JSON.stringify(Object.fromEntries(tracks.map(file => [file.replace('.mp3', ''), base64('audio/mpeg', readFileSync(at('music/' + file)))])))
const [main, people] = await Promise.all([bundle('src/page/main.ts', { __TRACKS__ }), bundle('fixtures/people.ts')])
const parts = { __CSS__: css, __JS__: inPage(main) }
const page = read('src/page/page.html').replace(/__(CSS|JS)__/g, name => parts[name])
const { PEOPLE } = await import(base64('text/javascript', people))

write('../dist/recap.html', page) // where the CLI looks for it
write('dist/sample.html', fillPage(page, PEOPLE.year))
if (process.argv.includes('--test')) {
  const stage = inPage(await bundle('test/browser/stage.ts'))
  write('dist/stage.html', `<!doctype html><meta charset="utf-8"><style>${css}</style><script type="module">${stage}</script>`)
}
