import { SyncProgress } from './SyncPanel'
import { useState, useEffect } from 'react'
import { storyKeys, observationKeys, categories, presets, type Connection, type Category } from '../../../../src/sharing/sync-types'
import { codeburn, normalizeCliError } from '../../lib/ipc'
import { Card } from '../overview/Card'
import { Row, Switch } from '../settings/parts'
import { hint, label, say } from './labels'

export function SyncSettings({ refresh }: { refresh: () => void }) {
  const [items, setItems] = useState<Connection[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let active = true
    codeburn
      .deviceSync?.('status')
      .then((data) => {
        if (active) setItems(data as Connection[])
      })
      .catch((e) => {
        if (active) setError(normalizeCliError(e).message)
      })
    return () => {
      active = false
    }
  }, [revision])
  if (!codeburn.deviceSync) return null
  async function run(action: string, id: string, value?: string) {
    setBusy(true)
    setError('')
    try {
      const next = (await codeburn.deviceSync!(action, id, value)) as Connection[]
      setItems(next)
      refresh()
      if ((action === 'receive' && value !== 'off') || action === 'resume') {
        setItems((await codeburn.deviceSync!('quick', id)) as Connection[])
        refresh()
        setItems((await codeburn.deviceSync!('pull', id)) as Connection[])
        refresh()
      }
    } catch (e) {
      setError(normalizeCliError(e).message)
      setRevision((n) => n + 1)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card
      title={say('Sync', 'Synchronisation')}
      hint={say(
        'Additional sharing is off by default. Choose what to send on the source computer and what to import here. Existing live totals are separate.',
        'Le partage supplémentaire est désactivé par défaut. Choisis les données à envoyer sur le Mac source et à importer ici. Les totaux en direct restent indépendants.',
      )}
    >
      {error && <p role="alert">{error}</p>}
      <SyncProgress busy={busy} />
      {busy && <p role="status">{say('Updating…', 'Mise à jour…')}</p>}
      {!items.length && !error && (
        <p className="cb-sub">{say('Pair a computer to configure sync.', 'Associe un ordinateur pour régler la synchronisation.')}</p>
      )}
      {items.map((item) => (
        <SettingsItem key={item.id + item.direction + item.categories.join()} item={item} run={run} busy={busy} />
      ))}
    </Card>
  )
}

function SettingsItem({
  item,
  run,
  busy,
}: {
  item: Connection
  run: (action: string, id: string, choice?: string) => Promise<void>
  busy: boolean
}) {
  const [keys, setKeys] = useState<Category[]>(item.categories)
  const [enabled, setEnabled] = useState(item.enabled)
  const receive = item.direction === 'receive'
  const title = (receive ? say('Receive from ', 'Recevoir de ') : say('Send to ', 'Envoyer à ')) + item.name
  const dirty = enabled !== item.enabled || keys.join() !== item.categories.join()
  return (
    <div className="cb-item">
      <Row name={title} hint={<code>{item.id.slice(0, 12)}</code>}>
        <Switch
          label={title}
          on={enabled}
          disabled={busy}
          onChange={(v) => {
            setEnabled(v)
            if (v && !keys.length) setKeys(['usage'])
          }}
        />
      </Row>
      {enabled && (
        <>
          <div className="cb-sync">
            {(['essential', 'advanced', 'complete'] as const).map((level) => (
              <button
                type="button"
                className="cb-button plain"
                disabled={busy}
                key={level}
                aria-pressed={keys.join() === presets[level].join()}
                onClick={() => setKeys([...presets[level]])}
              >
                {level === 'essential'
                  ? say('Essential', 'Essentielle')
                  : level === 'advanced'
                    ? say('Advanced', 'Avancée')
                    : say('Complete', 'Complète')}
              </button>
            ))}
          </div>
          {(keys.includes('prompts') || keys.includes('replies')) && (
            <p role="alert" className="cb-alert">
              {say(
                'Messages can contain private code or secrets. Copies are stored on the receiving device. Masking is incomplete.',
                'Les messages peuvent contenir du code privé ou des secrets. Une copie est enregistrée sur le Mac destinataire. Le masquage est partiel.',
              )}
            </p>
          )}
          {categories.map((k) => (
            <Row key={k} name={label(k)} hint={hint(k)}>
              <Switch
                label={label(k)}
                disabled={busy}
                on={keys.includes(k)}
                onChange={(on) =>
                  setKeys(
                    categories.filter((key) => {
                      if (key === k) return on
                      if (on && k === 'stories' && storyKeys.some((v) => v === key)) return true
                      if (!on && key === 'stories' && storyKeys.some((v) => v === k)) return false
                      if (on && k === 'accounts' && key === 'sessions') return true
                      if (!on && key === 'accounts' && k === 'sessions') return false
                      if (on && k === 'delivery' && ['pulls', 'hours', 'results'].includes(key)) return true
                      if (!on && key === 'delivery' && ['pulls', 'hours', 'results'].includes(k)) return false
                      if (on && k === 'observations' && observationKeys.some((v) => v === key)) return true
                      if (!on && key === 'observations' && observationKeys.some((v) => v === k)) return false
                      if (on && (k === 'prompts' || k === 'replies') && key === 'sessions') return true
                      if (!on && k === 'sessions' && (key === 'prompts' || key === 'replies')) return false
                      return keys.includes(key)
                    }),
                  )
                }
              />
            </Row>
          ))}
        </>
      )}
      {receive && dirty && item.saved && (
        <p className="cb-hint">
          {say(
            'Saving replaces the imported copy. Local history is kept.',
            'Enregistrer remplace la copie importée et conserve l’historique local.',
          )}
        </p>
      )}
      {dirty && (
        <button
          type="button"
          className="cb-link"
          disabled={busy || (enabled && !keys.length)}
          onClick={() => run(item.direction, item.id, enabled ? keys.join(',') : 'off')}
        >
          {say('Save choices', 'Enregistrer les choix')}
        </button>
      )}
      {receive && item.enabled && !dirty && (
        <>
          <Row
            name={say('Usage and statistics', 'Usage et statistiques')}
            hint={say('Every 5 minutes', 'Toutes les 5 minutes') + (item.saved ? ' · ' + new Date(item.saved).toLocaleString() : '')}
          >
            {!item.paused && (
              <button type="button" className="cb-link" disabled={busy} onClick={() => run('quick', item.id)}>
                {say('Quick sync', 'Synchro rapide')}
              </button>
            )}
          </Row>
          <Row
            name={say('Full history', 'Historique complet')}
            hint={
              say(
                'Every 15 minutes while running. Git and optimization scans run daily when enabled.',
                'Toutes les 15 minutes quand l’application tourne. Analyses Git et optimisation quotidiennes si activées.',
              ) + (item.fullSaved ? ' · ' + new Date(item.fullSaved).toLocaleString() : '')
            }
          >
            {!item.paused && (
              <button type="button" className="cb-link" disabled={busy} onClick={() => run('pull', item.id)}>
                {say('Full sync', 'Synchro complète')}
              </button>
            )}
          </Row>
          <Row
            name={say('Automatic sync', 'Synchronisation automatique')}
            hint={
              item.available?.map(label).join(' · ') ||
              say('Check the sharing permissions on the source.', 'Vérifie les autorisations du Mac source.')
            }
          >
            <button type="button" className="cb-link" disabled={busy} onClick={() => run(item.paused ? 'resume' : 'pause', item.id)}>
              {item.paused ? say('Resume', 'Reprendre') : say('Pause', 'Suspendre')}
            </button>
          </Row>
          <button type="button" className="cb-link" disabled={busy} onClick={() => setEnabled(false)}>
            {say('Stop and clear imported data…', 'Arrêter et effacer la copie importée…')}
          </button>
        </>
      )}
      {item.error && <p role="alert">{item.error}</p>}
    </div>
  )
}
