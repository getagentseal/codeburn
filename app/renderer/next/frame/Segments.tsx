import { useLayoutEffect, useRef } from 'react'

/** One of a few choices. A knob slides under the chosen one; none is chosen when
 *  `value` is not among them. */
export function Segments<T extends string>({ label, options, value, onChange, look }: {
  label: string
  /** `off` says why this one can't be chosen now. */
  options: ReadonlyArray<{ value: T; label: string; off?: string }>
  value: T | null
  onChange: (value: T) => void
  look?: 'small' | 'tabs'
}) {
  const root = useRef<HTMLDivElement>(null)
  const knob = useRef<HTMLElement>(null)
  const names = options.map(option => option.label).join('\n')

  useLayoutEffect(() => {
    const box = root.current
    const mark = knob.current
    if (!box || !mark) return
    const place = () => {
      const on = box.querySelector<HTMLElement>('[aria-pressed=true]')
      mark.hidden = !on
      if (!on) return
      mark.style.width = `${on.offsetWidth}px`
      mark.style.transform = `translateX(${on.offsetLeft}px)`
      if (box.scrollWidth > box.clientWidth) box.scrollLeft = on.offsetLeft - (box.clientWidth - on.offsetWidth) / 2
    }
    place()
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
    watch?.observe(box)
    return () => watch?.disconnect()
  }, [value, names])

  return (
    <div ref={root} className={['cb-segments', look, look === 'tabs' && options.length > 5 && 'wrap'].filter(Boolean).join(' ')} role="group" aria-label={label}>
      <i ref={knob} hidden />
      {options.map(option => (
        <button key={option.value} type="button" data-t={option.label} aria-pressed={option.value === value} disabled={!!option.off} title={option.off} onClick={() => onChange(option.value)}>{option.label}</button>
      ))}
    </div>
  )
}
