import type { ComponentProps } from 'react'

import { Plans } from '../../sections/Plans'

/** Draws its own bar: no period and no filter apply to it. */
export function PlansPage(props: ComponentProps<typeof Plans>) {
  return <Plans {...props} />
}
