import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

// Resolvido a cada acesso: testes usam pasta temporária e o demo não toca nos dados reais
function dataDir() {
  if (process.env.EVA_DATA_DIR) return process.env.EVA_DATA_DIR
  return process.env.DEMO_MODE === 'true' ? path.join(ROOT, 'data', 'demo') : path.join(ROOT, 'data')
}

function fileFor(name) {
  return path.join(dataDir(), `${name}.json`)
}

export function read(name, fallback) {
  const file = fileFor(name)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (e.code === 'ENOENT') return fallback
    throw e
  }
  try {
    return JSON.parse(text)
  } catch {
    // Devolver o padrão e seguir faria a próxima gravação apagar tudo. O arquivo quebrado
    // sai do caminho com outro nome, para dar para recuperar à mão.
    const kept = `${file}.corrompido-${Date.now()}`
    fs.renameSync(file, kept)
    console.error(`${path.basename(file)} estava ilegível e foi guardado como ${path.basename(kept)}`)
    return fallback
  }
}

// Grava ao lado e troca de uma vez: uma queda de energia no meio deixa o arquivo antigo inteiro
export function write(name, value) {
  const file = fileFor(name)
  const temp = `${file}.${process.pid}.tmp`
  fs.mkdirSync(dataDir(), { recursive: true })
  fs.writeFileSync(temp, JSON.stringify(value, null, 2))
  fs.renameSync(temp, file)
}
