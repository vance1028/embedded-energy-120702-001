import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { PhaseVerifier } from '../lib/phase.mjs'
import { Timebase } from '../lib/timebase.mjs'

const contract = JSON.parse(await readFile('data/contract.json', 'utf8'))
const instrument = JSON.parse(await readFile('data/instrument.json', 'utf8'))
const profile = instrument.profiles.compact
const tb = new Timebase(contract)
const verifier = new PhaseVerifier(contract, tb, profile)
const period = profile.referencePeriodTicks
const amplitude = instrument.waveform.amplitudeCode

function makeSamples(voltageOffsetUs, currentOffsetUs) {
  const samples = []
  for (let cycle = 0; cycle < 8; cycle += 1) {
    const tick = cycle * contract.periodUs
    for (const [channelName, offset] of [['voltage', voltageOffsetUs], ['current', currentOffsetUs]]) {
      const omega = (2 * Math.PI) / period
      samples.push({
        channelName,
        mode: 'simultaneous',
        settled: true,
        conversionTick: tick,
        value: Math.round(amplitude * Math.sin(omega * tick + omega * offset))
      })
    }
  }
  return samples
}

test('以独立方波见证为参照，重建出电压/电流相位差且在容差内', () => {
  const samples = makeSamples(6, 10)
  const segment = {
    id: 'p1',
    samples,
    covers: () => true,
    triggerRange: { fromCycle: 0, toCycle: 7 }
  }
  const witness = [{ device: 'reference', at: period, offsetUs: [-2, 3] }]
  const result = verifier.verify(segment, witness, amplitude)
  assert.equal(result.summary.pass, true)
  assert.ok(Math.abs(result.summary.meanUs - 4) < 1)
  assert.ok(result.summary.maxAbsUs <= contract.phaseToleranceUs)
})

test('未稳定同步点被剔除，不作为相位证据', () => {
  const samples = makeSamples(6, 30)
  samples.filter(sample => sample.conversionTick === 0).forEach(sample => { sample.settled = false })
  const segment = { id: 'p2', samples, covers: () => true, triggerRange: { fromCycle: 0, toCycle: 7 } }
  const result = verifier.verify(segment, [{ device: 'reference', at: period, offsetUs: [-2, 3] }], amplitude)
  assert.equal(result.rejectedUnsettled, 2)
  assert.equal(result.summary.pass, false)
})

test('只有复用样点时给出时差范围且拒绝下相位结论', () => {
  const scanSamples = makeSamples(6, 10).map(sample => ({ ...sample, mode: 'scan' }))
  const segment = { id: 'p3', samples: scanSamples, covers: () => true, triggerRange: { fromCycle: 0, toCycle: 7 } }
  const result = verifier.verify(segment, [{ device: 'reference', at: period, offsetUs: [-2, 3] }], amplitude)
  assert.equal(result.scanOnly, true)
  assert.equal(result.summary.pass, false)
  assert.equal(result.scanSkew.maxUs, 27)
})
