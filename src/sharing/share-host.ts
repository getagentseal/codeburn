import { isIPv6 } from 'net'

export const DEFAULT_SHARE_HOST = '0.0.0.0'

export function assertShareHost(host: string): string {
  const h = host.trim()
  if (!h) throw new Error('--host needs an address, e.g. 192.168.1.5')
  return h
}

export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)
}

export function formatHostPort(host: string, port: number): string {
  return `${isIPv6(host) ? `[${host}]` : host}:${port}`
}
