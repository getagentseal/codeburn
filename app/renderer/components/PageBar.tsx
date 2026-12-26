import { useDesign } from '../next/design'
import { Bar } from '../next/frame/Bar'
import { BarNav } from './TopBar'

/** The bar of a page whose numbers have no period to choose. */
export function PageBar({ title, action }: { title: string; action?: { label: string; onClick: () => void } }) {
  if (useDesign() === 'next') {
    return (
      <Bar title={title}>
        {action && <button type="button" className="cb-button plain" onClick={action.onClick}>{action.label}</button>}
      </Bar>
    )
  }
  return (
    <div className="bar">
      <BarNav />
      <h1 className="t">{title}</h1>
      {action && <div className="sp" />}
      {action && <button type="button" className="btn btn-s" onClick={action.onClick}>{action.label}</button>}
    </div>
  )
}
