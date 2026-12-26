export const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector(selector) as T
export const $$ = <T extends HTMLElement = HTMLButtonElement>(selector: string) => [...document.querySelectorAll<T>(selector)]

/** Marks the chosen button of a group, like the style with `data-style="ring"`. */
export function choose(group: string, key: string, value: string) {
  for (const button of $$(`${group} button`)) button.classList.toggle('on', button.dataset[key] === value)
}
export const messageOf = (problem: unknown) => (problem instanceof Error ? problem.message : String(problem))
