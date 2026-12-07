import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { BoardClient } from '../lib/board-client.mjs'
import { SamplingDevice } from '../lib/device.mjs'
import { DmaTracker } from '../lib/dma-tracker.mjs'
import { Timebase } from '../lib/timebase.mjs'
import { unpackMux } from '../lib/frame.mjs'

async function startBoard() {
  const child = spawn(process.execPath, ['bench/board.mjs', '0', 'data'], {
    stdio: ['ignore', 'pipe', 'inherit']
  })
  const stdout = createInterface({ input: child.stdout })
  const [line] = await once(stdout, 'line', { signal: AbortSignal.timeout(3000) })
  return { child, port: JSON.parse(line).port, stdout }
}

test('旧格式：裸词半区按切换表解释，新格式同步字不被误判', { timeout: 20000 }, async () => {
  const board = await startBoard()
  const [host, deviceClient] = await Promise.all([
    BoardClient.open(board.port),
    BoardClient.open(board.port)
  ])
  try {
    const [contractText, boardSpecText, instrumentText] = await Promise.all([
      readFile('data/contract.json', 'utf8'),
      readFile('data/board.json', 'utf8'),
      readFile('data/instrument.json', 'utf8')
    ])
    const contract = JSON.parse(contractText)
    const boardSpec = JSON.parse(boardSpecText)
    const instrument = JSON.parse(instrumentText)
    const profile = instrument.profiles.compact
    const tb = new Timebase(contract)
    const device = new SamplingDevice(deviceClient, tb, contract, instrument, profile, { format: 'legacy' })
    const frameContext = event => ({
      muxValue: device.lastMux ?? boardSpec.regs.mux,
      regmap: instrument.regmap,
      switchTables: instrument.switchTables,
      mode: unpackMux(device.lastMux ?? boardSpec.regs.mux, instrument.regmap).mode === 1 ? 'simultaneous' : 'scan',
      scanSlots: contract.modes.scan.slots
    })
    const tracker = new DmaTracker(host, contract, frameContext)
    await device.initialize()
    await tracker.baseline()
    await device.step(8) // 扫描模式 4 槽，8 帧产生 32 词，足够填满 24 词半区
    await tracker.poll()
    assert.ok(tracker.pendingCount() >= 1)
    const record = await tracker.claim()
    assert.equal(record.decoded.format, 'legacy')
    assert.ok(record.decoded.samples.length > 0)
    // 旧格式通道号来自 default 切换表，按扫描槽轮转覆盖 0..3。
    const channels = new Set(record.decoded.samples.map(sample => sample.channel))
    assert.ok(channels.size >= 2)
    assert.ok([...channels].every(channel => channel >= 0 && channel < contract.channels.length))
  } finally {
    host.close()
    deviceClient.close()
    board.stdout.close()
    if (board.child.exitCode === null) {
      const stop = once(board.child, 'exit')
      board.child.kill()
      await stop
    }
  }
})
