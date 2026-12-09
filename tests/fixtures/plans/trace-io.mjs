// Preloaded by tests/cli-plans.test.ts: logs every path the process opens and every program, socket or fetch it starts.
import fs from 'node:fs'
import cp from 'node:child_process'
import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'

const fd = fs.openSync(process.env.CODEBURN_TEST_TRACE, 'a')
const log = (kind, target) => fs.writeSync(fd, JSON.stringify([kind, String(target)]) + '\n')

const PATH_FNS = ['access', 'appendFile', 'chmod', 'copyFile', 'cp', 'createReadStream', 'createWriteStream', 'exists', 'lstat', 'mkdir', 'open', 'opendir', 'readdir', 'readFile', 'readlink', 'rename', 'rm', 'rmdir', 'stat', 'statfs', 'truncate', 'unlink', 'utimes', 'watch', 'watchFile', 'writeFile']
function wrap(target, name) {
  const fn = target[name]
  if (typeof fn !== 'function') return
  target[name] = function (path, ...rest) { log('fs', path?.href ?? path); return fn.call(this, path, ...rest) }
}
for (const name of PATH_FNS) {
  wrap(fs, name)
  wrap(fs, `${name}Sync`)
  wrap(fs.promises, name)
}
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  const fn = cp[name]
  cp[name] = function (file, ...rest) { log('program', file); return fn.call(this, file, ...rest) }
}
for (const name of ['connect', 'createConnection']) {
  const fn = net[name]
  net[name] = function (...args) { log('socket', JSON.stringify(args[0])); return fn.apply(this, args) }
}
const fetch = globalThis.fetch
globalThis.fetch = function (input, ...rest) { log('fetch', input?.url ?? input); return fetch.call(this, input, ...rest) }
syncBuiltinESMExports()
