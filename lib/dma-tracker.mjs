import { decodeHalf } from './frame.mjs'

// DMA 双缓冲跟踪器。半缓冲事件（half 寄存器变化）只表明“这一段现在能读”，
// 不表明数据完整；generation 在每次重填时递增，回绕/复用导致的 half 重复必须靠它消歧。
export class DmaTracker {
  constructor(client, contract, frameContext) {
    this.client = client
    this.halfBytes = contract.dma.halfBytes
    this.sampleBytes = contract.dma.sampleBytes
    this.context = frameContext
    this.lastGeneration = null
    this.lastHalf = null
    this.pending = [] // 已观察到填充、尚未取走的半区
    this.consumed = new Map() // half -> 上次取走的 generation
    this.overruns = [] // 被覆盖且未及读取的段
  }

  // 开机后建立基线：RAM 里可能已有上一轮遗留样点，不能算成本轮填充事件。
  // 只记录 half；generation 保持 null，使设备第一次真实填充（generation>=1）可被识别。
  async baseline() {
    const [half, generation] = await Promise.all([
      this.client.regRead('half'),
      this.client.regRead('generation')
    ])
    this.lastGeneration = null
    this.lastHalf = half
    this.bootGeneration = generation
    return { half, generation }
  }

  async snapshotLegacy() {
    // 明确标注为“来源未知的开机遗留”，与本轮任务证据分开保管。
    const buffers = await Promise.all([0, 1].map(half => this.readHalf(half)))
    return buffers.map((buffer, half) => ({
      half,
      origin: 'power-up-legacy',
      readable: buffer.some(byte => byte !== 0),
      bytes: [...buffer]
    }))
  }

  async readHalf(half) {
    const offset = half * this.halfBytes
    return this.client.read('ram', offset, this.halfBytes)
  }

  // 轮询板端 half/generation。只认 generation 前进产生的新填充；
  // half 相同但 generation 已变，说明同一段被重填过。
  async poll() {
    const [half, generation] = await Promise.all([
      this.client.regRead('half'),
      this.client.regRead('generation')
    ])
    const events = []
    // 首次轮询：任何高于开机基线的 generation 都代表一轮真实填充。
    if (this.lastGeneration === null) {
      if (generation > (this.bootGeneration ?? 0)) {
        events.push(this.enqueue(half, generation))
      }
    } else if (generation !== this.lastGeneration) {
      events.push(this.enqueue(half, generation))
    }
    this.lastGeneration = generation
    this.lastHalf = half
    return { events, half, generation }
  }

  enqueue(half, generation) {
    const previousConsumed = this.consumed.get(half)
    const event = {
      half,
      generation,
      readableAt: true,
      status: previousConsumed === undefined || generation > previousConsumed ? 'fresh' : 'refilled'
    }
    this.pending.push(event)
    return event
  }

  // 取走一个半区。若等待期间该半区又被重填（generation 前进），
  // 旧段按“已被覆盖”报告，绝不把新旧两段同时宣称为完整记录。
  async claim() {
    const event = this.pending.shift()
    if (!event) return null
    const [halfNow, generationNow] = await Promise.all([
      this.client.regRead('half'),
      this.client.regRead('generation')
    ])
    const buffer = await this.readHalf(event.half)
    const decoded = decodeHalf(buffer, this.sampleBytes, this.context(event))
    // 板端 generation 已超过该填充事件，或当前 half 已轮到另一段，都说明原段被覆盖。
    const overwritten = generationNow !== event.generation || halfNow !== event.half
    const record = {
      half: event.half,
      generation: event.generation,
      observedHalf: halfNow,
      observedGeneration: generationNow,
      overwritten,
      words: this.halfBytes / this.sampleBytes,
      decoded,
      buffer: [...buffer]
    }
    if (overwritten) {
      this.overruns.push({
        half: event.half,
        lostGeneration: event.generation,
        currentGeneration: generationNow
      })
      record.completeness = 'overwritten'
    } else {
      record.completeness = 'complete'
    }
    this.consumed.set(event.half, event.generation)
    return record
  }

  peekOldest() {
    return this.pending[0] ?? null
  }

  // 按一个已被跳过的旧填充事件取证：板端当前 generation 必然更新，如实标注覆盖。
  async claimStale(event) {
    if (!event) return null
    const [halfNow, generationNow] = await Promise.all([
      this.client.regRead('half'),
      this.client.regRead('generation')
    ])
    const buffer = await this.readHalf(event.half)
    const decoded = decodeHalf(buffer, this.sampleBytes, this.context(event))
    const overwritten = generationNow !== event.generation || halfNow !== event.half
    const record = {
      half: event.half,
      generation: event.generation,
      observedHalf: halfNow,
      observedGeneration: generationNow,
      overwritten,
      words: this.halfBytes / this.sampleBytes,
      decoded,
      buffer: [...buffer],
      completeness: overwritten ? 'overwritten' : 'complete'
    }
    if (overwritten) {
      this.overruns.push({
        half: event.half,
        lostGeneration: event.generation,
        currentGeneration: generationNow
      })
    }
    this.consumed.set(event.half, event.generation)
    return record
  }

  // 制造一次真实覆盖：跳过若干填充事件不读，generation 前进后旧半区即被重填。
  markOverrun(expectedLost) {
    const dropped = this.pending.splice(0, expectedLost)
    for (const event of dropped) {
      this.overruns.push({
        half: event.half,
        lostGeneration: event.generation,
        currentGeneration: null
      })
    }
    return dropped.length
  }

  pendingCount() {
    return this.pending.length
  }
}
