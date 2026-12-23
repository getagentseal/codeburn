import type { ComponentProps } from 'react'

import { Settings } from '../../sections/Settings'

/** Draws its own bar: no period and no filter apply to it. */
export function SettingsPage(props: ComponentProps<typeof Settings>) {
  return <Settings {...props} />
}
