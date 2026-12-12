import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import {Config} from './config';
import {JobStatus, JobStore} from './db';
import {renderDashboard} from './dashboard';

const STATUSES: JobStatus[] = ['queued', 'running', 'pr_opened', 'no_changes', 'blocked', 'failed'];

/**
 * Small HTTP API + dashboard. Every route except /healthz requires the API token, sent as
 * "Authorization: Bearer <token>" (API) or, for browsers, once as ?token=… which sets a cookie.
 */
export function createServer(store: JobStore, config: Config, onEnqueue: () => void): http.Server {
    const expected = Buffer.from(config.API_TOKEN);
    const authorized = (req: http.IncomingMessage): boolean => {
        const header = req.headers.authorization?.replace(/^Bearer\s+/i, '');
        const cookie = /(?:^|;\s*)r19_token=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
        const given = header ?? (cookie ? decodeURIComponent(cookie) : undefined);
        if (!given) return false;
        const b = Buffer.from(given);
        return b.length === expected.length && crypto.timingSafeEqual(b, expected);
    };

    return http.createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const send = (code: number, body: unknown, type = 'application/json') => {
            res.writeHead(code, {'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
            res.end(type === 'application/json' ? JSON.stringify(body, null, 2) : String(body));
        };
        try {
            if (url.pathname === '/healthz') return send(200, {ok: true});

            // Browser login: /?token=… sets an HttpOnly cookie, then redirects to drop the token from the URL.
            const qToken = url.searchParams.get('token');
            if (qToken && req.method === 'GET') {
                const b = Buffer.from(qToken);
                if (b.length === expected.length && crypto.timingSafeEqual(b, expected)) {
                    res.writeHead(302, {'Set-Cookie': `r19_token=${encodeURIComponent(qToken)}; HttpOnly; SameSite=Strict; Path=/`, 'Location': url.pathname});
                    return res.end();
                }
            }
            if (!authorized(req)) return send(401, {error: 'unauthorized'});

            if (req.method === 'GET' && url.pathname === '/') {
                return send(200, renderDashboard(store.list({limit: 1000}), store.counts()), 'text/html; charset=utf-8');
            }
            if (req.method === 'GET' && url.pathname === '/api/stats') return send(200, store.counts());
            if (req.method === 'GET' && url.pathname === '/api/jobs') {
                const status = url.searchParams.get('status') as JobStatus | null;
                if (status && !STATUSES.includes(status)) return send(400, {error: `status must be one of ${STATUSES.join(', ')}`});
                return send(200, store.list({status: status ?? undefined, limit: Number(url.searchParams.get('limit') ?? 500)}));
            }
            if (req.method === 'POST' && url.pathname === '/api/jobs') {
                const body = JSON.parse(await readBody(req) || '{}');
                const repos: unknown = body.repos;
                if (!Array.isArray(repos) || !repos.every(r => typeof r === 'string') || repos.length === 0 || repos.length > 5000) {
                    return send(400, {error: 'body must be {"repos": ["owner/name", ...]} with 1-5000 entries'});
                }
                const result = store.enqueue(repos as string[]);
                onEnqueue();
                return send(202, {queued: result.queued.map(j => ({id: j.id, repo: j.repo})), skipped: result.skipped});
            }
            const m = /^\/(?:api\/)?jobs\/(\d+)(\/[a-z]+)?$/.exec(url.pathname);
            if (m) {
                const job = store.get(Number(m[1]));
                if (!job) return send(404, {error: 'not found'});
                const sub = m[2];
                if (req.method === 'GET' && !sub) return send(200, job);
                if (req.method === 'POST' && sub === '/retry') {
                    if (!store.retry(job.id)) return send(409, {error: `job is ${job.status}`});
                    onEnqueue();
                    return send(202, store.get(job.id));
                }
                if (req.method === 'GET' && (sub === '/report' || sub === '/log')) {
                    const file = path.join(config.reportsDir, String(job.id), sub === '/report' ? 'report.html' : 'job.log');
                    if (!fs.existsSync(file)) return send(404, {error: 'not available yet'});
                    return send(200, fs.readFileSync(file, 'utf8'), sub === '/report' ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8');
                }
            }
            return send(404, {error: 'not found'});
        } catch (e: any) {
            return send(e instanceof SyntaxError ? 400 : 500, {error: e instanceof SyntaxError ? 'invalid JSON' : 'internal error'});
        }
    });
}

function readBody(req: http.IncomingMessage, limit = 1_000_000): Promise<string> {
    return new Promise((resolve, reject) => {
        let data = '';
        req.on('data', chunk => { data += chunk; if (data.length > limit) { reject(new Error('body too large')); req.destroy(); } });
        req.on('end', () => resolve(data));
        req.on('error', reject);
    });
}
