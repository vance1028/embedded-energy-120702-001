# 多路 ADC 的相位校验与连续采集

板卡、各侧测量和存储图均为本地合成材料，不接任何实际电力设备。使用 Node.js 22.14.0 和内置库。模拟板可独立启动，由外部来件操作寄存器和字节存储；测量办理程序在同一板卡协议上驱动现场合成设备与主机办理端。

## 组成

```text
bench/board.mjs           被动模拟板：寄存器、RAM(DMA 双缓冲)、NOR Flash、虚拟时钟
lib/board-client.mjs      板卡 JSON-lines 协议客户端（真实寄存器/存储读写，按 id 配对）
lib/timebase.mjs          定时器回绕、触发周期序号、转换槽时刻重建
lib/waveform.mjs          合成电压/电流/参考方波/低频趋势（固定种子，可重复）
lib/frame.mjs             新旧两种样点格式编解码、mux 打包与切换表解释
lib/device.mjs            现场设备端：轮询复用/同步采样、DMA 填充、稳定期、参考见证
lib/dma-tracker.mjs       半缓冲事件、generation 消歧、覆盖（overrun）取证
lib/phase.mjs            以独立方波见证为参照的相位最小二乘校验
lib/arbiter.mjs          相位独占槽与低频趋势的冲突仲裁、趋势合规、能力查询
lib/storage.mjs          NOR Flash TLV 记录（按页/扇区约束，真实写入与回读）
lib/shift-events.mjs     shift.json 现场观测解析、触发回绕消歧、对账
lib/station.mjs          编排器：切换生效、采集调度、覆盖演练、重新受理、报告
bin/station.mjs          命令行入口
```

## 运行

```text
npm run board -- 7560      单独启动模拟板
npm run station            本地跑完整联调与测量办理（默认 compact 剖面）
npm run capabilities       查询当前还可兑现的采样配置
PROFILE=full npm run station   切换到 full 剖面
npm test                   28 个测试（纯逻辑单元 + 真实板进程端到端）
```

数据目录可整体替换后重复运行：`DATA_DIR=其他目录 npm run station`。

## 硬约束如何落实

- **半缓冲事件只表示“一段能读”**：`DmaTracker` 不因 half 变化就宣称完整，必须回读 generation 并取证。
- **触发计数随定时器回绕重复**：`Timebase` 用绝对 tick 算触发周期序号消歧，锁存值只做窗口判定。
- **每路数据按当时通道、量程、触发关系解释**：新格式带实际采样索引、通道、量程与稳定位；旧格式裸词由当时 mux 切换表逐槽映射。
- **通道切换稳定时间**：`settleUs` 内转换的样点标 `settled:false`，相位校验显式剔除并计数。
- **已被覆盖的段**：跳过不取的半区在 generation 前进后按 `overwritten` 报告，绝不与完整记录同时宣称。
- **相位以独立方波见证为参照**：转换时刻由触发周期与转换槽硬件时序重建，不使用任何软件回执时间；复用槽时差范围（0–27us）超过容差（13us），不得充当同步证据。
- **同步槽独占冲突**：完整保留校验触发序列会使趋势连续缺失超限；仲裁交付带证据的较短同步段，并明确标注低速采样与缺失样点。
- **切换等板端生效**：每次写寄存器后回读确认并登记稳定窗口。
- **重新受理**：真实写寄存器、触发、读取、换档并确认生效后，能力查询如实给出剩余帧可兑现的短/完整同步段。

详细板卡协议见《接口》，数据文件与剖面参数见 `data/`。
