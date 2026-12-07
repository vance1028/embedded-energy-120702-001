import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import {
  SYNC_WORD,
  decodeHalf,
  encodeNewFrame,
  packMux,
  resolveLegacyChannel,
  signed16,
  unpackMux
} from '../lib/frame.mjs'

const instrument = JSON.parse(await readFile('data/instrument.json', 'utf8'))
const contract = JSON.parse(await readFile('data/contract.json', 'utf8'))
const regmap = instrument.regmap

test('mux 打包/解包保留模式、切换表、量程与通道', () => {
  const packed = packMux({ mode: 1, table: 1, range: 2, channel: 3 }, regmap)
  const decoded = unpackMux(packed, regmap)
  assert.deepEqual(decoded, { mode: 1, table: 1, range: 2, channel: 3 })
})

test('旧格式通道由当前切换表决定，legacy 表与 default 表映射不同', () => {
  const muxDefault = packMux({ mode: 0, table: 0, range: 0, channel: 2 }, regmap)
  const muxLegacy = packMux({ mode: 0, table: 1, range: 0, channel: 2 }, regmap)
  assert.equal(resolveLegacyChannel(muxDefault, regmap, instrument.switchTables).physicalChannel, 2)
  assert.equal(resolveLegacyChannel(muxLegacy, regmap, instrument.switchTables).physicalChannel, 0)
})

test('新格式三词帧往返并保留实际采样索引、量程与稳定位', () => {
  const frame = encodeNewFrame({ index: 41, channel: 1, range: 1, cycle: 41, settled: false, value: -1234 })
  assert.equal(frame.length, 3)
  const buffer = Buffer.alloc(contract.dma.halfBytes)
  buffer.writeUInt16LE(SYNC_WORD, 0)
  frame.forEach((word, index) => buffer.writeUInt16LE(word, (index + 1) * 2))
  const decoded = decodeHalf(buffer, contract.dma.sampleBytes, {})
  assert.equal(decoded.format, 'new')
  assert.deepEqual(decoded.samples[0], {
    format: 'new',
    index: 41,
    channel: 1,
    range: 1,
    settled: false,
    value: -1234
  })
})

test('旧格式裸词按扫描槽轮转通道，且新格式同步字不会误判', () => {
  const buffer = Buffer.alloc(contract.dma.halfBytes)
  const values = [10, -11, 12, -13]
  values.forEach((value, index) => buffer.writeInt16LE(value, index * 2))
  const muxValue = packMux({ mode: 0, table: 0, range: 0, channel: 0 }, regmap)
  const decoded = decodeHalf(buffer, contract.dma.sampleBytes, {
    muxValue,
    regmap,
    switchTables: instrument.switchTables,
    mode: 'scan',
    scanSlots: contract.modes.scan.slots
  })
  assert.equal(decoded.format, 'legacy')
  assert.deepEqual(decoded.samples.map(sample => sample.channel), [0, 1, 2, 3])
  assert.equal(decoded.samples[1].value, -11)
})

test('有符号 16 位码正确处理负值', () => {
  assert.equal(signed16(0xffff), -1)
  assert.equal(signed16(0x8000), -32768)
  assert.equal(signed16(0x7fff), 32767)
})
