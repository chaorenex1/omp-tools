import type { Item } from './catalog';
import type { Generation } from './state';

type Status = {
  platform: string; state: string; active?: Generation['status']; installed: Generation['installed'];
  failure?: string; stale: string[]; restartRequired?: boolean;
};
type Entry = Item & { status: string };

function statusText({ platform, state, active, installed, failure, stale, restartRequired }: Status) {
  const lines = [`PM · ${platform} · ${state}`];
  if (failure) lines.push(`Last failure: ${failure}`);
  if (stale.length) lines.push(`No longer in manifest: ${stale.join(', ')}`);
  if (active) {
    const versions = Object.entries(active.tools).map(([name, tool]) =>
      `${name} ${tool.version.replace(/^(python|uv|bun)\s+/i, '')}`);
    lines.push(versions.join(' · '));
    const total = Object.keys(installed).length;
    const python = active.python.length;
    const js = Object.keys(active.javascript).length;
    lines.push(`${total} installed: ${total - python - js} binaries (including runtimes), ${python} Python packages, ${js} JS packages`);
    if (active.groups.length) lines.push(`Optional groups: ${active.groups.join(', ')}`);
  }
  if (state === 'not-installed') lines.push('Run pm sync to prepare the base environment.');
  if (state === 'broken') lines.push('Run pm doctor to check the active environment.');
  if (restartRequired) lines.push('Environment changed. Use pm run now; reset an existing Eval kernel only if it still uses old packages.');
  if (restartRequired === false) lines.push('Eval package paths unchanged.');
  return lines.join('\n');
}

function listText(items: Entry[]) {
  if (!items.length) return 'No matching tools. Use pm groups to see available groups.';
  const states = Map.groupBy(items, item => item.status);
  const lines = [`${items.length} tools · ${Array.from(states, ([state, entries]) => `${entries.length} ${state}`).join(' · ')}`];
  for (const [state, entries] of states) {
    lines.push(state);
    const groups = Map.groupBy(entries, item => item.groups[0] ?? item.capabilities[0] ?? item.kind);
    for (const [group, tools] of groups) {
      const names = tools.map(({ name, commands }) => commands.length && !commands.includes(name) ? `${name} (${commands.join(', ')})` : name);
      lines.push(`  ${group}: ${names.join(', ')}`);
    }
  }
  lines.push('Use pm info NAME for versions, paths and availability details.');
  return lines.join('\n');
}

export function display(action: string | undefined, result: unknown, pretty = false) {
  if (action === 'list') return listText(result as Entry[]);
  if (result && typeof result === 'object' && 'state' in result) return statusText(result as Status);
  return JSON.stringify(result, null, pretty ? 2 : undefined);
}
