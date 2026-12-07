# 定点计量核的区间积分与量化切换

板卡、各侧测量和存储图均为本地合成材料。使用 Node.js 22.14.0 和内置库。模拟板可独立启动，由外部来件操作寄存器和字节存储。

```text
npm run board -- 7560
npm test
```

接口详见《接口》。board.json 记录存储布局与寄存器，contract.json 为本实验的采样及办理约束，shift.json 保留独立观测与申请。用另一套放在同目录结构下的合成板数据时，可将数据目录作为启动参数。

## 已实现：定点计量核联调与测量报告服务

在板卡替身之上实现了完整办理链路：按当时配置处理符号/Q 格式/舍入/采样间距的定点积分，
老核饱和与新核溢出标志两种累加器，细/宽档位的真实板端使能回读，区间+量化+时基不确定度，
两个参考测点的独立见证校验，防“有利端点拼凑”的合计审计，Ed25519 已签配置追溯，
饱和槽读回边界重建与在途样点前沿，两种降级（宽档总量 / 细低段+大峰下界）的接收闸门，
报告 HTTP 服务、CLI、本地存储与板端 Flash 收据。详见 [`docs/CORE.md`](docs/CORE.md)。

```bash
npm test                 # 41 项测试（含真实板卡/HTTP/CLI 联调）
npm run demo             # 端到端演示：data/ 班次 + data2/ 大动态窗口 + HTTP 闸门
node bin/meter.mjs run --data data          # 办理 data/shift.json 的全部申请
node bin/meter.mjs run --data data2         # 另一份合成波形与定点配置
node bin/meter.mjs serve --data data2 --port 8787
# 受理后续同类测量申请：
curl -s -X POST 127.0.0.1:8787/api/applications \
  -H 'content-type: application/json' \
  -d '{"window":[39,55],"policy":"coarse-total","basedOnReportId":"<reportId>"}'
```

- `data/`：题目自带班次（原始四个文件保持不变），新增 `waveform.json` 为完整两路合成波形，
  主通道前 8 码与 `initial.bin` RAM 种子逐字一致；
- `data2/`：用 `npm run generate` 重建的第二套同构数据（Q4 输入、Q6 细档/Q2 宽档、
  间距 [80,120]µs、跨大峰窗口），用于验证两种降级；
- 任意新数据目录可由 `node bin/meter.mjs init-dataset <dir> --core overflow` 生成后直接办理。
