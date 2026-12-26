import { desktop } from './desktop.mjs'
import { drawing } from './drawing.mjs'
import { phone } from './phone.mjs'
import { places } from './places.mjs'
import { waiting } from './waiting.mjs'

// node test/browser/run.mjs [folder]: with a folder it also saves the cards of all invented people.
const results = await Promise.all([drawing(process.argv[2]), places(), phone(), desktop(), waiting()])
const failed = results.reduce((sum, n) => sum + n, 0)
console.log('failed:', failed)
process.exitCode = failed ? 1 : 0
