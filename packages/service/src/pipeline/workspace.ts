import * as fs from 'fs';
import {run, runOk} from '../exec';

/** https://user:token@host/x.git → https://host/x.git */
export function stripCredentials(url: string): string {
    return url.replace(/^(https?:\/\/)[^/@]+@/, '$1');
}

const GIT_ENV = (): NodeJS.ProcessEnv => ({PATH: process.env.PATH, HOME: process.env.HOME, GIT_TERMINAL_PROMPT: '0', LANG: 'C'});

/** A fresh clone of one repository on the migration branch. */
export class Workspace {
    /** cloneUrl may carry a token: it is kept in memory only, never written to .git/config where repo scripts could read it. */
    constructor(readonly dir: string, readonly branch: string, readonly base: string, private bot: {name: string; email: string}, private cloneUrl: string) {}

    static async create(opts: {cloneUrl: string; dir: string; branch: string; defaultBranch?: string; bot: {name: string; email: string}}): Promise<Workspace> {
        fs.rmSync(opts.dir, {recursive: true, force: true});
        fs.mkdirSync(opts.dir, {recursive: true});
        const branchArgs = opts.defaultBranch ? ['--branch', opts.defaultBranch] : [];
        await runOk('git', ['clone', '--quiet', '--depth', '50', '--no-tags', ...branchArgs, opts.cloneUrl, opts.dir], {cwd: opts.dir, env: GIT_ENV(), timeoutSec: 600});
        const base = opts.defaultBranch ?? (await runOk('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {cwd: opts.dir, env: GIT_ENV()})).trim();
        const ws = new Workspace(opts.dir, opts.branch, base, opts.bot, opts.cloneUrl);
        await ws.git('remote', 'set-url', 'origin', stripCredentials(opts.cloneUrl));
        await ws.git('checkout', '--quiet', '-B', opts.branch);
        return ws;
    }

    git(...args: string[]) {
        return runOk('git', ['-c', `user.name=${this.bot.name}`, '-c', `user.email=${this.bot.email}`, '-c', 'core.hooksPath=/dev/null', ...args],
            {cwd: this.dir, env: GIT_ENV(), timeoutSec: 600});
    }

    /**
     * If the migration branch already exists remotely and someone other than the bot committed to it,
     * the service must not overwrite their work. Returns the foreign authors, if any.
     */
    async foreignCommitsOnRemoteBranch(): Promise<string[]> {
        const fetched = await run('git', ['fetch', '--quiet', '--depth', '50', this.cloneUrl, `${this.branch}:refs/remotes/origin/${this.branch}`], {cwd: this.dir, env: GIT_ENV(), timeoutSec: 300});
        if (fetched.code !== 0) return []; // branch does not exist yet
        const log = await run('git', ['log', '--format=%ae', `origin/${this.base}..origin/${this.branch}`], {cwd: this.dir, env: GIT_ENV()});
        return [...new Set(log.stdout.split('\n').map(s => s.trim()).filter(e => e && e !== this.bot.email))];
    }

    /** Paths changed since the base commit (tracked and untracked, excluding ignored files). */
    async changedFiles(): Promise<string[]> {
        const out = await this.git('status', '--porcelain', '--untracked-files=all');
        return out.split('\n').filter(Boolean).map(l => l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop()!);
    }

    /** Commits everything except installed dependencies; returns false when there is nothing to commit. */
    async commitAll(message: string): Promise<boolean> {
        await this.git('add', '-A');
        const staged = (await this.git('diff', '--cached', '--name-only')).split('\n').filter(Boolean);
        const deps = staged.filter(f => /(^|\/)node_modules\//.test(f));
        if (deps.length) await this.git('rm', '-r', '--cached', '--quiet', '--', ...deps);
        if (!(await this.git('diff', '--cached', '--name-only')).trim()) return false;
        await this.git('commit', '--quiet', '--no-verify', '-m', message);
        return true;
    }

    /** Force-pushes the bot-owned migration branch (callers check foreignCommitsOnRemoteBranch first). */
    async push() {
        await this.git('push', '--quiet', '--force', this.cloneUrl, `HEAD:refs/heads/${this.branch}`);
    }

    remove() { fs.rmSync(this.dir, {recursive: true, force: true}); }
}
