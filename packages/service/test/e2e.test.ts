/**
 * Full pipeline against local git repositories: clone → install → baseline → recipes → install →
 * typecheck → agent (scripted model) → verify → commit → push → "PR". Needs network for npm install.
 *
 *   E2E_REMOTES=/path/to/dir/with/bare/repos E2E=1 npx jest test/e2e.test.ts
 */
import {execFileSync} from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {loadConfig} from '../src/config';
import {JobStore} from '../src/db';
import {LocalGitHost} from '../src/githost/local';
import {WorkerPool} from '../src/worker';
import {byRepo, fakeAnthropic} from './fake-anthropic';

const REMOTES = process.env.E2E_REMOTES ?? path.resolve(__dirname, '../../../../.remotes');
const run = process.env.E2E === '1' && fs.existsSync(REMOTES) ? describe : describe.skip;
const git = (dir: string, ...args: string[]) => execFileSync('git', ['--git-dir', dir, ...args], {encoding: 'utf8'});

run('end to end (local git host, scripted agent)', () => {
    jest.setTimeout(15 * 60_000);

    test('migrates three repos and opens PRs; human items stay open; reruns are idempotent', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r19-e2e-'));
        const repos = ['web-dashboard', 'marketing-site', 'admin-portal'].map(name => {
            const dest = path.join(root, 'remotes', `${name}.git`);
            execFileSync('git', ['clone', '--quiet', '--bare', path.join(REMOTES, `${name}.git`), dest]);
            return dest;
        });
        const config = loadConfig({API_TOKEN: 'e2e-token-0123456789', GIT_HOST: 'local', DATA_DIR: path.join(root, 'data'), CONCURRENCY: '3'});
        const store = new JobStore(config.dbPath);
        const requests: any[] = [];
        const pool = new WorkerPool(store, config, new LocalGitHost(path.join(config.dataDir, 'local-prs')),
            {agentEnabled: true, agentOptions: {client: fakeAnthropic(byRepo, requests)}}, () => {});

        store.enqueue(repos);
        pool.start(200);
        await pool.drain();
        await pool.stop();

        const jobs = Object.fromEntries(store.list().map(j => [path.basename(j.repo, '.git'), j]));
        for (const j of Object.values(jobs)) expect(j.error ?? null).toBeNull();
        expect(Object.values(jobs).map(j => j.status)).toEqual(['pr_opened', 'pr_opened', 'pr_opened']);

        // web-dashboard: agent fixed all three flagged items and both introduced type errors → ready for review.
        const web = jobs['web-dashboard'];
        expect(web.summary).toMatchObject({manualFixesFound: 3, manualFixesRemaining: 0, typeErrorsIntroduced: 0, agentFiles: 1, draft: false});
        const webLog = git(repos[0], 'log', '--format=%s', 'react-19-upgrade');
        expect(webLog.split('\n').slice(0, 2)).toEqual(['fix(react-19): resolve flagged items', 'chore(react-19): codemod and dependency upgrade']);
        const app = git(repos[0], 'show', 'react-19-upgrade:src/App.tsx');
        expect(app).not.toMatch(/findDOMNode|defaultProps|ref="legacyInput"/);
        expect(app).toContain('useRef<HTMLInputElement>(null)'); // from the codemod
        expect(git(repos[0], 'show', 'react-19-upgrade:package.json')).toMatch(/"react": "\^19/);
        expect(git(repos[0], 'ls-tree', '-r', '--name-only', 'react-19-upgrade')).not.toMatch(/node_modules/);

        // marketing-site: agent left JS propTypes for a human → draft PR with needs-human label.
        const mkt = jobs['marketing-site'];
        expect(mkt.summary).toMatchObject({manualFixesFound: 1, manualFixesRemaining: 1, draft: true});
        const mktPr = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'local-prs', 'marketing-site.json'), 'utf8'));
        expect(mktPr.labels).toContain('needs-human');
        expect(mktPr.body).toContain('Still to do');
        expect(mktPr.body).toContain('JavaScript propTypes');

        // admin-portal: codemod alone was enough; the agent was never called for it.
        expect(jobs['admin-portal'].summary).toMatchObject({manualFixesFound: 0, agentFiles: 0, draft: false});
        expect(requests.every(r => !String(r.messages[0].content).includes('admin'))).toBe(true);

        // Reports exist for the dashboard.
        expect(fs.existsSync(path.join(config.reportsDir, String(web.id), 'report.html'))).toBe(true);

        // Rerun: the target branch is now on React 19 → no new work. A human commit on the branch blocks the bot.
        execFileSync('git', ['--git-dir', repos[1], 'update-ref', 'refs/heads/main', 'refs/heads/react-19-upgrade']);
        const human = fs.mkdtempSync(path.join(root, 'human-'));
        execFileSync('git', ['clone', '--quiet', '--branch', 'react-19-upgrade', repos[2], human]);
        fs.writeFileSync(path.join(human, 'REVIEW.md'), 'reviewed\n');
        execFileSync('git', ['-C', human, 'add', 'REVIEW.md']);
        execFileSync('git', ['-C', human, '-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '-qm', 'review tweak']);
        execFileSync('git', ['-C', human, 'push', '-q', 'origin', 'react-19-upgrade']);

        const again = store.enqueue([repos[1], repos[2]]).queued;
        pool.start(200);
        await pool.drain();
        await pool.stop();
        expect(store.get(again[0].id)).toMatchObject({status: 'no_changes', error: 'Already on React 19'});
        expect(store.get(again[1].id)!.status).toBe('blocked');
        expect(store.get(again[1].id)!.error).toContain('dev@example.com');
        store.close();
    });
});
