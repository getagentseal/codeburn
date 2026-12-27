type Forms = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string }

/** Numbers and dates as a country writes them. */
export function formatsOf(locale: string) {
  const grouped = new Intl.NumberFormat(locale)
  const share = new Intl.NumberFormat(locale, { style: 'percent' })
  const rules = new Intl.PluralRules(locale)
  const names = new Intl.ListFormat(locale, { type: 'conjunction' })
  const dated = (options: Intl.DateTimeFormatOptions) => {
    const format = new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' })
    return (month: number, day = 1, year = 2026) => format.format(Date.UTC(year, month - 1, day))
  }
  const [gigabytes, megabytes] = [1, 0].map(digits => new Intl.NumberFormat(locale, { style: 'unit', unit: digits ? 'gigabyte' : 'megabyte', minimumFractionDigits: digits, maximumFractionDigits: digits }))
  const [month, short, full] = [dated({ month: 'long' }), dated({ month: 'short' }), dated({ month: 'long', day: 'numeric' })]
  return {
    locale,
    number: (n: number) => grouped.format(n),
    /** From 0 to 100. */
    percent: (n: number) => share.format(n / 100),
    bytes: (n: number) => (n < 1e9 ? megabytes.format(n / 1e6) : gigabytes.format(n / 1e9)),
    /** 1 to 12. */
    month: (n: number) => month(n),
    shortMonth: (n: number) => short(n).replace('.', ''),
    /** "May 4" for 2026-05-04. */
    date: (day: string) => full(+day.slice(5, 7), +day.slice(8), +day.slice(0, 4)),
    /** "Opus and Sonnet" */
    and: (list: string[]) => names.format(list),
    /** The form of a word that this number needs: 1 day, 2 days. */
    form: (n: number, forms: Forms) => forms[rules.select(n)] ?? forms.other,
  }
}
export type Formats = ReturnType<typeof formatsOf>
