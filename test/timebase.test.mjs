import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { Timebase } from '../lib/timebase.mjs'

const contract = JSON.parse(await readFile('data/contract.json', 'utf8'))
const tb = new Timebase(contract)

test('定时器按 timerMod 回绕，锁存值不等于绝对时刻', () => {
  assert.equal(tb.latch(0), 0)
  assert.equal(tb.latch(256), 0)
  assert.equal(tb.latch(260), 4)
  assert.equal(tb.latch(515), 3)
})

test('触发周期序号对回绕后的重复计数消歧', () => {
  assert.equal(tb.cycleIndex(0), 0)
  assert.equal(tb.cycleIndex(79), 0)
  assert.equal(tb.cycleIndex(80), 1)
  assert.equal(tb.cycleIndex(200), 2)
})

test('同步槽两路转换时刻相同，复用槽按 perSlotUs 错开', () => {
  assert.equal(tb.slotTick(2, 'simultaneous', 0, contract.modes), 160)
  assert.equal(tb.slotTick(2, 'simultaneous', 1, contract.modes), 160)
  assert.equal(tb.slotTick(2, 'scan', 0, contract.modes), 160)
  assert.equal(tb.slotTick(2, 'scan', 3, contract.modes), 160 + 27)
})

test('触发窗口识别同一触发关系，跨周期的同值不算同一次', () => {
  assert.equal(tb.sameTriggerRelation(250, 3, 3), true)
  assert.equal(tb.sameTriggerRelation(259, 3, 3), true)
  assert.equal(tb.sameTriggerRelation(260, 3, 3), false)
  assert.equal(tb.sameTriggerRelation(250, 3, 4), false)
})

test('回绕距离按环计算', () => {
  assert.equal(tb.wrapDistance(255, 4), 5)
  assert.equal(tb.wrapDistance(4, 255), 251)
})
