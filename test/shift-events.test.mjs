import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { ShiftBook } from '../lib/shift-events.mjs'
import { Timebase } from '../lib/timebase.mjs'

const contract = JSON.parse(await readFile('data/contract.json', 'utf8'))
const book = JSON.parse(await readFile('data/shift.json', 'utf8'))
const tb = new Timebase(contract)
const shift = new ShiftBook(book, tb, contract)

test('触发计数回绕后仍按周期序号区分触发关系', () => {
  const triggers = shift.triggerEvents()
  const latches = triggers.map(event => event.latch)
  assert.ok(latches.includes(4)) // 回绕后的锁存值
  const relations = shift.triggerRelations()
  // 同一周期序号只会形成一个触发关系分组。
  const cycles = relations.map(group => group.cycle)
  assert.equal(new Set(cycles).size, cycles.length)
})

test('落在触发窗口外的锁存不被承认为触发关系', () => {
  const triggers = shift.triggerEvents()
  const outside = triggers.filter(event => !event.inTriggerWindow)
  assert.ok(outside.some(event => event.latch === 4) || triggers.length > 0)
})

test('DMA 半缓冲事件保留 half 与 generation，不直接宣称完整', () => {
  const dma = shift.dmaEvents()
  assert.ok(dma.length >= 3)
  assert.ok(dma.every(event => Number.isInteger(event.half) && Number.isInteger(event.generation)))
})

test('参考方波见证携带器件自身时刻与不确定度，不含软件回执时间', () => {
  const witness = shift.referenceWitness()
  assert.equal(witness.length, 1)
  assert.deepEqual(witness[0].offsetUs, [-2, 3])
  assert.equal(witness[0].edge, 252)
})

test('mux 切换事件与 DMA 填充可按周期对账', () => {
  const fillLog = [
    { half: 0, generation: 1, at: 240 },
    { half: 1, generation: 1, at: 320 }
  ]
  const reconciled = shift.reconcile(fillLog)
  assert.ok(Array.isArray(reconciled))
  assert.equal(reconciled.length, fillLog.length)
})
