import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { Station } from '../lib/station.mjs'

async function startBoard() {
  const child = spawn(process.execPath, ['bench/board.mjs', '0', 'data'], {
    stdio: ['ignore', 'pipe', 'inherit']
  })
  const stdout = createInterface({ input: child.stdout })
  const [line] = await once(stdout, 'line', { signal: AbortSignal.timeout(3000) })
  return { child, port: JSON.parse(line).port, stdout }
}

test('端到端：真实板卡上完成相位校验、趋势值守、覆盖报告与重新受理', { timeout: 30000 }, async () => {
  const board = await startBoard()
  const station = await Station.connect(board.port, 'data', 'compact')
  try {
    const book = JSON.parse(await readFile('data/shift.json', 'utf8'))
    const report = await station.run(book)

    // 冲突裁决：完整同步序列保不住趋势，短同步段可行。
    assert.equal(report.conflict.decision, 'short-phase')
    assert.equal(report.conflict.options.find(o => o.name === 'full-phase').trendSustained, false)

    // 相位以独立方波见证为参照，在容差内通过，且证据来自同步槽而非软件回执。
    assert.equal(report.phaseDelivery.summary.pass, true)
    assert.ok(Math.abs(report.phaseDelivery.summary.meanUs) <= report.phaseDelivery.summary.toleranceUs)
    assert.equal(report.phaseDelivery.scanOnly, false)
    assert.match(report.phaseDelivery.evidenceNotice, /未使用任何软件回执时间/)

    // 切换稳定期内的过渡样点被标记并在相位证据中剔除。
    assert.ok(report.phaseDelivery.rejectedUnsettled >= 1)
    assert.ok(report.collected.flatMap(record => record.samples).some(sample => sample.settled === false))

    // 复用模式时差范围被固定声明，且超过容差不得充当同步证据。
    assert.deepEqual(report.muxSkewConclusion.scanSkewRangeUs, [0, 27])
    assert.equal(report.muxSkewConclusion.usableForPhase, false)

    // 新格式样点带实际采样索引，转换时刻可重建。
    const phaseSamples = report.collected
      .filter(record => record.owner.kind === 'phase')
      .flatMap(record => record.samples)
    assert.ok(phaseSamples.length > 0)
    assert.ok(phaseSamples.every(sample => sample.format === 'new'))
    assert.ok(phaseSamples.every(sample => Number.isInteger(sample.conversionTick)))

    // 趋势保持规定速率，缺失点显式标注且不超可接受连续缺失。
    assert.equal(report.trend.withinAcceptGap, true)
    assert.ok(report.trend.samples.some(sample => sample.missing))
    assert.equal(report.trend.rateLabel, 'low-speed-explicit')

    // DMA 覆盖被如实报告，不与完整记录同时宣称。
    assert.equal(report.overruns[0].claim.overwritten, true)
    assert.equal(report.overruns[0].claim.completeness, 'overwritten')

    // 开机 RAM 遗留被单独标注为来源未知，不混入本轮证据。
    assert.ok(report.legacyRam.every(half => half.origin === 'power-up-legacy'))

    // 所有配置切换都回读确认并跨过稳定时间。
    assert.ok(report.switchEvents.length >= 2)
    assert.ok(report.switchEvents.every(event => event.effective))

    // Flash 真实写入并可回读。
    assert.equal(report.flash.records.length, report.flash.writes.length)
    assert.ok(report.flash.records.some(record => record.type === 'phase-result'))

    // 重新受理：真实回到扫描配置，能力查询如实给出可兑现的短同步段。
    assert.equal(report.reapply.current.mode, 0)
    assert.equal(report.capabilities.canRunShortPhase, true)
    assert.equal(report.capabilities.canRunFullPhase, false)
  } finally {
    station.close()
    board.stdout.close()
    if (board.child.exitCode === null) {
      const stop = once(board.child, 'exit')
      board.child.kill()
      await stop
    }
  }
})

test('端到端：full 剖面同样完成仲裁、相位交付与覆盖报告', { timeout: 60000 }, async () => {
  const board = await startBoard()
  const station = await Station.connect(board.port, 'data', 'full')
  try {
    const book = JSON.parse(await readFile('data/shift.json', 'utf8'))
    const report = await station.run(book)
    assert.equal(report.profile, 'full')
    assert.equal(report.phaseDelivery.summary.pass, true)
    assert.equal(report.trend.withinAcceptGap, true)
    assert.equal(report.conflict.decision, 'short-phase')
    assert.equal(report.overruns[0].claim.overwritten, true)
    assert.equal(report.capabilities.canRunShortPhase, true)
  } finally {
    station.close()
    board.stdout.close()
    if (board.child.exitCode === null) {
      const stop = once(board.child, 'exit')
      board.child.kill()
      await stop
    }
  }
})

test('端到端：重复运行得到逐点一致的确定性结果', { timeout: 30000 }, async () => {
  const board = await startBoard()
  const station = await Station.connect(board.port, 'data', 'compact')
  const board2 = await startBoard()
  const station2 = await Station.connect(board2.port, 'data', 'compact')
  try {
    const book = JSON.parse(await readFile('data/shift.json', 'utf8'))
    const [a, b] = await Promise.all([station.run(book), station2.run(book)])
    const pick = report => ({
      mean: report.phaseDelivery.summary.meanUs,
      max: report.phaseDelivery.summary.maxAbsUs,
      trend: report.trend.samples.map(sample => sample.value),
      flash: report.flash.records.map(record => record.payload)
    })
    assert.deepEqual(pick(a), pick(b))
  } finally {
    station.close()
    station2.close()
    board.stdout.close()
    board2.stdout.close()
    for (const child of [board.child, board2.child]) {
      if (child.exitCode === null) {
        const stop = once(child, 'exit')
        child.kill()
        await stop
      }
    }
  }
})
