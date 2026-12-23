import type { ReactNode } from 'react'

/** The `.win` shell: sidebar + content area live inside as children. */
export function Window({ next = false, children }: { next?: boolean; children: ReactNode }) {
  return <div className={next ? 'win win-next' : 'win'}>{children}</div>
}
