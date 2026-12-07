// 合成电压、电流、参考方波与低频趋势。全部本地合成，不接任何电力设备。
// 用固定种子的确定性 LCG，保证同一配置重复运行得到逐点一致的结果。
export class WaveformSource {
  constructor(contract, instrument) {
    this.channels = contract.channels
    this.wave = instrument.waveform
    let seed = instrument.waveform.seed >>> 0
    this.random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 4294967296
    }
  }

  // 电压/电流按参考周期合成正弦，电流相对电压带一个可被相位校验测出的固定误差。
  samplePower(channel, conversionTick, referencePeriodTicks, rangeGain) {
    const omega = (2 * Math.PI * conversionTick) / referencePeriodTicks
    const phaseOffset = channel === 'current'
      ? (2 * Math.PI * this.wave.currentPhaseErrorUs) / referencePeriodTicks
      : (2 * Math.PI * this.wave.voltageCrossOffsetUs) / referencePeriodTicks
    const noise = (this.random() - 0.5) * 6
    const physical = Math.round(
      this.wave.amplitudeCode * Math.sin(omega + phaseOffset) + noise
    )
    return this.applyRange(physical, rangeGain)
  }

  // 独立方波见证：参考器件在每个参考周期起点跳变，返回当前电平。
  referenceLevel(conversionTick, referencePeriodTicks) {
    return Math.floor(conversionTick / referencePeriodTicks) % 2 === 0 ? 1 : -1
  }

  referenceEdgeTick(cycle, referencePeriodTicks) {
    return cycle * referencePeriodTicks
  }

  // 低频传感量：单调缓慢变化的趋势量，按趋势采样间隔取点。
  sampleTrend(index, rangeGain) {
    const drift = Math.round(index * this.wave.trendStepCode + Math.sin(index / 3) * 4)
    return this.applyRange(drift, rangeGain)
  }

  applyRange(code, rangeGain) {
    const scaled = Math.round(code * rangeGain)
    return Math.max(-32768, Math.min(32767, scaled))
  }

  static encodeSigned(value) {
    return Buffer.from(new Int16Array([value]).buffer)
  }

  static decodeSigned(word) {
    return new Int16Array(new Uint16Array([word & 0xffff]).buffer)[0]
  }
}
