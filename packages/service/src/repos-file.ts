import * as fs from 'fs';
import {JobStore} from './db';

/**
 * Parses a repository list: one repository per line, `#` starts a comment (whole line or
 * end of line), blank lines are ignored, duplicates are dropped (first occurrence wins).
 */
export function parseReposFile(text: string): string[] {
    const seen = new Set<string>();
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.replace(/(^|\s)#.*$/, '').trim();
        if (line) seen.add(line);
    }
    return [...seen];
}

export function readReposFile(file: string): string[] {
    return fs.existsSync(file) ? parseReposFile(fs.readFileSync(file, 'utf8')) : [];
}

/**
 * Queues every repository in the file that has never had a job. Repositories already
 * processed (whatever the outcome) are left alone: use the retry API to run one again.
 * Removing a line does not cancel or delete anything.
 */
export function syncReposFile(file: string, store: JobStore): {queued: string[]; known: number; total: number} {
    const repos = readReposFile(file);
    const known = store.knownRepos();
    const fresh = repos.filter(r => !known.has(r));
    const {queued} = store.enqueue(fresh);
    return {queued: queued.map(j => j.repo), known: repos.length - fresh.length, total: repos.length};
}
