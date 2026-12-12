#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';
import {loadConfig, agentAvailable, Config} from './config';
import {JobStore} from './db';
import {GitHubHost} from './githost/github';
import {LocalGitHost} from './githost/local';
import {GitHost} from './githost/types';
import {readReposFile, syncReposFile} from './repos-file';
import {createServer} from './server';
import {WorkerPool} from './worker';

export function createHost(c: Config): GitHost {
    return c.GIT_HOST === 'github' ? GitHubHost.fromConfig(c) : new LocalGitHost(path.join(c.dataDir, 'local-prs'));
}

const USAGE = `react19-agent <command>

  serve                 Run the API, dashboard and worker pool (long-running).
                        Queues new entries from REPOS_FILE at startup and whenever the file changes.
  run [file|repo]…      Queue repositories and process them in this process, then exit.
                        With no arguments, uses REPOS_FILE (default ./repos.txt).
  sync                  Queue entries of REPOS_FILE that never had a job, then exit (use with serve).
  list                  Show every repository in REPOS_FILE with its latest status.
  status                Print job counts.

Configuration comes from environment variables; see .env.example.`;

function readRepos(args: string[]): string[] {
    return args.flatMap(a => fs.existsSync(a) && fs.statSync(a).isFile() && !a.endsWith('.git') ? readReposFile(a) : [a]);
}

async function main() {
    const [cmd, ...args] = process.argv.slice(2);
    if (!cmd || cmd === '--help' || cmd === '-h') { console.log(USAGE); return; }
    const config = loadConfig();
    const store = new JobStore(config.dbPath);
    console.log(`git host: ${config.GIT_HOST} · agent: ${agentAvailable(config) ? `${config.AGENT_MODEL} (${config.AGENT_EFFORT})` : 'off'} · concurrency: ${config.CONCURRENCY}`);

    if (cmd === 'status') { console.table(store.counts()); return; }
    if (cmd === 'sync') {
        const r = syncReposFile(config.REPOS_FILE, store);
        console.log(`${config.REPOS_FILE}: ${r.total} repos, ${r.queued.length} newly queued, ${r.known} already tracked`);
        r.queued.forEach(repo => console.log(`  + ${repo}`));
        store.close();
        return;
    }
    if (cmd === 'list') {
        const latest = new Map<string, ReturnType<JobStore['list']>[number]>();
        for (const j of store.list({limit: 5000}).reverse()) latest.set(j.repo, j);
        const rows = readReposFile(config.REPOS_FILE).map(repo => {
            const j = latest.get(repo);
            return {repo, status: j?.status ?? 'not queued', job: j?.id ?? '', pr: j?.prUrl ?? '', note: (j?.error ?? '').slice(0, 80)};
        });
        if (rows.length) console.table(rows); else console.log(`${config.REPOS_FILE} has no repositories yet.`);
        store.close();
        return;
    }

    const pool = new WorkerPool(store, config, createHost(config));
    if (cmd === 'serve') {
        const sync = () => {
            try {
                const r = syncReposFile(config.REPOS_FILE, store);
                if (r.queued.length) { console.log(`${config.REPOS_FILE}: queued ${r.queued.join(', ')}`); pool.tick(); }
            } catch (e: any) { console.error(`could not read ${config.REPOS_FILE}: ${e?.message ?? e}`); }
        };
        pool.start();
        sync();
        if (config.REPOS_FILE_POLL_SEC > 0) fs.watchFile(config.REPOS_FILE, {interval: config.REPOS_FILE_POLL_SEC * 1000}, sync);
        const server = createServer(store, config, () => pool.tick());
        server.listen(config.PORT, () => console.log(`listening on :${config.PORT}`));
        const shutdown = async () => {
            console.log('shutting down: finishing running jobs…');
            server.close();
            await pool.stop();
            store.close();
            process.exit(0);
        };
        process.on('SIGTERM', shutdown);
        process.on('SIGINT', shutdown);
        return;
    }
    if (cmd === 'run') {
        let queued: {repo: string}[], skipped: string[] = [];
        if (args.length) {
            ({queued, skipped} = store.enqueue(readRepos(args)));
            console.log(`queued ${queued.length}${skipped.length ? `, skipped ${skipped.length} already active` : ''}`);
        } else {
            // From REPOS_FILE: only entries that never had a job (rerun one with POST /api/jobs/:id/retry).
            const r = syncReposFile(config.REPOS_FILE, store);
            queued = r.queued.map(repo => ({repo}));
            console.log(`${config.REPOS_FILE}: ${r.total} repos, ${r.queued.length} new, ${r.known} already tracked`);
        }
        const pending = store.counts().queued;
        if (!pending) { console.log('nothing to do'); store.close(); return; }
        pool.start();
        await pool.drain();
        await pool.stop();
        for (const j of store.list({limit: Math.max(pending, queued.length + skipped.length)})) {
            console.log(`#${j.id} ${j.repo}: ${j.status}${j.prUrl ? ` → ${j.prUrl}` : ''}${j.error ? ` (${j.error})` : ''}`);
        }
        store.close();
        return;
    }
    console.error(USAGE);
    process.exit(2);
}

if (require.main === module) {
    main().catch(e => { console.error(e?.message ?? e); process.exit(1); });
}
