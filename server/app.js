import express from 'express'
import { getProviders, activeSources, isDemo } from './providers/index.js'
import { getUsage, canCall, canAutoVerify, remaining, trackCall, LIMITS } from './usage.js'
import { read, write } from './store.js'
import { listAlerts, saveAlerts, checkAllAlerts } from './alerts.js'
import { mergeOffers, withConfidence, buildVerification, cachePriceOf } from './offers.js'

const CACHE_TTL = 3 * 3600_000
// Resultado com fonte fora do ar vale pouco: tenta de novo logo, em vez de repetir a falha por 3h
const PARTIAL_TTL = 5 * 60_000
const CACHE_MAX = 500

function handle(fn) {
  return async (req, res) => {
    try {
      res.json(await fn(req))
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message })
    }
  }
}

function saveVerification(key, value) {
  write('verifications', { ...read('verifications', {}), [key]: value })
}

const IATA = /^[A-Za-z]{3}$/

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 })
}

// "2026-02-31" passa numa regex e vira outra data no Date; aqui precisa voltar igual
function isDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

// Chamada inválida não pode gastar quota da fonte
function assertRoute({ origin, destination, departureDate, returnDate }) {
  const valid =
    IATA.test(origin) && IATA.test(destination) && isDay(departureDate) && (!returnDate || isDay(returnDate))
  if (!valid) {
    throw badRequest('origin e destination (código IATA), departureDate e returnDate (AAAA-MM-DD) inválidos')
  }
  if (returnDate && returnDate < departureDate) throw badRequest('A volta não pode ser antes da ida')
}

function routeOf({ origin, destination, departureDate, returnDate }) {
  assertRoute({ origin, destination, departureDate, returnDate })
  return {
    origin: origin.toUpperCase(),
    destination: destination.toUpperCase(),
    departureDate,
    returnDate: returnDate || null,
  }
}

function targetPriceOf(value) {
  const price = Number(value)
  if (value === '' || value == null || !Number.isFinite(price) || price <= 0) {
    throw badRequest('targetPrice precisa ser um número maior que zero')
  }
  return price
}

export function createApp({ providers = getProviders() } = {}) {
  const { travelpayouts, serpapi, skyscrapper, fastflights } = providers
  const app = express()
  app.use(express.json())

  const cache = new Map()

  function cached(key, fn) {
    const hit = cache.get(key)
    if (hit && Date.now() < hit.until) return Promise.resolve(hit.value)
    return fn().then((value) => {
      cache.delete(key)
      if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value)
      cache.set(key, { until: Date.now() + (value.warnings?.length ? PARTIAL_TTL : CACHE_TTL), value })
      return value
    })
  }

  app.get(
    '/api/sources',
    handle(() => ({
      demo: isDemo(),
      sources: activeSources(providers),
      usage: getUsage(),
      limits: LIMITS,
      remaining: { serpapi: remaining('serpapi'), skyscrapper: remaining('skyscrapper') },
    }))
  )

  app.get(
    '/api/locations',
    handle((req) => {
      const q = String(req.query.q || '').trim()
      if (q.length < 2) return { data: [] }
      return cached(`loc:${q.toLowerCase()}`, async () => ({
        data: await travelpayouts.searchLocations(q),
      }))
    })
  )

  app.get(
    '/api/flights',
    handle(async (req) => {
      const { useSkyscrapper } = req.query
      if (!req.query.origin || !req.query.destination || !req.query.departureDate) {
        throw badRequest('origin, destination e departureDate são obrigatórios')
      }
      const { origin, destination, departureDate, returnDate: volta } = routeOf(req.query)
      const returnDate = volta || undefined
      const wantSky = useSkyscrapper === 'true' && skyscrapper.enabled()
      const key = `fl:${origin}:${destination}:${departureDate}:${returnDate || ''}:${wantSky}`
      const result = await cached(key, async () => {
        const jobs = [
          travelpayouts
            .searchFlights({ origin, destination, departureDate, returnDate })
            .catch((e) => ({ error: `Travelpayouts: ${e.message}` })),
          travelpayouts
            .latestPrices({ origin, destination, departureDate, returnDate })
            .catch((e) => ({ error: `Travelpayouts latest: ${e.message}` })),
        ]
        if (isDemo() && origin === 'GRU' && destination === 'REC') {
          jobs.push(Promise.resolve({ error: 'Simulação: busca direta indisponível. Demais fontes e verificação via SerpAPI continuam ativas.' }))
        } else if (fastflights.enabled()) {
          jobs.push(
            fastflights
              .searchFlights({ origin, destination, departureDate, returnDate })
              .catch((e) => ({ error: `Google (vivo): ${e.message}` }))
          )
        }
        if (wantSky) {
          if (!canCall('skyscrapper', 3)) {
            jobs.push(Promise.resolve({ error: `Sky-Scrapper: quota mensal esgotada (${LIMITS.skyscrapper})` }))
          } else {
            jobs.push(
              skyscrapper
                .searchFlights({ origin, destination, departureDate, returnDate })
                .catch((e) => ({ error: `Sky-Scrapper: ${e.message}` }))
            )
          }
        }
        const settled = await Promise.all(jobs)
        const errors = settled.filter((s) => s.error).map((s) => s.error)
        const merged = mergeOffers(settled.filter((s) => Array.isArray(s)).flat())
        // Só é falha da busca quando nenhuma fonte respondeu; lista vazia com aviso é resposta válida
        if (errors.length === settled.length) {
          const err = new Error(errors.join(' | '))
          err.status = 502
          throw err
        }
        let nearby = []
        if (!merged.length) {
          nearby = await travelpayouts
            .nearbyDates({ origin, destination, departureDate })
            .catch(() => [])
        }
        return { offers: merged, nearby, warnings: errors }
      })

      // Verificação automática seletiva: 1 chamada SerpAPI por rota+data a cada 24h,
      // dentro do orçamento de auto-verificação (metade da quota mensal)
      let verified = null
      const vKey = `${origin}:${destination}:${departureDate}:${returnDate || ''}`
      const existing = read('verifications', {})[vKey]
      if (existing && Date.now() - new Date(existing.at) < 24 * 3600_000) {
        verified = existing.livePrice != null ? existing : null
      } else if (cachePriceOf(result.offers) != null && serpapi.enabled() && canAutoVerify()) {
        // Registrada antes da chamada: vazio e erro também gastam quota e não podem repetir a cada busca
        saveVerification(vKey, { at: new Date().toISOString() })
        trackCall('serpapi-auto')
        try {
          const check = await serpapi.verifyPrice({ origin, destination, departureDate, returnDate })
          verified = buildVerification(result.offers, check)
          if (verified) saveVerification(vKey, verified)
        } catch {
          // auto-verificação é best-effort; falha não afeta a busca
        }
      }
      const history = read('history', [])
      history.unshift({
        at: new Date().toISOString(),
        origin,
        destination,
        departureDate,
        returnDate: returnDate || null,
        cheapest: result.offers.length ? result.offers[0].price : null,
      })
      write('history', history.slice(0, 100))
      return {
        data: result.offers.map((offer) => withConfidence(offer)),
        nearby: result.nearby || [],
        warnings: result.warnings,
        verified,
      }
    })
  )

  // Verificação de preço real no Google Flights (SerpAPI, ~100/mês — só sob demanda)
  app.post(
    '/api/verify',
    handle((req) => {
      const { origin, destination, departureDate, returnDate } = req.body
      assertRoute({ origin, destination, departureDate, returnDate })
      if (!canCall('serpapi')) {
        const err = new Error(`Quota SerpAPI do mês esgotada (${LIMITS.serpapi} buscas). Renova na virada do mês.`)
        err.status = 429
        throw err
      }
      return serpapi.verifyPrice({ origin, destination, departureDate, returnDate })
    })
  )

  app.get(
    '/api/flex',
    handle((req) => {
      const { origin, destination, month } = req.query
      if (!IATA.test(origin) || !IATA.test(destination) || !isDay(`${month}-01`)) {
        throw badRequest('origin, destination e month (YYYY-MM) são obrigatórios')
      }
      return cached(`flex:${origin}:${destination}:${month}`, async () => ({
        data: await travelpayouts.monthMatrix({ origin, destination, month }),
      }))
    })
  )

  app.get('/api/history', handle(() => read('history', [])))
  app.delete(
    '/api/history',
    handle(() => {
      write('history', [])
      return { ok: true }
    })
  )

  app.get('/api/favorites', handle(() => read('favorites', [])))
  app.post(
    '/api/favorites',
    handle((req) => {
      const favs = read('favorites', [])
      favs.push({ id: crypto.randomUUID(), ...routeOf(req.body || {}) })
      write('favorites', favs)
      return favs
    })
  )
  app.delete(
    '/api/favorites/:id',
    handle((req) => {
      const favs = read('favorites', []).filter((f) => f.id !== req.params.id)
      write('favorites', favs)
      return favs
    })
  )

  app.get('/api/alerts', handle(() => listAlerts()))
  app.post(
    '/api/alerts',
    handle((req) => {
      const alerts = listAlerts()
      alerts.push({
        id: crypto.randomUUID(),
        active: true,
        notified: false,
        history: [],
        createdAt: new Date().toISOString(),
        ...routeOf(req.body || {}),
        targetPrice: targetPriceOf(req.body.targetPrice),
      })
      saveAlerts(alerts)
      return alerts
    })
  )
  app.patch(
    '/api/alerts/:id',
    handle((req) => {
      const alerts = listAlerts()
      const alert = alerts.find((a) => a.id === req.params.id)
      if (!alert) throw Object.assign(new Error('Alerta não encontrado'), { status: 404 })
      // Só o que a tela edita: aceitar o corpo inteiro deixaria trocar id e histórico
      const { active, targetPrice } = req.body || {}
      if (active !== undefined) alert.active = Boolean(active)
      if (targetPrice !== undefined) alert.targetPrice = targetPriceOf(targetPrice)
      saveAlerts(alerts)
      return alerts
    })
  )
  app.delete(
    '/api/alerts/:id',
    handle((req) => {
      const alerts = listAlerts().filter((a) => a.id !== req.params.id)
      saveAlerts(alerts)
      return alerts
    })
  )
  app.post('/api/alerts/check', handle(() => checkAllAlerts()))

  return app
}

// Só a própria máquina: a API não tem login e gasta as quotas das chaves do .env
export function startServer(app, port, onListening) {
  return app.listen(port, '127.0.0.1', onListening)
}
