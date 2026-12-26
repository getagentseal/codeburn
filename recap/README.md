# CodeBurn recap

One page that turns a person's usage into a card, a film with music, and a post for X, Instagram, LinkedIn or Reddit.
Everything happens in the browser on their own computer. Nothing is uploaded.

`codeburn recap` opens it: `src/recap.ts` calculates the data, `src/recap-page.ts` puts it into the page and serves that on this computer only.

## Commands

```bash
npm ci
npm run build         # ../dist/recap.html, the page for the CLI, and dist/sample.html with invented data
npm run typecheck
npm test              # rules, texts and where the music is cut
npm run test:browser  # draws all invented people and uses the page; needs Google Chrome
```

`node test/browser/run.mjs <folder>` also saves the card of every invented person in every style and size.

## How it works

- `fill.mjs` puts a `RecapData` object (`../src/recap-types.ts`) into the page. It holds totals only: no project names, session titles or prompts.
- `src/film/` draws. A picture depends only on the data, the style, the size and the second, so the card, the film on the page and the saved video always match. A fact that is missing leaves out its scene.
- `src/sound/` says which part of a track plays when. Every scene starts on a bar, at any tempo. The tracks lie in `music/` as `<name>.mp3`: 12 bars, then the last hit. They are not part of the repository, and a build without them makes silent films.
- `src/page/` plays, saves and shares. Videos are encoded frame by frame, not recorded.
- `fixtures/people.ts` holds invented people, from one day of usage to extreme amounts. Add one here when some data looks wrong.

## Good to know

- Styles paint in units, not pixels. Tall pictures keep all words inside a field that a story does not cover with its own buttons.
- Websites can only fill in the text of a post. The page copies the picture, so the person pastes it. A video is saved, and they drag it in.
- Where titles such as The Conductor begin is a guess (`src/film/titles.ts`). It needs data from real people.
