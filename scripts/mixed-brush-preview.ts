import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { DEFAULT_PROFILE } from "../apps/desktop/src/config/defaultProfile.js";
import { applyCliOptions } from "../apps/desktop/src/cli/args.js";
import { generateDrawPlan } from "../apps/desktop/src/app/generateDrawPlan.js";
import { generateMixedBrushPlan, verifyMixedBrushCommands } from "../apps/desktop/src/app/mixedBrush.js";

const output = path.resolve(process.argv[2] || "tmp/mixed-brush-report");
await mkdir(output, { recursive: true });
const svg = (body: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256">${body}</svg>`);
const samples = [
  { name: "你的示例图 322210001354", source: "D:/Users Files/Downloads/322210001354.webp" },
  { name: "你的示例图 39B07", source: "D:/Users Files/Pictures/39B07A5F9B59BD0772C42F370DC5711A.jpg" },
  { name: "测试：纯色色块", source: svg('<rect width="128" height="256" fill="#e35245"/><rect x="128" width="128" height="256" fill="#307ac4"/>') },
  { name: "测试：像素头像", source: svg('<rect width="256" height="256" fill="#82b9dc"/><path d="M48 32h160v48h16v128h-32v32H64v-32H32V80h16z" fill="#efb484"/><path d="M48 32h160v64h-32V64H80v32H48z" fill="#49372d"/><path d="M80 112h16v16H80zm80 0h16v16h-16zM96 176h64v16H96z" fill="#252529"/>') },
  { name: "测试：渐变与细线", source: svg('<defs><linearGradient id="g"><stop stop-color="#f4bf42"/><stop offset="1" stop-color="#823ac8"/></linearGradient></defs><rect width="256" height="256" fill="url(#g)"/><path d="M0 256L256 0M0 0L256 256M0 128h256M128 0v256" stroke="#182634" stroke-width="1"/>') },
];
const profile = applyCliOptions(DEFAULT_PROFILE, { mode: "palette", colors: 32, brushSize: 1, resizeMode: "contain" });
const results = [];
for (const [index, sample] of samples.entries()) {
  const original = await sharp(sample.source).resize(256, 256, { fit: "contain" }).png().toBuffer();
  await writeFile(path.join(output, `${index}-source.png`), original);
  const plan = await generateDrawPlan(sample.source, profile, 2);
  const mixedPlan = generateMixedBrushPlan(plan.pixelMap, profile);
  const analysis = mixedPlan.analysis;
  const timing = mixedPlan.timing;
  const verification = verifyMixedBrushCommands(mixedPlan.commands, plan.pixelMap, profile);
  if (!verification.exact) {
    throw new Error(`Pixel verification failed for ${sample.name}: ${JSON.stringify(verification)}`);
  }
  await writeFile(path.join(output, `${index}-target.png`), plan.previewPng);
  // Color identifies the size of the brush covering each pixel.
  const colors: Record<number, string> = {27:"#5277cc",19:"#7b59b5",13:"#bd5f9c",7:"#d68e46",3:"#6aaf63",1:"#334155"};
  const coverage = svg(analysis.runs.map((run) => {
    const r = Math.floor(run.brushSize / 2);
    const x = Math.min(run.startX, run.endX) - r;
    const y = Math.min(run.y, run.endY ?? run.y) - r;
    const w = Math.abs(run.endX - run.startX) + run.brushSize;
    const h = Math.abs((run.endY ?? run.y) - run.y) + run.brushSize;
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${colors[run.brushSize]}"/>`;
  }).join(""));
  await sharp(coverage).png().toFile(path.join(output, `${index}-slices.png`));
  await writeFile(path.join(output, `${index}-slices.json`), JSON.stringify(timing, null, 2));
  const result = { name: sample.name, index, exactVerified: verification.exact, commandCount: mixedPlan.commands.length, fixedCommandCount: plan.commands.length, fixedMinutes: timing.fixedMs/60000, candidateMinutes: timing.candidateMs/60000, mixedMinutes: timing.totalMs/60000, finePixels: plan.pixelMap.reduce((sum,row)=>sum+row.filter(pixel=>pixel.alpha>0&&pixel.colorIndex>=0).length,0)-analysis.groups.filter(group=>group.brushSize>1).reduce((sum,group)=>sum+group.pixels,0),
    moveMinutes:timing.moveMs/60000,paintMinutes:timing.paintMs/60000,brushMinutes:timing.brushMs/60000,paletteMinutes:timing.paletteMs/60000,
    switchCount: timing.switchCount, savingPercent: (1-timing.totalMs/timing.fixedMs)*100, slices: timing.slices };
  results.push(result);
  console.log(JSON.stringify({...result,slices:undefined}));
}
await writeFile(path.join(output,"summary.json"),JSON.stringify(results,null,2));
const min=(n:number)=>n.toFixed(1);
await writeFile(path.join(output,"index.html"),`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>混合笔刷时间预演</title><style>body{font:15px system-ui;background:#f6f3e9;color:#263238;max-width:1100px;margin:30px auto;padding:18px}section{background:white;padding:20px;border-radius:14px;margin:20px 0}.images{display:flex;gap:16px;flex-wrap:wrap}figure{margin:0;flex:1;min-width:160px}img{width:100%;max-width:256px;image-rendering:pixelated}table{width:100%;border-collapse:collapse}td,th{padding:8px;text-align:left;border-bottom:1px solid #ddd}p{line-height:1.6}</style><h1>混合笔刷 · 时间与切片预演</h1><p>统一 256×256、32 自定义色、按键 65ms + 间隔 45ms。固定方案使用现有 1px 连线规划。混合方案按颜色分组、大笔优先、蛇形访问盖印中心，计入移动、盖印、选笔及调色。假设切笔后光标位置和网格原点保持；尚未实机验证。混合候选慢于固定方案时自动回退到固定估时。每次选笔计入3秒返回等待。对比固定 1px 才保持相同细节，3px 固定会改变画面分辨率。</p><p>切片图例：27px 蓝、19px 紫、13px 粉、7px 橙、3px 绿、1px 深灰。彩色切片图仅展示笔刷覆盖，不是最终图颜色。</p>${results.map(r=>`<section><h2>${r.name}</h2><div class="images">${["source","target","slices"].map((kind,i)=>`<figure><img src="${r.index}-${kind}.png"><figcaption>${["原图","统一目标图","笔刷覆盖切片"][i]}</figcaption></figure>`).join("")}</div><h3>固定 ${min(r.fixedMinutes)} 分钟 · 混合候选 ${min(r.candidateMinutes)} 分钟 · 采用估时 ${min(r.mixedMinutes)} 分钟</h3><p>移动 ${min(r.moveMinutes)} 分钟 · 盖印 ${min(r.paintMinutes)} · 选笔 ${min(r.brushMinutes)} · 调色 ${min(r.paletteMinutes)} · ${r.switchCount} 次选笔 · 细节 ${r.finePixels} 像素</p><details><summary>分颜色与笔刷切片 ${r.slices.length} 段</summary><table><tr><th>颜色</th><th>笔刷</th><th>盖印</th><th>移动步</th><th>分钟（不含调色）</th></tr>${r.slices.map(s=>`<tr><td>${s.colorHex}</td><td>${s.brushSize}</td><td>${s.stamps}</td><td>${s.moveSteps}</td><td>${min(s.estimatedMs/60000)}</td></tr>`).join("")}</table><a href="${r.index}-slices.json">切笔命令及完整估算 JSON（离线预演）</a></details></section>`).join("")}</html>`);
console.log(output);
