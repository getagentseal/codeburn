import { MARK_PATH } from './Icons'

/// The macOS BurnLoadingOverlay: a blurred sheet over the scroll area with the brand flame in
/// the middle, its light pulsing. The website's ember shader is not used here: at 64 and 44 px
/// its dots fall under 3 device px, and it washes out on the light sheet.

type Props = { periodLabel: string }

export function LoadingOverlay({ periodLabel }: Props) {
  return (
    <div className="loading-overlay" role="status" aria-live="polite">
      <div className="loading-content">
        <BurnFlame />
        <div className="loading-text">Loading {periodLabel}…</div>
      </div>
    </div>
  )
}

export function BurnFlame({ size = 64 }: { size?: number }) {
  return (
    <div className="burn-flame" style={{ width: size, height: size }}>
      <svg className="burn-flame-mark" viewBox="60 40 880 920" width={size} height={size} aria-hidden="true">
        <defs>
          <linearGradient id="burn-flame" gradientUnits="userSpaceOnUse" x1="300" y1="70" x2="620" y2="930">
            <stop stopColor="#ffc23d" />
            <stop offset=".5" stopColor="#ff7a1a" />
            <stop offset="1" stopColor="#e8452a" />
          </linearGradient>
        </defs>
        <path fill="url(#burn-flame)" fillRule="evenodd" d={MARK_PATH} />
      </svg>
    </div>
  )
}
