#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { readFile } from 'node:fs/promises'
import { Station } from '../lib/station.mjs'

const args = process.argv.slice(2)
const command = args[0] ?? 'run'
const dataDir = process.env.DATA_DIR ?? 'data'
const profileName = process.env.PROFILE ?? 'compact'

async function loadJson(name) {
  return JSON.parse(await readFile(`${dataDir}/${name}`, 'utf8'))
}

async function startBoard() {
  const child = spawn(process.execPath, ['bench/board.mjs', '0', dataDir], {
    stdio: ['ignore', 'pipe', 'inherit']
  })
  const stdout = createInterface({ input: child.stdout })
  const [line] = await once(stdout, 'line', { signal: AbortSignal.timeout(3000) })
  return { child, port: JSON.parse(line).port, stdout }
}

async function main() {
  const board = await startBoard()
  const station = await Station.connect(board.port, dataDir, profileName)
  try {
    if (command === 'capabilities') {
      const [contract, boardSpec, instrument] = await Promise.all([
        loadJson('contract.json'), loadJson('board.json'), loadJson('instrument.json')
      ])
      const profile = instrument.profiles[profileName]
      const current = { mode: 0, range: 0 }
      const caps = new (await import('../lib/arbiter.mjs')).Arbiter(profile, contract)
        .availableCapabilities(current, profile.horizonFrames)
      console.log(JSON.stringify(caps, null, 2))
      return
    }
    const book = await loadJson('shift.json')
    const report = await station.run(book)
    console.log(JSON.stringify(report, null, 2))
  } finally {
    station.close()
    board.stdout.close()
    if (board.child.exitCode === null) {
      const stop = once(board.child, 'exit')
      board.child.kill()
      await stop
    }
  }
}

main().catch(error => {
  console.error(JSON.stringify({
    ok: false,
    error: error.message,
    request: error.request ?? null,
    stack: error.stack
  }, null, 2))
  process.exitCode = 1
})
