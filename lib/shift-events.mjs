// shift.json 不会随台架自动回放：它是独立器件的现场观测与试验申请。
// 本模块只做解析、分类和与板端观测的对账，不把它当成驱动信号。
export class ShiftBook {
  constructor(book, timebase, contract) {
    this.events = book.events
    this.requests = book.requests
    this.tb = timebase
    this.contract = contract
  }

  byDevice(device) {
    return this.events.filter(event => event.device === device)
  }

  triggerEvents() {
    // 触发计数会随定时器回绕而重复（如 250、255、4、5）。
    // 用现场绝对时间 at 计算周期序号来消歧，锁存值只用于窗口判定。
    return this.byDevice('adc')
      .filter(event => Object.hasOwn(event.fields, 'trigger'))
      .map(event => {
        const latch = event.fields.trigger
        const cycle = this.tb.cycleIndex(event.at)
        return {
          at: event.at,
          latch,
          cycle,
          inTriggerWindow: this.withinWindow(latch),
          sameRelationAs(other) {
            return this.inTriggerWindow && other.inTriggerWindow && this.cycle === other.cycle
          }
        }
      })
  }

  muxEvents() {
    return this.byDevice('adc')
      .filter(event => Object.hasOwn(event.fields, 'mux'))
      .map(event => ({ at: event.at, mux: event.fields.mux, trigger: event.fields.trigger ?? null }))
  }

  dmaEvents() {
    // 半缓冲事件只表明“一段现在能读”；generation 用于识别重填/覆盖。
    return this.byDevice('dma').map(event => ({
      at: event.at,
      half: event.fields.half,
      generation: event.fields.generation,
      end: event.fields.end
    }))
  }

  referenceWitness() {
    return this.byDevice('reference').map(event => ({
      at: event.at,
      device: 'reference',
      edge: event.fields.edge,
      offsetUs: event.fields.offsetUs
    }))
  }

  withinWindow(latch) {
    const [lo, hi] = this.contract.triggerWindow
    return lo <= hi ? latch >= lo && latch <= hi : latch >= lo || latch <= hi
  }

  // 把班次里的触发事件与板端运行后取到的填充记录对账。
  reconcile(fillLog) {
    const triggers = this.triggerEvents()
    return fillLog.map(fill => {
      const matching = triggers.filter(event =>
        event.inTriggerWindow &&
        Math.abs(this.tb.cycleIndex(fill.at) - event.cycle) <= 1
      )
      return {
        half: fill.half,
        generation: fill.generation,
        boardAt: fill.at,
        shiftCandidates: matching.map(event => ({ at: event.at, cycle: event.cycle, latch: event.latch })),
        reconciled: matching.length > 0
      }
    })
  }

  // 触发关系分组：同一周期序号、且锁存落在窗口内，才算同一次真实触发。
  triggerRelations() {
    const map = new Map()
    for (const event of this.triggerEvents()) {
      if (!event.inTriggerWindow) continue
      const key = event.cycle
      if (!map.has(key)) map.set(key, [])
      map.get(key).push(event)
    }
    return [...map.entries()].map(([cycle, rows]) => ({ cycle, latches: rows.map(row => row.latch), events: rows }))
  }
}
