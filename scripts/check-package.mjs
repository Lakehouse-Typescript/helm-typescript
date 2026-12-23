import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const cliPath = manifest.bin?.['helm-typescript'];

if (cliPath !== 'dist/src/cli.js') {
  throw new Error(`Expected the helm-typescript executable to map to dist/src/cli.js, received ${String(cliPath)}`);
}

const result = spawnSync('npm', ['pack', '--dry-run', '--json'], {
  cwd: root,
  encoding: 'utf8',
});

if (result.error) throw result.error;

const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
if (result.status !== 0) {
  throw new Error(`npm pack failed with exit code ${String(result.status)}\n${output}`);
}
if (/bin\[helm-typescript\].*invalid and removed/u.test(output)) {
  throw new Error(`npm removed the helm-typescript executable from the package manifest\n${output}`);
}

const reports = JSON.parse(result.stdout ?? '[]');
const files = new Set(reports[0]?.files.map((file) => file.path));
if (!files.has(cliPath)) {
  throw new Error(`The packed npm archive does not include ${cliPath}`);
}

console.log('Package archive includes the helm-typescript executable.');
