import type { Language } from '../languages/language.js'

export const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector(selector) as T
export const $$ = <T extends HTMLElement = HTMLButtonElement>(selector: string) => [...document.querySelectorAll<T>(selector)]

/** Marks the chosen button of a group, like the style with `data-style="ring"`. */
export function choose(group: string, key: string, value: string) {
  for (const button of $$(`${group} button`)) button.classList.toggle('on', button.dataset[key] === value)
}

/** Something that the page can explain in every language. */
export class Problem extends Error {
  constructor(readonly why: keyof Language['page']['problems']) {
    super(why)
  }
}
export const messageOf = (problem: unknown, { page }: Language) => (problem instanceof Problem ? page.problems[problem.why] : problem instanceof Error ? problem.message : String(problem))

/** Fills in the words of the page: `data-say="formats.wide"` becomes a text, `data-label="size"` a name for screen readers. */
export function speak({ page, fonts, locale }: Language) {
  const words = (path: string) => path.split('.').reduce((found, key) => (found as Record<string, unknown>)[key], page as unknown) as string
  document.documentElement.lang = locale
  document.body.style.fontFamily = ['G', fonts, 'system-ui'].filter(Boolean).join()
  for (const element of $$<HTMLElement>('[data-say]')) element.textContent = words(element.dataset.say!)
  for (const element of $$<HTMLElement>('[data-label]')) element.ariaLabel = words(element.dataset.label!)
}
