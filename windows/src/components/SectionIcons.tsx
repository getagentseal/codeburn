import { useState } from 'react'

import { useDrag, type Shift } from '../lib/drag'
import { t } from '../lib/i18n'
import { CELL_HEIGHT, SECTION_LABELS, hide, iconGrid, iconLabel, place, togglePin, type Layout, type Section } from '../lib/sections'
import { Glyph, PinIcon } from './Icons'
import { Menu, type Point } from './parts'

const WIDTH = 344

/// The icons that each open a section. They are dragged into place where they are; hiding and
/// keeping open are in the menu under a right click. Port of mac/.../Views/SectionIcons.swift.
export function SectionIcons({ layout, open, showsNumbers, onChoose, onLayout, onArrange }: {
  layout: Layout
  open: Section[]
  showsNumbers: boolean
  onChoose: (section: Section) => void
  onLayout: (layout: Layout) => void
  onArrange: () => void
}) {
  const { shown } = layout
  const grid = iconGrid(shown.length, WIDTH)
  const [menu, setMenu] = useState<{ section: Section; at: Point } | null>(null)

  const centerOf = (section: Section, by: Shift): Point => {
    const from = grid.center(shown.indexOf(section))
    return {
      x: Math.min(Math.max(from.x + by.x, grid.cellWidth / 2), grid.width - grid.cellWidth / 2),
      y: Math.min(Math.max(from.y + by.y, CELL_HEIGHT / 2), grid.height - CELL_HEIGHT / 2),
    }
  }
  const slotOf = (section: Section, by: Shift): number => {
    const { x, y } = centerOf(section, by)
    return grid.slot(x, y)
  }
  const { held, start } = useDrag<Section>(4, (section, by) => onLayout(place(layout, section, 'shown', slotOf(section, by))))
  const order = held ? place(layout, held.id, 'shown', slotOf(held.id, held.by)).shown : shown

  const entries = (section: Section) => [
    { label: layout.pinned.includes(section) ? t('Stop keeping it open') : t('Keep open'), act: () => onLayout(togglePin(layout, section)) },
    { label: t('Hide %@', t(SECTION_LABELS[section])), act: () => onLayout(hide(layout, section)) },
    'divider' as const,
    { label: t('Arrange sections'), act: onArrange },
  ]

  return (
    <div className="section-icons" role="group" aria-label={t('Sections')} style={{ height: grid.height }}>
      {shown.map((section, number) => {
        const name = t(SECTION_LABELS[section])
        const isHeld = held?.id === section
        const isPinned = layout.pinned.includes(section)
        const center = isHeld ? centerOf(section, held.by) : grid.center(order.indexOf(section))
        return (
          <button
            key={section}
            type="button"
            className={`section-icon ${open.includes(section) ? 'is-open' : ''} ${isHeld ? 'is-held' : ''}`}
            style={{ width: grid.cellWidth, transform: `translate(${center.x - grid.cellWidth / 2}px, ${center.y - CELL_HEIGHT / 2}px)` }}
            title={name}
            aria-label={isPinned ? `${name}, ${t('%@ stays open', name)}` : name}
            aria-pressed={open.includes(section)}
            onClick={() => onChoose(section)}
            onPointerDown={event => start(section, event)}
            onContextMenu={event => {
              event.preventDefault()
              // The menu key has no pointer, so the menu opens at the icon.
              const box = event.currentTarget.getBoundingClientRect()
              setMenu({ section, at: event.clientX ? { x: event.clientX, y: event.clientY } : { x: box.left, y: box.bottom } })
            }}
          >
            <Glyph name={section} size={18} />
            <span>{t(iconLabel(section))}</span>
            {isPinned ? <PinIcon className="section-icon-pin" size={8} /> : layout.unseen.includes(section) && <i className="section-icon-unseen" />}
            {showsNumbers && number < 10 && <kbd>{(number + 1) % 10}</kbd>}
          </button>
        )
      })}
      {menu && <Menu anchor={menu.at} align="start" label={t(SECTION_LABELS[menu.section])} entries={entries(menu.section)} onClose={() => setMenu(null)} />}
    </div>
  )
}
