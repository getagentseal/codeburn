import { expect, it } from 'vitest'

import { sessionLines } from '../src/listed-sessions.js'

const show = ({ project, id, day }: { project: string; id: string; day?: string }) => `- ${id.slice(0, 4)} of ${project}${day ? `, ${day}` : ''}`

it('gives each session a finding lists a line of its own', () => {
  expect(sessionLines('Costly sessions: -w-tide-api/0019f5a1-22 on 2026-12-16: $11.95 (12.2x avg); atlas/77aa88bb-33 on 2026-12-18: $10.50 (10.4x avg); +53 more. These come from broad prompts.', show))
    .toEqual(['Costly sessions:', '- 0019 of -w-tide-api, 2026-12-16: $11.95 (12.2x avg)', '- 77aa of atlas, 2026-12-18: $10.50 (10.4x avg)', 'and 53 more', '', 'These come from broad prompts.'])
})

it('leaves every other text alone', () => {
  const text = 'Top repeats: a.ts (92x), src/b.ts (91x). Each re-read costs.'
  expect(sessionLines(text, show)).toEqual([text])
})
