import type { Recap } from '../types.js'
import { MONTH, MONTHS, number, plural } from '../film/math.js'
import { verb } from '../film/words.js'

export type NetworkName = 'x' | 'instagram' | 'linkedin' | 'reddit'
export interface Offer {
  name: string
  text: string
  /** Only Reddit posts have a title. */
  title?: string
  /** The title of the person this text is about. */
  who?: string
}
type Maybe<T> = T | false | null | undefined | '' | 0

const known = <T>(list: Maybe<T>[]) => list.filter(Boolean) as T[]
const days = (n: number) => `${n} ${plural(n, 'day')}`
const date = (day: string) => `${MONTHS[+day.slice(5, 7) - 1]} ${+day.slice(8)}`
const clock = (hour: number) => `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}`
const lines = (...parts: Maybe<string>[]) => known(parts).join('\n')
const paragraphs = (...parts: Maybe<string>[]) => known(parts).join('\n\n')
const bullets = (sign: string, list: Maybe<string>[]) =>
  known(list)
    .map(item => `${sign} ${item}`)
    .join('\n')

export const HOW: Record<NetworkName, string> = {
  x: 'Make yours: npx codeburn recap',
  instagram: 'Make yours: npx codeburn recap',
  linkedin: 'The picture is made from my own usage with one command: npx codeburn recap',
  reddit: 'Made with `npx codeburn recap`. It reads the logs on your own computer.',
}

/** Ready-made posts. A text whose fact is missing is not offered. */
export function texts(f: Recap): Record<NetworkName, Offer[]> {
  const longer = f.span > MONTH
  const my = longer ? `My ${f.year}` : 'My last 30 days'
  const time = longer ? 'this year' : 'in the last 30 days'

  const streak = f.streak >= 5 && f.streak
  const helpers = f.helpers >= 3 && number(f.helpers)
  const merged = f.merged >= 5 && number(f.merged)
  const bigDay = merged && f.bestMerge && f.bestMerge.n >= 5 && f.bestMerge
  const commands = f.commands >= 1000 && number(f.commands)
  const round = f.round >= 2 && f.round
  const tools = f.tools.n >= 3 && f.tools.top.length > 0 && f.tools
  const oneWord = f.oneWord >= 50 && number(f.oneWord)
  const firstTime = !merged && f.right > 0 && `${f.right} of 100 edits right the first time`
  const mostly = f.model ? `, mostly with ${f.model}` : ''

  const mergedFact = merged && `${merged} pull requests merged${bigDay ? `, ${bigDay.n} on the busiest day` : ''}`
  const commandsFact = commands && `${commands} commands run by AI`
  const daysFact = `${days(f.days)} with AI${streak ? `, ${streak} of them in a row` : ''}`
  const growthFact = f.growth && `${f.growth.times} times as many AI steps a day as in ${f.growth.from}`
  const facts = known([
    daysFact,
    growthFact,
    tools && `${tools.n} AI tools, ${tools.top[0][1]} on ${days(tools.top[0][2])}`,
    helpers && `Up to ${helpers} AI helpers at the same time`,
    mergedFact,
    commandsFact,
    firstTime,
    !commands && f.peak >= 0 && `Busiest hour: ${clock(f.peak)}`,
    f.model && `Main model: ${f.model}`,
  ])

  // one line for each time another tool took over
  const changed = f.switches.length > 1 && f.switches.slice(-5).map(({ name, toolName }) => `From ${name}: ${toolName}`)

  const title: Maybe<Offer> = f.who && {
    name: 'My title',
    who: f.who.name,
    text: paragraphs(`${my} with AI made me The ${f.who.name}.`, f.who.why, 'Which title would you get?'),
  }

  const x: Maybe<Offer>[] = [
    {
      name: 'Numbers',
      text: paragraphs(
        `${my} with AI`,
        lines(
          days(f.days),
          streak && `${streak} of them in a row`,
          helpers && `${helpers} helpers at once`,
          merged && `${merged} pull requests merged`,
          firstTime,
          f.model && `Mostly with ${f.model}`,
        ),
        'What did yours look like?',
      ),
    },
    title,
    tools && {
      name: 'Tools',
      text: paragraphs(
        `I used ${tools.n} AI tools ${time}.`,
        lines(...tools.top.slice(0, 5).map(([, name, n]) => `${name}: ${days(n)}`)),
        'Which one is your number one?',
      ),
    },
    changed && {
      name: 'My main tool',
      text: paragraphs('The AI tool I used the most:', lines(...changed), 'What did yours look like?'),
    },
    f.boss && { name: 'The boss', text: paragraphs(`I talk to ${f.boss.talk}.`, `${f.boss.work} ${verb(f.boss)} the work.`, 'Even my AI has middle management.') },
    commands && { name: 'Funny', text: paragraphs(`My AI typed ${commands} commands ${time}.`, 'I typed "yes, go ahead".') },
    oneWord && { name: 'One word', text: paragraphs('I wrote one word to my AI.', `${oneWord} steps followed.`) },
    round && { name: 'Night shift', text: paragraphs(`On ${round} days ${time}, my AI worked all 24 hours.`, 'I did not.') },
    longer &&
      f.weekend >= 0.25 && {
        name: 'Weekend',
        text: paragraphs('My week, according to my AI:', lines('Monday to Friday: work', 'Saturday and Sunday: also work')),
      },
    bigDay && {
      name: 'Big day',
      text: paragraphs(
        `${merged} pull requests merged ${time}.`,
        `${bigDay.n} of them in one day, ${date(bigDay.date)}.`,
        `I'd like to thank coffee${f.model ? ` and ${f.model}` : ''}.`,
      ),
    },
    f.streak >= 30 &&
      f.lastOff && {
        name: 'Last day off',
        text: paragraphs(`My last day without AI was ${date(f.lastOff)}.`, `That is ${f.streak} days in a row. I should probably go outside.`),
      },
    !round && f.peak >= 0 && { name: 'Busiest hour', text: paragraphs(`${clock(f.peak)} is when I build the most with AI.`, 'When is your hour?') },
  ]

  const linkedin: Maybe<Offer>[] = [
    { name: 'Numbers', text: paragraphs(`${my} with AI, counted:`, bullets('•', facts), 'Do you know your own numbers?') },
    title,
    tools && {
      name: 'Tools',
      text: paragraphs(
        `I used ${tools.n} AI tools ${time}. The ones I used on the most days:`,
        bullets('•', tools.top.slice(0, 5).map(([, name, n]) => `${name}, ${days(n)}`)),
        'Which one do you open first in the morning?',
      ),
    },
    f.helpers >= 5 && {
      name: 'One person',
      text: paragraphs(
        `One person. ${number(f.helpers)} AI helpers working at the same time.`,
        `That was my busiest moment ${longer ? 'of ' + f.year : 'of the last 30 days'}. ` +
          (merged
            ? `Over the ${longer ? 'whole year' : 'last 30 days'} it came to ${merged} merged pull requests ` +
              `on ${days(f.days)} of building with AI${mostly}.`
            : `In total I worked with AI on ${days(f.days)}${mostly}.`),
        'How many do you run at once: one, a few, or a whole team of them?',
      ),
    },
    oneWord && {
      name: 'One word',
      text: paragraphs(
        `I wrote one word to my AI. ${oneWord} steps followed.`,
        'Of course one word is never just one word. The plan came in the messages before it.',
        'What was the shortest thing you wrote that started the most work?',
      ),
    },
    round && {
      name: 'Overnight',
      text: paragraphs(
        `On ${round} days ${time}, my AI worked in every single hour of the day.`,
        bullets('•', [daysFact, mergedFact, commandsFact]),
        'Would you let yours run overnight?',
      ),
    },
    {
      name: 'Question',
      text: paragraphs(
        `How many days did you work with AI ${time}?`,
        `I counted mine: ${f.days}${streak ? `, and ${streak} of them in a row` : ''}. The rest is in the picture.`,
        'Curious what your number is.',
      ),
    },
  ]

  const counted = 'Counted from the logs on my own computer:'
  const reddit: Maybe<Offer>[] = [
    {
      name: 'Numbers',
      title:
        `${my} with AI in one picture: ` +
        known([days(f.days), merged && `${merged} merged pull requests`, helpers && `${helpers} helpers at once`]).join(', '),
      text: paragraphs(counted, bullets('-', facts), 'How does yours compare?'),
    },
    title && {
      ...title,
      title: `${my} with AI made me "The ${title.who}". Which title would you get?`,
      text: paragraphs(f.who?.why, 'The picture shows the rest. What would yours be?'),
    },
    tools && {
      name: 'Tools',
      title: `I used ${tools.n} AI coding tools ${time}. These are the ones I used on the most days`,
      text: paragraphs(counted, bullets('-', tools.top.map(([, name, n]) => `${name}: ${days(n)}`)), 'Which ones did you drop, and why?'),
    },
    commands && {
      name: 'Commands',
      title: `My AI ran ${commands} terminal commands ${time}. How many did yours?`,
      text: paragraphs(counted, bullets('-', facts), 'What surprised you about your own usage?'),
    },
    oneWord && {
      name: 'One word',
      title: `I wrote one word to my AI and ${oneWord} steps followed. What was your shortest prompt with the most work behind it?`,
      text: paragraphs('The plan came from the prompts before it, so the word itself was only the go.', 'What was yours?'),
    },
    round && {
      name: 'Overnight',
      title: `On ${round} days ${time} my AI worked around the clock. Do you let yours run overnight?`,
      text: paragraphs(
        `I counted the days on which it was active in all 24 hours. The rest of my ${longer ? 'year' : 'last 30 days'} is in the picture.`,
        'What do you give it to do while you sleep, and how do you check the result in the morning?',
      ),
    },
    {
      name: 'Question',
      title: `On how many days did you use AI for coding ${time}?`,
      text: `Mine: ${days(f.days)}${streak ? `, ${streak} of them in a row` : ''}${mostly}. The picture shows the rest.`,
    },
  ]
  return { x: known(x), instagram: known(x), linkedin: known(linkedin), reddit: known(reddit) }
}
