// Gera docs/index.html: um mês de tarifas fictícias, passadas pelos normalizadores do projeto.
// A página leva junto server/offers.js, então a junção no navegador é a mesma do servidor.
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as fixtures from '../server/demo/fixtures.js'
import { mergeOffers } from '../server/offers.js'
import { normalizeLatest, normalizeOffer } from '../server/providers/travelpayouts.js'
import { normalizeVerification } from '../server/providers/serpapi.js'
import { normalizeItineraries } from '../server/providers/skyscrapper.js'
import { normalizeFlights } from '../server/providers/fastflights.js'
import { AIRLINES } from '../shared/airlines.js'

const ler = (caminho) => readFileSync(new URL(caminho, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
// Hora fixa, para a página sair sempre igual
const AGORA = new Date('2027-02-15T12:00:00Z')
const ROTA = { origin: 'GRU', destination: 'REC' }
const MES = '2027-03'
const DIA = `${MES}-10`
const CONSULTAS = ['v3', 'recentes', 'sky', 'fast']

export function dadosDoDia(departureDate) {
  const busca = { ...ROTA, departureDate }
  return {
    v3: fixtures.travelpayoutsV3Rows(busca, AGORA).map(normalizeOffer),
    recentes: normalizeLatest(fixtures.travelpayoutsLatestRows(busca, AGORA), busca),
    sky: normalizeItineraries(fixtures.skyItineraries(busca), busca, AGORA),
    fast: normalizeFlights(fixtures.fastFlightsResults(busca), busca, AGORA),
    google: normalizeVerification(fixtures.serpapiBody(busca), busca, AGORA).offers,
  }
}

export function montar() {
  const total = new Date(Date.UTC(...MES.split('-').map(Number), 0)).getUTCDate()
  const dias = Object.fromEntries(
    Array.from({ length: total }, (_, i) => `${MES}-${String(i + 1).padStart(2, '0')}`).map((d) => [d, dadosDoDia(d)])
  )
  const recebidas = CONSULTAS.flatMap((fonte) => dias[DIA][fonte])
  const dados = { agora: AGORA.toISOString(), dia: DIA, companhias: nomes(dias), dias }
  const trocas = {
    '/*CSS*/': ler('../docs/pagina/pagina.css'),
    '/*JS*/': ler('../docs/pagina/pagina.js'),
    '/*OFERTAS*/': ler('../server/offers.js').replaceAll('export function', 'function'),
    '/*DADOS*/': JSON.stringify(dados, (chave, valor) => (valor === null ? undefined : valor)),
    '<!--TOPO-->': `<header class="topo"><a class="rb" href="https://balchuna.github.io/" aria-label="Rafael Balchuna">RB<i></i></a><span>Eva Flights</span>
<div class="fim"><a href="https://github.com/Balchuna/eva-flights" data-en="Code">Código</a><span><button data-idioma="pt">PT</button><button data-idioma="en">EN</button></span><button id="tema">Escuro</button></div></header>`,
    '{{ROTA}}': 'São Paulo → Recife',
    '{{MES_PT}}': 'março de 2027',
    '{{MES_EN}}': 'March 2027',
    '{{RECEBIDAS}}': String(recebidas.length),
    '{{UNICAS}}': String(mergeOffers(recebidas).length),
  }
  let pagina = ler('../docs/pagina/modelo.html')
  for (const [marca, valor] of Object.entries(trocas)) {
    if (!pagina.includes(marca)) throw new Error(`marca ${marca} não está no modelo`)
    pagina = pagina.replaceAll(marca, () => valor)
  }
  return pagina
}

function nomes(dias) {
  const usadas = new Set(Object.values(dias).flatMap((d) => Object.values(d).flat().map((o) => o.airline)))
  return Object.fromEntries([...usadas].filter((c) => AIRLINES[c]).map((c) => [c, AIRLINES[c].name || AIRLINES[c]]))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(new URL('../docs/index.html', import.meta.url), montar())
}
