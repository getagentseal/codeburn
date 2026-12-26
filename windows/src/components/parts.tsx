import { useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode, type RefObject } from 'react'

import { formatCount, formatShortCount } from '../lib/currency'
import { t } from '../lib/i18n'
import { levelOf } from '../lib/limits'
import { CheckIcon, ChevronDown, ChevronRight, InfoCircleIcon, WarningIcon } from './Icons'

/// The pieces the popover is built from. Port of mac/.../Views/PopoverParts.swift.

const names = (...list: Array<string | false | null | undefined>): string => list.filter(Boolean).join(' ')

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { ref?: RefObject<HTMLButtonElement | null> }

/// An icon that shows its ground only under the pointer. `label` is its tooltip too.
export function SquareButton({ label, isOn, className, ...rest }: ButtonProps & { label: string; isOn?: boolean }) {
  return <button type="button" className={names('square-btn', isOn && 'is-on', className)} title={label} aria-label={label} {...rest} />
}

/// A labelled button with a thin edge; `isMain` fills it with the accent.
export function Button({ isMain, isSmall, className, ...rest }: ButtonProps & { isMain?: boolean; isSmall?: boolean }) {
  return <button type="button" className={names('button', isMain && 'is-main', isSmall && 'is-small', className)} {...rest} />
}

/// Two or more choices in one track, the chosen one raised. One tab stop, arrow keys between
/// them.
export function Segments<Value extends string>({ label, choices, selected, isSmall, onChoose }: {
  label: string
  choices: Array<{ value: Value; label: string }>
  /// Null when none of them is the current choice.
  selected: Value | null
  isSmall?: boolean
  onChoose: (value: Value) => void
}) {
  const index = Math.max(0, choices.findIndex(choice => choice.value === selected))
  return (
    <div
      className={names('segments', isSmall && 'is-small')}
      role="radiogroup"
      aria-label={label}
      onKeyDown={event => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
        if (!step) return
        event.preventDefault()
        const next = (index + step + choices.length) % choices.length
        onChoose(choices[next].value)
        event.currentTarget.querySelectorAll('button')[next].focus()
      }}
    >
      {choices.map((choice, place) => (
        <button
          key={choice.value}
          type="button"
          role="radio"
          aria-checked={choice.value === selected}
          tabIndex={place === index ? 0 : -1}
          onClick={() => onChoose(choice.value)}
        >
          {choice.label}
        </button>
      ))}
    </div>
  )
}

/// How full something is. Null draws a dashed bar: not known. `mark` is where an even pace
/// would be by now, 0 to 1.
export function FillBar({ percent, mark, isThin }: { percent: number | null; mark?: number | null; isThin?: boolean }) {
  if (percent === null) return <span className={names('fill-bar', 'is-unknown', isThin && 'is-thin')} aria-hidden="true" />
  return (
    <span className={names('fill-bar', `is-${levelOf(percent)}`, isThin && 'is-thin')} aria-hidden="true">
      {percent > 0 && <span className="fill-bar-fill" style={{ width: `${Math.min(percent, 100)}%` }} />}
      {mark != null && <span className="fill-bar-mark" style={{ left: `${mark * 100}%` }} />}
    </span>
  )
}

const cutTo = (letters: string[], kept: number) =>
  `${letters.slice(0, Math.ceil(kept / 2)).join('').trimEnd()}…${letters.slice(-Math.floor(kept / 2)).join('').trimStart()}`

/// One line that is cut in the middle, because the end of a model or project name says as much
/// as its start.
export function Middle({ text, className }: { text: string; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null)
  // After every render, because what stands beside it decides how much fits.
  useLayoutEffect(() => {
    const line = ref.current!
    const fits = () => line.scrollWidth <= line.clientWidth
    line.textContent = text
    if (fits()) return
    const letters = [...text]
    let [low, high] = [2, letters.length - 1]
    while (low < high) {
      const kept = Math.ceil((low + high) / 2)
      line.textContent = cutTo(letters, kept)
      if (fits()) low = kept
      else high = kept - 1
    }
    line.textContent = cutTo(letters, low)
  })
  return <span ref={ref} className={names('middle', className)} title={text}>{text}</span>
}

/// A name on the left, its figure on the right, and a quiet line below. A value that is itself
/// a name is shortened before the row's own name is.
export function FigureRow({ name, value, note, isValueName }: { name: string; value: string; note?: string | null; isValueName?: boolean }) {
  return (
    <div className={names('figure-row', isValueName && 'is-value-name')}>
      <div className="figure-row-line">
        <Middle text={name} className="figure-row-name" />
        {isValueName ? <Middle text={value} className="figure-row-value" /> : <span className="figure-row-value">{value}</span>}
      </div>
      {note && <Middle text={note} className="figure-row-note" />}
    </div>
  )
}

/// A row that opens to show what it is made of.
export function FoldRow({ name, value, note, children }: { name: string; value: string; note?: string | null; children: ReactNode }) {
  const [isOpen, setOpen] = useState(false)
  return (
    <div>
      <button type="button" className="fold-row" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>
        <span className="fold-row-chevron">{isOpen ? <ChevronDown size={10} /> : <ChevronRight size={10} />}</span>
        <Middle text={name} className="figure-row-name" />
        {note && <span className="fold-row-note">{note}</span>}
        <span className="figure-row-value">{value}</span>
      </button>
      {isOpen && <div className="fold-row-content">{children}</div>}
    </div>
  )
}

type Figure = { label: string; value: string; note?: string }

/// Three figures side by side with a thin rule between them.
export function FigureTriple({ figures }: { figures: Figure[] }) {
  return (
    <div className="figure-triple">
      {figures.map(figure => (
        <div key={figure.label}>
          <span className="figure-triple-label">{figure.label}</span>
          <span className="figure-triple-value">{figure.value}</span>
          <span className="figure-triple-note">{figure.note || ' '}</span>
        </div>
      ))}
    </div>
  )
}

/// The figure a section opens with.
export function LeadFigure({ label, value, note, isTrailing }: { label: string; value: string; note?: string | null; isTrailing?: boolean }) {
  return (
    <div className={names('lead-figure', isTrailing && 'is-trailing')}>
      <span className="lead-figure-label">{label}</span>
      <span className="lead-figure-value">{value}</span>
      {note && <span className="lead-figure-note">{note}</span>}
    </div>
  )
}

export const SmallHeading = ({ children }: { children: ReactNode }) => <h3 className="small-heading">{children}</h3>
export const QuietNote = ({ children }: { children: ReactNode }) => <p className="quiet-note">{children}</p>

/// A line of news under the header: amber when it needs attention.
export function NoticeLine({ text, isWarning, children }: { text: string; isWarning?: boolean; children?: ReactNode }) {
  return (
    <div className={names('notice', isWarning && 'is-warning')}>
      {isWarning ? <WarningIcon size={13} /> : <InfoCircleIcon size={13} />}
      <span className="notice-text">{text}</span>
      {children}
    </div>
  )
}

export const Spinner = () => <span className="spinner" aria-hidden="true" />

/// What stands where figures would be: a reason, and what to do about it.
export function EmptyState({ title, icon, children, actions }: {
  title: string
  icon?: ReactNode
  children?: ReactNode
  actions?: ReactNode
}) {
  return (
    <div className="empty-state">
      {icon && <span>{icon}</span>}
      <h3 className="empty-state-title">{title}</h3>
      {children}
      {actions && <div className="empty-state-actions">{actions}</div>}
    </div>
  )
}

/// A command to run in a terminal, with a button that copies it.
export function CopyCommand({ command }: { command: string }) {
  const [isCopied, setCopied] = useState(false)
  const copy = async () => {
    await navigator.clipboard.writeText(command).catch(() => {})
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }
  return (
    <span className="copy-command">
      <code title={command}>{command}</code>
      <Button isSmall onClick={() => { void copy() }}>{isCopied ? t('Copied') : t('Copy')}</Button>
    </span>
  )
}

/// "1 call", "1,204 calls".
export function callCount(calls: number, isShort = true): string {
  return t(calls === 1 ? '%@ call' : '%@ calls', isShort ? formatShortCount(calls) : formatCount(calls))
}

/// Scrolling glides, unless the person asked their computer to keep things still.
export const glide = (): ScrollBehavior => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth')

export type Point = { x: number; y: number }

const EDGE = 4

/// Something that floats over the popover, next to the button or point it belongs to. It takes
/// the focus, and a click elsewhere, Escape or the window losing focus closes it. The window is
/// taller than its card, so there is always room.
export function Overlay({ anchor, align = 'end', label, className, onClose, children }: {
  anchor: RefObject<HTMLElement | null> | Point
  align?: 'start' | 'end'
  label?: string
  className?: string
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  close.current = onClose

  useLayoutEffect(() => {
    const box = ref.current
    if (!box) return
    const place = () => placeNextTo(box, 'current' in anchor ? anchor.current : anchor, align)
    place()
    const watcher = new ResizeObserver(place)
    watcher.observe(box)
    return () => watcher.disconnect()
  }, [anchor, align])

  useEffect(() => {
    const box = ref.current
    const opener = 'current' in anchor ? anchor.current : document.activeElement
    box?.focus()
    const dismiss = () => close.current()
    const onPointerDown = ({ target }: PointerEvent) => {
      // A click on the opener closes it by itself.
      if (target instanceof Node && !box?.contains(target) && !(('current' in anchor) && anchor.current?.contains(target))) dismiss()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      dismiss()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', dismiss)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', dismiss)
      // Only when the focus was in here, so a click elsewhere keeps what it chose.
      if (opener instanceof HTMLElement && (!document.activeElement || document.activeElement === document.body)) opener.focus()
    }
  }, [anchor])

  // Keys typed in here are not meant for the popover.
  return (
    <div ref={ref} className={names('overlay', className)} role="dialog" aria-label={label} tabIndex={-1} onKeyDown={event => event.stopPropagation()}>
      {children}
    </div>
  )
}

/// Below its anchor, above it where there is no room, and never past the card's sides.
export function placeNextTo(box: HTMLElement, anchor: HTMLElement | Point | null, align: 'start' | 'end'): void {
  const card = box.closest('.popover')?.getBoundingClientRect()
  if (!anchor || !card) return
  const at = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : new DOMRect(anchor.x, anchor.y, 0, 0)
  const { offsetWidth: width, offsetHeight: height } = box
  const left = align === 'end' ? at.right - width : at.left
  const below = at.bottom + EDGE
  const top = below + height <= window.innerHeight - EDGE ? below : at.top - EDGE - height
  box.style.left = `${Math.max(card.left + EDGE, Math.min(left, card.right - EDGE - width))}px`
  box.style.top = `${Math.max(EDGE, Math.min(top, window.innerHeight - EDGE - height))}px`
}

export type MenuEntry =
  | { label: string; isOn?: boolean; isDisabled?: boolean; keepsOpen?: boolean; hasMore?: boolean; act: () => void }
  | { heading: string }
  | 'divider'

/// A list of things to do, driven by the arrow keys as well.
export function Menu({ anchor, align, label, entries, onClose }: {
  anchor: RefObject<HTMLElement | null> | Point
  align?: 'start' | 'end'
  label: string
  entries: MenuEntry[]
  onClose: () => void
}) {
  const hasChecks = entries.some(entry => typeof entry === 'object' && 'isOn' in entry)
  return (
    <Overlay anchor={anchor} align={align} label={label} className="menu" onClose={onClose}>
      <div
        role="menu"
        onKeyDown={event => {
          const items = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled)')]
          const at = items.indexOf(document.activeElement as HTMLElement)
          const next = { ArrowDown: (at + 1) % items.length, ArrowUp: at < 1 ? items.length - 1 : at - 1, Home: 0, End: items.length - 1 }[event.key]
          if (next === undefined) return
          event.preventDefault()
          items[next]?.focus()
        }}
        ref={useFirstFocus(entries.length)}
      >
        {entries.map((entry, index) => {
          if (entry === 'divider') return <div key={index} className="menu-divider" role="separator" />
          if ('heading' in entry) return <div key={index} className="menu-heading">{entry.heading}</div>
          return (
            <button
              key={index}
              type="button"
              role={entry.isOn === undefined ? 'menuitem' : 'menuitemcheckbox'}
              aria-checked={entry.isOn}
              disabled={entry.isDisabled}
              onClick={() => {
                if (!entry.keepsOpen) onClose()
                entry.act()
              }}
            >
              {hasChecks && <span className="menu-check">{entry.isOn && <CheckIcon size={12} />}</span>}
              <span className="menu-label">{entry.label}</span>
              {entry.hasMore && <ChevronRight size={10} />}
            </button>
          )
        })}
      </div>
    </Overlay>
  )
}

/// Moves the focus to the first item, again when the list is replaced by another one.
function useFirstFocus(revision: number): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => { ref.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true }) }, [revision])
  return ref
}
