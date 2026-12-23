import type { ComponentProps } from 'react'

import { PullRequestsContent } from '../../sections/PullRequests'
import type { Ways } from '../overview/open'

export type PullsProps = ComponentProps<typeof PullRequestsContent> & { ways: Ways }

export function PullsPage({ ways: _ways, ...props }: PullsProps) {
  return <PullRequestsContent {...props} />
}
