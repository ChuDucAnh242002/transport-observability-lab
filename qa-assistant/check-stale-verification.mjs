import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const proposal = 'qa-assistant/proposals/stale-verification.mjs';
const original = '|| !fresh(current, now) ||';
const mutant = '||';
const temporaryRoot = await mkdtemp(join(tmpdir(), 'transport-qa-mutation-'));

function runProposal(cwd) {
  const result = spawnSync(process.execPath, ['--test', proposal], { cwd, encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`Test terminated by ${result.signal}`);
  return result;
}

try {
  const baseline = runProposal(root);
  process.stdout.write(baseline.stdout);
  process.stderr.write(baseline.stderr);
  if (baseline.status !== 0) throw new Error('Baseline proposal failed; mutation check cannot proceed.');

  await cp(join(root, 'src'), join(temporaryRoot, 'src'), { recursive: true });
  await mkdir(join(temporaryRoot, 'qa-assistant', 'proposals'), { recursive: true });
  await cp(join(root, proposal), join(temporaryRoot, proposal));
  const simulator = join(temporaryRoot, 'src', 'simulator.mjs');
  const source = await readFile(simulator, 'utf8');
  if (source.split(original).length !== 2) throw new Error('Expected exactly one stale-check mutation target.');
  await writeFile(simulator, source.replace(original, mutant));

  const result = runProposal(temporaryRoot);
  process.stdout.write('\nControlled mutant (stale check removed in temporary copy):\n');
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.status !== 1 || !`${result.stdout}\n${result.stderr}`.includes('STALE_BACKUP_MUST_ROLL_BACK')) {
    throw new Error('The controlled mutant was not detected by the intended assertion.');
  }
  console.log('\nEffectiveness: 1 of 1 controlled mutants detected; this does not establish general coverage.');
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}
