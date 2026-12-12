import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {AddressInfo} from 'net';
import {loadConfig} from '../src/config';
import {JobStore} from '../src/db';
import {redact, untrustedEnv} from '../src/exec';
import {GitHubHost, parseRepo} from '../src/githost/github';
import {needsHuman, PrFacts, renderPrBody} from '../src/pipeline/pr-body';
import {createServer} from '../src/server';
import {stripCredentials} from '../src/pipeline/workspace';
import {parseReposFile, syncReposFile} from '../src/repos-file';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'r19-unit-'));
const TOKEN = 'test-token-0123456789';

describe('config', () => {
    test('requires an API token and GitHub credentials', () => {
        expect(() => loadConfig({})).toThrow(/API_TOKEN/);
        expect(() => loadConfig({API_TOKEN: TOKEN})).toThrow(/GITHUB_TOKEN/);
        const c = loadConfig({API_TOKEN: TOKEN, GIT_HOST: 'local', DATA_DIR: '/tmp/x', PR_LABELS: 'a, b'});
        expect(c.PR_LABELS).toEqual(['a', 'b']);
        expect(c.AGENT_MODEL).toBe('claude-opus-5-5');
        expect(c.dbPath).toBe('/tmp/x/jobs.sqlite');
    });
});

describe('exec', () => {
    test('repository code never sees service secrets', () => {
        process.env.GITHUB_TOKEN = 'ghp_secretsecretsecret';
        process.env.ANTHROPIC_API_KEY = 'sk-ant-secret';
        const env = untrustedEnv();
        expect(env.GITHUB_TOKEN).toBeUndefined();
        expect(env.ANTHROPIC_API_KEY).toBeUndefined();
        expect(env.PATH).toBe(process.env.PATH);
        delete process.env.GITHUB_TOKEN; delete process.env.ANTHROPIC_API_KEY;
    });
    test('redacts credentials in URLs and GitHub tokens', () => {
        expect(redact('fatal: https://x-access-token:ghs_abcdefghijklmnop@github.com/a/b.git'))
            .toBe('fatal: https://***:***@github.com/a/b.git');
        expect(redact('token ghp_abcdefghijklmnopqrstu')).toBe('token ghp_***');
    });
});

describe('repos file', () => {
    test('parses comments, blank lines and duplicates', () => {
        expect(parseReposFile('# header\n\nacme/web   # pilot\n  acme/admin\nacme/web\n#acme/old\nacme/x#y\n')).toEqual(['acme/web', 'acme/admin', 'acme/x#y']);
    });
    test('sync queues only repositories that never had a job', () => {
        const dir = tmp();
        const file = path.join(dir, 'repos.txt');
        const store = new JobStore(path.join(dir, 'jobs.sqlite'));
        fs.writeFileSync(file, '# my repos\nacme/a\n');
        expect(syncReposFile(file, store)).toEqual({queued: ['acme/a'], known: 0, total: 1});
        store.finish(store.claimNext()!.id, 'pr_opened', {prUrl: 'u'});
        fs.appendFileSync(file, 'acme/b\n');
        expect(syncReposFile(file, store)).toEqual({queued: ['acme/b'], known: 1, total: 2});
        expect(syncReposFile(file, store).queued).toEqual([]);
        expect(syncReposFile(path.join(dir, 'missing.txt'), store).total).toBe(0);
        store.close();
    });
});

describe('workspace', () => {
    test('the token never reaches .git/config', () => {
        expect(stripCredentials('https://x-access-token:ghs_abc@github.com/a/b.git')).toBe('https://github.com/a/b.git');
        expect(stripCredentials('/srv/git/a.git')).toBe('/srv/git/a.git');
    });
});

describe('JobStore', () => {
    test('queue lifecycle: enqueue, dedupe, claim, finish, retry, requeue', () => {
        const store = new JobStore(path.join(tmp(), 'jobs.sqlite'));
        const {queued, skipped} = store.enqueue(['a/one', 'a/two', 'a/one', ' ']);
        expect(queued.map(j => j.repo)).toEqual(['a/one', 'a/two']);
        expect(skipped).toEqual([]);
        expect(store.enqueue(['a/one']).skipped).toEqual(['a/one']);

        const job = store.claimNext()!;
        expect(job.repo).toBe('a/one');
        expect(job.status).toBe('running');
        expect(job.attempts).toBe(1);
        store.finish(job.id, 'failed', {error: 'boom'});
        expect(store.retry(job.id)).toBe(true);
        expect(store.retry(job.id)).toBe(false); // already queued

        const next = store.claimNext()!;
        expect(next.repo).toBe('a/one'); // retried job keeps its place (FIFO by id)
        expect(store.requeueInterrupted()).toBe(1);
        expect(store.counts()).toMatchObject({queued: 2, running: 0});
        store.close();
    });
});

describe('GitHub host', () => {
    test('parses repository specs', () => {
        expect(parseRepo('acme/web', 'https://github.com')).toEqual({owner: 'acme', name: 'web'});
        expect(parseRepo('https://ghe.acme.io/team/app.git', 'https://ghe.acme.io')).toEqual({owner: 'team', name: 'app'});
        expect(() => parseRepo('not a repo', 'https://github.com')).toThrow();
    });

    test('opens a draft PR with labels, and updates instead of duplicating', async () => {
        const calls: {method: string; url: string; body?: any}[] = [];
        let open: any[] = [];
        const fetchImpl = async (url: any, init: any) => {
            const body = init.body ? JSON.parse(init.body) : undefined;
            calls.push({method: init.method, url: String(url), body});
            const u = String(url);
            let res: any = {};
            if (init.method === 'GET' && u.includes('/pulls?')) res = open;
            else if (init.method === 'POST' && u.endsWith('/pulls')) { res = {number: 7, html_url: 'https://github.com/acme/web/pull/7'}; open = [res]; }
            else if (init.method === 'GET' && u.endsWith('/repos/acme/web')) res = {default_branch: 'main', archived: false};
            return new Response(JSON.stringify(res), {status: 200});
        };
        const host = new GitHubHost({apiUrl: 'https://api.github.com', webUrl: 'https://github.com', token: 'ghp_x', fetchImpl: fetchImpl as any});

        const resolved = await host.resolve('acme/web');
        expect(resolved).toMatchObject({defaultBranch: 'main', displayName: 'acme/web'});
        expect(resolved.cloneUrl).toBe('https://x-access-token:ghp_x@github.com/acme/web.git');

        const pr = {branch: 'react-19-upgrade', base: 'main', title: 'T', body: 'B', draft: true, labels: ['react-19', 'needs-human']};
        expect(await host.openOrUpdatePullRequest('acme/web', pr)).toEqual({url: 'https://github.com/acme/web/pull/7', number: 7, created: true});
        expect(calls.find(c => c.method === 'POST' && c.url.endsWith('/pulls'))!.body).toMatchObject({draft: true, head: 'react-19-upgrade', base: 'main'});
        expect(calls.find(c => c.url.endsWith('/issues/7/labels'))!.body).toEqual({labels: ['react-19', 'needs-human']});

        expect((await host.openOrUpdatePullRequest('acme/web', pr)).created).toBe(false);
        expect(calls.some(c => c.method === 'PATCH' && c.url.endsWith('/pulls/7'))).toBe(true);
        expect(calls.some(c => /merge/.test(c.url))).toBe(false);
    });

    test('GitHub App JWT is signed with the app key', () => {
        const {privateKey, publicKey} = crypto.generateKeyPairSync('rsa', {modulusLength: 2048});
        const host = new GitHubHost({apiUrl: '', webUrl: 'https://github.com', appId: '123', privateKey: privateKey.export({type: 'pkcs1', format: 'pem'}).toString()});
        const [h, p, s] = host.appJwt(1_700_000_000).split('.');
        expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toEqual({iat: 1_699_999_940, exp: 1_700_000_540, iss: '123'});
        expect(crypto.createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(s, 'base64url'))).toBe(true);
    });
});

describe('PR body', () => {
    const base: PrFacts = {recipeFiles: ['src/index.tsx'], packageJsons: ['package.json'], agent: null, remainingFixes: [],
        remainingIntroducedErrors: [], typeErrorsBefore: 0, testsBefore: 'pass', testsAfter: 'pass', jobId: 3};
    test('clean upgrade is ready for review', () => {
        expect(needsHuman(base)).toBe(false);
        const body = renderPrBody(base);
        expect(body).toContain('Ready for review');
        expect(body).toContain('never merges');
        expect(body).not.toContain('Still to do');
    });
    test('remaining items, new type errors or newly failing tests make it a draft', () => {
        expect(needsHuman({...base, testsAfter: 'fail'})).toBe(true);
        expect(needsHuman({...base, testsBefore: 'fail', testsAfter: 'fail'})).toBe(false);
        const body = renderPrBody({...base, remainingFixes: [{file: 'src/a.jsx', line: 4, message: 'propTypes ignored', code: ''}]});
        expect(body).toContain('Needs human work');
        expect(body).toContain('`src/a.jsx:4` propTypes ignored');
    });
});

describe('HTTP API', () => {
    let server: ReturnType<typeof createServer>, base: string, store: JobStore, enqueued = 0;
    beforeAll(async () => {
        const dir = tmp();
        store = new JobStore(path.join(dir, 'jobs.sqlite'));
        server = createServer(store, loadConfig({API_TOKEN: TOKEN, GIT_HOST: 'local', DATA_DIR: dir}), () => enqueued++);
        await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => { server.close(); store.close(); });
    const auth = {Authorization: `Bearer ${TOKEN}`};

    test('rejects missing or wrong tokens', async () => {
        expect((await fetch(`${base}/api/jobs`)).status).toBe(401);
        expect((await fetch(`${base}/api/jobs`, {headers: {Authorization: 'Bearer wrong-token-000000000'}})).status).toBe(401);
        expect((await fetch(`${base}/healthz`)).status).toBe(200);
    });
    test('queues jobs and serves them', async () => {
        const res = await fetch(`${base}/api/jobs`, {method: 'POST', headers: {...auth, 'Content-Type': 'application/json'}, body: JSON.stringify({repos: ['acme/a', 'acme/b']})});
        expect(res.status).toBe(202);
        expect((await res.json()).queued).toHaveLength(2);
        expect(enqueued).toBe(1);
        const jobs = await (await fetch(`${base}/api/jobs?status=queued`, {headers: auth})).json();
        expect(jobs.map((j: any) => j.repo).sort()).toEqual(['acme/a', 'acme/b']);
        expect((await fetch(`${base}/api/jobs`, {method: 'POST', headers: auth, body: '{"repos": 5}'})).status).toBe(400);
        expect((await fetch(`${base}/api/jobs`, {method: 'POST', headers: auth, body: 'nope'})).status).toBe(400);
    });
    test('browser login sets an HttpOnly cookie and the dashboard escapes repo names', async () => {
        store.enqueue(['<script>alert(1)</script>/x']);
        const login = await fetch(`${base}/?token=${TOKEN}`, {redirect: 'manual'});
        expect(login.status).toBe(302);
        const cookie = login.headers.get('set-cookie')!;
        expect(cookie).toMatch(/HttpOnly; SameSite=Strict/);
        const html = await (await fetch(`${base}/`, {headers: {cookie: cookie.split(';')[0]}})).text();
        expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;/x');
        expect(html).not.toContain('<script>alert(1)');
    });
});
