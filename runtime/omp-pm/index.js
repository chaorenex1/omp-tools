import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
export async function pm(...args) {
  const env = process.env;
  const cli = env.OMP_PM_CLI ?? env.PI_OMP_PM_CLI;
  if (!cli) throw new Error('PM not activated. Use the pm tool or /pm sync.');
  const { stdout } = await run(env.OMP_PM_BUN ?? env.PI_OMP_PM_BUN ?? 'bun', [cli, ...args], {
    windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...env, BUN_BE_BUN: '1' },
  });
  return args[0] === 'run' ? stdout : JSON.parse(stdout);
}
