// DMA 缓冲中的样点解释。
// 旧格式：裸 16-bit 有符号码，通道号不在样点里，必须由当时的 mux 切换表决定。
// 新格式：以同步字 0xCC01 开头，每点三词 [帧头, 实际采样索引, 有符号码]。
// 帧头高字节固定 0xCC 作为标识，低字节承载标志位，避免与通道/量程位冲突。
export const SYNC_WORD = 0xcc01
const FRAME_TAG = 0xcc00
const TAG_MASK = 0xff00

export function packMux({ mode, table, range, channel }, regmap) {
  const m = regmap.mux
  return ((mode & 1) << m.modeBit) |
    ((table & 1) << m.tableBit) |
    ((range & m.rangeMask) << m.rangeShift) |
    (channel & m.channelMask)
}

export function unpackMux(value, regmap) {
  const m = regmap.mux
  return {
    mode: (value >>> m.modeBit) & 1,
    table: (value >>> m.tableBit) & 1,
    range: (value >>> m.rangeShift) & m.rangeMask,
    channel: value & m.channelMask
  }
}

// 旧格式通道解释：mux 里的通道字段经当前切换表映射成物理通道号。
export function resolveLegacyChannel(muxValue, regmap, switchTables) {
  const decoded = unpackMux(muxValue, regmap)
  const tableName = decoded.table === 0 ? 'default' : 'legacy'
  const table = switchTables[tableName]
  return { ...decoded, physicalChannel: table[decoded.channel] ?? decoded.channel, tableName }
}

export function encodeNewFrame({ index, channel, range, cycle, settled, value }) {
  const header = FRAME_TAG |
    (settled ? 0x80 : 0) |
    ((range & 0x03) << 4) |
    (channel & 0x0f)
  return [header, index & 0xffff, value & 0xffff]
}

// 从一个 DMA 半区（Buffer，2 字节/词）解码出按样点解释的记录。
export function decodeHalf(buffer, sampleBytes, context) {
  const words = []
  for (let offset = 0; offset + 1 < buffer.length; offset += sampleBytes) {
    words.push(buffer.readUInt16LE(offset))
  }
  if (words[0] === SYNC_WORD) return decodeNew(words, context)
  return decodeLegacy(words, context)
}

function decodeNew(words) {
  const samples = []
  let cursor = 1 // 跳过同步字
  while (cursor + 2 < words.length) {
    const header = words[cursor]
    if ((header & TAG_MASK) !== FRAME_TAG) break
    const index = words[cursor + 1]
    const raw = words[cursor + 2]
    samples.push({
      format: 'new',
      index,
      channel: header & 0x0f,
      range: (header >>> 4) & 0x03,
      settled: (header & 0x80) !== 0,
      value: signed16(raw)
    })
    cursor += 3
  }
  return { format: 'new', samples, wordsConsumed: cursor, trailingWords: words.length - cursor }
}

function decodeLegacy(words, context) {
  const { muxValue, regmap, switchTables, mode, scanSlots } = context
  const samples = words
    .filter(word => word !== 0)
    .map((word, slot) => {
      const resolved = resolveLegacyChannel(muxValue, regmap, switchTables)
      const channel = mode === 'scan'
        ? switchTables[resolved.tableName][slot % scanSlots]
        : switchTables[resolved.tableName][slot % 2]
      return {
        format: 'legacy',
        index: slot,
        channel,
        range: resolved.range,
        cycleLatch: null,
        settled: true,
        value: signed16(word)
      }
    })
  return { format: 'legacy', samples, wordsConsumed: words.length, trailingWords: 0 }
}

export function signed16(word) {
  return (word << 16) >> 16
}
