// 板端定时器模型：板卡 tick 每 1us 推进 1，硬件计数器按 timerMod 回绕。
// 板上 advance 只返回当前 tick；本模块负责把“绝对时间”和“回绕后的锁存值”互译。
export class Timebase {
  constructor(contract) {
    this.mod = contract.timerMod
    this.periodUs = contract.periodUs
    this.triggerValue = 250
    this.triggerWindow = contract.triggerWindow
    this.settleUs = contract.settleUs
  }

  latch(absoluteTick) {
    return ((absoluteTick % this.mod) + this.mod) % this.mod
  }

  // 给出某个绝对 tick 所属的触发周期序号（从 0 起）。
  cycleIndex(absoluteTick) {
    return Math.floor(absoluteTick / this.periodUs)
  }

  // 该触发周期内、转换槽触发瞬间的绝对 tick。
  triggerTick(cycle) {
    return cycle * this.periodUs
  }

  // 第 cycle 个周期里，某通道在某模式下实际转换发生的绝对 tick。
  // 复用模式按槽位依次转换，同步模式两路共享同一转换槽。
  slotTick(cycle, mode, slotIndex, modes) {
    const base = this.triggerTick(cycle)
    if (mode === 'simultaneous') return base
    return base + slotIndex * modes.scan.perSlotUs
  }

  // 判断两个回绕后的锁存值是否属于同一触发关系。
  // 窗口可能跨回绕点，因此按环判断；同时用周期序号消歧，避免把重复计数当同一次触发。
  sameTriggerRelation(latched, cycleA, cycleB) {
    const [lo, hi] = this.triggerWindow
    const inWindow = lo <= hi
      ? latched >= lo && latched <= hi
      : latched >= lo || latched <= hi
    return inWindow && cycleA === cycleB
  }

  // 锁存值（例如 trigger/reference 寄存器）反解为“最接近该绝对时刻的候选周期”。
  cyclesForLatch(latched, aroundTick) {
    const baseCycle = this.cycleIndex(aroundTick)
    const candidates = []
    for (const cycle of [baseCycle - 1, baseCycle, baseCycle + 1]) {
      const trigger = this.triggerTick(cycle)
      if (this.latch(trigger) === ((latched % this.mod) + this.mod) % this.mod) candidates.push(cycle)
    }
    return candidates
  }

  wrapDistance(fromLatch, toLatch) {
    return ((toLatch - fromLatch) % this.mod + this.mod) % this.mod
  }
}
