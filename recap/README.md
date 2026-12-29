# CodeBurn recap

One page that turns a person's usage into a card, a film, and a post for X, Instagram, LinkedIn or Reddit.
Everything happens in the browser on their own computer. Nothing is uploaded.

`codeburn recap` opens it: `src/recap.ts` calculates the data, `src/recap-page.ts` puts it into the page and serves that on this computer only.

## Commands

```bash
npm ci
npm run build         # ../dist/recap.html, the page for the CLI, and dist/sample.html with invented data
npm run typecheck
npm test              # rules, texts in every language and where the music is cut
npm run test:browser  # draws all invented people, measures the words of every language and uses the page; needs Google Chrome
```

`node test/browser/run.mjs <folder>` also saves the card of every invented person in every style and size.

## How it works

- `fill.mjs` puts a `RecapData` object (`../src/recap-types.ts`) into the page. It holds totals only: no project names, session titles or prompts.
- `src/film/` draws. A picture depends only on the data, the style, the size and the second, so the card, the film on the page and the saved video always match. A fact that is missing leaves out its scene.
- `src/sound/` says which part of a track plays when. Every scene starts on a bar, at any tempo. The tracks lie in `music/` as `<name>.mp3`: 12 bars, then the last hit. All of them are CC0, so everybody may use them in a video of their own, without a credit. Take only such tracks, and list them in `../THIRD_PARTY_NOTICES.md`.
- `src/languages/` holds every word of the page, the films and the posts, one file for each language. `prepare` puts the language into the recap, so all of them follow it. A new language is one more file and one line in `index.ts`; the tests then check it with all invented people.
- `src/page/` plays, saves and shares. Videos are encoded frame by frame, not recorded.
- `fixtures/people.ts` holds invented people, from one day of usage to extreme amounts. Add one here when some data looks wrong.

## Good to know

- Styles paint in units, not pixels. Tall pictures keep all words inside a field that a story does not cover with its own buttons.
- Our font has Latin and Cyrillic letters. Japanese, Korean and Chinese come from the fonts of the computer, so they look a little different on each system.
- X counts Japanese, Korean and Chinese letters twice (`lengthOnX`).
- Websites can only fill in the text of a post. The page copies the picture, so the person pastes it. A video is saved, and they drag it in.
- Where titles such as The Conductor begin is a guess (`src/film/titles.ts`). It needs data from real people.
