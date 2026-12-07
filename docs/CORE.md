# 定点计量核联调与报告服务 · 设计与契约

本项目在既有 `bench/board.mjs` 合成板（TCP 回环 JSON 行协议，接口见 `接口.md`）之上，
实现教学能效仪的**定点计量核**、区间积分/不确定度、档位（量程）切换治理、
参考见证校验、测量报告提交与接收闸门，并提供 HTTP 服务与 CLI。
全部波形、器件与板卡均为本地低压合成样本，仅使用 Node.js 22.14 内置库。

## 1. 目录结构

```text
bin/meter.mjs            CLI：serve / run / verify / generate / init-dataset
src/
  fixedpoint.mjs         Q 格式转换、三种舍入、老核饱和累加器、新核溢出累加器
  interval.mjs           区间算术、量化/时基不确定度、合计审计、见证覆盖分析
  signing.mjs            契约规范化哈希 + Ed25519 已签配置、验签、密钥管理
  dataset.mjs            数据目录加载与契约校验
  dataset-gen.mjs        合成波形/第二套数据/任意新数据集生成（含锚点自检）
  core.mjs               积分槽 Slot、在途前沿、相位分段、档位选择、溢出重建
  references.mjs         两个参考测点的独立见证检验
  board-client.mjs       板卡 TCP 客户端 + 板卡进程启动
  board-link.mjs         使能回读、读回边界、RAM 波形过板、Flash 收据
  report.mjs             报告模型、接收端校验闸门、JSON 存储
  pipeline.mjs           办理流水线（CLI 与 HTTP 共用）
  server.mjs             node:http 报告服务
scripts/
  generate-datasets.mjs  重建 data/waveform.json 与 data2/
  e2e.mjs                端到端演示（npm run demo）
data/                    题目自带班次（四个原始文件保持不变）+ 新增 waveform.json
data2/                   另一份波形 + 另一份定点配置（大动态范围窗口）
test/                    node --test 测试（41 项，含真实板卡/HTTP/CLI 联调）
var/                     运行产物（报告、密钥），已 gitignore
```

## 2. 定点积分契约（按“当时配置”处理）

每个数据目录的 `contract.json` 是一份**已签配置**，包含：

- `input.fractionBits / input.signed`：输入样点码的 Q 格式与符号；
- `rounding`：`ties-even`（默认，半整数取偶）/ `ties-away` / `trunc`（向零截断）；
- `intervalUs: [tLo, tHi]`：采样间距带（µs），标称中点 τ₀，时间基系数 κ∈[tLo/τ₀, tHi/τ₀]；
- `accumulator.bits / saturating / kind`：累加器位宽与核代际；
- `modes`：各档位 `fractionBits`（量子 `quantum = 2^-fractionBits`）、`max`；
  `fractionBits` 越大量子越小、物理量程越窄（细档/窄档），反之宽档；
- `references`：参考测点 `[start,end,lo,hi]`；
- `quality.coarsePermitted / lowerBoundPermitted`：接收端允许的降级类型。

坐标约定：波形样点按序号 0..N-1 对齐；JSON 中的窗口 `[start,end]` 一律按**半开区间
`[start,end)`** 解释（与班次事件中 `start/end` 在时刻闭合的语义一致）。

单样点链路（与题目数据锚点一致）：

```text
n_i = round_contract( c_i · 2^(mode.fractionBits - input.fractionBits) )
N   = Σ n_i 进入位宽累加器（老核饱和 / 新核回绕+溢出标志）
物理量（该档位计数视图） Q = N · 2^-mode.fractionBits
```

`data/` 的板载 RAM 种子 `[4,6,9,165,243,127,2,5]`（`initial.bin` RAM 前 16 字节小端 u16）
在 Q6→Q8（×4 精确）+ 12 位饱和累加器下，于样点序号 5（码 127）首次越界，
计数器钉死 `2047`、`saturated=1`，与 `shift.json` at=23 事件逐字吻合；
同一段全量码和 561/64=8.766 U，而饱和上限仅 2047/256=7.996 U。

关键锚点（由 `scripts/generate-datasets.mjs` 自检与测试锁定）：

| 观测 | 引擎复现 |
| --- | --- |
| shift kernel format=1 counter=65 → 0.2539 ∈ 参考 [0.21,0.28] | 低段 [13,17)/[17,21) 细档各 64 计数 = 0.25（与 65 差 1 个 Q8 LSB，属独立现场读数） |
| ref [17,21] [0.21,0.28] | 细档区间 `[0.2301,0.2707]`（含量化+时基）被参考带**包含** |
| ref [21,39] [4.7,5.1]；kernel format=2 counter=39 → 4.875 | 宽档 [21,39) 恰 39 计数（拱包码全为 8 的倍数，零舍入残差） |
| kernel at=48 format=2 counter=49 → 6.125 | 宽档 [21,48) = 39+尾段 10 = 49 |
| at=27 requestedFormat=2 / actualFormat=1 | 使能必须 write 后 readback 一致才生效；仅登记申请 `effective=false` |

## 3. 区间、不确定度与“不许凑组合”

每个积分段（Slot）产出一个正式区间：

- **量化不确定度**：最近舍入每样点转换误差 ≤ 0.5 个计数 LSB，截断 ≤ 1 LSB；
  保守半宽 `u_q = samples · perSampleBound · 2^-fm`。同时记录精确残差
  `residualCounts = Σ c_i·2^(fm-fi) − Σ n_i`（合成流可追溯到具体舍入）。
- **时基不确定度**：量化区间与 κ 带 `[kLo,kHi]` 做**区间乘法（枚举四角点）**，
  不做端点挑选；段时长带 `[samples·tLo, samples·tHi]` 写入报告。
- **饱和段**：计数器钉在 max 且锁存证实钳位 → 只有单侧证据
  `[max·q·kLo, +∞)`（`intervalKind:'lower-bound'`），不得把饱和值当精确总量。
- **新核溢出段**：寄存器回绕 + 独立溢出标志 + 回绕计数，在真实读回边界对账后
  用 `reconstructOverflow()` 还原连续计数，给有界重建区间。

频道合计只能由 `sumIntervals(segments)`（下界之和、上界之和，null 按 ∞ 传播）构造；
接收端 `auditTotal()` 用同一规则重算并与报告 `total` 比对，任何
“取 A 段下界 + B 段上界”式的有利拼凑都会使审计失败并返回 422。

跨档位/跨配置的原始计数**绝不相减**：每次档位激活（`activationId`）都在
`ProcessingFrontier` 排空后 `armSlot()`（counter 归零并回读），段间只在
规范物理单位 U 上做区间相加。

## 4. 已签配置与追溯链

- `Signer` 用 Ed25519 对**规范化契约**（键排序 JSON）签名；`configId = cfg_<sha256 前 16  hex>`。
- 密钥存于 `<varDir>/keys/meter-ed25519-{private,public}.pem`（`*.pem` 已 gitignore）；
  报告内嵌 `signedConfig`（契约、指纹、签名、公钥），可脱离服务用
  `GET /api/reports/:id/verify` 或 `node bin/meter.mjs verify --report <file>` 复验。
- 每个段携带 `configId`（契约）+ `activationId`（板端真实使能）+ `slotId`；
  报告 `board.activations` 记录每次 `reg-write format → reg-read` 的请求值/回读值/boot/tick。

## 5. 板端联调与两种降级

办理一个申请的顺序（`src/pipeline.mjs`）：

1. 加载数据目录与波形；主通道码经板卡 `write ram → read ram` 读回后作为积分输入
   （无 `waveform.json` 时直接按 `contract.waveform` 描述读 `initial.bin` 的 RAM 镜像）；
2. `enableMode`：写 `format`（必要时 `scale`）并**回读**，不一致即抛错；
3. 按波形 `phases` 与申请窗口取交分段（空隙自动补段，保证无缝覆盖）；
4. 每段 `armSlot` → 逐样点定点积分，每步把累加值镜像到板端 `counter`，
   饱和/溢出时镜像锁存寄存器，frontier 逐点 ack；
5. 段末在**真实读回边界**读 `counter` 与读后清零的 `saturated/overflow(/overflowCount)`，
   与核账本对账（counter、锁存、回绕计数），不一致即失败；
6. 组装区间与参考校验 → `acceptReport` 接收闸门 → 写本地 JSON 存储 →
   把 32 字节固定布局收据（魔数/状态/配置哈希/总量定点/报告哈希/CRC32）
   按 NOR 页约束擦除并分块写入 Flash 末扇区，读回校验。

两种被接收的降级（`contract.quality` 允许且板端证据齐全才 `accepted-degraded`）：

- `coarse-total`（对应 `take` / data2 `wide-total`）：真实使能宽档后整窗（按代表负载分段记账）
  给有限粗量化区间；宽档保住大峰，低增量可能舍入为 0（data2 低段宽档 N=0）。
- `fine-plus-peak-lowerbound`（对应 `record` 遇饱和 / data2 `fine-lower`）：
  细档保住低段分辨率（量子满足 `minQuantum`），大峰饱和段只交**证据下界**，
  合计为 `[低段下界之和 + 饱和下界, +∞)`；饱和槽在读回边界封账并生成
  `saturationAnchor`，后续样点进入新 arm 的接续槽重建连续数。

接收闸门 `acceptReport` 还校验：签名链、段合计审计、每段匹配的已生效使能证据、
降级许可与锁存证据、参考结论无冲突、trace 与波形来源。参考仪（contract 表与
`shift.json` 中 `device:"ref"` 的独立事件）只做交叉校验，**永不替换本核段、
永不填补未见证区间**；data2 中大峰 `[25,39)` 无参考，`witnessCoverage.unwitnessedRanges`
明确列出，总量仍全部来自本核样点。

在途样点：`ProcessingFrontier(baseSeq)` 要求每样点 submit→镜像写应答→ack；
`switchBoundary()` 在有未确认样点时抛错，切换只对 `ackedThrough+1` 之后的样点生效。

## 6. HTTP 服务与 CLI

```bash
# 一键演示（data + data2 + 板端闸门 + HTTP 申请/提交/篡改拒收）
npm run demo

# 跑自带班次全部申请（含 RAM 片段饱和重建 episode）
node bin/meter.mjs run --data data --var-dir var
# 只跑某个申请
node bin/meter.mjs run --data data2 --request fine-lower,wide-total,compare
# 启动报告服务（内部自动拉起该数据目录的板卡；--board-port 可接已存在板卡）
node bin/meter.mjs serve --data data2 --port 8787
# 复验已存报告
node bin/meter.mjs verify --report var/reports/<reportId>.json
# 重新生成合成数据集 / 在临时目录生成全新同类数据
npm run generate
node bin/meter.mjs init-dataset /tmp/ds3 --seed 7 --core overflow
```

HTTP（默认 127.0.0.1:8787，端口 0 时启动行打印 `METER_READY {"port":...}`）：

| 方法路径 | 说明 |
| --- | --- |
| `GET /health` | 服务/板卡连接/当前 configId |
| `GET /api/config` | 当前已签配置与档位 |
| `GET /api/board/inspect` | 板卡 inspect 代理 |
| `POST /api/applications` | 提交申请（`requestId` 用 shift 既有请求，或给 `window/policy/minQuantum/...`；`basedOnReportId` 发起后续同类申请；默认立即办理返回报告） |
| `GET /api/applications` / `GET /api/applications/:id` / `POST /api/applications/:id/run` | 申请台账 |
| `GET /api/reports` / `GET /api/reports/:id` | 报告列表/全文 |
| `GET /api/reports/:id/verify` | 重跑接收闸门与签名验证 |
| `POST /api/reports` | 接收外部报告 bundle（校验失败 422；同 reportId 幂等） |

## 7. 测试

```bash
npm test
```

`test/` 下 41 项：定点原语与两种累加器、区间审计与防拼凑、
data 锚点（2047/64/39/49/1376）与前沿纪律、真实板卡使能/Flash 收据/
未生效回读闸门、data 与 data2 全流程断言、全新 overflow+trunc 数据集、
HTTP 全链路与篡改 422、CLI run/verify/serve、Ed25519 跨进程密钥重载。
