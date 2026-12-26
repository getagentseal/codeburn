import type { Film, FormatName, RecapData, StyleName, Title, TuneName } from '../types.js'
import { FLAME } from '../film/flame.js'
import { FORMATS } from '../film/formats.js'
import { STYLES, draw, timesOf } from '../film/index.js'
import { makerOf, prepare } from '../film/prepare.js'
import { TUNES } from '../sound/tunes.js'
import { $, choose, messageOf } from './dom.js'
import { loadLogos } from './logos.js'
import { music, tunes } from './music.js'
import { createPlayer } from './player.js'
import { copyPicture, download, pictureFile } from './save.js'
import { createSharePanel } from './share.js'
import { createVideoMaker } from './video.js'
import { waitForRecap } from './waiting.js'

const FONTS = ['500 30px G', '700 100px G', '800 100px G']

function addButton(parent: string, label: (string | Node)[], onclick: () => void) {
  const button = document.createElement('button')
  button.append(...label)
  button.onclick = onclick
  $(parent).append(button)
  return button
}
function wished<T extends string>(name: string, choices: Record<T, unknown>) {
  const value = new URLSearchParams(location.search).get(name)
  return value !== null && Object.hasOwn(choices, value) ? (value as T) : null
}

async function start() {
  $('#flame').setAttribute('d', FLAME)
  const data: RecapData | null = JSON.parse($('#data').textContent!) ?? (await waitForRecap())
  if (!data) return
  const { tools, model } = data.facts
  const shown = [...tools.top.map(([id]) => id), makerOf(model) ?? '']
  const [logos] = await Promise.all([loadLogos(shown), ...FONTS.map(font => document.fonts.load(font))])
  const facts = prepare(data, logos)
  const fileName = facts.title.toLowerCase().replaceAll(' ', '-') + '-with-ai'
  $('main').hidden = false
  $('header h1').textContent = document.title = facts.title.replace('My', 'Your') + ' with AI'
  const isPhone = matchMedia('(pointer: coarse) and (max-width: 620px)').matches

  let style = wished<StyleName>('style', STYLES) ?? 'posters'
  let format = FORMATS[wished<FormatName>('size', FORMATS) ?? (isPhone ? 'story' : 'wide')]
  let tune: TuneName | null = null // null: the tune that belongs to the style
  let silent = !tunes.length

  const tuneNow = () => tune ?? STYLES[style].tune
  let times = timesOf(style, facts, TUNES[tuneNow()].bpm)
  const film = (): Film => ({ style, facts: { ...facts }, times, format }) // a copy, so a new title does not get into a video that is being saved
  const audio = () => (silent ? null : music(times, tuneNow()))
  const picture = () => pictureFile(film())

  const video = createVideoMaker({ film, audio, key: () => [style, tuneNow(), silent, format.key, facts.who?.name].join() })
  const player = createPlayer({
    canvas: $<HTMLCanvasElement>('#cv'),
    progress: $('#bar i'),
    clock: $('#clock'),
    film,
    audio,
    onChange: playing => {
      $('#play').classList.toggle('on', playing)
      $('#play').ariaLabel = playing ? 'Pause' : 'Play'
    },
    onProblem: problem => panel.note(messageOf(problem)),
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
    choose('#who', 'who', facts.who?.name ?? '')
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
    panel.titleChanged()
    filmChanged()
  }
  function chooseTitle(next: Title | null) {
    player.stop()
    facts.who = next
    show()
    for (const key of small.keys()) if (!STYLES[key].untitled) paintSmall(key)
    player.showCard()
    panel.titleChanged()
    filmChanged()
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
  for (const { key, name, ratio } of Object.values(FORMATS)) {
    const hint = document.createElement('small')
    hint.textContent = ratio
    addButton('#formats', [name, hint], () => chooseFormat(key)).dataset.format = key
  }
  for (const title of [...facts.titles, null]) {
    const button = addButton('#who', [title?.name ?? 'No title'], () => chooseTitle(title))
    button.dataset.who = title?.name ?? ''
    button.title = title?.why ?? ''
  }
  for (const key of Object.keys(STYLES) as StyleName[]) {
    const card = Object.assign(document.createElement('canvas'), { width: 480, height: 270 })
    small.set(key, card)
    const button = addButton('#styles', [card, STYLES[key].name], () => chooseStyle(key))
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
        console.warn(STYLES[key].name, problem) // a computer without 3D graphics still gets the other styles
        button.remove()
        small.delete(key)
      }
    }
  }
  for (const key of tunes) addButton('#tunes', [TUNES[key].name], () => chooseTune(key)).dataset.tune = key
  addButton('#tunes', ['No music'], () => chooseTune('off')).dataset.tune = 'off'
  $('#music').hidden = !tunes.length

  $('#play').onclick = $('#cv').onclick = player.toggle
  $('#bar').onclick = event => {
    const { left, width } = $('#bar').getBoundingClientRect()
    player.seek(((event.clientX - left) / width) * times.total)
  }
  window.onkeydown = event => {
    const isTyping = event.target instanceof HTMLElement && /TEXTAREA|INPUT|BUTTON/.test(event.target.tagName)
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
    panel.note(isCopied ? 'Image copied. Paste it anywhere.' : 'Your browser did not allow copying the image. Press “Save image” instead.')
    if (isCopied) {
      button.textContent = 'Copied'
      await new Promise(done => setTimeout(done, 1600))
      button.textContent = 'Copy image'
    }
    button.disabled = false
  }
  $('#img').onclick = () =>
    picture()
      .then(file => download(file, fileName + '.png'))
      .catch(problem => panel.note(messageOf(problem)))
  const save = $<HTMLButtonElement>('#vid')
  save.onclick = async () => {
    player.stop()
    save.disabled = true
    try {
      const file = await video.get(share => {
        if (save.disabled) save.textContent = `${Math.round(share * 100)}%`
      }, true)
      download(file, fileName + '.mp4')
    } catch (problem) {
      panel.note(messageOf(problem))
    }
    save.textContent = 'Save video'
    save.disabled = false
  }
  try {
    chooseStyle(style)
  } catch {
    chooseStyle('posters')
  }
  paintStyles()
}

start()
