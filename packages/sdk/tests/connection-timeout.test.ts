import { afterEach, expect, it, vi } from 'vitest'
import { HttpClient } from '../src/http.js'
import { AccountsResource } from '../src/resources/accounts.js'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('waits longer than the default deadline only for the connection check', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout')
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true, data: {} }))))
  const accounts = new AccountsResource(new HttpClient({ baseUrl: 'https://w.example', apiKey: 'k', timeout: 30_000 }))
  await accounts.checkConnection('a')
  await accounts.list()
  expect(timeout.mock.calls.map((c) => c[0])).toEqual([300_000, 30_000])
})
