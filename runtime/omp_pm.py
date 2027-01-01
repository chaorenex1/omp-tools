"""Use the session's PM CLI without changing the current interpreter."""
import json
import os
import subprocess


def pm(*args):
    cli = os.environ.get('OMP_PM_CLI') or os.environ.get('PI_OMP_PM_CLI')
    if not cli:
        raise RuntimeError('PM not activated. Use the pm tool or /pm sync.')
    bun = os.environ.get('OMP_PM_BUN') or os.environ.get('PI_OMP_PM_BUN') or 'bun'
    result = subprocess.run([bun, cli, *args], capture_output=True, encoding='utf-8',
                            env={**os.environ, 'BUN_BE_BUN': '1'})
    if result.returncode:
        raise RuntimeError(result.stderr.strip())
    return result.stdout if args and args[0] == 'run' else json.loads(result.stdout)
