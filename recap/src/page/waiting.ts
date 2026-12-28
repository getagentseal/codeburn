import type { Language } from '../languages/language.js'
import type { RecapData, RecapReading, RecapState } from '../types.js'
import { $ } from './dom.js'
import { logoOf } from './logos.js'

const EVERY_MS = 400
/** One answer can get lost; after this many the command has ended. */
const LOST = 3

const pause = () => new Promise(resolve => setTimeout(resolve, EVERY_MS))

function toolRow({ id, name, isRead }: RecapReading['tools'][number]) {
  const row = document.createElement('li')
  row.classList.toggle('read', isRead)
  const src = logoOf(id)?.light
  row.append(src ? Object.assign(new Image(), { src, alt: '' }) : Object.assign(document.createElement('b'), { textContent: name[0], ariaHidden: 'true' }), name)
  return row
}
function createBar({ page: { wait, tab }, bytes, percent: percentOf }: Language) {
  let furthest = 0
  return (reading: RecapReading) => {
    const { done, total, tools } = reading
    const readTools = tools.filter(tool => tool.isRead).length
    // The history is looked through more than once, but for the person it only goes forward.
    furthest = Math.max(furthest, total ? done / total : readTools / (tools.length || 1))
    const isReading = total > 0 && done < total
    const reached = Math.floor(100 * furthest)
    const percent = percentOf(reached)
    $('#wait i').style.width = `${reached}%`
    $('#far').textContent = percent
    $('#what').textContent = isReading ? wait.read(bytes(done), bytes(total)) : furthest < 1 ? wait.opening : wait.finishing
    $('#found').replaceChildren(...tools.map(toolRow))
    document.title = `${percent} · ${tab}`
  }
}
function end([title, why]: string[]) {
  $('#wait h1').textContent = title
  $('#wait p').textContent = why
  $('#wait').classList.add('over')
}

/** Shows how far the command is until it has the recap. That is null when there is nothing to show; the page says why. */
export async function waitForRecap(language: Language): Promise<{ recap: RecapData | null; away?: string[] }> {
  const show = createBar(language)
  const { wait } = language.page
  document.title = language.page.tab
  $('#wait h1').textContent = wait.title
  $('#wait p').textContent = wait.why
  $('#what').textContent = wait.looking
  $('#wait').hidden = false
  for (let lost = 0; lost < LOST; await pause()) {
    const state: RecapState | null = await fetch('/state').then(answer => answer.json()).catch(() => null)
    if (!state) lost++
    else if ('reading' in state) {
      lost = 0
      show(state.reading)
    } else {
      if (state.recap) $('#wait').hidden = true
      else end(state.away ? [wait.empty[0]!, language.page.away(state.away)] : wait.empty)
      return state
    }
  }
  end(wait.stopped)
  return { recap: null }
}
