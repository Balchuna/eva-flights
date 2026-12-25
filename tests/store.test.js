import { useTempData } from './helpers/setup.js'
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { read, write } from '../server/store.js'

let temp

afterEach(() => {
  temp?.cleanup()
  delete process.env.DEMO_MODE
})

test('grava e lê na pasta de EVA_DATA_DIR', () => {
  temp = useTempData()
  write('exemplo', { ok: true })
  assert.ok(existsSync(path.join(temp.dir, 'exemplo.json')))
  assert.deepEqual(read('exemplo', null), { ok: true })
})

test('lê o valor padrão quando o arquivo não existe', () => {
  temp = useTempData()
  assert.deepEqual(read('nada', []), [])
})

test('arquivo cortado no meio é guardado, e a gravação seguinte não o apaga', (t) => {
  temp = useTempData()
  t.mock.method(console, 'error', () => {})
  const broken = '[{"id":"a","targetPrice":3'
  writeFileSync(path.join(temp.dir, 'alerts.json'), broken)
  assert.deepEqual(read('alerts', []), [])
  write('alerts', [{ id: 'novo' }])
  const kept = readdirSync(temp.dir).find((f) => f.startsWith('alerts.json.corrompido-'))
  assert.equal(readFileSync(path.join(temp.dir, kept), 'utf8'), broken)
  assert.deepEqual(read('alerts', []), [{ id: 'novo' }])
})

test('gravar não deixa arquivo temporário para trás', () => {
  temp = useTempData()
  write('exemplo', [1])
  write('exemplo', [1, 2])
  assert.deepEqual(readdirSync(temp.dir), ['exemplo.json'])
})
