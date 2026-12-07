// 作业仲裁：相位校验需要两路独占同一转换槽（同步模式），
// 与值守端的低频趋势共享同一台 ADC。完整保留校验触发序列会使趋势无法保持规定速率。
export class Arbiter {
  constructor(profile, contract) {
    this.profile = profile
    this.contract = contract
  }

  // 把班次来件转成本地作业，并按到达时刻排序。
  intake(requests) {
    return requests
      .map(request => this.normalize(request))
      .sort((a, b) => a.at - b.at)
  }

  normalize(request) {
    if (request.needsReference) {
      return {
        id: request.id,
        kind: 'phase',
        at: request.at,
        channels: request.channels,
        needsReference: true,
        allowShort: request.allowShort === true,
        requiredWindow: request.requiredWindow ?? this.contract.triggerWindow
      }
    }
    return {
      id: request.id,
      kind: 'trend',
      at: request.at,
      channel: request.channel,
      requestedRate: request.requestedRate,
      acceptRate: request.acceptRate,
      acceptGap: this.profile.trendAcceptGap
    }
  }

  // 计算一份相位作业独占同步槽的成本（以帧为单位）。
  phaseCost(job) {
    const fullFrames = this.profile.phaseFullCycles * (this.profile.referencePeriodTicks / this.contract.periodUs)
    const shortFrames = this.profile.phaseShortCycles * (this.profile.referencePeriodTicks / this.contract.periodUs)
    return {
      fullFrames,
      shortFrames,
      fullTrendMissed: this.missedTrendSamples(fullFrames),
      shortTrendMissed: this.missedTrendSamples(shortFrames)
    }
  }

  missedTrendSamples(exclusiveFrames) {
    const intervalFrames = this.profile.trendIntervalFrames ??
      Math.round(this.profile.trendIntervalTicks / this.contract.periodUs)
    return Math.floor(exclusiveFrames / intervalFrames)
  }

  // 判定在保持趋势规定速率（允许 acceptGap 个连续缺失）的前提下，哪种方案可行。
  resolve(phaseJob, trendJob, cost) {
    const gap = this.profile.trendAcceptGap
    const options = [
      {
        name: 'full-phase',
        exclusiveFrames: cost.fullFrames,
        trendMissed: cost.fullTrendMissed,
        trendSustained: cost.fullTrendMissed <= gap
      },
      {
        name: 'short-phase',
        exclusiveFrames: cost.shortFrames,
        trendMissed: cost.shortTrendMissed,
        trendSustained: cost.shortTrendMissed <= gap
      }
    ]
    const chosen = options.find(option => option.trendSustained)
    return {
      phaseJob: phaseJob.id,
      trendJob: trendJob.id,
      options,
      decision: chosen ? chosen.name : 'none',
      rationale: chosen
        ? '保住后半段趋势：交付带证据的较短同步段，明确标注低速采样与缺失样点。'
        : '没有方案能同时满足，需人工裁决。'
    }
  }

  // 趋势合规：检查实际取到的趋势样点，统计连续缺失并给出低速标注。
  assessTrend(samples) {
    let maxGap = 0
    let gap = 0
    let missing = 0
    for (const sample of samples) {
      if (sample.missing) {
        gap += 1
        missing += 1
        maxGap = Math.max(maxGap, gap)
      } else {
        gap = 0
      }
    }
    return {
      collected: samples.length - missing,
      missing,
      maxConsecutiveGap: maxGap,
      rateLabel: maxGap > 0 ? 'low-speed-explicit' : 'normal',
      withinAcceptGap: maxGap <= this.profile.trendAcceptGap
    }
  }

  // 查询当前还能兑现的采样配置（运行结束后供新一笔校验使用）。
  availableCapabilities(currentConfig, horizonLeft) {
    const cost = {
      fullFrames: this.profile.phaseFullCycles * (this.profile.referencePeriodTicks / this.contract.periodUs),
      shortFrames: this.profile.phaseShortCycles * (this.profile.referencePeriodTicks / this.contract.periodUs)
    }
    return {
      currentMode: currentConfig.mode === 1 ? 'simultaneous' : 'scan',
      currentRange: currentConfig.range,
      horizonLeftFrames: horizonLeft,
      canRunFullPhase: horizonLeft >= cost.fullFrames,
      canRunShortPhase: horizonLeft >= cost.shortFrames,
      phaseTriggerWindow: this.contract.triggerWindow,
      simultaneousSlots: this.contract.modes.simultaneous.slots,
      scanSkewUs: (this.contract.modes.scan.slots - 1) * this.contract.modes.scan.perSlotUs
    }
  }
}
