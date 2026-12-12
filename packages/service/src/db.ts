import * as fs from 'fs';
import * as path from 'path';
import {DatabaseSync} from 'node:sqlite';

export type JobStatus = 'queued' | 'running' | 'pr_opened' | 'no_changes' | 'blocked' | 'failed';
export const ACTIVE: JobStatus[] = ['queued', 'running'];

export interface JobSummary {
    recipeFiles: number;
    agentFiles: number;
    manualFixesFound: number;
    manualFixesRemaining: number;
    typeErrorsBefore: number | null;
    typeErrorsIntroduced: number | null;
    testsBefore: 'pass' | 'fail' | 'skipped' | null;
    testsAfter: 'pass' | 'fail' | 'skipped' | null;
    draft: boolean;
}

export interface Job {
    id: number;
    repo: string;
    status: JobStatus;
    step: string | null;
    prUrl: string | null;
    error: string | null;
    summary: JobSummary | null;
    attempts: number;
    createdAt: string;
    updatedAt: string;
}

/**
 * Durable job store on SQLite (node:sqlite, no external database).
 * One service instance owns the file; scale up with CONCURRENCY. To run several
 * instances, swap this class for a Postgres-backed implementation (same interface).
 */
export class JobStore {
    private db: DatabaseSync;

    constructor(file: string) {
        fs.mkdirSync(path.dirname(file), {recursive: true});
        this.db = new DatabaseSync(file);
        this.db.exec(`
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS jobs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                repo TEXT NOT NULL,
                status TEXT NOT NULL,
                step TEXT,
                pr_url TEXT,
                error TEXT,
                summary TEXT,
                attempts INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, id);
            CREATE INDEX IF NOT EXISTS jobs_repo ON jobs(repo, id);
        `);
    }

    /** Queues a job per repo, skipping repos that already have a queued or running job. */
    enqueue(repos: string[]): {queued: Job[]; skipped: string[]} {
        const queued: Job[] = [], skipped: string[] = [];
        const active = this.db.prepare(`SELECT id FROM jobs WHERE repo = ? AND status IN ('queued','running') LIMIT 1`);
        const insert = this.db.prepare(`INSERT INTO jobs (repo, status, created_at, updated_at) VALUES (?, 'queued', ?, ?) RETURNING id`);
        for (const repo of [...new Set(repos.map(r => r.trim()).filter(Boolean))]) {
            if (active.get(repo)) { skipped.push(repo); continue; }
            const now = new Date().toISOString();
            const row = insert.get(repo, now, now) as {id: number};
            queued.push(this.get(row.id)!);
        }
        return {queued, skipped};
    }

    /** Atomically takes the oldest queued job. */
    claimNext(): Job | undefined {
        const now = new Date().toISOString();
        const row = this.db.prepare(`
            UPDATE jobs SET status = 'running', step = 'starting', attempts = attempts + 1, error = NULL, updated_at = ?
            WHERE id = (SELECT id FROM jobs WHERE status = 'queued' ORDER BY id LIMIT 1)
            RETURNING id`).get(now) as {id: number} | undefined;
        return row ? this.get(row.id) : undefined;
    }

    setStep(id: number, step: string) {
        this.db.prepare(`UPDATE jobs SET step = ?, updated_at = ? WHERE id = ?`).run(step, new Date().toISOString(), id);
    }

    finish(id: number, status: Exclude<JobStatus, 'queued' | 'running'>, fields: {prUrl?: string | null; error?: string | null; summary?: JobSummary | null}) {
        this.db.prepare(`UPDATE jobs SET status = ?, step = NULL, pr_url = COALESCE(?, pr_url), error = ?, summary = COALESCE(?, summary), updated_at = ? WHERE id = ?`)
            .run(status, fields.prUrl ?? null, fields.error ?? null, fields.summary ? JSON.stringify(fields.summary) : null, new Date().toISOString(), id);
    }

    /** Puts a finished job back in the queue (manual retry). */
    retry(id: number): boolean {
        const r = this.db.prepare(`UPDATE jobs SET status = 'queued', step = NULL, updated_at = ? WHERE id = ? AND status NOT IN ('queued','running')`)
            .run(new Date().toISOString(), id);
        return Number(r.changes) > 0;
    }

    /** After a crash or restart, jobs left 'running' are queued again. */
    requeueInterrupted(): number {
        const r = this.db.prepare(`UPDATE jobs SET status = 'queued', step = NULL, updated_at = ? WHERE status = 'running'`).run(new Date().toISOString());
        return Number(r.changes);
    }

    /** Every repository that has ever had a job. */
    knownRepos(): Set<string> {
        return new Set((this.db.prepare(`SELECT DISTINCT repo FROM jobs`).all() as any[]).map(r => r.repo));
    }

    get(id: number): Job | undefined {
        const row = this.db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as any;
        return row ? toJob(row) : undefined;
    }

    list(opts: {status?: JobStatus; limit?: number} = {}): Job[] {
        const limit = Math.min(opts.limit ?? 500, 5000);
        const rows = opts.status
            ? this.db.prepare(`SELECT * FROM jobs WHERE status = ? ORDER BY id DESC LIMIT ?`).all(opts.status, limit)
            : this.db.prepare(`SELECT * FROM jobs ORDER BY id DESC LIMIT ?`).all(limit);
        return (rows as any[]).map(toJob);
    }

    counts(): Record<JobStatus, number> {
        const out = {queued: 0, running: 0, pr_opened: 0, no_changes: 0, blocked: 0, failed: 0} as Record<JobStatus, number>;
        for (const r of this.db.prepare(`SELECT status, COUNT(*) AS n FROM jobs GROUP BY status`).all() as any[]) out[r.status as JobStatus] = Number(r.n);
        return out;
    }

    close() { this.db.close(); }
}

function toJob(r: any): Job {
    return {
        id: Number(r.id), repo: r.repo, status: r.status, step: r.step, prUrl: r.pr_url, error: r.error,
        summary: r.summary ? JSON.parse(r.summary) : null, attempts: Number(r.attempts), createdAt: r.created_at, updatedAt: r.updated_at,
    };
}
