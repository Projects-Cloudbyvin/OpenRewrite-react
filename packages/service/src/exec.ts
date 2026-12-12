import {spawn} from 'child_process';

export interface ExecResult { code: number; stdout: string; stderr: string; timedOut: boolean; }

/**
 * Environment for commands that execute repository code (npm install scripts, tests, tsc plugins).
 * Built from an allowlist so that secrets held by this service (GitHub tokens, Anthropic keys,
 * API_TOKEN) are never visible to code from the repositories being migrated.
 */
export function untrustedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const keep = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'TZ', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NPM_CONFIG_USERCONFIG',
        'NPM_CONFIG_REGISTRY', 'YARN_RC_FILENAME', 'COREPACK_HOME', 'COREPACK_ENABLE_DOWNLOAD_PROMPT', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'];
    const env: NodeJS.ProcessEnv = {CI: 'true', NO_UPDATE_NOTIFIER: '1', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0'};
    for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
    return {...env, ...extra};
}

/** Removes credentials embedded in URLs (https://user:token@host) from text before it is logged or stored. */
export function redact(text: string): string {
    return text.replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1***:***@').replace(/(gh[pousr]_|github_pat_)[A-Za-z0-9_]{10,}/g, '$1***');
}

/** Runs a command without a shell, with a timeout, capturing (truncated) output. Never throws on non-zero exit. */
export function run(cmd: string, args: string[], opts: {cwd: string; env?: NodeJS.ProcessEnv; timeoutSec?: number; maxOutput?: number}): Promise<ExecResult> {
    const max = opts.maxOutput ?? 2_000_000;
    return new Promise(resolve => {
        const child = spawn(cmd, args, {cwd: opts.cwd, env: opts.env ?? untrustedEnv(), stdio: ['ignore', 'pipe', 'pipe']});
        let stdout = '', stderr = '', timedOut = false;
        child.stdout.on('data', d => { if (stdout.length < max) stdout += d; });
        child.stderr.on('data', d => { if (stderr.length < max) stderr += d; });
        const timer = opts.timeoutSec ? setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, opts.timeoutSec * 1000) : undefined;
        child.on('error', err => { stderr += String(err); });
        child.on('close', code => {
            if (timer) clearTimeout(timer);
            resolve({code: code ?? (timedOut ? 124 : 1), stdout: redact(stdout), stderr: redact(stderr), timedOut});
        });
    });
}

/** Like run(), but throws with the command's stderr when it fails. For git and other trusted tooling. */
export async function runOk(cmd: string, args: string[], opts: Parameters<typeof run>[2]): Promise<string> {
    const r = await run(cmd, args, opts);
    if (r.code !== 0) throw new Error(`${cmd} ${redact(args.join(' '))} failed (${r.code}${r.timedOut ? ', timed out' : ''}): ${(r.stderr || r.stdout).slice(-2000)}`);
    return r.stdout;
}
