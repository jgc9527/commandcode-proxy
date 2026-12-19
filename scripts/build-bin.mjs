/**
 * 单二进制构建：bun build --compile。
 * 产出：dist-bin/ccp-console[.exe] —— 一个可执行文件，内含 proxy.mjs + server/* + 内嵌 WebUI（server/ui-bundle.mjs）。
 *
 * 前提：
 *   - 已运行 npm run build（build:ui → embed）；server/ui-bundle.mjs 必须存在。
 *   - 本机有 bun（CI 用 oven-sh/setup-bun@v2 安装）。
 *
 * 注意：运行时把 config.json 放在可执行文件同目录（或 CCP_ROOT 环境变量指定目录）。
 */
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const bundle = join(ROOT, 'server', 'ui-bundle.mjs');
if (!existsSync(bundle)) {
  console.error('build-bin: 缺少 server/ui-bundle.mjs —— 先运行 npm run build（build:ui + embed）');
  process.exit(1);
}
const outDir = join(ROOT, 'dist-bin');
mkdirSync(outDir, { recursive: true });
const ext = process.platform === 'win32' ? '.exe' : '';
const outFile = join(outDir, `ccp-console${ext}`);
const args = ['build', '--compile', '--minify', '--target', 'bun', join(ROOT, 'proxy.mjs'), '--outfile', outFile];
console.log('build-bin: bun ' + args.join(' '));
execFileSync('bun', args, { stdio: 'inherit', cwd: ROOT });
const sz = statSync(outFile).size;
console.log(`build-bin: ${outFile} (${(sz / 1048576).toFixed(1)} MB)`);
