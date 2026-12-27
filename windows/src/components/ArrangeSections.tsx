import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'

import { useDrag, type Shift } from '../lib/drag'
import { t } from '../lib/i18n'
import type { MenubarPayload } from '../lib/payload'
import {
  ORIGINAL_LAYOUT, SECTION_LABELS, hasContent, hide, isOriginal, layoutLines, linesMoving, moveToLine, show, togglePin,
  type Layout, type Section,
} from '../lib/sections'
import { Glyph, PinIcon, PlusIcon, XIcon } from './Icons'
import { Button, QuietNote, SquareButton } from './parts'

const STEP = 34

/// Order, visibility and the sections that are always open. Port of
/// mac/.../Views/ArrangeSections.swift.
export function ArrangeSections({ layout, payload, onLayout, onDone }: {
  layout: Layout
  payload: MenubarPayload | null
  onLayout: (layout: Layout) => void
  onDone: () => void
}) {
  const [said, setSaid] = useState('')
  const [focused, setFocused] = useState<Section | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const lines = layoutLines(layout)

  // Moving a line keeps it chosen, so the next arrow key goes on with it.
  useLayoutEffect(() => {
    if (focused) list.current?.querySelector<HTMLElement>(`[data-section="${focused}"]`)?.focus()
  }, [layout, focused])

  const topOf = (section: Section, by: Shift): number =>
    Math.min(Math.max(lines.indexOf(section) * STEP + by.y, STEP), (lines.length - 1) * STEP)
  const lineOf = (section: Section, by: Shift): number => Math.round(topOf(section, by) / STEP)

  const move = (section: Section, line: number) => {
    const next = moveToLine(layout, section, line)
    const at = next.shown.indexOf(section)
    onLayout(next)
    setFocused(section)
    setSaid(at < 0 ? t('%@ hidden', nameOf(section)) : t('%1$@, place %2$lld of %3$lld', nameOf(section), at + 1, next.shown.length))
  }
  const putAway = (section: Section) => {
    const at = layout.shown.indexOf(section)
    onLayout(hide(layout, section))
    setFocused(layout.shown[at + 1] ?? layout.shown[at - 1] ?? null)
    setSaid(t('%@ hidden', nameOf(section)))
  }
  const bringBack = (section: Section) => {
    onLayout(show(layout, section))
    setFocused(section)
    setSaid(t('%@ is back', nameOf(section)))
  }
  const { held, start } = useDrag<Section>(3, (section, by) => move(section, lineOf(section, by)))
  const order = held ? linesMoving(layout, held.id, lineOf(held.id, held.by)) : lines

  const onKeyDown = (event: KeyboardEvent, section: Section) => {
    const isShown = layout.shown.includes(section)
    const at = lines.indexOf(section)
    const line = {
      ArrowUp: at - 1,
      ArrowDown: at + 1,
      Home: isShown ? 1 : layout.shown.length + 2,
      End: isShown ? layout.shown.length : lines.length - 1,
    }[event.key]
    if (line !== undefined) move(section, line)
    else if (isShown && (event.key === 'Delete' || event.key === 'Backspace')) putAway(section)
    else return
    event.preventDefault()
  }

  const row = (section: Section) => {
    const name = nameOf(section)
    const isShown = layout.shown.includes(section)
    const isPinned = layout.pinned.includes(section)
    const siblings = isShown ? layout.shown : layout.hidden
    return (
      <>
        <div
          className="arrange-grip"
          tabIndex={0}
          role="button"
          data-section={section}
          aria-label={t('%1$@, %2$@, place %3$lld of %4$lld', name, isShown ? t('Icons') : t('Hidden'), siblings.indexOf(section) + 1, siblings.length)}
          aria-describedby="arrange-help"
          onPointerDown={event => start(section, event)}
          onKeyDown={event => onKeyDown(event, section)}
          onFocus={() => setFocused(section)}
        >
          <Dots />
          <Glyph name={section} />
          <span className="arrange-name">{name}</span>
          {isShown && payload && !hasContent(section, payload) && <span className="arrange-note">{t('nothing to show now')}</span>}
        </div>
        {isShown && (
          <SquareButton
            label={isPinned ? t('Stop keeping it open') : t('Keep open')}
            aria-label={t('Keep %@ open', name)}
            aria-pressed={isPinned}
            className={isPinned ? 'is-tinted' : 'is-unpinned'}
            onClick={() => {
              onLayout(togglePin(layout, section))
              setSaid(isPinned ? t('%@ no longer stays open', name) : t('%@ stays open', name))
            }}
          >
            <PinIcon size={14} />
          </SquareButton>
        )}
        <SquareButton label={isShown ? t('Hide %@', name) : t('Show %@', name)} onClick={() => (isShown ? putAway(section) : bringBack(section))}>
          {isShown ? <XIcon size={13} /> : <PlusIcon size={12} />}
        </SquareButton>
      </>
    )
  }

  return (
    <>
      <header className="arrange-head">
        <h2>{t('Arrange sections')}</h2>
        <Button isMain onClick={onDone}>{t('Done')}</Button>
      </header>
      <div className="arrange-body">
        <div id="arrange-help"><QuietNote>{t('Drag a line, or choose it and press the arrow keys. Sections with a pin are always open, in this order.')}</QuietNote></div>
        <div className="arrange-list" ref={list} style={{ height: lines.length * STEP }}>
          {lines.map(line => {
            const isHeld = held?.id === line
            const top = isHeld ? topOf(held.id, held.by) : order.indexOf(line) * STEP
            const style = { transform: `translateY(${top}px)` }
            if (line === 'heading:shown' || line === 'heading:hidden') {
              const isShown = line === 'heading:shown'
              return (
                <div key={line} className="arrange-heading" style={style}>
                  <h3>{isShown ? t('Icons') : t('Hidden')}</h3>
                  <span aria-hidden="true">{(isShown ? layout.shown : layout.hidden).length}</span>
                </div>
              )
            }
            return (
              <div key={line} className={`arrange-line ${layout.shown.includes(line) ? '' : 'is-hidden'} ${isHeld ? 'is-held' : ''}`} style={style}>
                {row(line)}
              </div>
            )
          })}
        </div>
      </div>
      <footer className="arrange-foot">
        <Button disabled={isOriginal(layout)} onClick={() => { onLayout(ORIGINAL_LAYOUT); setSaid(t('Original order')) }}>
          <Glyph name="undo" size={14} />{t('Original order')}
        </Button>
        <span role="status">{said}</span>
      </footer>
    </>
  )
}

const nameOf = (section: Section): string => t(SECTION_LABELS[section])

/// The grip: this line can be dragged.
const Dots = () => (
  <svg className="arrange-dots" width="8" height="13" viewBox="0 0 8 13" aria-hidden="true">
    {[2.1, 6.1].map(x => [2.1, 6.7, 11.3].map(y => <circle key={`${x},${y}`} cx={x} cy={y} r="1.1" />))}
  </svg>
)
