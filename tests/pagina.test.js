import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { mergeOffers } from '../server/offers.js'
import { dadosDoDia, montar } from '../scripts/gerar-pagina.js'

test('a página publicada é a que o código gera', () => {
  const publicada = readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
  assert.equal(publicada, montar())
})

test('cada repetido da página se junta a um único voo da lista', () => {
  const { v3, recentes, sky, fast } = dadosDoDia('2027-03-10')
  const todas = [...v3, ...recentes, ...sky, ...fast]
  const unicas = mergeOffers(todas)
  assert.ok(unicas.length < todas.length)
  for (const o of todas.filter((oferta) => !unicas.includes(oferta))) {
    assert.equal(unicas.filter((u) => mergeOffers([u, o]).length === 1).length, 1)
  }
})
