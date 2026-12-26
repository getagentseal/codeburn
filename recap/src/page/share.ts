import type { Recap } from '../types.js'
import { $, $$, choose, messageOf } from './dom.js'
import { download, type Progress } from './save.js'
import { HOW, texts, type NetworkName } from './texts.js'

type Kind = 'picture' | 'video'
interface Network {
  name: string
  limit?: number
  /** Posts have a title. */
  titled?: boolean
  /** Wide pictures look lost there. */
  tall?: boolean
  /** The website takes neither a text nor a pasted picture, so the person chooses the saved file. */
  byHand?: boolean
  link: (title: string, text: string) => string
}
interface Options {
  getFacts: () => Recap
  fileName: string
  getPicture: () => Promise<Blob>
  getVideo: (onProgress: Progress) => Promise<Blob>
  dropVideo: () => void
  stopFilm: () => void
  needsTall: () => void
}

const query = (values: Record<string, string>) => new URLSearchParams(values).toString().replaceAll('+', '%20')
const NETWORKS: Record<NetworkName, Network> = {
  x: { name: 'X', limit: 280, link: (_, text) => 'https://x.com/intent/tweet?' + query({ text }) },
  instagram: { name: 'Instagram', limit: 2200, tall: true, byHand: true, link: () => 'https://www.instagram.com/' },
  linkedin: { name: 'LinkedIn', link: (_, text) => 'https://www.linkedin.com/feed/?' + query({ shareActive: 'true', text }) },
  reddit: { name: 'Reddit', titled: true, link: (title, text) => 'https://www.reddit.com/submit?' + query({ type: 'TEXT', title, text }) },
}
const FILES = {
  picture: { type: 'image/png', ending: '.png', label: 'Picture' },
  video: { type: 'video/mp4', ending: '.mp4', label: 'Video' },
}
const KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'
const PHONE = matchMedia('(pointer: coarse)').matches && !!navigator.canShare
const NOT_COPIED = 'Your browser did not allow copying the text. Press “Copy text” before you paste.'

/** A small window at the left, so the next step on this page stays in sight. */
function besideThePanel() {
  const width = Math.min(640, screen.availWidth)
  const height = Math.min(760, window.outerHeight - 120)
  return `popup,width=${width},height=${height},left=${window.screenX + 40},top=${window.screenY + 100}`
}
async function copy(words: string) {
  try {
    await navigator.clipboard.writeText(words)
    return true
  } catch {
    return false
  }
}
async function copyPicture(file: Promise<Blob>) {
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': file })])
    return true
  } catch {
    return false
  }
}

export function createSharePanel({ getFacts, fileName, getPicture, getVideo, dropVideo, stopFilm, needsTall }: Options) {
  const textField = $<HTMLTextAreaElement>('#text')
  const titleField = $<HTMLTextAreaElement>('#title')
  const how = $<HTMLInputElement>('#how')
  const go = $<HTMLButtonElement>('#go')

  let offers = texts(getFacts())
  const chosen: Record<NetworkName, number> = { x: 0, instagram: 0, linkedin: 0, reddit: 0 }
  const edited = new Map<string, [title: string, text: string]>()
  let network: NetworkName = 'x'
  let kind: Kind = 'picture'
  let file: Promise<Blob> | null = null // what will be posted; the button waits for it
  let posting = false

  const text = () => textField.value.trim()
  const title = () => titleField.value.trim()
  const offerNow = () => offers[network][chosen[network]]
  const keyNow = () => [network, offerNow().name, offerNow().who, how.checked].join()

  function note(message: string, isNext = false) {
    $('#note').textContent = message
    $('#note').classList.toggle('next', isNext)
  }
  function measure() {
    for (const field of [textField, titleField]) {
      field.style.height = 'auto'
      field.style.height = field.scrollHeight + 'px'
    }
    const { limit } = NETWORKS[network]
    const left = (limit ?? 0) - [...text()].length
    $('#count').textContent = limit ? `${left} characters left` : ''
    $('#count').classList.toggle('bad', !!limit && left < 0)
  }
  function label(busy = '') {
    go.textContent = busy || (PHONE ? 'Share' : `Post on ${NETWORKS[network].name}`)
    go.disabled = !!busy
  }
  function explain() {
    const { name, byHand } = NETWORKS[network]
    if (PHONE) note(`Copies the text and opens the share window of your phone. Choose ${name} there.`)
    else if (byHand) note(`Saves the ${kind}, copies the text and opens ${name}. Press + there and choose the file.`)
    else if (kind === 'video') note(`Saves the video and opens ${name}. Then drag it in.`)
    else note(`Copies the picture and opens ${name}. Then press ${KEY}\u00a0V.`)
  }
  function showText() {
    const offer = offerNow()
    const [head, body] = edited.get(keyNow()) ?? [offer.title ?? '', offer.text + (how.checked ? '\n\n' + HOW[network] : '')]
    titleField.hidden = !NETWORKS[network].titled
    titleField.value = head
    textField.value = body
    measure()
  }
  function showNetwork() {
    $('#names span').textContent = `${offerNow().name} · ${offers[network].indexOf(offerNow()) + 1} of ${offers[network].length}`
    choose('#nets', 'net', network)
    showText()
    if (!go.disabled) label()
    explain()
  }

  /** Makes the file before the click: a browser opens its share window only right after one. */
  async function prepareFile() {
    const isVideo = kind === 'video'
    let mine: Promise<Blob> | undefined
    const isCurrent = () => mine === file
    file = null
    if (isVideo) {
      label('Making the video')
      mine = getVideo(share => isCurrent() && label(`Making the video, ${Math.round(share * 100)}%`))
    } else {
      dropVideo()
      label()
      go.disabled = true
      mine = getPicture()
    }
    file = mine
    try {
      await mine
      if (isCurrent()) label()
    } catch (problem) {
      if (!isCurrent()) return
      if (isVideo) chooseKind('picture')
      note(messageOf(problem))
    }
  }
  function chooseKind(next: Kind) {
    kind = next
    choose('#kind', 'kind', kind)
    explain()
    prepareFile()
  }

  /** Returns false if the phone cannot share this file. */
  async function shareOnPhone(ready: Promise<Blob>, name: string, head: string, body: string) {
    const parts: ShareData = { files: [new File([await ready], name, { type: FILES[kind].type })] }
    if (!NETWORKS[network].byHand) parts.text = [head, body].filter(Boolean).join('\n\n')
    if (!navigator.canShare(parts)) return false
    const copying = copy(body)
    await navigator.share(parts).catch(problem => {
      if (problem.name !== 'AbortError') throw problem
    })
    if (!(await copying)) note(NOT_COPIED)
    return true
  }
  async function post() {
    if (!file) return
    stopFilm()
    const ready = file
    const { link, byHand } = NETWORKS[network]
    const [head, body] = [title(), text()]
    const { ending, label: thing } = FILES[kind]
    const name = fileName + ending
    if (PHONE && (await shareOnPhone(ready, name, head, body))) return

    const copied = byHand ? await copy(body) : kind === 'picture' && (await copyPicture(ready))
    if (byHand || !copied) download(await ready, name)
    const opened = window.open(link(head, body), '_blank', besideThePanel())
    if (opened) opened.opener = null
    if (!opened) note('Your browser blocked the new window. Allow it for this page and press again.')
    else if (byHand && !copied) note(`${thing} saved to your Downloads. ${NOT_COPIED}`)
    else if (byHand) note(`${thing} saved to your Downloads, text copied. Press + there, choose the file and paste the text.`, true)
    else if (copied) note(`Now press ${KEY} V in the post. Your picture appears.`, true)
    else note(`${thing} saved. Now drag it from your Downloads into the post.`, true)
  }
  async function copyText() {
    const words = [NETWORKS[network].titled && title(), text()].filter(Boolean).join('\n\n')
    if (await copy(words)) return note('Text copied.')
    textField.select()
    note(`Your browser did not allow copying. The text is selected, press ${KEY} C.`)
  }

  for (const button of $$('#nets button')) {
    button.onclick = () => {
      network = button.dataset.net as NetworkName
      if (NETWORKS[network].tall) needsTall()
      showNetwork()
    }
  }
  for (const button of $$('#names [data-step]')) {
    button.onclick = () => {
      const { length } = offers[network]
      chosen[network] = (offers[network].indexOf(offerNow()) + Number(button.dataset.step) + length) % length
      showNetwork()
    }
  }
  for (const button of $$('#kind button')) button.onclick = () => chooseKind(button.dataset.kind as Kind)
  for (const field of [textField, titleField]) {
    field.oninput = () => {
      edited.set(keyNow(), [title(), textField.value])
      measure()
    }
  }
  how.onchange = showText
  go.onclick = async () => {
    if (posting) return
    posting = true
    await post().catch(problem => note(messageOf(problem)))
    posting = false
  }
  $('#copy').onclick = copyText
  showNetwork()

  return {
    note,
    filmChanged: prepareFile,
    titleChanged() {
      const before = offers
      offers = texts(getFacts())
      for (const key of Object.keys(offers) as NetworkName[]) {
        const { name } = before[key][chosen[key]]
        chosen[key] = Math.max(0, offers[key].findIndex(offer => offer.name === name)) // the text about the title comes and goes
      }
      showNetwork()
    },
  }
}
