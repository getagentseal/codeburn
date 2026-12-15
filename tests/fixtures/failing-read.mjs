import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { Transform, pipeline } from 'node:stream'

// Makes reads of one named file fail after their first chunk, so a test can
// see a read that stops part way through.
const target = process.env.STORE_TEST_FAIL_READ
if (target) {
  const real = fs.createReadStream
  fs.createReadStream = function (path, options) {
    const stream = real.call(this, path, options)
    if (!String(path).endsWith(target)) return stream
    let chunks = 0
    const failing = new Transform({
      transform(chunk, _encoding, callback) {
        if (chunks++ > 0) callback(Object.assign(new Error('injected read error'), { code: 'EIO' }))
        else callback(null, chunk)
      },
    })
    return pipeline(stream, failing, () => {})
  }
  syncBuiltinESMExports()
}
