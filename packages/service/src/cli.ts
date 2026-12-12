#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';
import {loadConfig, agentAvailable, Config} from './config';
import {JobStore} from './db';
import {GitHubHost} from './githost/github';
import {LocalGitHost} from './githost/local';
import {GitHost} from './githost/types';
import {createServer} from './server';
import {WorkerPool} from './worker';

export function createHost(c: Config): GitHost {
    return c.GIT_HOST === 'github' ? GitHubHost.fromConfig(c) : new LocalGitHost(path.join(c.dataDir, 'local-prs'));
}

const USAGE = `react19-agent <command>

  serve                 Run the API, dashboard and worker pool (long-running).
  run <repos.txt|repo>… Queue repositories and process them in this process, then exit.
                        A file lists one repository per line (# comments allowed).
  status                Print job counts.

Configuration comes from environment variables; see .env.example.`;

function readRepos(args: string[]): string[] {
    return args.flatMap(a => fs.existsSync(a) && fs.statSync(a).isFile() && !a.endsWith('.git')
        ? fs.readFileSync(a, 'utf8').split('\n').map(l => l.replace(/#.*/, '').trim()).filter(Boolean)
        : [a]);
}

async function main() {
    const [cmd, ...args] = process.argv.slice(2);
    if (!cmd || cmd === '--help' || cmd === '-h') { console.log(USAGE); return; }
    const config = loadConfig();
    const store = new JobStore(config.dbPath);
    console.log(`git host: ${config.GIT_HOST} · agent: ${agentAvailable(config) ? `${config.AGENT_MODEL} (${config.AGENT_EFFORT})` : 'off'} · concurrency: ${config.CONCURRENCY}`);

    if (cmd === 'status') { console.table(store.counts()); return; }

    const pool = new WorkerPool(store, config, createHost(config));
    if (cmd === 'serve') {
        pool.start();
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
        const repos = readRepos(args);
        if (!repos.length) { console.error('no repositories given'); process.exit(2); }
        const {queued, skipped} = store.enqueue(repos);
        console.log(`queued ${queued.length}${skipped.length ? `, skipped ${skipped.length} already active` : ''}`);
        pool.start();
        await pool.drain();
        await pool.stop();
        for (const j of store.list({limit: queued.length + skipped.length})) {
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
