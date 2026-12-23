import { useCallback, useEffect, useState, type FormEvent } from 'react'

import { t } from '../../i18n'
import { codeburn, normalizeCliError } from '../../lib/ipc'
import type { CliError } from '../../lib/types'
import { Segments } from '../frame/Segments'
import { Card } from '../overview/Card'
import { Ask, Failure, Reading, Row, Told, Unread, useChange, useGoOn } from '../settings/parts'

type Adds = { commands?: string[]; syncAttributes?: Array<{ key: string; disclosure?: string }>; payloadSections?: string[]; spanKinds?: string[] }
type Plugin = { name: string; version?: string; status: 'loaded' | 'rejected'; reason?: string; capabilities?: Adds }

const KINDS = [['commands', 'command'], ['syncAttributes', 'field'], ['payloadSections', 'section'], ['spanKinds', 'kind']] as const

/** "2 commands · 1 field". */
function addsText(adds: Adds | undefined): string {
  const parts = KINDS.flatMap(([key, word]) => {
    const count = adds?.[key]?.length ?? 0
    return count === 0 ? [] : [t(`next.plugins.${word}.${count === 1 ? 'one' : 'other'}`, { count })]
  })
  return parts.length > 0 ? parts.join(' · ') : t('next.plugins.adds.nothing')
}

export function Installed() {
  const [plugins, setPlugins] = useState<Plugin[] | null>(null)
  const [error, setError] = useState<CliError | null>(null)
  const [adding, setAdding] = useState(false)
  const [done, setDone] = useState('')

  const read = useCallback(async () => {
    setError(null)
    try { setPlugins(await codeburn.pluginList() as Plugin[]) } catch (reason) { setError(normalizeCliError(reason)) }
  }, [])
  useEffect(() => { void read() }, [read])

  const changed = async (text: string) => { setAdding(false); await read(); setDone(text) }

  return (
    <Card
      className="cb-plugins-list"
      title={!plugins ? t('next.plugins.list') : plugins.length === 0 ? t('next.plugins.list.none') : t(plugins.length === 1 ? 'next.plugins.list.one' : 'next.plugins.list.other', { count: plugins.length })}
      hint={t(plugins?.length === 0 ? 'next.plugins.list.none.hint' : 'next.plugins.list.hint')}
      action={!adding && <button type="button" className="cb-link" onClick={() => { setDone(''); setAdding(true) }}>{t('next.plugins.add')}</button>}
    >
      {adding && <Install onCancel={() => setAdding(false)} onDone={changed} />}
      {done && <p className="cb-hint cb-plugins-done" role="status">{done}</p>}
      {error ? <Unread error={error} onRetry={() => void read()} /> : !plugins && <Reading />}
      {plugins?.map(plugin => <Item key={plugin.name} plugin={plugin} onChecked={read} onRemoved={() => changed(t('next.plugins.removed', { name: plugin.name }))} />)}
    </Card>
  )
}

function Item({ plugin, onChecked, onRemoved }: { plugin: Plugin; onChecked: () => Promise<void>; onRemoved: () => Promise<void> }) {
  const { name, version, status, reason, capabilities } = plugin
  const [open, setOpen] = useState(false)
  const [asked, setAsked] = useState(false)
  const [fine, setFine] = useState(false)
  const change = useChange()

  const check = async () => {
    setFine(false)
    if (await change.run(t('next.plugins.check.failed'), () => codeburn.pluginVerify(name))) { setFine(true); await onChecked() }
  }
  const remove = async () => {
    setAsked(false)
    if (await change.run(t('next.plugins.remove.failed'), () => codeburn.pluginRemove(name))) await onRemoved()
  }

  return (
    <div className="cb-item">
      <Row
        name={<span className="cb-named"><span className="cb-cut">{name}</span>{version && <span className="cb-sub">{version}</span>}</span>}
        hint={status === 'loaded' ? addsText(capabilities) : <><span className="cb-alert">{t('next.plugins.rejected')}</span>{reason && <span>{reason}</span>}</>}
      >
        <button type="button" className="cb-link" disabled={change.busy} aria-label={`${t('next.plugins.check')}: ${name}`} onClick={() => void check()}>{t('next.plugins.check')}</button>
        <button type="button" className="cb-link" disabled={change.busy || asked} aria-label={t('next.filter.remove', { name })} onClick={() => setAsked(true)}>{t('next.settings.remove')}</button>
      </Row>
      {fine && <p className="cb-hint" role="status">{t('next.plugins.check.fine')}</p>}
      <Failure failed={change.failed} />
      {asked && <Ask text={t('next.plugins.remove.ask', { name })} yes={t('next.settings.remove')} busy={change.busy} onNo={() => setAsked(false)} onYes={() => void remove()} />}
      {status === 'loaded' && <details className="cb-more" onToggle={event => setOpen(event.currentTarget.open)}><summary aria-label={`${t('next.plugins.details')}: ${name}`}>{t('next.plugins.details')}</summary>{open && <Details name={name} />}</details>}
    </div>
  )
}

type Manifest = Adds & { description?: string; capabilities?: Adds }

function Details({ name }: { name: string }) {
  const [manifest, setManifest] = useState<Manifest | null>(null)
  const [error, setError] = useState<CliError | null>(null)
  const read = useCallback(async () => {
    setError(null)
    try { setManifest(await codeburn.pluginInfo(name) as Manifest) } catch (reason) { setError(normalizeCliError(reason)) }
  }, [name])
  useEffect(() => { void read() }, [read])

  if (error) return <Unread error={error} onRetry={() => void read()} />
  if (!manifest) return <Reading />
  const adds = manifest.capabilities ?? manifest
  const lists: Array<[string, string[]]> = [
    ['command', adds.commands ?? []],
    ['section', adds.payloadSections ?? []],
    ['kind', adds.spanKinds ?? []],
  ]
  return (
    <div className="cb-plugins-details">
      {manifest.description && <p>{manifest.description}</p>}
      <dl className="cb-terms">
        {lists.map(([word, names]) => names.length > 0 && <div key={word}><dt>{t(`next.plugins.${word}`)}</dt><dd>{names.map(item => <code key={item}>{item}</code>)}</dd></div>)}
        {!!adds.syncAttributes?.length && <div><dt>{t('next.plugins.field')}</dt><dd>{adds.syncAttributes.map(({ key, disclosure }) => <p key={key}><code>{key}</code>{disclosure && <span className="cb-hint">{disclosure}</span>}</p>)}</dd></div>}
      </dl>
    </div>
  )
}

function Install({ onCancel, onDone }: { onCancel: () => void; onDone: (text: string) => Promise<void> }) {
  const [from, setFrom] = useState<'team' | 'folder'>('team')
  const [typed, setTyped] = useState('')
  const [folder, setFolder] = useState<string | null>(null)
  const choice = useChange()
  const change = useChange()
  const box = useGoOn<HTMLFormElement>()
  const source = from === 'team' ? typed.trim() : folder ?? ''

  const choose = () => choice.run(t('next.settings.export.unchosen'), async () => {
    const chosen = await codeburn.chooseDirectory()
    if (chosen) setFolder(chosen)
  })
  const install = async (event: FormEvent) => {
    event.preventDefault()
    if (!source) return
    let told = ''
    const ok = await change.run(t('onboarding.installFlow.installFailedFallback'), async () => {
      const result = await codeburn.pluginAdd(source)
      told = /Plugin "([^"]+)" installed/.exec(result.stdout)?.[1] ?? ''
      return result
    })
    if (ok) await onDone(told ? t('next.plugins.installed', { name: told.replace('@', ' ') }) : t('next.plugins.installed.unnamed'))
  }

  return (
    <form ref={box} className="cb-plugins-install" onSubmit={event => void install(event)} onKeyDown={event => { if (event.key === 'Escape' && !change.busy) onCancel() }}>
      <Row name={t('next.plugins.from')}>
        <Segments label={t('next.plugins.from')} options={(['team', 'folder'] as const).map(value => ({ value, label: t(`next.plugins.from.${value}`) }))} value={from} onChange={setFrom} />
      </Row>
      {from === 'team'
        ? <Row name={t('next.plugins.name')} hint={t('next.plugins.name.hint')}><input className="cb-field" aria-label={t('next.plugins.name')} spellCheck={false} autoFocus value={typed} onChange={event => setTyped(event.target.value)} /></Row>
        : <Row name={t('next.settings.export.folder')} hint={folder ? <span className="cb-cut">{folder}</span> : t('next.settings.export.nowhere')}><button type="button" className="cb-button plain" disabled={choice.busy} onClick={() => void choose()}>{t('next.settings.export.choose')}</button></Row>}
      <Failure failed={choice.failed} />
      <Failure failed={change.failed} />
      {change.failed?.reason.includes('no-sync-config') && <p className="cb-hint"><Told text={t('next.plugins.unsynced')} /></p>}
      <div className="cb-ask">
        <p>{t('next.plugins.trust')}</p>
        <div className="cb-acts">
          <button type="button" className="cb-button plain" disabled={change.busy} onClick={onCancel}>{t('next.settings.cancel')}</button>
          <button type="submit" className="cb-button" disabled={!source || change.busy}>{t(change.busy ? 'next.plugins.installing' : 'next.plugins.install')}</button>
        </div>
      </div>
    </form>
  )
}
