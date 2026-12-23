import { tipOn, type TipLine } from './charts/Tip'

export type Figure = { name: string; value: string; /** The value is a name, which can be too long. */ named?: true; /** The value is words in place of a number. */ words?: true; note: string; lines?: TipLine[]; more?: string }

/** The numbers at the top of a page. One row, or two full ones: the first figure takes the room that is left over. */
export function FigureList({ figures }: { figures: Figure[] }) {
  const columns = figures.length > 6 ? Math.ceil(figures.length / 2) : figures.length
  const first = (of: number) => of - (figures.length - 1) % of
  return (
    <dl className="cb-figures" style={{ '--n': columns, '--first': first(columns), '--first-3': first(3), '--first-2': first(2) }}>
      {figures.map(figure => (
        <div key={figure.name}>
          <dt>{figure.name}</dt>
          <dd {...(figure.lines || figure.more ? { tabIndex: 0, 'aria-description': [...(figure.lines ?? []).map(line => `${line.name} ${line.amount}`), figure.more].filter(Boolean).join(', '), ...tipOn(() => ({ name: figure.name, amount: figure.value, lines: figure.lines, note: figure.more })) } : {})}>{figure.named ? <span className="cb-cut">{figure.value}</span> : figure.words ? <span className="word">{figure.value}</span> : figure.value}</dd>
          <dd>{figure.note}</dd>
        </div>
      ))}
    </dl>
  )
}
