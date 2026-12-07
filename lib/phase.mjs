// 相位校验。参照系是独立参考器件的方波跳变（见证），
// 转换时刻由触发周期 + 转换槽硬件时序重建，绝不使用软件收到回执的时间。
export class PhaseVerifier {
  constructor(contract, timebase, profile) {
    this.contract = contract
    this.toleranceUs = contract.phaseToleranceUs
    this.tb = timebase
    this.referencePeriodTicks = profile.referencePeriodTicks
  }

  // segment.samples 已带 channelName、conversionTick、settled、mode、value。
  verify(segment, witness, amplitudeCode) {
    const simultaneous = segment.samples.filter(sample => sample.mode === 'simultaneous')
    const usable = simultaneous.filter(sample => sample.settled)
    const rejectedUnsettled = simultaneous.length - usable.length
    const edges = witness
      .filter(row => row.device === 'reference' && segment.covers(row.at))
      .map(edge => this.evaluateEdge(edge, usable, amplitudeCode))
    const measured = edges.filter(edge => edge.measuredUs !== null).map(edge => edge.measuredUs)
    const summary = measured.length
      ? {
          meanUs: average(measured),
          maxAbsUs: Math.max(...measured.map(value => Math.abs(value))),
          pass: Math.max(...measured.map(value => Math.abs(value))) <= this.toleranceUs,
          toleranceUs: this.toleranceUs
        }
      : { meanUs: null, maxAbsUs: null, pass: false, toleranceUs: this.toleranceUs, reason: 'no-simultaneous-evidence' }
    return {
      segmentId: segment.id,
      triggerRange: segment.triggerRange,
      referenceEdges: edges,
      rejectedUnsettled,
      scanOnly: simultaneous.length === 0,
      summary,
      scanSkew: this.scanSkewRange(segment)
    }
  }

  evaluateEdge(edge, samples, amplitudeCode) {
    const window = [edge.at + edge.offsetUs[0], edge.at + edge.offsetUs[1]]
    // 以该跳变为中心，联合跳变前后各两个参考周期的同步稳定点做最小二乘拟合。
    const band = this.referencePeriodTicks * 2
    const near = samples.filter(sample =>
      sample.settled &&
      sample.conversionTick >= edge.at - band &&
      sample.conversionTick <= edge.at + band
    )
    const voltage = near.filter(sample => sample.channelName === 'voltage')
    const current = near.filter(sample => sample.channelName === 'current')
    const offsetV = this.fitPhaseOffset(voltage, edge.at, amplitudeCode)
    const offsetI = this.fitPhaseOffset(current, edge.at, amplitudeCode)
    if (offsetV === null || offsetI === null) {
      return { at: edge.at, window, measuredUs: null, note: 'insufficient-samples' }
    }
    const measuredUs = offsetI - offsetV
    return {
      at: edge.at,
      window,
      voltageOffsetUs: offsetV,
      currentOffsetUs: offsetI,
      measuredUs,
      pairCount: Math.min(voltage.length, current.length),
      withinTolerance: Math.abs(measuredUs) <= this.toleranceUs
    }
  }

  // 对 v(t)=A*sin(w*(t-edgeAt)+phi) 做最小二乘拟合，返回 phi 对应的时间偏移（us）。
  fitPhaseOffset(channelSamples, edgeAt, amplitudeCode) {
    if (channelSamples.length < 4) return null
    const omega = (2 * Math.PI) / this.referencePeriodTicks
    let sumSS = 0
    let sumCC = 0
    let sumSC = 0
    let sumVS = 0
    let sumVC = 0
    for (const sample of channelSamples) {
      const dt = sample.conversionTick - edgeAt
      const s = Math.sin(omega * dt)
      const c = Math.cos(omega * dt)
      sumSS += s * s
      sumCC += c * c
      sumSC += s * c
      sumVS += sample.value * s
      sumVC += sample.value * c
    }
    const determinant = sumSS * sumCC - sumSC * sumSC
    if (Math.abs(determinant) < 1e-9) return null
    const coeffS = (sumVS * sumCC - sumVC * sumSC) / determinant
    const coeffC = (sumVC * sumSS - sumVS * sumSC) / determinant
    // v=A*sin(omega*dt+phi0) = A*sin(phi0)*cos(omega*dt) + A*cos(phi0)*sin(omega*dt)，
    // 即 coeffS=A*cos(phi0)、coeffC=A*sin(phi0)，故 phi0=atan2(coeffC, coeffS)。
    const phi = Math.atan2(coeffC, coeffS)
    return phi / omega
  }

  // 复用模式不用于下相位结论，只给出由槽位时序决定的时差范围。
  scanSkewRange(segment) {
    const hasScan = segment.samples.some(sample => sample.mode === 'scan')
    if (!hasScan) return null
    const maxSkew = (this.contract.modes.scan.slots - 1) * this.contract.modes.scan.perSlotUs
    return {
      minUs: 0,
      maxUs: maxSkew,
      note: `轮询复用：同周期电压/电流最多相差 ${maxSkew}us，超过相位容差 ${this.toleranceUs}us，不得充当同步证据。`
    }
  }
}

function average(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}
