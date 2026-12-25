/// A session as the text of a finding lists it: project/id, sometimes with its day.
const LISTED = /(:|;) ([^;:]+?)\/([\w.-]{8,})(?: on ([\d-]{10}))?(?=:| \()/g

export type ListedSession = { project: string; id: string; day?: string }

/// The text of a finding with each session it lists on a line of its own, by the name `show` gives it.
export function sessionLines(text: string, show: (session: ListedSession) => string): string[] {
  if (text.search(LISTED) < 0) return [text]
  return text
    .replace(/(?:; \+(\d+) more)?\. (?=[A-Z])/, (_, more?: string) => `${more ? `\nand ${more} more` : ''}\n\n`)
    .replace(LISTED, (_, mark: string, project: string, id: string, day?: string) => `${mark === ':' ? ':' : ''}\n${show({ project, id, day })}`)
    .split('\n')
}
