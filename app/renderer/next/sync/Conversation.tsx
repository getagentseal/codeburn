import { useEffect, useState } from 'react'
import { codeburn } from '../../lib/ipc'
import type { SessionRow } from '../../lib/types'
import type { Conversation } from '../../../../src/sharing/sync-types'
import { Card } from '../overview/Card'
import { say } from './labels'

export function SharedConversation({ source }: { source: NonNullable<SessionRow['synced']> }) {
  const [data, setData] = useState<Conversation | null>(null)
  const [cursor, setCursor] = useState(0)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    setData(null)
    setFailed(false)
    if (source.text && codeburn.syncMessages)
      codeburn.syncMessages(source.id, source.key, cursor).then(
        (v) => {
          if (active) setData(v)
        },
        () => {
          if (active) setFailed(true)
        },
      )
    return () => {
      active = false
    }
  }, [source.id, source.key, source.text, cursor])
  return (
    <Card title={source.name} hint={say('Shared session', 'Session partagée')}>
      {!source.text ? (
        <p>{say('Message sharing is off.', 'Le partage des messages est désactivé.')}</p>
      ) : failed ? (
        <p role="alert">{say('Unable to read messages.', 'Lecture des messages impossible.')}</p>
      ) : !data ? (
        <p role="status">…</p>
      ) : !data.messages.length && data.truncated ? (
        <p>{say('Message too large to sync.', 'Message trop long pour la synchronisation.')}</p>
      ) : !data.messages.length ? (
        <p>{say('No supported transcript available.', 'Aucun journal compatible disponible.')}</p>
      ) : (
        <>
          {cursor > 0 && (
            <button className="cb-link" onClick={() => setCursor(0)}>
              {say('Back to start', 'Retour au début')}
            </button>
          )}
          {data.messages.map((m, i) => (
            <details key={i} open={i === 0}>
              <summary>
                {m.role === 'user' ? say('Prompt', 'Demande') : say('Answer', 'Réponse')} · {new Date(m.at).toLocaleString()}
              </summary>
              <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', userSelect: 'text' }}>{m.text}</p>
            </details>
          ))}
          {data.next != null && (
            <button className="cb-link" onClick={() => setCursor(data.next!)}>
              {say('Next messages', 'Messages suivants')}
            </button>
          )}
          {data.truncated && <p>{say('This transcript was truncated.', 'Cette conversation a été tronquée.')}</p>}
        </>
      )}
    </Card>
  )
}
