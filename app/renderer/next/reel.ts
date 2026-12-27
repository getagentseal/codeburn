import { reducedMotion } from '../lib/motion'

const WAIT_MS = 260
const PX_PER_SECOND = 85
/** What a cut name belongs to: pointing anywhere at it lets the name slide. */
const HOLDERS = '.cb-row, .cb-setting, .cb-chip, .cb-option, .cb-areas button, .cb-stop, .cb-plan, .cb-figures > div, .cb-legend li, .cb-plans-tool, .cb-plans-budget, tr'

type Slide = { name: HTMLElement; frame: number }

const isCut = (el: HTMLElement) => el.scrollWidth > el.clientWidth + 1

/** A name that is cut off slides to its end while the pointer or the keyboard is
 *  on it. Returns the way to stop. */
export function installReel(root: Document = document): () => void {
  let on: Slide | null = null
  let wait = 0

  const slide = (run: Slide, to: number, ms: number, done?: () => void) => {
    cancelAnimationFrame(run.frame)
    const { name } = run
    const from = name.scrollLeft
    const end = name.scrollWidth - name.clientWidth
    let start = 0
    const step = (now: number) => {
      start ||= now
      const k = Math.min(1, (now - start) / ms)
      const at = from + (to - from) * (1 - Math.cos(Math.PI * k)) / 2
      name.scrollLeft = at
      name.style.setProperty('--m0', at > 1 ? '0' : '1')
      name.style.setProperty('--m1', at < end - 1 ? '0' : '1')
      if (k < 1) run.frame = requestAnimationFrame(step)
      else done?.()
    }
    run.frame = requestAnimationFrame(step)
  }

  const settle = (name: HTMLElement) => {
    name.classList.remove('cb-reel')
    name.style.removeProperty('--m0')
    name.style.removeProperty('--m1')
  }

  const stop = () => {
    window.clearTimeout(wait)
    const run = on
    on = null
    if (run?.name.classList.contains('cb-reel')) slide(run, 0, 280, () => { if (on?.name !== run.name) settle(run.name) })
  }

  const start = (target: EventTarget | null) => {
    const el = target instanceof Element ? target : null
    if (el && on?.name.contains(el)) return
    const holder = el?.closest('.cb') ? el.closest(HOLDERS) : null
    if (on && holder?.contains(on.name) && !el?.closest('.cb-cut')) return
    const own = el?.closest('.cb') ? el.closest<HTMLElement>('.cb-cut') : null
    const name = own && isCut(own) ? own : [...holder?.querySelectorAll<HTMLElement>('.cb-cut') ?? []].find(isCut)
    if (name && name === on?.name) return
    stop()
    if (!name) return
    // Without motion the whole name shows in a tooltip instead.
    if (reducedMotion()) { name.title = name.textContent ?? ''; return }
    const run: Slide = { name, frame: 0 }
    on = run
    wait = window.setTimeout(() => {
      name.classList.add('cb-reel')
      const far = name.scrollWidth - name.clientWidth
      slide(run, far, Math.min(12_000, Math.max(450, far / PX_PER_SECOND * 1000)))
    }, WAIT_MS)
  }

  const onPointer = (event: PointerEvent) => { if (event.pointerType !== 'touch') start(event.target) }
  const onFocus = (event: FocusEvent) => { if (event.target instanceof Element && event.target.matches(':focus-visible')) start(event.target) }
  root.addEventListener('pointerover', onPointer)
  root.documentElement.addEventListener('pointerleave', stop)
  root.addEventListener('focusin', onFocus)
  root.addEventListener('focusout', stop)
  return () => {
    root.removeEventListener('pointerover', onPointer)
    root.documentElement.removeEventListener('pointerleave', stop)
    root.removeEventListener('focusin', onFocus)
    root.removeEventListener('focusout', stop)
    window.clearTimeout(wait)
    if (on) { cancelAnimationFrame(on.frame); on.name.scrollLeft = 0; settle(on.name) }
  }
}
