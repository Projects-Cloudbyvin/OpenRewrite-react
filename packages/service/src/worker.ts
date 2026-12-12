import {Config} from './config';
import {JobStore} from './db';
import {redact} from './exec';
import {GitHost} from './githost/types';
import {migrate, MigrateDeps} from './pipeline/migrate';

/**
 * Pulls queued jobs and runs up to CONCURRENCY migrations at a time in this process.
 * Each job is independent; a failure is recorded on the job and never stops the pool.
 */
export class WorkerPool {
    private active = 0;
    private stopping = false;
    private timer?: NodeJS.Timeout;
    private idleWaiters: (() => void)[] = [];

    constructor(private store: JobStore, private config: Config, private host: GitHost,
                private extra: Partial<Pick<MigrateDeps, 'agentOptions' | 'agentEnabled'>> = {},
                private log: (line: string) => void = l => console.log(l)) {}

    start(pollMs = 2000) {
        this.stopping = false;
        const n = this.store.requeueInterrupted();
        if (n) this.log(`requeued ${n} interrupted job(s)`);
        this.timer = setInterval(() => this.tick(), pollMs);
        this.tick();
    }

    /** Fills free slots with queued jobs. Safe to call any time (e.g. right after enqueue). */
    tick() {
        while (!this.stopping && this.active < this.config.CONCURRENCY) {
            const job = this.store.claimNext();
            if (!job) break;
            this.active++;
            this.log(`job #${job.id} ${job.repo}: started`);
            migrate(job.id, job.repo, {...this.extra, config: this.config, host: this.host, setStep: s => this.store.setStep(job.id, s)})
                .then(r => {
                    this.store.finish(job.id, r.status, {prUrl: r.prUrl, error: r.error, summary: r.summary});
                    this.log(`job #${job.id} ${job.repo}: ${r.status}${r.prUrl ? ` ${r.prUrl}` : ''}${r.error ? ` (${r.error})` : ''}`);
                })
                .catch(e => {
                    const msg = redact(String(e?.message ?? e)).slice(0, 4000);
                    this.store.finish(job.id, 'failed', {error: msg});
                    this.log(`job #${job.id} ${job.repo}: failed: ${msg}`);
                })
                .finally(() => {
                    this.active--;
                    if (this.active === 0) this.idleWaiters.splice(0).forEach(f => f());
                    this.tick();
                });
        }
    }

    /** Resolves when nothing is running and nothing is queued. */
    async drain(): Promise<void> {
        while (this.active > 0 || this.store.counts().queued > 0) {
            if (this.active === 0) this.tick();
            await new Promise<void>(res => { this.idleWaiters.push(res); setTimeout(res, 1000); });
        }
    }

    async stop() {
        this.stopping = true;
        if (this.timer) clearInterval(this.timer);
        while (this.active > 0) await new Promise(r => setTimeout(r, 500));
    }
}
