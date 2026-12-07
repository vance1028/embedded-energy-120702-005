#!/usr/bin/env node
// 生成/重建合成数据集：data/waveform.json 与 data2/ 全套。
// 用法：node scripts/generate-datasets.mjs [rootDir]
import { writeDataWaveform, writeData2Dataset } from '../src/dataset-gen.mjs'

const root = process.argv[2] ?? new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const wf = await writeDataWaveform(root)
console.log(`[generate] data/waveform.json 写入完成：${wf.channels.length} 通道 × ${wf.channels[0].codes.length} 样点，锚点自检通过`)
const d2 = await writeData2Dataset(root)
console.log(`[generate] ${d2.dir} 生成完成：64 样点大动态窗口，饱和/宽档/参考锚点自检通过`)
