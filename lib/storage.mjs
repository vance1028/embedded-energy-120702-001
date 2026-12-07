// 把测量记录以 TLV 形式真实写入板卡 NOR Flash。
// NOR 只能 1->0，重复写同一区域前必须先擦除整扇区；跨页写由板卡拒绝。
const TYPES = {
  1: 'job',
  2: 'phase-result',
  3: 'trend-result',
  4: 'overrun'
}

export class FlashLog {
  constructor(client, boardSpec) {
    this.client = client
    this.page = boardSpec.page
    this.sector = boardSpec.sector ?? boardSpec.page * 2
    this.offset = 0
    this.records = []
  }

  encode(type, payload) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const header = Buffer.alloc(4)
    header.writeUInt8(type, 0)
    header.writeUInt8(0, 1)
    header.writeUInt16LE(body.length, 2)
    return Buffer.concat([header, body])
  }

  async append(type, payload) {
    const record = this.encode(type, payload)
    const flashSize = (await this.client.inspect()).flash
    // 不允许跨页：起止页不同就先对齐到下一页首地址。
    const startPage = Math.floor(this.offset / this.page)
    const endPage = Math.floor((this.offset + record.length - 1) / this.page)
    if (endPage !== startPage) this.offset = (startPage + 1) * this.page
    if (record.length > this.page) {
      return { ok: false, reason: 'record-larger-than-page', size: record.length, record: TYPES[type] }
    }
    const sectorStart = Math.floor(this.offset / this.sector) * this.sector
    if (this.offset + record.length > flashSize) {
      return { ok: false, reason: 'flash-full', record: TYPES[type] }
    }
    const result = await this.client.write('flash', this.offset, [...record])
    const stored = {
      type: TYPES[type],
      offset: this.offset,
      length: record.length,
      payload
    }
    this.records.push(stored)
    this.offset += record.length
    return { ok: true, ...result, stored }
  }

  // 回读并解码已写记录，证明可在重新受理前从板端取回；跳过页间留白。
  // 入参可为 Flash 容量（数字）或镜像 Buffer。
  async readback(flash) {
    const flashSize = typeof flash === 'number' ? flash : flash.length
    const out = []
    let cursor = 0
    while (cursor + 4 <= flashSize) {
      const header = await this.client.read('flash', cursor, 4)
      const type = header.readUInt8(0)
      const length = header.readUInt16LE(2)
      // 空白 NOR 字节为 0xFF；页对齐留白也会出现整段 0xFF。
      if (type === 0xff) {
        const nextPage = (Math.floor(cursor / this.page) + 1) * this.page
        if (nextPage <= cursor) break
        cursor = nextPage
        continue
      }
      if (!Number.isInteger(length) || length <= 0 || cursor + 4 + length > flashSize) break
      const body = await this.client.read('flash', cursor + 4, length)
      try {
        out.push({ offset: cursor, type: TYPES[type] ?? type, payload: JSON.parse(body.toString('utf8')) })
      } catch {
        out.push({ offset: cursor, type: TYPES[type] ?? type, payload: null, corrupt: true })
      }
      cursor += 4 + length
    }
    return out
  }
}
