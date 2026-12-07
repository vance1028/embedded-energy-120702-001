import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { Arbiter } from '../lib/arbiter.mjs'

const contract = JSON.parse(await readFile('data/contract.json', 'utf8'))
const instrument = JSON.parse(await readFile('data/instrument.json', 'utf8'))
const profile = instrument.profiles.compact
const arbiter = new Arbiter(profile, contract)

test('相位作业与趋势作业按到达时刻排序并分类', async () => {
  const book = JSON.parse(await readFile('data/shift.json', 'utf8'))
  const jobs = arbiter.intake(book.requests)
  assert.equal(jobs[0].kind, 'phase')
  assert.equal(jobs[1].kind, 'trend')
  assert.equal(jobs[0].at, 10)
})

test('完整同步序列超出趋势可接受缺失，短同步段可保住趋势', () => {
  const phase = { id: 'phase-1', kind: 'phase', at: 10, channels: [0, 1], needsReference: true, allowShort: true }
  const trend = { id: 'trend', kind: 'trend', at: 17, channel: 3, requestedRate: 8, acceptRate: 4 }
  const cost = arbiter.phaseCost(phase)
  const result = arbiter.resolve(phase, trend, cost)
  const full = result.options.find(option => option.name === 'full-phase')
  const short = result.options.find(option => option.name === 'short-phase')
  assert.equal(full.trendSustained, false)
  assert.equal(short.trendSustained, true)
  assert.equal(result.decision, 'short-phase')
})

test('趋势合规统计连续缺失并给出明确低速标注', () => {
  const series = [
    { missing: false }, { missing: false }, { missing: true }, { missing: false }
  ]
  const assessment = arbiter.assessTrend(series)
  assert.equal(assessment.maxConsecutiveGap, 1)
  assert.equal(assessment.missing, 1)
  assert.equal(assessment.rateLabel, 'low-speed-explicit')
  assert.equal(assessment.withinAcceptGap, true)
})

test('能力查询如实反映剩余帧是否够再跑一次短同步段', () => {
  const caps = arbiter.availableCapabilities({ mode: 0, range: 0 }, profile.phaseShortCycles * 8)
  assert.equal(caps.canRunShortPhase, true)
  assert.equal(caps.canRunFullPhase, false)
  const none = arbiter.availableCapabilities({ mode: 0, range: 0 }, 3)
  assert.equal(none.canRunShortPhase, false)
})
