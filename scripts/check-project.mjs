import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';

const files = ['src/index.js', 'src/production.js'];
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout);
    process.exit(result.status || 1);
  }
  process.stdout.write(`OK JavaScript syntax: ${file}\n`);
}
const html = readFileSync('public/index.html', 'utf8');
const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
if (!scripts.length) throw new Error('public/index.html 找不到内嵌脚本');
for (let i = 0; i < scripts.length; i++) {
  new vm.Script(scripts[i][1], { filename: `public/index.html:inline-script-${i + 1}` });
  process.stdout.write(`OK embedded browser script: ${i + 1}\n`);
}
if (!html.includes('stock-counts/template') || !html.includes('importCountCSV')) {
  throw new Error('盘点 CSV 前端功能未完整写入页面');
}
if (!html.includes('submitSalesCSV') || !html.includes('openRecipe')) {
  throw new Error('销售结单或配方界面未包含在页面');
}
if (!html.includes('/auth/status') || !html.includes('bootstrapForm') || !html.includes('/auth/bootstrap')) {
  throw new Error('首次管理员初始化页面或安全状态接口缺失');
}
if (html.includes('downloadSalesSample') || html.includes('示例资料，请替换或删除')) {
  throw new Error('页面仍包含带模拟业务数据的 CSV 示例');
}
process.stdout.write('OK required UI entry points present\n');
