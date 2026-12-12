import * as fs from 'fs';
import * as path from 'path';
import {run, untrustedEnv} from '../exec';

export type PackageManager = 'npm' | 'yarn' | 'pnpm';
export type TestOutcome = 'pass' | 'fail' | 'skipped';

export function detectPackageManager(dir: string): PackageManager {
    if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
    if (fs.existsSync(path.join(dir, 'yarn.lock'))) return 'yarn';
    return 'npm';
}

/** Runs the repository's own tooling. All of it executes repository code, so it gets the secret-free environment. */
export class NodeProject {
    readonly pm: PackageManager;
    constructor(readonly dir: string, private timeouts: {install: number; test: number}) {
        this.pm = detectPackageManager(dir);
    }

    /** Installs dependencies; updates the lock file when package.json changed. */
    async install(): Promise<{ok: boolean; log: string}> {
        const args = this.pm === 'npm' ? ['install', '--no-audit', '--no-fund', '--loglevel=error']
            : this.pm === 'yarn' ? ['install', '--non-interactive']
            : ['install', '--frozen-lockfile=false'];
        const cmd = this.pm === 'npm' ? 'npm' : 'corepack';
        const r = await run(cmd, this.pm === 'npm' ? args : [this.pm, ...args], {cwd: this.dir, env: untrustedEnv(), timeoutSec: this.timeouts.install});
        return {ok: r.code === 0, log: (r.stdout + r.stderr).slice(-20_000)};
    }

    hasTypeScript(): boolean {
        return fs.existsSync(path.join(this.dir, 'tsconfig.json')) && fs.existsSync(path.join(this.dir, 'node_modules', 'typescript'));
    }

    /** `tsc --noEmit`; returns the raw output, which html-report's parseTsc understands. */
    async typecheck(): Promise<string | undefined> {
        if (!this.hasTypeScript()) return undefined;
        const tsc = path.join(this.dir, 'node_modules', 'typescript', 'bin', 'tsc');
        const r = await run(process.execPath, [tsc, '--noEmit', '--pretty', 'false', '-p', '.'], {cwd: this.dir, env: untrustedEnv(), timeoutSec: 900});
        return r.stdout + r.stderr;
    }

    /** Runs the `test` script once, non-interactively. */
    async test(): Promise<{outcome: TestOutcome; log: string}> {
        const pkg = JSON.parse(fs.readFileSync(path.join(this.dir, 'package.json'), 'utf8'));
        const script: string | undefined = pkg.scripts?.test;
        if (!script || /no test specified/.test(script)) return {outcome: 'skipped', log: 'no test script'};
        const cmd = this.pm === 'npm' ? 'npm' : 'corepack';
        const args = this.pm === 'npm' ? ['test', '--silent'] : [this.pm, 'test'];
        const r = await run(cmd, args, {cwd: this.dir, env: untrustedEnv({CI: 'true', FORCE_COLOR: '0'}), timeoutSec: this.timeouts.test});
        return {outcome: r.code === 0 ? 'pass' : 'fail', log: (r.timedOut ? 'TIMED OUT\n' : '') + (r.stdout + r.stderr).slice(-20_000)};
    }
}
