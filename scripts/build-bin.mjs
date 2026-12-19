/**
 * 单二进制构建：go build（交叉编译 linux/amd64、linux/arm64、windows/amd64、darwin/arm64 可选）。
 *
 * 前提：
 *   - 已运行 npm run build（build:ui → embed）：backend/cmd/ccp-console/ui-dist/bundle.json 存在。
 *   - 本机有 Go（CI 用 actions/setup-go）。
 *
 * 产出：dist-bin/ccp-console-linux-x64、ccp-console-linux-arm64、ccp-console-windows-x64.exe、ccp-console-darwin-arm64
 */
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const BACKEND = join(ROOT, 'backend');
const bundle = join(BACKEND, 'cmd', 'ccp-console', 'ui-dist', 'bundle.json');
if (!existsSync(bundle)) {
  console.error('build-bin: 缺少 backend/cmd/ccp-console/ui-dist/bundle.json —— 先运行 npm run build（build:ui + embed）');
  process.exit(1);
}
const outDir = join(ROOT, 'dist-bin');
mkdirSync(outDir, { recursive: true });

const targets = [
  { goos: 'linux', goarch: 'amd64', out: 'ccp-console-linux-x64' },
  { goos: 'linux', goarch: 'arm64', out: 'ccp-console-linux-arm64' },
  { goos: 'windows', goarch: 'amd64', out: 'ccp-console-windows-x64.exe' },
  { goos: 'darwin', goarch: 'arm64', out: 'ccp-console-darwin-arm64' },
];
const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));
for (const t of targets) {
  if (only.length && !only.includes(t.out)) continue;
  const outFile = join(outDir, t.out);
  const args = ['build', '-trimpath', '-tags', 'embedui', '-ldflags', '-s -w', '-o', outFile, './cmd/ccp-console'];
  console.log(`build-bin: GOOS=${t.goos} GOARCH=${t.goarch} go ${args.join(' ')}`);
  execFileSync('go', args, { stdio: 'inherit', cwd: BACKEND, env: { ...process.env, GOOS: t.goos, GOARCH: t.goarch, CGO_ENABLED: '0' } });
  const sz = statSync(outFile).size;
  console.log(`build-bin: ${outFile} (${(sz / 1048576).toFixed(2)} MB)`);
}
