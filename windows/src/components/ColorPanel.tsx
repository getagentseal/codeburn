import { useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'

import { ACCENT_PRESETS, OWN_ACCENT, accentColor, type Accent } from '../lib/accent'
import type { ThemeChoice } from '../lib/appSettings'
import { t } from '../lib/i18n'
import { fromHSB, parseHex, sameColor, toHSB, toHex, tonesOf, type HSB, type Tones } from '../lib/tones'
import { CheckIcon } from './Icons'
import { QuietNote, Segments } from './parts'

/// Seven colors, or an own one, with what each looks like in light and in dark, and the theme.
/// Port of mac/.../Views/ColorPanel.swift.
export function ColorPanel({ accent, theme, onAccent, onTheme }: {
  accent: Accent
  theme: ThemeChoice
  onAccent: (accent: Accent) => void
  onTheme: (theme: ThemeChoice) => void
}) {
  const tones = tonesOf(accentColor(accent))
  const isOwn = accent.accent === OWN_ACCENT
  const choose = (id: string) => onAccent({ ...accent, accent: id })
  return (
    <>
      <h2 className="color-title">{t('Color')}</h2>
      <div className="swatches">
        {ACCENT_PRESETS.map(preset => (
          <Swatch key={preset.id} label={t(preset.label)} tones={tonesOf(preset.color)} isOn={accent.accent === preset.id} onChoose={() => choose(preset.id)} />
        ))}
        <Swatch label={t('Your own')} tones={isOwn ? tones : null} isOn={isOwn} onChoose={() => choose(OWN_ACCENT)} />
      </div>
      {isOwn && <OwnColor code={accent.accentOwn} onChange={accentOwn => onAccent({ accent: OWN_ACCENT, accentOwn })} />}
      <div className="samples" aria-hidden="true">
        <Sample label={t('In light')} side="light" tones={tones} />
        <Sample label={t('In dark')} side="dark" tones={tones} />
      </div>
      {/* Always takes its room, so the panel does not jump while a color is dragged. */}
      {isOwn && (
        <div className="color-note" style={{ visibility: tones.isAdjusted ? 'visible' : 'hidden' }}>
          <QuietNote>{t('Adjusted, so it stays easy to read. The samples show the result.')}</QuietNote>
        </div>
      )}
      <div className="color-theme">
        <h2 className="color-title">{t('Theme')}</h2>
        <Segments
          label={t('Theme')}
          choices={[{ value: 'system', label: t('System') }, { value: 'light', label: t('Light') }, { value: 'dark', label: t('Dark') }]}
          selected={theme}
          isSmall
          onChoose={onTheme}
        />
      </div>
    </>
  )
}

function Swatch({ label, tones, isOn, onChoose }: { label: string; tones: Tones | null; isOn: boolean; onChoose: () => void }) {
  return (
    <button type="button" className="swatch" aria-pressed={isOn} onClick={onChoose}>
      <span className="swatch-ring">
        <span
          className={`swatch-square ${tones ? 'mark-tone' : 'is-wheel'}`}
          style={tones ? toneStyle(tones) : undefined}
        >
          {isOn && <CheckIcon size={15} strokeWidth={2.2} />}
        </span>
      </span>
      <span className="swatch-label">{label}</span>
    </button>
  )
}

/// Both shades, of which the stylesheet takes the one for the current theme.
const toneStyle = (tones: Tones) => ({ '--light': toHex(tones.mark.light), '--dark': toHex(tones.mark.dark) }) as CSSProperties

function OwnColor({ code, onChange }: { code: string; onChange: (code: string) => void }) {
  // Kept here, because a grey has no hue of its own to come back to.
  const [picked, setPicked] = useState<HSB>(() => toHSB(parseHex(code)!))
  const [typed, setTyped] = useState<string | null>(null)

  const pick = (hue: number, saturation: number, brightness: number) => {
    const next = { hue: Math.min(Math.max(hue, 0), 359.9), saturation: share(saturation), brightness: share(brightness) }
    setPicked(next)
    onChange(toHex(fromHSB(next)))
  }
  const { hue, saturation, brightness } = picked
  const pure = toHex(fromHSB({ hue, saturation: 1, brightness: 1 }))

  /// A code nobody can read as a color goes back to the one in use.
  const readCode = () => {
    const color = parseHex(typed ?? '')
    if (color && !sameColor(color, parseHex(code)!)) {
      setPicked(toHSB(color))
      onChange(toHex(color))
    }
    setTyped(null)
  }

  return (
    <div className="own-color">
      <Field
        className="own-color-field"
        label={t('Strength and brightness')}
        now={Math.round(saturation * 100)}
        text={code}
        style={{ background: `linear-gradient(transparent, #000), linear-gradient(90deg, #fff, ${pure})` }}
        onPoint={(x, y) => pick(hue, x, 1 - y)}
        onStep={(x, y) => pick(hue, saturation + x * 0.02, brightness + y * 0.02)}
      >
        <Knob x={saturation} y={1 - brightness} color={code} />
      </Field>
      <Field
        className="own-color-hue"
        label={t('Hue')}
        now={Math.round(hue)}
        onPoint={x => pick(x * 360, saturation, brightness)}
        onStep={(x, y) => pick(hue + (x + y) * 4, saturation, brightness)}
      >
        <Knob x={hue / 360} y={0.5} color={pure} />
      </Field>
      <label className="own-color-code">
        {t('Color code')}
        <input
          value={typed ?? code.toLowerCase()}
          spellCheck={false}
          onChange={event => setTyped(event.target.value)}
          onBlur={readCode}
          onKeyDown={event => { if (event.key === 'Enter') readCode() }}
        />
      </label>
    </div>
  )
}

const share = (value: number) => Math.min(Math.max(value, 0), 1)

const Knob = ({ x, y, color }: { x: number; y: number; color: string }) => (
  <span className="own-color-knob" style={{ left: `${x * 100}%`, top: `${y * 100}%`, background: color }} />
)

/// Something to drag a point in, or to move it with the arrow keys.
function Field({ className, label, now, text, style, onPoint, onStep, children }: {
  className: string
  label: string
  now: number
  text?: string
  style?: CSSProperties
  onPoint: (x: number, y: number) => void
  onStep: (x: number, y: number) => void
  children: ReactNode
}) {
  const point = (event: PointerEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect()
    onPoint((event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height)
  }
  const step = (event: KeyboardEvent) => {
    const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[event.key]
    if (!by) return
    event.preventDefault()
    onStep(by[0], by[1])
  }
  return (
    <div
      className={className}
      style={style}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuenow={now}
      aria-valuetext={text}
      onPointerDown={event => { event.currentTarget.setPointerCapture(event.pointerId); point(event) }}
      onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) point(event) }}
      onKeyDown={step}
    >
      {children}
    </div>
  )
}

const BARS = [5, 9, 7, 12, 10]

/// Bars and text in the color, on the ground of one theme.
function Sample({ label, side, tones }: { label: string; side: 'light' | 'dark'; tones: Tones }) {
  return (
    <div className={`sample is-${side}`}>
      <span>{label}</span>
      <div>
        {BARS.map(height => <i key={height} style={{ height: height * 1.6, background: toHex(tones.mark[side]) }} />)}
        <b style={{ color: toHex(tones.text[side]) }}>Aa</b>
      </div>
    </div>
  )
}
