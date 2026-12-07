import { WaveformSource } from './waveform.mjs'
import { encodeNewFrame, unpackMux, SYNC_WORD } from './frame.mjs'

// 现场设备端：模拟轮询复用 ADC / 同步采样 ADC、DMA 双缓冲与独立参考器件。
// 所有动作都走板卡协议（真实寄存器读、真实 RAM 写、真实时钟推进），不维护影子硬件。
export class SamplingDevice {
  constructor(client, timebase, contract, instrument, profile, options = {}) {
    this.client = client
    this.tb = timebase
    this.contract = contract
    this.instrument = instrument
    this.profile = profile
    this.format = options.format ?? 'new'
    this.source = new WaveformSource(contract, instrument)
    this.fillCount = 0
    this.frameIndex = 0
    this.words = []
    this.currentHalf = 0
    this.inFlight = null
    this.fillLog = []
    this.configLog = []
    this.witness = []
    this.unsettledLegacy = [] // 旧格式没有稳定位，单独登记未稳定样点
    this.discardedPartials = []
    this.edgeStep = Math.round(profile.referencePeriodTicks / contract.periodUs)
    this.lastMux = null
    this.lastRate = null
    this.unsettledUntil = -Infinity
    this.bootGeneration = null
  }

  async initialize() {
    this.bootGeneration = await this.client.regRead('generation')
    return this.bootGeneration
  }

  // 主机真实写完 mux/rate 后登记切换请求时刻。板端回读确认后，
  // 转换时刻早于 switchAt+settleUs 的样点一律标为未稳定（过渡点）。
  markSwitch(switchTick) {
    this.unsettledUntil = switchTick + this.contract.settleUs
    this.switchAt = switchTick
    this.discardPartial(switchTick)
  }

  wordsPerHalf() {
    return this.contract.dma.halfBytes / this.contract.dma.sampleBytes
  }

  // 新格式每个半区容纳一个同步字加若干完整三词帧。
  frameCapacityPerHalf() {
    const words = this.wordsPerHalf()
    return this.format === 'new' ? Math.floor((words - 1) / 3) : words
  }

  startNewStream() {
    // 每个半区都以同步字开头，方便主机逐段识别新格式；半区刷新后 words 已清空。
    if (this.format === 'new' && this.words.length === 0) {
      this.words.push(SYNC_WORD)
    }
  }

  async readConfig() {
    const [mux, rate, trigger] = await Promise.all([
      this.client.regRead('mux'),
      this.client.regRead('rate'),
      this.client.regRead('trigger')
    ])
    return { mux, rate, trigger, decoded: unpackMux(mux, this.instrument.regmap) }
  }

  // 推进若干帧。每帧先读真实配置，检测到 mux/rate 变化就开启稳定窗口。
  async step(frames) {
    for (let i = 0; i < frames; i += 1) {
      const config = await this.readConfig()
      const tick = this.frameIndex * this.contract.periodUs
      if (this.lastMux === null) {
        this.lastMux = config.mux
        this.lastRate = config.rate
      } else if (config.mux !== this.lastMux || config.rate !== this.lastRate) {
        this.configLog.push({
          at: tick,
          mux: config.mux,
          rate: config.rate,
          decoded: config.decoded,
          effectiveAt: tick + this.contract.settleUs
        })
        this.lastMux = config.mux
        this.lastRate = config.rate
      }
      await this.maybeReferenceEdge(tick)
      await this.emitFrame(tick, config)
      await this.client.advance(this.contract.periodUs)
      this.frameIndex += 1
    }
  }

  async maybeReferenceEdge(tick) {
    if (this.frameIndex % this.edgeStep !== 0) return
    const latch = this.tb.latch(tick)
    await this.client.inject('reference', latch)
    // 独立见证：记录的是参考器件自己观测到的跳变绝对时刻与不确定度，
    // 与主机何时收到回执完全无关。
    this.witness.push({
      at: tick,
      device: 'reference',
      edge: latch,
      offsetUs: this.instrument.waveform.referenceUncertaintyUs ?? [-2, 3],
      cycle: Math.floor(tick / this.profile.referencePeriodTicks)
    })
  }

  async emitFrame(tick, config) {
    const { decoded } = config
    const range = this.instrument.ranges.find(row => row.id === decoded.range) ?? this.instrument.ranges[0]
    const isSim = decoded.mode === this.instrument.regmap.mux.modeSimultaneous
    const mode = isSim ? 'simultaneous' : 'scan'
    const tableName = decoded.table === 0 ? 'default' : 'legacy'
    const table = this.instrument.switchTables[tableName]
    const slots = isSim
      ? this.contract.modes.simultaneous.slots
      : this.contract.modes.scan.slots

    for (let slot = 0; slot < slots; slot += 1) {
      const channelIndex = isSim ? slot : table[slot % table.length]
      const channelName = this.contract.channels[channelIndex]
      const conversionTick = this.tb.slotTick(
        this.frameIndex, mode, slot, this.contract.modes
      )
      const settled = conversionTick >= this.unsettledUntil
      const value = this.convert(channelName, conversionTick, range.gain)
      await this.pushSample({
        tick: conversionTick,
        channelIndex,
        channelName,
        rangeId: range.id,
        cycle: this.frameIndex,
        settled,
        value,
        mode
      })
    }
  }

  convert(channelName, conversionTick, gain) {
    if (channelName === 'reference') {
      const level = this.source.referenceLevel(conversionTick, this.profile.referencePeriodTicks)
      return this.source.applyRange(level * this.instrument.waveform.amplitudeCode, gain)
    }
    if (channelName === 'trend') {
      const index = Math.floor(conversionTick / this.profile.referencePeriodTicks)
      return this.source.sampleTrend(index, gain)
    }
    return this.source.samplePower(channelName, conversionTick, this.profile.referencePeriodTicks, gain)
  }

  // 模式重配时，未满半区的残留词不会形成可读段，按 DMA 丢弃处理并显式登记。
  discardPartial(tick) {
    if (this.words.length === 0) return
    this.discardedPartials.push({ at: tick, words: this.words.length })
    this.words = []
  }

  async pushSample(sample) {
    this.startNewStream()
    if (this.format === 'new') {
      this.words.push(...encodeNewFrame({
        index: sample.cycle,
        channel: sample.channelIndex,
        range: sample.rangeId,
        cycle: sample.cycle,
        settled: sample.settled,
        value: sample.value
      }))
    } else {
      this.words.push(sample.value & 0xffff)
      if (!sample.settled) {
        this.unsettledLegacy.push({ wordIndex: this.words.length - 1, at: sample.tick })
      }
    }
    if (this.words.length >= this.halfCapacityWords()) await this.flushHalf(sample)
  }

  // 新格式：1 个同步字 + N 个三词帧；旧格式：整半区裸词。
  halfCapacityWords() {
    return this.format === 'new'
      ? 1 + this.frameCapacityPerHalf() * 3
      : this.wordsPerHalf()
  }

  // 一次半区填满分两次真实写入，inFlight 暴露“尚在 DMA 中”的窗口。
  async flushHalf(sample) {
    const capacity = this.halfCapacityWords()
    const words = this.words.splice(0, capacity)
    while (words.length < capacity) words.push(0)
    const half = this.fillCount % 2
    // 双缓冲每填满一整圈（两个半区）generation 递增一号；
    // 从板卡开机 generation 的下一号起算，避免与寄存器初值撞号。
    const bootGeneration = this.bootGeneration ?? 1
    const generation = bootGeneration + 1 + Math.floor(this.fillCount / 2)
    const baseOffset = half * this.contract.dma.halfBytes
    const buffer = Buffer.alloc(this.contract.dma.halfBytes)
    words.forEach((word, index) => buffer.writeUInt16LE(word & 0xffff, index * this.contract.dma.sampleBytes))
    const chunk = this.contract.dma.halfBytes / 2
    this.inFlight = { half, offset: baseOffset, queued: words.length }
    await this.client.write('ram', baseOffset, [...buffer.subarray(0, chunk)])
    await this.client.write('ram', baseOffset + chunk, [...buffer.subarray(chunk)])
    this.inFlight = null
    await Promise.all([
      this.client.inject('half', half),
      this.client.inject('generation', generation)
    ])
    this.fillLog.push({
      at: sample.tick,
      half,
      generation,
      end: this.tb.latch(sample.tick),
      format: this.format,
      mode: sample.mode,
      range: sample.rangeId
    })
    this.fillCount += 1
  }
}
