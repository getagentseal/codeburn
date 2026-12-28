import type { Film, FormatName, RecapData, StyleName, Title, TuneName } from '../types.js'
import { FLAME } from '../film/flame.js'
import { FORMATS } from '../film/formats.js'
import { STYLES, draw, timesOf } from '../film/index.js'
import { makerOf, prepare } from '../film/prepare.js'
import { LANGUAGES, languageOf, type LanguageName } from '../languages/index.js'
import { TUNES } from '../sound/tunes.js'
import { $, choose, messageOf, speak } from './dom.js'
import { loadLogos } from './logos.js'
import { music } from './music.js'
import { createPlayer } from './player.js'
import { copyPicture, download, pictureFile } from './save.js'
import { createSharePanel } from './share.js'
import { createVideoMaker } from './video.js'
import { waitForRecap } from './waiting.js'

/** Our own font has one file for Latin and one for Russian letters. */
const LETTERS = ['A', 'Я']
const KEPT = 'language'

function addButton(parent: string, label: (string | Node)[], onclick: () => void) {
  const button = document.createElement('button')
  button.append(...label)
  button.onclick = onclick
  $(parent).append(button)
  return button
}
/** A part of a button whose words follow the language. */
const said = (path: string) => {
  const words = document.createElement('span')
  words.dataset.say = path
  return words
}
function wished<T extends string>(name: string, choices: Record<T, unknown>) {
  const value = new URLSearchParams(location.search).get(name)
  return value !== null && Object.hasOwn(choices, value) ? (value as T) : null
}

/** What the person chose here before, or what their browser speaks. */
function firstLanguage(): LanguageName {
  let kept: string | null = null
  try {
    kept = localStorage.getItem(KEPT)
  } catch {
    // a browser can forbid it, then the choice only lasts until the page is closed
  }
  return wished('lang', LANGUAGES) ?? (kept && kept in LANGUAGES ? (kept as LanguageName) : languageOf(navigator.languages))
}

async function start() {
  let spoken = firstLanguage()
  const language = () => LANGUAGES[spoken]
  const words = () => language().page
  speak(language())
  $('#flame').setAttribute('d', FLAME)
  const ready: RecapData | null = JSON.parse($('#data').textContent!)
  const { recap: data, away } = ready ? { recap: ready } : await waitForRecap(language())
  if (!data) return
  const { tools, model } = data.facts
  const shown = [...tools.top.map(([id]) => id), makerOf(model) ?? '']
  const [logos] = await Promise.all([loadLogos(shown), ...LETTERS.map(letter => document.fonts.load('800 100px G', letter))])
  let facts = prepare(data, language(), logos)
  const fileName = `my-${facts.whole ?? '30-days'}-with-ai`
  $('main').hidden = false
  const isPhone = matchMedia('(pointer: coarse) and (max-width: 620px)').matches

  let style = wished<StyleName>('style', STYLES) ?? 'posters'
  let format = FORMATS[wished<FormatName>('size', FORMATS) ?? (isPhone ? 'story' : 'wide')]
  let tune: TuneName | null = null // null: the tune that belongs to the style
  let silent = false

  const tuneNow = () => tune ?? STYLES[style].tune
  let times = timesOf(style, facts, TUNES[tuneNow()].bpm)
  const film = (): Film => ({ style, facts: { ...facts }, times, format }) // a copy, so a new title does not get into a video that is being saved
  const audio = () => (silent ? null : music(times, tuneNow()))
  const picture = () => pictureFile(film())

  const video = createVideoMaker({ film, audio, key: () => [style, tuneNow(), silent, format.key, facts.who?.key, spoken].join() })
  const player = createPlayer({
    canvas: $<HTMLCanvasElement>('#cv'),
    progress: $('#bar i'),
    clock: $('#clock'),
    film,
    audio,
    onChange: playing => {
      $('#play').classList.toggle('on', playing)
      $('#play').ariaLabel = playing ? words().pause : words().play
    },
    onProblem: problem => panel.note(messageOf(problem, language())),
  })
  const panel = createSharePanel({
    getFacts: () => (STYLES[style].untitled ? { ...facts, who: null } : facts),
    fileName,
    getPicture: picture,
    getVideo: video.get,
    dropVideo: video.drop,
    stopFilm: player.stop,
    needsTall: () => format.tall || chooseFormat('post'),
  })

  function show() {
    times = timesOf(style, facts, TUNES[tuneNow()].bpm)
    $('#stage').style.setProperty('--shape', `${format.W}/${format.H}`)
    $('#titles').hidden = !!STYLES[style].untitled
    choose('#who', 'who', facts.who?.key ?? '')
    choose('#formats', 'format', format.key)
    choose('#styles', 'style', style)
    choose('#tunes', 'tune', silent ? 'off' : tuneNow())
  }
  function filmChanged() {
    video.filmChanged()
    audio()?.catch(() => {}) // ready before the person presses Play
    panel.filmChanged()
  }
  function chooseStyle(next: StyleName) {
    player.stop()
    style = next
    show()
    player.showCard()
    panel.wordsChanged()
    filmChanged()
  }
  function wordsChanged() {
    show()
    player.showCard()
    panel.wordsChanged()
    filmChanged()
  }
  function chooseTitle(next: Title | null) {
    player.stop()
    facts.who = next
    for (const key of small.keys()) if (!STYLES[key].untitled) paintSmall(key)
    wordsChanged()
  }
  function chooseLanguage(next: LanguageName) {
    player.stop()
    spoken = next
    const mine = facts.who?.key
    facts = prepare(data!, language(), logos)
    facts.who = facts.titles.find(({ key }) => key === mine) ?? null
    try {
      localStorage.setItem(KEPT, spoken)
    } catch {
      // see firstLanguage
    }
    dress()
    paintStyles()
    wordsChanged()
  }
  /** Everything on the page that has words of its own. */
  function dress() {
    $('#who').replaceChildren()
    for (const title of [...facts.titles, null]) {
      const button = addButton('#who', [title?.name ?? words().noTitle], () => chooseTitle(title))
      button.dataset.who = title?.key ?? ''
      button.title = title?.why ?? ''
    }
    speak(language())
    $('header h1').textContent = document.title = words().heading(facts.whole)
    $('#away').hidden = !away
    $('#away').textContent = words().away(away ?? [])
  }
  function chooseFormat(next: FormatName) {
    const was = player.isPlaying()
    player.stop()
    format = FORMATS[next]
    show()
    player.seek(player.place() * times.total)
    filmChanged()
    if (was) player.play()
  }
  function chooseTune(next: TuneName | 'off') {
    const place = player.place()
    const was = player.isPlaying()
    player.stop()
    silent = next === 'off'
    if (next !== 'off') tune = next
    show()
    player.seek((!silent && place > 0.99 ? 0 : place) * times.total)
    filmChanged()
    if (was || !silent) player.play()
  }

  const small = new Map<StyleName, HTMLCanvasElement>()
  const paintSmall = (key: StyleName) => {
    const card = small.get(key)
    if (card) draw(card, { style: key, facts, times, format: FORMATS.wide }, times.total, 480)
  }
  for (const [name, { name: own }] of Object.entries(LANGUAGES)) $('#language').append(new Option(own, name, false, name === spoken))
  $('#language').onchange = () => chooseLanguage($<HTMLSelectElement>('#language').value as LanguageName)
  for (const { key, ratio } of Object.values(FORMATS)) {
    const hint = document.createElement('small')
    hint.textContent = ratio
    addButton('#formats', [said(`formats.${key}`), hint], () => chooseFormat(key)).dataset.format = key
  }
  for (const key of Object.keys(STYLES) as StyleName[]) {
    const card = Object.assign(document.createElement('canvas'), { width: 480, height: 270 })
    small.set(key, card)
    const button = addButton('#styles', [card, said(`styles.${key}`)], () => chooseStyle(key))
    button.dataset.style = key
    button.disabled = true
  }
  /** One at a time, so the page is there at once. The city comes last: in 3D it takes seconds without a graphics chip. */
  async function paintStyles() {
    for (const key of [...small.keys()].sort((a, b) => Number(a === 'city') - Number(b === 'city'))) {
      await new Promise(done => requestAnimationFrame(() => setTimeout(done)))
      const button = $<HTMLButtonElement>(`#styles [data-style=${key}]`)
      try {
        paintSmall(key)
        button.disabled = false
      } catch (problem) {
        console.warn(key, problem) // a computer without 3D graphics still gets the other styles
        button.remove()
        small.delete(key)
      }
    }
  }
  for (const key of Object.keys(TUNES) as TuneName[]) addButton('#tunes', [TUNES[key].title], () => chooseTune(key)).dataset.tune = key
  addButton('#tunes', [said('noMusic')], () => chooseTune('off')).dataset.tune = 'off'

  $('#play').onclick = $('#cv').onclick = player.toggle
  $('#bar').onclick = event => {
    const { left, width } = $('#bar').getBoundingClientRect()
    player.seek(((event.clientX - left) / width) * times.total)
  }
  window.onkeydown = event => {
    const isTyping = event.target instanceof HTMLElement && /TEXTAREA|INPUT|BUTTON|SELECT/.test(event.target.tagName)
    if (isTyping || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key === ' ') {
      event.preventDefault()
      player.toggle()
    }
    if (event.key === 'ArrowRight') player.step(true)
    if (event.key === 'ArrowLeft') player.step(false)
  }
  $('#copyimg').onclick = async () => {
    const button = $<HTMLButtonElement>('#copyimg')
    button.disabled = true
    const isCopied = await copyPicture(picture())
    panel.note(isCopied ? words().imageCopied : words().imageNotCopied)
    if (isCopied) {
      button.textContent = words().copied
      await new Promise(done => setTimeout(done, 1600))
      button.textContent = words().copyImage
    }
    button.disabled = false
  }
  $('#img').onclick = () =>
    picture()
      .then(file => download(file, fileName + '.png'))
      .catch(problem => panel.note(messageOf(problem, language())))
  const save = $<HTMLButtonElement>('#vid')
  save.onclick = async () => {
    player.stop()
    save.disabled = true
    try {
      const file = await video.get(share => {
        if (save.disabled) save.textContent = language().percent(Math.round(share * 100))
      }, true)
      download(file, fileName + '.mp4')
    } catch (problem) {
      panel.note(messageOf(problem, language()))
    }
    save.textContent = words().saveVideo
    save.disabled = false
  }
  dress()
  try {
    chooseStyle(style)
  } catch {
    chooseStyle('posters')
  }
  paintStyles()
}

start()
