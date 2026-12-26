export function shellQuote(value: string): string {
  // cmd.exe has no backslash escape, so backslash-escaping a Windows path
  // corrupts it: double quotes on their own are the whole quoting rule, and a
  // path can never contain the one character they would need to protect.
  if (process.platform === 'win32') return `"${value}"`
  return `'${value.replace(/'/g, `'\\''`)}'`
}
