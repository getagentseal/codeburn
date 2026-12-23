import type { ServerResponse } from 'node:http'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { fetchUsage, MAX_RESPONSE_BYTES, type Response } from '../../src/sharing/client.js'
import { generateIdentity, type Identity } from '../../src/sharing/identity.js'

describe('reading the answer of a peer', () => {
  let identity: Identity
  let server: Server
  let answer: (res: ServerResponse) => void

  beforeAll(async () => { identity = await generateIdentity('Peer') })

  beforeEach(async () => {
    server = createServer({ key: identity.key, cert: identity.cert }, (_req, res) => answer(res))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  })

  afterEach(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })

  const ask = (): Promise<Response> =>
    fetchUsage({ identity, host: '127.0.0.1', port: (server.address() as AddressInfo).port }, 'token')

  it('stops reading one that never ends', async () => {
    const chunk = Buffer.alloc(1024 * 1024, 'x')
    let sent = 0
    answer = res => {
      const send = (): void => {
        while (!res.destroyed && sent < 2 * MAX_RESPONSE_BYTES) {
          sent += chunk.length
          if (!res.write(chunk)) {
            res.once('drain', send)
            return
          }
        }
        res.end()
      }
      send()
    }
    await expect(ask()).rejects.toThrow('peer sent too much data')
    expect(sent).toBeLessThan(2 * MAX_RESPONSE_BYTES)
  })

  it('fails when the peer drops out halfway', async () => {
    answer = res => {
      res.write('{"current":')
      setTimeout(() => res.destroy(), 20)
    }
    await expect(ask()).rejects.toThrow()
  }, 5000)

  it('keeps a character that arrives in two parts', async () => {
    const body = Buffer.from(JSON.stringify({ name: 'Zoë' }))
    const split = body.indexOf(0xc3) + 1
    answer = res => {
      res.write(body.subarray(0, split))
      setTimeout(() => res.end(body.subarray(split)), 20)
    }
    expect((await ask()).json).toEqual({ name: 'Zoë' })
  })
})
