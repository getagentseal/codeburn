import type { ComponentProps } from 'react'

import { PluginsSection } from '../../sections/Plugins'

/** Draws its own bar: no period and no filter apply to it. */
export function PluginsPage(props: ComponentProps<typeof PluginsSection>) {
  return <PluginsSection {...props} />
}
