import { afterEach, describe, expect, it } from 'vitest'

import { answerFirst, type HeldHistory, holdHistory, letQuestionsIn, waitForReader } from '../src/held-history.js'

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const holdFor = (standsBack: boolean): void => holdHistory({ standsBack: () => standsBack } as HeldHistory)

describe('the reader and the questions', () => {
  afterEach(() => holdHistory(null))

  it.each([[true, ['answer', 'reading']], [false, ['reading', 'answer']]])('stands back while a question is answered: %s', async (standsBack, order) => {
    holdFor(standsBack)
    const seen: string[] = []
    const answer = answerFirst(async () => { await wait(80); seen.push('answer') })
    // Longer than a stretch the reader may work without looking.
    await wait(45)
    await letQuestionsIn()
    seen.push('reading')
    await answer
    expect(seen).toEqual(order)
  })

  it('does not wait for an answer that waits for the reader itself', async () => {
    holdFor(true)
    let tell!: () => void
    const answer = answerFirst(() => waitForReader(new Promise<void>(resolve => { tell = resolve })))
    await wait(45)
    const from = performance.now()
    await letQuestionsIn()
    expect(performance.now() - from).toBeLessThan(40)
    tell()
    await answer
  })

  it('stops standing back when the answer turns out to need the reader', async () => {
    holdFor(true)
    let tell!: () => void
    const answer = answerFirst(async () => { await wait(80); await waitForReader(new Promise<void>(resolve => { tell = resolve })) })
    await wait(45)
    const from = performance.now()
    await letQuestionsIn()
    expect(performance.now() - from).toBeLessThan(500)
    tell()
    await answer
  })

  it('goes on once the answer is out, also after one that failed', async () => {
    holdFor(true)
    await expect(answerFirst(async () => { throw new Error('gone') })).rejects.toThrow('gone')
    await wait(45)
    const from = performance.now()
    await letQuestionsIn()
    expect(performance.now() - from).toBeLessThan(40)
  })
})
