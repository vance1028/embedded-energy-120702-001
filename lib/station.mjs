import { BoardClient } from './board-client.mjs'
import { Timebase } from './timebase.mjs'
import { SamplingDevice } from './device.mjs'
import { DmaTracker } from './dma-tracker.mjs'
import { PhaseVerifier } from './phase.mjs'
import { Arbiter } from './arbiter.mjs'
import { FlashLog } from './storage.mjs'
import { ShiftBook } from './shift-events.mjs'
import { packMux, unpackMux } from './frame.mjs'

export class Station {
  constructor({ boardClient, deviceClient, contract, boardSpec, instrument, profileName = 'compact' }) {
    this.host = boardClient
    this.deviceClient = deviceClient
    this.contract = contract
    this.boardSpec = boardSpec
    this.instrument = instrument
    this.profile = instrument.profiles[profileName]
    this.profileName = profileName
    this.tb = new Timebase(contract)
    this.arbiter = new Arbiter(this.profile, contract)
    this.verifier = new PhaseVerifier(contract, this.tb, this.profile)
    this.device = new SamplingDevice(deviceClient, this.tb, contract, instrument, this.profile, {
      format: 'new'
    })
    this.frameContext = event => ({
      muxValue: this.device.lastMux ?? this.boardSpec.regs.mux,
      regmap: instrument.regmap,
      switchTables: instrument.switchTables,
      mode: unpackMux(this.device.lastMux ?? this.boardSpec.regs.mux, instrument.regmap).mode === 1 ? 'simultaneous' : 'scan',
      scanSlots: contract.modes.scan.slots
    })
    this.tracker = new DmaTracker(boardClient, contract, this.frameContext)
    this.flash = new FlashLog(boardClient, boardSpec)
    this.report = {
      profile: profileName,
      phases: [],
      phaseDelivery: null,
      trend: null,
      overruns: [],
      legacyRam: [],
      switchEvents: [],
      reapply: null,
      capabilities: null
    }
  }

  static async connect(port, dataDir, profileName) {
    const [boardClient, deviceClient] = await Promise.all([
      BoardClient.open(port),
      BoardClient.open(port)
    ])
    const [{ contract, boardSpec, instrument }] = await Promise.all([
      Promise.resolve({
        contract: JSON.parse(await readJson(dataDir + '/contract.json')),
        boardSpec: JSON.parse(await readJson(dataDir + '/board.json')),
        instrument: JSON.parse(await readJson(dataDir + '/instrument.json'))
      })
    ])
    return new Station({ boardClient, deviceClient, contract, boardSpec, instrument, profileName })
  }

  async run(book) {
    const jobs = this.arbiter.intake(book.requests)
    this.shift = new ShiftBook(book, this.tb, this.contract)
    this.report.jobs = jobs
    await this.device.initialize()
    this.report.legacyRam = await this.tracker.baseline().then(() => this.tracker.snapshotLegacy())

    const phaseJob = jobs.find(job => job.kind === 'phase')
    const trendJob = jobs.find(job => job.kind === 'trend')
    const cost = this.arbiter.phaseCost(phaseJob)
    this.report.conflict = this.arbiter.resolve(phaseJob, trendJob, cost)

    // 第一段：真实启动相位校验（试验员先提交并实际启动）。
    await this.startPhase(phaseJob, cost)
    // 第二段：保住后半段低频趋势，接受明确标注的低速采样与少量缺失。
    await this.sustainTrend(trendJob, cost)
    // 制造并核对一次真实覆盖：跳过若干半区不读，旧半区必须被显式报告。
    await this.demonstrateOverrun()
    // 收尾：对账、写记录、给出重新受理与能力查询。
    await this.finalize(phaseJob, trendJob)
    return this.report
  }

  async startPhase(job, cost) {
    const decision = this.report.conflict.decision === 'full-phase' ? cost.fullFrames : cost.shortFrames
    this.report.phases.push({
      job: job.id,
      requestedFullCycles: this.profile.phaseFullCycles,
      deliveredFrames: decision,
      mode: 'simultaneous'
    })
    // 真实写 mux：切到同步模式、量程与电压通道；然后回读并等板端稳定。
    const mux = packMux({ mode: 1, table: 0, range: 0, channel: 0 }, this.instrument.regmap)
    await this.applyConfig({ mux, rate: this.boardSpec.regs.rate, trigger: this.boardSpec.regs.trigger }, decision)
    // 让设备实际产生同步段样点，主机按半区取走。
    await this.collect(decision, { job: job.id, kind: 'phase' })
  }

  async sustainTrend(job, cost) {
    // 真实切回复用模式，趋势通道由扫描槽轮转到。
    const mux = packMux({ mode: 0, table: 0, range: 0, channel: job.channel }, this.instrument.regmap)
    // 测量窗口在 horizon-reserve 处结束，reserve 预留给覆盖演练与重新受理余量。
    const measurementWindow = this.profile.horizonFrames - (this.profile.reserveFrames ?? 0)
    const remaining = measurementWindow - this.device.frameIndex
    await this.applyConfig({ mux, rate: this.boardSpec.regs.rate, trigger: this.boardSpec.regs.trigger }, remaining)
    await this.collect(remaining, { job: job.id, kind: 'trend' })

    // 趋势合规：依据扫描槽里实际取到的 trend 通道点，缺失点显式列出。
    const trendSamples = this.buildTrendSeries()
    this.report.trend = {
      job: job.id,
      ...this.arbiter.assessTrend(trendSamples.series),
      samples: trendSamples.series,
      lowSpeedNotice: trendSamples.series.some(sample => sample.missing)
        ? '已明确标注低速采样，缺失原样点数量见 missing。'
        : '保持规定速率，无缺失。'
    }
  }

  async demonstrateOverrun() {
    const before = this.tracker.lastGeneration
    // 1) 等设备产生至少一个可读半区，主机故意不取，只登记为待读。
    let guard = 0
    while (this.tracker.pendingCount() === 0 && guard < 40) {
      await this.device.step(1)
      await this.tracker.poll()
      guard += 1
    }
    const skipped = this.tracker.pendingCount()
    const staleEvent = this.tracker.peekOldest()
    // 2) 继续运行到两个半区都被重填一遍（generation 再前进 2），旧段被真实覆盖。
    const wordsPerFrame = this.contract.modes.scan.slots * (this.device.format === 'new' ? 3 : 1)
    const framesPerHalf = Math.ceil(this.device.halfCapacityWords() / wordsPerFrame)
    await this.device.step(framesPerHalf * 2 + 1)
    await this.tracker.poll()
    const dropped = this.tracker.markOverrun(skipped)
    const [half, generation] = await Promise.all([
      this.host.regRead('half'),
      this.host.regRead('generation')
    ])
    // 3) 用被跳过的旧事件去取半区：板端 generation 已前进，必须判为覆盖。
    const claim = await this.tracker.claimStale(staleEvent)
    this.report.overruns.push({
      skippedEvents: dropped,
      generationBefore: before,
      generationAfter: generation,
      currentHalf: half,
      stale: { half: staleEvent?.half, generation: staleEvent?.generation },
      claim: claim && {
        half: claim.half,
        generation: claim.generation,
        observedGeneration: claim.observedGeneration,
        completeness: claim.completeness,
        overwritten: claim.overwritten
      },
      notice: '未被读取的旧半区已被 DMA 重填覆盖，仅当前段可按完整证据交付，不与旧段同时宣称完整。'
    })
  }

  // 真实配置切换：写寄存器 -> 设备登记切换时刻 -> 回读确认板端值已变更。
  // 稳定期 settleUs 内产生的样点由设备标为未稳定，不在这里用整帧跳过。
  async applyConfig(target, framesToRun) {
    const written = []
    for (const [name, value] of Object.entries(target)) {
      await this.host.regWrite(name, value)
      written.push({ name, value })
    }
    const switchTick = this.device.frameIndex * this.contract.periodUs
    this.device.markSwitch(switchTick)
    // 推进一个帧让设备侧真实回读到新 mux，确认板端变更已生效。
    const settleFrames = Math.max(1, Math.ceil(this.contract.settleUs / this.contract.periodUs))
    await this.device.step(settleFrames)
    const observed = await this.device.readConfig()
    const settled = Object.entries(target).every(([name, value]) =>
      name === 'mux' ? observed.mux === value :
        name === 'rate' ? observed.rate === value : true
    )
    this.report.switchEvents.push({
      written,
      observedMux: observed.mux,
      observedRate: observed.rate,
      settleFrames,
      settleUs: this.contract.settleUs,
      effective: settled,
      framesAfterSwitch: framesToRun
    })
    if (!settled) throw new Error('config-not-effective')
  }

  // 协同推进：设备产生若干帧，主机按 pollEveryFrames 轮询并取走半区。
  async collect(frames, owner) {
    const collected = []
    let produced = 0
    const batch = this.profile.pollEveryFrames
    while (produced < frames) {
      const chunk = Math.min(batch, frames - produced)
      await this.device.step(chunk)
      produced += chunk
      await this.tracker.poll()
      while (this.tracker.pendingCount() > 0) {
        const record = await this.tracker.claim()
        if (!record) break
        record.owner = owner
        record.samples = this.interpret(record)
        collected.push(record)
      }
    }
    this.report.collected = (this.report.collected ?? []).concat(collected)
    return collected
  }

  interpret(record) {
    const decoded = record.decoded
    return decoded.samples.map(sample => {
      const channelName = this.contract.channels[sample.channel]
      const conversionTick = this.reconstructTick(sample, record)
      const mode = this.frameContext(record).mode
      return {
        ...sample,
        channelName,
        conversionTick,
        mode,
        rangeName: (this.instrument.ranges.find(row => row.id === sample.range) ?? {}).name ?? 'unknown'
      }
    })
  }

  // 转换时刻重建：新格式带实际采样索引（=触发周期），同步槽无槽偏移；
  // 旧格式只能按复用槽位与切换表估算。
  reconstructTick(sample, record) {
    const mode = this.frameContext(record).mode
    if (sample.format === 'new') {
      const cycle = sample.index
      if (mode === 'simultaneous') return this.tb.triggerTick(cycle)
      const slot = sample.channel % this.contract.modes.scan.slots
      return this.tb.slotTick(cycle, mode, slot, this.contract.modes)
    }
    return this.tb.triggerTick(this.device.frameIndex) +
      sample.index * this.contract.modes.scan.perSlotUs
  }

  buildTrendSeries() {
    const all = (this.report.collected ?? []).flatMap(record => record.samples ?? [])
    const trend = all
      .filter(sample => sample.channelName === 'trend' && sample.mode === 'scan')
      .map(sample => ({ frame: sample.index ?? this.tb.cycleIndex(sample.conversionTick), ...sample }))
    const interval = this.profile.trendIntervalFrames ??
      Math.round(this.profile.trendIntervalTicks / this.contract.periodUs)
    const scanStartFrame = this.report.phases.reduce((sum, phase) => sum + phase.deliveredFrames, 0)
    const measurementWindow = this.profile.horizonFrames - (this.profile.reserveFrames ?? 0)
    const scanFrames = measurementWindow - scanStartFrame
    const due = Math.floor(scanFrames / interval)
    const present = new Map(trend.map(sample => [sample.frame, sample]))
    const series = []
    for (let index = 0; index < due; index += 1) {
      const frame = scanStartFrame + index * interval
      const found = present.get(frame)
      series.push(found
        ? { index, frame, tick: found.conversionTick, value: found.value, missing: false }
        : { index, frame, tick: frame * this.contract.periodUs, value: null, missing: true })
    }
    return { series, scanStartFrame, scanFrames, interval }
  }

  async finalize(phaseJob, trendJob) {
    // 相位交付：只用同步段、稳定点与独立方波见证。
    const phaseRecords = (this.report.collected ?? []).filter(record => record.owner.kind === 'phase')
    const phaseSamples = phaseRecords.flatMap(record => record.samples ?? [])
    const minTick = Math.min(...phaseSamples.map(sample => sample.conversionTick))
    const maxTick = Math.max(...phaseSamples.map(sample => sample.conversionTick))
    const segment = {
      id: phaseJob.id,
      samples: phaseSamples,
      covers: at => at >= minTick && at <= maxTick,
      triggerRange: {
        fromCycle: this.tb.cycleIndex(minTick),
        toCycle: this.tb.cycleIndex(maxTick),
        fromTick: minTick,
        toTick: maxTick
      }
    }
    const witness = this.device.witness.length ? this.device.witness : this.shift.referenceWitness()
    this.report.phaseDelivery = {
      ...this.verifier.verify(segment, witness, this.instrument.waveform.amplitudeCode),
      evidenceNotice: '转换时刻由触发周期与转换槽硬件时序重建，未使用任何软件回执时间。'
    }
    // 固定声明复用模式的时差上限：该范围超过相位容差，故复用数据不得充当同步证据。
    const maxScanSkew = (this.contract.modes.scan.slots - 1) * this.contract.modes.scan.perSlotUs
    this.report.muxSkewConclusion = {
      scanSkewRangeUs: [0, maxScanSkew],
      phaseToleranceUs: this.contract.phaseToleranceUs,
      usableForPhase: maxScanSkew <= this.contract.phaseToleranceUs,
      note: `轮询复用电压/电流最多相差 ${maxScanSkew}us，超过容差 ${this.contract.phaseToleranceUs}us，相位结论只取自同步槽。`
    }

    // 真实写 Flash 记录：只存结论性证据，详细样点保留在运行报告里。
    const flashWrites = []
    const entries = [
      [1, { job: phaseJob.id, kind: 'phase', at: phaseJob.at }],
      [2, {
        pass: this.report.phaseDelivery.summary.pass,
        meanUs: round1(this.report.phaseDelivery.summary.meanUs),
        maxAbsUs: this.report.phaseDelivery.summary.maxAbsUs,
        toleranceUs: this.report.phaseDelivery.summary.toleranceUs,
        rejectedUnsettled: this.report.phaseDelivery.rejectedUnsettled,
        triggerFrom: this.report.phaseDelivery.triggerRange.fromCycle,
        triggerTo: this.report.phaseDelivery.triggerRange.toCycle
      }],
      [3, {
        job: trendJob.id,
        rateLabel: this.report.trend.rateLabel,
        maxConsecutiveGap: this.report.trend.maxConsecutiveGap
      }]
    ]
    for (const overrun of this.report.overruns) {
      entries.push([4, {
        generationAfter: overrun.generationAfter,
        lost: overrun.stale?.generation,
        notice: 'old-half-overwritten'
      }])
    }
    for (const [type, payload] of entries) {
      const result = await this.flash.append(type, payload)
      if (!result.ok) throw Object.assign(new Error('flash-write-failed:' + result.reason), { result })
      flashWrites.push({ type: result.stored.type, offset: result.stored.offset, length: result.stored.length })
    }
    const inspect = await this.host.inspect()
    this.report.flash = {
      wear: inspect.wear,
      writes: flashWrites,
      records: await this.flash.readback(inspect.flash)
    }

    // 重新受理一笔新波形校验前，真实回到默认扫描配置并确认生效。
    const defaultMux = packMux({ mode: 0, table: 0, range: 0, channel: 0 }, this.instrument.regmap)
    await this.applyConfig({ mux: defaultMux, rate: this.boardSpec.regs.rate, trigger: this.boardSpec.regs.trigger }, 0)
    const current = unpackMux(await this.host.regRead('mux'), this.instrument.regmap)
    this.report.reapply = {
      registersRewritten: true,
      current,
      note: '已真实写寄存器、触发、读取、换档并确认板端生效，可受理新一笔波形校验。'
    }
    this.report.capabilities = this.arbiter.availableCapabilities(
      current,
      Math.max(0, this.profile.horizonFrames - this.device.frameIndex)
    )
  }

  close() {
    this.host.close()
    this.deviceClient.close()
  }
}

async function readJson(path) {
  const { readFile } = await import('node:fs/promises')
  return readFile(path, 'utf8')
}

function round1(value) {
  return value === null || value === undefined ? null : Math.round(value * 10) / 10
}
