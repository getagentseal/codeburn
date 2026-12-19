import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const CLI_STAGE_ENTRIES = [
  'cli.js',
  'main.js',
  'parse-worker.js',
  'archive/cli.js',
  'archive/worker.js',
  'shadow/build-child.js',
  'shadow/sample-worker.js',
]

const BUNDLE_REFERENCES = [
  { file: 'archive/cli.js', text: '../archive/worker.js' },
  { file: 'shadow/build-child.js', text: '../archive/worker.js' },
  { file: 'main.js', text: './shadow/build-child.js' },
  { file: 'main.js', text: './shadow/sample-worker.js' },
  { file: 'main.js', text: './archive/worker.js' },
]

export function assertCliArtifacts(dist, staged = undefined) {
  const locations = [{ name: 'dist', path: dist }]
  if (staged !== undefined) locations.push({ name: 'staged', path: staged })
  const missing = []
  for (const location of locations) {
    for (const file of CLI_STAGE_ENTRIES) {
      if (!existsSync(resolve(location.path, file))) missing.push(`${location.name}/${file}`)
    }
    for (const reference of BUNDLE_REFERENCES) {
      const path = resolve(location.path, reference.file)
      if (existsSync(path) && !readFileSync(path, 'utf8').includes(reference.text)) {
        missing.push(`${location.name}/${reference.file} (${reference.text})`)
      }
    }
  }
  if (missing.length) throw new Error(`stage-cli: missing runtime artifacts: ${missing.join(', ')}`)
  return locations.length * CLI_STAGE_ENTRIES.length
}

export function stageCliFiles(dist, stagedDist) {
  for (const file of CLI_STAGE_ENTRIES) {
    if (!existsSync(join(dist, file))) throw new Error(`stage-cli: ${join(dist, file)} is missing — build the root CLI first`)
  }
  mkdirSync(stagedDist, { recursive: true })
  for (const file of CLI_STAGE_ENTRIES) {
    const target = join(stagedDist, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(dist, file), target)
  }
  assertCliArtifacts(dist, stagedDist)
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const [dist, staged] = process.argv.slice(2)
  if (!dist) throw new Error('Usage: node scripts/check-cli-artifacts.mjs <dist> [staged]')
  assertCliArtifacts(dist, staged)
  console.log(`stage-cli: verified ${CLI_STAGE_ENTRIES.length} runtime artifacts${staged ? ' in dist and staged copy' : ''}`)
}
