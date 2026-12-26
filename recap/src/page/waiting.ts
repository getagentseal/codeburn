import type { RecapData, RecapReading, RecapState } from '../types.js'
import { $ } from './dom.js'
import { logoOf } from './logos.js'

const EVERY_MS = 400
/** One answer can get lost; after this many the command has ended. */
const LOST = 3

const size = (bytes: number) => (bytes < 1e9 ? `${Math.round(bytes / 1e6)} MB` : `${(bytes / 1e9).toFixed(1)} GB`)
const pause = () => new Promise(resolve => setTimeout(resolve, EVERY_MS))

function toolRow({ id, name, isRead }: RecapReading['tools'][number]) {
  const row = document.createElement('li')
  row.classList.toggle('read', isRead)
  const src = logoOf(id)?.light
  row.append(src ? Object.assign(new Image(), { src, alt: '' }) : Object.assign(document.createElement('b'), { textContent: name[0], ariaHidden: 'true' }), name)
  return row
}
function createBar() {
  let furthest = 0
  return (reading: RecapReading) => {
    const { done, total, tools } = reading
    const readTools = tools.filter(tool => tool.isRead).length
    // The history is looked through more than once, but for the person it only goes forward.
    furthest = Math.max(furthest, total ? done / total : readTools / (tools.length || 1))
    const isReading = total > 0 && done < total
    const percent = `${Math.floor(100 * furthest)}%`
    $('#wait i').style.width = percent
    $('#far').textContent = percent
    $('#what').textContent = isReading ? `${size(done)} of ${size(total)} read` : furthest < 1 ? 'Opening your history' : 'Putting it together'
    $('#found').replaceChildren(...tools.map(toolRow))
    document.title = `${percent} · Your recap`
  }
}
function end(title: string, why: string) {
  $('#wait h1').textContent = title
  $('#wait p').textContent = why
  $('#wait').classList.add('over')
}

/** Shows how far the command is until it has the recap. Null when there is nothing to show; the page says why. */
export async function waitForRecap(): Promise<RecapData | null> {
  const show = createBar()
  $('#wait').hidden = false
  for (let lost = 0; lost < LOST; await pause()) {
    const state: RecapState | null = await fetch('/state').then(answer => answer.json()).catch(() => null)
    if (!state) lost++
    else if ('reading' in state) {
      lost = 0
      show(state.reading)
    } else {
      if (state.recap) $('#wait').hidden = true
      else end('Nothing to look back on yet', 'There was no AI coding in the last 30 days. Run “codeburn doctor” to see which tools CodeBurn finds.')
      return state.recap
    }
  }
  end('CodeBurn has stopped', 'Start “npx codeburn recap” again in your terminal. What it has read so far is saved.')
  return null
}
