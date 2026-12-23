import { useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react'

import { t } from '../i18n'
import { derive, fromHsv, PRESETS, readHex, toHsv, type Hsv } from './color'
import { accentColor, setAccent, useAccent } from './design'

const STEPS: Record<string, [strength: number, brightness: number]> = { ArrowLeft: [-0.02, 0], ArrowRight: [0.02, 0], ArrowUp: [0, 0.02], ArrowDown: [0, -0.02] }
const FIRST_OWN = '#e0567a'

const part = (value: number) => Math.min(1, Math.max(0, value))
const vars = (values: Record<`--${string}`, string>) => values as CSSProperties
const shade = (color: string) => { const [light, dark] = derive(color).colors.accent; return `light-dark(${light}, ${dark})` }

/** Eleven colors to choose from, or one of one's own. Applies at once. */
export function AccentPicker() {
  const accent = useAccent()
  const own = accent.startsWith('#') ? accentColor(accent) : null
  const [lastOwn, setLastOwn] = useState(own ?? FIRST_OWN)
  const pickOwn = (color: string) => { setLastOwn(color); setAccent(color) }
  return (
    <>
      <div className="cb-swatches" role="group" aria-label={t('next.accent.label')}>
        {PRESETS.map(([name, color]) => (
          <button key={name} type="button" aria-pressed={name === accent} onClick={() => setAccent(name)}><i style={vars({ '--c': shade(color) })} />{t(`next.accent.${name}`)}</button>
        ))}
        <button type="button" aria-pressed={own !== null} onClick={() => pickOwn(own ?? lastOwn)}><i style={vars({ '--c': own ?? lastOwn })} />{t('next.accent.own')}</button>
      </div>
      {own && <OwnColor color={own} onPick={pickOwn} />}
    </>
  )
}

function OwnColor({ color, onPick }: { color: string; onPick: (color: string) => void }) {
  // Black and gray have no hue of their own, so the one that was set is kept.
  const [hsv, setHsv] = useState<Hsv>(() => toHsv(color))
  const [typed, setTyped] = useState<string | null>(null)
  const [hue, strength, brightness] = hsv
  const { colors, moved } = derive(color)
  const wrong = typed !== null && readHex(typed) === null

  const move = (next: Hsv) => { setHsv(next); onPick(fromHsv(next)) }
  const drag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.buttons === 0) return
    const box = event.currentTarget.getBoundingClientRect()
    move([hue, part((event.clientX - box.left) / box.width), 1 - part((event.clientY - box.top) / box.height)])
  }
  const onKeyDown = (event: KeyboardEvent) => {
    const step = STEPS[event.key]
    if (!step) return
    event.preventDefault()
    move([hue, part(strength + step[0]), part(brightness + step[1])])
  }
  const type = (text: string) => {
    setTyped(text)
    const next = readHex(text)
    if (next) { setHsv(toHsv(next)); onPick(next) }
  }

  return (
    <div className="cb-picker" style={vars({ '--hue': String(Math.round(hue)), '--c': color, '--x': `${strength * 100}%`, '--y': `${(1 - brightness) * 100}%` })}>
      <div
        className="plane"
        role="slider"
        tabIndex={0}
        aria-label={t('next.accent.plane')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(strength * 100)}
        aria-valuetext={t('next.accent.planeValue', { strength: Math.round(strength * 100), brightness: Math.round(brightness * 100) })}
        onPointerDown={event => { event.currentTarget.setPointerCapture?.(event.pointerId); drag(event) }}
        onPointerMove={drag}
        onKeyDown={onKeyDown}
      ><i /></div>
      <input className="hue" type="range" min={0} max={359} value={Math.round(hue)} aria-label={t('next.accent.hue')} onChange={event => move([Number(event.target.value), strength, brightness])} />
      <div className="side">
        <label>{t('next.accent.code')}<input className="cb-field" spellCheck={false} autoComplete="off" maxLength={7} value={typed ?? color} aria-invalid={wrong} onChange={event => type(event.target.value)} onBlur={() => setTyped(null)} /></label>
        <div><i style={vars({ '--c': colors.accent[0] })} />{t('next.accent.inLight')}</div>
        <div><i style={vars({ '--c': colors.accent[1] })} />{t('next.accent.inDark')}</div>
        {wrong ? <p className="cb-hint cb-alert">{t('next.accent.codeError')}</p> : moved && <p className="cb-hint">{t('next.accent.moved')}</p>}
      </div>
    </div>
  )
}
