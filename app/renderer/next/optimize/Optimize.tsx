import type { ComponentProps } from 'react'

import { OptimizeContent } from '../../sections/Optimize'
import type { Ways } from '../overview/open'

export type OptimizeProps = ComponentProps<typeof OptimizeContent> & { ways: Ways }

export function OptimizePage({ ways: _ways, ...props }: OptimizeProps) {
  return <OptimizeContent {...props} />
}
