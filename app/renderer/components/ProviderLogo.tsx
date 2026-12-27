import { PROVIDER_LOGOS } from '../assets/providers'

/** Whether a real logo asset exists for this provider (not the mono-initial
 *  fallback). Callers that use the logo as background art skip drawing anything
 *  rather than embossing a lone letter. */
export function hasProviderLogo(provider: string): boolean {
  return Object.hasOwn(PROVIDER_LOGOS, provider)
}

export function ProviderLogo({ provider, size = 16 }: { provider: string; size?: number }) {
  if (hasProviderLogo(provider)) {
    const { light, dark } = PROVIDER_LOGOS[provider]!
    if (light === dark) return <img src={light} width={size} height={size} alt="" aria-hidden className="provider-logo" />
    return <>
      <img src={light} width={size} height={size} alt="" aria-hidden className="provider-logo pl-light" />
      <img src={dark} width={size} height={size} alt="" aria-hidden className="provider-logo pl-dark" />
    </>
  }

  const initial = (provider.trim()[0] ?? '?').toUpperCase()
  return (
    <span
      className="provider-logo provider-mono"
      style={{ width: size, height: size }}
      aria-hidden
    >{initial}</span>
  )
}
