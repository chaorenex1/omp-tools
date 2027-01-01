import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const exec = promisify(execFile);
const release = 'v2026.12.23';
// Only the bootstrap is pinned. Subsequent releases are verified by mise self-update.
const checksums: Record<string, string> = {
  'windows-x64': '8b39a301da966a0b9f1055abceac9791ef99608f83fd547ca9304b2253c9d974',
  'windows-arm64': '79679f7249407b19cd0dcf01ddd98a28cb7ddad42076a3ea352702ebcd91ceac',
  'linux-x64': 'cf101073270391efedef26d4045b2b5b6a7f03972de11ba0ae62f10a31e4244b',
  'linux-arm64': 'c7b320bb0a87cc21fd2972b874a57ae4c629844eb29f307e0240e3150f3d90c2',
  'linux-x64-musl': '5f8884b5634a895fd188c57975950b7e75a9f3f22e343d9d32c2ccc369e08b57',
  'linux-arm64-musl': '316d9ae3f00eb38fee9269716a273af5153f40442be89bc96e5809686a005327',
  'macos-x64': 'bf4124508ab0fee57fd4ff88670d65a1c6d84c1466f7f4759d0f512c4ba00d31',
  'macos-arm64': '5c835c0f3e5705081981ab4e60eb53a7dfe9a16c92b63f3109af35c10b54ccaf',
};

export function releaseFor(platform: NodeJS.Platform, arch: string, musl: boolean) {
  const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : platform;
  const id = `${os}-${arch}${platform === 'linux' && musl ? '-musl' : ''}`;
  const digest = checksums[id];
  if (!digest) throw new Error(`Unsupported mise platform: ${id}`);
  const windows = platform === 'win32';
  return {
    id, digest,
    asset: `mise-${release}-${id}.${windows ? 'zip' : 'tar.gz'}`,
    exe: windows ? 'mise.exe' : 'mise',
  };
}

function linuxMusl() {
  if (process.platform !== 'linux') return false;
  const { header } = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
  return !header.glibcVersionRuntime;
}

export const target = releaseFor(process.platform, process.arch, linuxMusl());

export function miseEnvironment(home: string, manifest: string, env: NodeJS.ProcessEnv) {
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^_*MISE_/i.test(key) && (process.platform !== 'win32' || key.toUpperCase() !== 'PATH')));
  return {
    ...clean,
    PATH: env.PATH ?? (process.platform === 'win32' ? env.Path ?? env.path : undefined) ?? '',
    MISE_CONFIG_DIR: join(home, 'config'),
    MISE_SYSTEM_CONFIG_DIR: join(home, 'system'),
    MISE_SYSTEM_DATA_DIR: join(home, 'system-data'),
    MISE_SYSTEM_PLUGINS_DIRS: join(home, 'system-plugins'),
    MISE_GLOBAL_CONFIG_FILE: manifest,
    MISE_CEILING_PATHS: home,
    MISE_DATA_DIR: join(home, 'data'),
    MISE_CACHE_DIR: join(home, 'cache'),
    MISE_STATE_DIR: join(home, 'state'),
    MISE_SELF_UPDATE_AUTO: '0',
    MISE_PYTHON_COMPILE: '0',
    MISE_NODE_COMPILE: '0',
    MISE_NODE_DEFAULT_PACKAGES_FILE: join(home, 'no-default-npm-packages'),
    MISE_GO_DEFAULT_PACKAGES_FILE: join(home, 'no-default-go-packages'),
    MISE_DISABLE_BACKENDS: 'conda,cargo,go',
    MISE_PREFER_OFFLINE: '1',
  };
}

async function bootstrap(home: string, bin: string, env: NodeJS.ProcessEnv) {
  const { asset, digest } = target;
  const windows = process.platform === 'win32';
  const systemBins = windows ? join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/usr/bin:/bin';
  const tar = Bun.which('tar', { PATH: systemBins }) ?? Bun.which('tar', { PATH: env.PATH });
  if (!tar) throw new Error(`Installing ${asset} requires ${windows ? 'Windows tar.exe' : 'tar with gzip support'}`);
  const stage = await mkdtemp(join(home, '.install-'));
  try {
    const response = await fetch(`https://github.com/jdx/mise/releases/download/${release}/${asset}`, {
      signal: AbortSignal.timeout(180_000),
    });
    if (!response.ok || !response.body) throw new Error(`Downloading ${asset}: HTTP ${response.status}`);
    const archive = join(stage, asset);
    const hash = new Bun.CryptoHasher('sha256');
    const stream = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        hash.update(chunk);
        controller.enqueue(chunk);
      },
    }));
    await Bun.write(archive, new Response(stream));
    if (hash.digest('hex') !== digest) throw new Error(`Checksum mismatch for ${asset}`);
    await exec(tar, [windows ? '-xf' : '-xzf', archive], { cwd: stage, windowsHide: true });
    const candidate = join(stage, 'mise', 'bin', target.exe);
    await exec(candidate, ['--no-config', 'version'], { cwd: stage, env, windowsHide: true });
    try {
      await rename(join(stage, 'mise'), join(home, 'mise'));
    } catch (error) {
      // Another OMP process may have published its verified copy first.
      if (!await Bun.file(bin).exists()) throw error;
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function ensureMise(home: string, env: NodeJS.ProcessEnv, warn: (message: string) => void, update = true) {
  await mkdir(home, { recursive: true });
  const bin = join(home, 'mise', 'bin', target.exe);
  if (!await Bun.file(bin).exists()) await bootstrap(home, bin, env);

  // Native auto-update skips non-interactive processes. Throttle the explicit check across sessions.
  const stamp = join(home, 'last-update-check');
  const last = Bun.file(stamp);
  if (update && (!await last.exists() || Date.now() - last.lastModified >= 86_400_000)) {
    await writeFile(stamp, '');
    try {
      await exec(bin, ['--no-config', 'self-update', '--yes', '--no-plugins'], {
        cwd: home, env: { ...env, MISE_PREFER_OFFLINE: '0' }, windowsHide: true, timeout: 180_000,
      });
    } catch (error) {
      warn(`mise self-update: ${error instanceof Error ? error.message : error}`);
    }
  }
  return bin;
}
