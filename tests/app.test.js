import { useTempData, blockedRequests } from './helpers/setup.js'
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { searchFlights as realFastFlights } from '../server/providers/fastflights.js'
import { read, write } from '../server/store.js'
import { getUsage, LIMITS } from '../server/usage.js'
import { fakeProviders, startTestServer, offer, SEARCH_QS } from './helpers/server.js'

let temp
let running

// Biblioteca falsa: a verdadeira não vem instalada (ver server/providers/fastflights.js)
const fakeLibrary = async () => ({ createQuery: (q) => q, Passengers: class {}, getFlights: async () => [] })

const useCalls = (calls) => write('usage', { month: new Date().toISOString().slice(0, 7), calls })

async function get(providers, path) {
  running = await startTestServer(providers)
  const res = await fetch(running.url + path)
  return { status: res.status, body: await res.json() }
}

beforeEach(() => {
  temp = useTempData()
})

afterEach(async () => {
  await running?.close()
  running = null
  temp.cleanup()
})

const withCacheOffer = {
  travelpayouts: { searchFlights: async () => [offer()] },
}

test('fast-flights com erro vira aviso e não derruba a busca', async () => {
  const { status, body } = await get(
    fakeProviders({
      ...withCacheOffer,
      fastflights: {
        enabled: () => true,
        searchFlights: async () => {
          throw new Error('quebrou')
        },
      },
    }),
    `/api/flights?${SEARCH_QS}`
  )
  assert.equal(status, 200)
  assert.equal(body.data.length, 1)
  assert.deepEqual(body.warnings, ['Google (vivo): quebrou'])
})

test('fast-flights lento vira aviso de timeout e não derruba a busca', async () => {
  const neverEnds = () => new Promise(() => {})
  const started = Date.now()
  const { status, body } = await get(
    fakeProviders({
      ...withCacheOffer,
      fastflights: {
        enabled: () => true,
        searchFlights: (params) => realFastFlights(params, { load: fakeLibrary, search: neverEnds, timeoutMs: 20 }),
      },
    }),
    `/api/flights?${SEARCH_QS}`
  )
  assert.equal(status, 200)
  assert.equal(body.data.length, 1)
  assert.deepEqual(body.warnings, ['Google (vivo): timeout'])
  assert.ok(Date.now() - started < 2000)
})

test('fast-flights: resposta rápida não deixa timer pendente', async () => {
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
  const before = timers()
  await realFastFlights(
    { origin: 'GRU', destination: 'GIG', departureDate: '2026-12-10' },
    { load: fakeLibrary, timeoutMs: 60_000 }
  )
  assert.equal(timers(), before)
})

const failing = (message) => async () => {
  throw new Error(message)
}

test('fast-flights com erro e cache vazio responde 200 com aviso e datas vizinhas', async () => {
  const nearby = [{ departureDate: '2026-12-11', returnDate: null, price: 300, transfers: 0 }]
  const { status, body } = await get(
    fakeProviders({
      travelpayouts: { nearbyDates: async () => nearby },
      fastflights: { enabled: () => true, searchFlights: failing('quebrou') },
    }),
    `/api/flights?${SEARCH_QS}`
  )
  assert.equal(status, 200)
  assert.deepEqual(body.data, [])
  assert.deepEqual(body.warnings, ['Google (vivo): quebrou'])
  assert.deepEqual(body.nearby, nearby)
})

test('todas as fontes com erro respondem 502 com as mensagens', async () => {
  const { status, body } = await get(
    fakeProviders({
      travelpayouts: { searchFlights: failing('sem token'), latestPrices: failing('sem token') },
      fastflights: { enabled: () => true, searchFlights: failing('quebrou') },
    }),
    `/api/flights?${SEARCH_QS}`
  )
  assert.equal(status, 502)
  assert.equal(body.error, 'Travelpayouts: sem token | Travelpayouts latest: sem token | Google (vivo): quebrou')
})

test('resposta traz a confiança de cada oferta', async () => {
  const { body } = await get(fakeProviders(withCacheOffer), `/api/flights?${SEARCH_QS}`)
  assert.equal(body.data[0].confidence, 'fresh')
})

test('sem oferta de cache a verificação automática não gasta SerpAPI', async () => {
  let calls = 0
  const { body } = await get(
    fakeProviders({
      fastflights: {
        enabled: () => true,
        searchFlights: async () => [offer({ source: 'google-live', live: true })],
      },
      serpapi: {
        enabled: () => true,
        verifyPrice: async () => {
          calls++
          return { cheapest: 500 }
        },
      },
    }),
    `/api/flights?${SEARCH_QS}`
  )
  assert.equal(calls, 0)
  assert.equal(body.verified, null)
  assert.equal(body.data.length, 1)
})

async function searchThreeTimes(verifyPrice) {
  const calls = { count: 0 }
  running = await startTestServer(
    fakeProviders({
      ...withCacheOffer,
      serpapi: {
        enabled: () => true,
        verifyPrice: async () => {
          calls.count++
          return verifyPrice()
        },
      },
    })
  )
  const bodies = []
  for (let i = 0; i < 3; i++) {
    bodies.push(await (await fetch(`${running.url}/api/flights?${SEARCH_QS}`)).json())
  }
  return { calls, bodies }
}

test('auto-verificação com resultado roda 1 vez e repete a resposta nas buscas seguintes', async () => {
  const { calls, bodies } = await searchThreeTimes(async () => ({ cheapest: 500 }))
  assert.equal(calls.count, 1)
  assert.deepEqual(bodies.map((b) => b.verified.livePrice), [500, 500, 500])
  assert.equal(getUsage().calls['serpapi-auto'], 1)
})

test('auto-verificação sem voo gasta 1 chamada em 24h, não uma por busca', async () => {
  const { calls, bodies } = await searchThreeTimes(async () => ({ cheapest: null }))
  assert.equal(calls.count, 1)
  assert.deepEqual(bodies.map((b) => b.verified), [null, null, null])
  assert.equal(getUsage().calls['serpapi-auto'], 1)
})

test('auto-verificação com erro gasta 1 chamada em 24h e conta no sub-orçamento', async () => {
  const { calls, bodies } = await searchThreeTimes(failing('SerpAPI fora do ar'))
  assert.equal(calls.count, 1)
  assert.deepEqual(bodies.map((b) => b.verified), [null, null, null])
  assert.equal(getUsage().calls['serpapi-auto'], 1)
})

test('auto-verificação volta a rodar depois de 24h', async () => {
  const vKey = 'GRU:GIG:2026-12-10:'
  write('verifications', { [vKey]: { at: new Date(Date.now() - 25 * 3600_000).toISOString() } })
  const { calls } = await searchThreeTimes(async () => ({ cheapest: 500 }))
  assert.equal(calls.count, 1)
})

test('auto-verificação de outra rota não apaga a verificação salva', async () => {
  const other = { at: new Date().toISOString(), livePrice: 900 }
  write('verifications', { 'GRU:SSA:2026-12-10:': other })
  await searchThreeTimes(async () => ({ cheapest: 500 }))
  assert.deepEqual(read('verifications', {})['GRU:SSA:2026-12-10:'], other)
})

function skyCounting(calls) {
  return {
    enabled: () => true,
    searchFlights: async () => {
      calls.count++
      return []
    },
  }
}

test('Sky-Scrapper: sem quota para as 3 chamadas da busca vira aviso e a fonte não é chamada', async () => {
  useCalls({ skyscrapper: LIMITS.skyscrapper - 2 })
  const calls = { count: 0 }
  const { status, body } = await get(
    fakeProviders({ ...withCacheOffer, skyscrapper: skyCounting(calls) }),
    `/api/flights?${SEARCH_QS}&useSkyscrapper=true`
  )
  assert.equal(status, 200)
  assert.equal(calls.count, 0)
  assert.deepEqual(body.warnings, [`Sky-Scrapper: quota mensal esgotada (${LIMITS.skyscrapper})`])
})

test('Sky-Scrapper: com quota para as 3 chamadas a busca acontece', async () => {
  useCalls({ skyscrapper: LIMITS.skyscrapper - 3 })
  const calls = { count: 0 }
  const { body } = await get(
    fakeProviders({ ...withCacheOffer, skyscrapper: skyCounting(calls) }),
    `/api/flights?${SEARCH_QS}&useSkyscrapper=true`
  )
  assert.equal(calls.count, 1)
  assert.deepEqual(body.warnings, [])
})

test('/api/verify no limite responde 429 e a fonte não é chamada', async () => {
  useCalls({ serpapi: LIMITS.serpapi })
  let calls = 0
  running = await startTestServer(
    fakeProviders({
      serpapi: {
        enabled: () => true,
        verifyPrice: async () => {
          calls++
          return { cheapest: 500 }
        },
      },
    })
  )
  const res = await fetch(`${running.url}/api/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ origin: 'GRU', destination: 'GIG', departureDate: '2026-12-10' }),
  })
  assert.equal(res.status, 429)
  assert.equal(calls, 0)
})

const VALID_VERIFY = { origin: 'GRU', destination: 'GIG', departureDate: '2026-12-10' }

async function postVerify(body) {
  const calls = { count: 0 }
  running = await startTestServer(
    fakeProviders({
      serpapi: {
        enabled: () => true,
        verifyPrice: async () => {
          calls.count++
          return { cheapest: 500 }
        },
      },
    })
  )
  const res = await fetch(`${running.url}/api/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, calls }
}

for (const [label, body] of [
  ['sem parâmetros', {}],
  ['sem destino', { origin: 'GRU', departureDate: '2026-12-10' }],
  ['com origem inválida', { ...VALID_VERIFY, origin: 'xx' }],
  ['com ida inválida', { ...VALID_VERIFY, departureDate: '10/12/2026' }],
  ['com volta inválida', { ...VALID_VERIFY, returnDate: 'amanhã' }],
]) {
  test(`/api/verify ${label} responde 400 e a fonte não é chamada`, async () => {
    const { status, calls } = await postVerify(body)
    assert.equal(status, 400)
    assert.equal(calls.count, 0)
  })
}

test('/api/verify inválido responde 400 mesmo com a quota esgotada', async () => {
  useCalls({ serpapi: LIMITS.serpapi })
  const { status } = await postVerify({})
  assert.equal(status, 400)
})

test('/api/verify aceita só ida e ida e volta', async () => {
  for (const returnDate of [undefined, null, '2026-12-20']) {
    const { status, calls } = await postVerify({ ...VALID_VERIFY, returnDate })
    assert.equal(status, 200)
    assert.equal(calls.count, 1)
    await running.close()
  }
  running = null
})

test('busca sem parâmetro obrigatório responde 400', async () => {
  const { status } = await get(fakeProviders(), '/api/flights?origin=GRU')
  assert.equal(status, 400)
})

for (const [label, change] of [
  ['origem inválida', { origin: 'SAOP' }],
  ['data que não existe', { departureDate: '2026-02-31' }],
  ['data em outro formato', { departureDate: '10/12/2026' }],
  ['volta antes da ida', { departureDate: '2026-12-20', returnDate: '2026-12-10' }],
]) {
  test(`busca com ${label} responde 400 e nenhuma fonte é chamada`, async () => {
    let calls = 0
    const count = async () => {
      calls++
      return []
    }
    const qs = new URLSearchParams({ origin: 'GRU', destination: 'GIG', departureDate: '2026-12-10', ...change })
    const { status } = await get(
      fakeProviders({ travelpayouts: { searchFlights: count, latestPrices: count, nearbyDates: count } }),
      `/api/flights?${qs}`
    )
    assert.equal(status, 400)
    assert.equal(calls, 0)
  })
}

test('datas flexíveis recusam mês que não existe', async () => {
  const { status } = await get(fakeProviders(), '/api/flex?origin=GRU&destination=GIG&month=2026-13')
  assert.equal(status, 400)
})

test('busca com fonte fora do ar é refeita depois de 5 minutos, não de 3 horas', async (t) => {
  let up = false
  running = await startTestServer(
    fakeProviders({
      ...withCacheOffer,
      fastflights: {
        enabled: () => true,
        searchFlights: async () => {
          if (!up) throw new Error('fora do ar')
          return []
        },
      },
    })
  )
  const search = async () => (await (await fetch(`${running.url}/api/flights?${SEARCH_QS}`)).json()).warnings
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  assert.equal((await search()).length, 1)
  up = true
  now += 4 * 60_000
  assert.equal((await search()).length, 1)
  now += 2 * 60_000
  assert.deepEqual(await search(), [])
})

async function send(method, path, body) {
  const res = await fetch(running.url + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

const NEW_ALERT = { origin: 'gru', destination: 'GIG', departureDate: '2026-12-10', targetPrice: '350' }

test('alerta novo ignora id e histórico mandados no corpo', async () => {
  running = await startTestServer()
  const { body } = await send('POST', '/api/alerts', { ...NEW_ALERT, id: 'meu-id', history: [{ price: 1 }] })
  assert.equal(body.length, 1)
  assert.notEqual(body[0].id, 'meu-id')
  assert.deepEqual([body[0].origin, body[0].targetPrice, body[0].history], ['GRU', 350, []])
})

test('alerta com preço alvo que não é número responde 400 e não é salvo', async () => {
  running = await startTestServer()
  for (const targetPrice of ['abc', '', null, 0, -10]) {
    const { status } = await send('POST', '/api/alerts', { ...NEW_ALERT, targetPrice })
    assert.equal(status, 400)
  }
  assert.deepEqual(read('alerts', []), [])
})

test('editar alerta só muda situação e preço alvo', async () => {
  running = await startTestServer()
  const [{ id }] = (await send('POST', '/api/alerts', NEW_ALERT)).body
  const { body } = await send('PATCH', `/api/alerts/${id}`, { active: false, id: 'outro', history: null })
  assert.deepEqual([body[0].id, body[0].active, body[0].history], [id, false, []])
  assert.equal((await send('PATCH', '/api/alerts/nao-existe', { active: false })).status, 404)
})

test('/api/sources mostra as fontes ativas', async () => {
  const { body } = await get(fakeProviders(), '/api/sources')
  assert.deepEqual(body.sources, { travelpayouts: true, serpapi: false, skyscrapper: false, fastflights: false })
})

test('nenhum teste de rota tenta sair para a rede', () => {
  assert.deepEqual(blockedRequests, [])
})
