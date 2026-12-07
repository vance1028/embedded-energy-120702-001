import { connect } from 'node:net'
import { createInterface } from 'node:readline'

// 板卡 JSON-lines 协议的最小客户端。每条来件都带整数 id，响应按 id 配对。
// 这里不做任何“软状态”：读到什么就是板端真实值，写入也是真实寄存器写。
export class BoardClient {
  constructor(socket, input) {
    this.socket = socket
    this.input = input
    this.nextId = 0
    this.pending = new Map()
    this.input.on('line', line => {
      let reply
      try {
        reply = JSON.parse(line)
      } catch {
        return
      }
      const waiter = this.pending.get(reply.id)
      if (!waiter) return
      this.pending.delete(reply.id)
      if (reply.ok) waiter.resolve(reply)
      else waiter.reject(Object.assign(new Error(reply.error ?? 'board-error'), { reply, request: waiter.request }))
    })
  }

  static async open(port, host = '127.0.0.1') {
    const socket = connect(port, host)
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    const input = createInterface({ input: socket, crlfDelay: Infinity })
    return new BoardClient(socket, input)
  }

  send(op, fields = {}) {
    const id = ++this.nextId
    const request = JSON.stringify({ id, op, ...fields }) + '\n'
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('board-timeout'))
      }, 5000)
      this.pending.set(id, {
        request: { op, ...fields },
        resolve: reply => {
          clearTimeout(timer)
          resolve(reply)
        },
        reject: error => {
          clearTimeout(timer)
          reject(error)
        }
      })
      this.socket.write(request)
    })
  }

  inspect() {
    return this.send('inspect')
  }

  advance(delta) {
    return this.send('advance', { delta })
  }

  regRead(name) {
    return this.send('reg-read', { name }).then(reply => reply.value)
  }

  regWrite(name, value) {
    // 真实写：写后立即回读，调用方还须等待生效，不能把回执时间当成转换时间。
    return this.send('reg-write', { name, value }).then(reply => reply.value)
  }

  inject(name, value) {
    return this.send('inject', { name, value })
  }

  read(area, offset, count) {
    return this.send('read', { area, offset, count }).then(reply => Buffer.from(reply.bytes))
  }

  write(area, offset, bytes) {
    return this.send('write', { area, offset, bytes: [...bytes] })
  }

  erase(offset) {
    return this.send('erase', { offset })
  }

  powerOff() {
    return this.send('power-off')
  }

  powerOn() {
    return this.send('power-on')
  }

  close() {
    this.input.close()
    this.socket.destroy()
  }
}
