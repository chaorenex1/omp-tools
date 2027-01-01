import { homedir } from 'node:os';
import { join } from 'node:path';
import { createControl } from './control';

const env = { ...process.env };
delete env.BUN_BE_BUN;
for (const [k,v] of Object.entries(env)) if (k.startsWith('PI_OMP_PM_')) env[k.slice(3)] ??= v;
if (env.OMP_PM_SYSTEM_PATH !== undefined) env.PATH = env.OMP_PM_SYSTEM_PATH;
const root = env.OMP_PM_ROOT ?? join(homedir(), '.omp', 'pm');
const pm = createControl(root, console.warn, env, env.OMP_PM_MANIFEST);
const args = process.argv.slice(2);
try {
  const result = await pm.execute(args, process.cwd());
  if (args[0] === 'run' && result && typeof result === 'object' && 'stdout' in result && 'stderr' in result) {
    process.stdout.write(String(result.stdout));
    process.stderr.write(String(result.stderr));
  } else if (args[0] === 'list' && Array.isArray(result)) {
    console.log(`[${result.map(item => JSON.stringify(item)).join(',\n')}]`);
  } else {
    const status = result && typeof result === 'object' && 'state' in result;
    console.log(JSON.stringify(result, null, status ? 2 : undefined));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally { await pm.close(); }
