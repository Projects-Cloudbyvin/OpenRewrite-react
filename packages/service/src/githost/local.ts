import * as fs from 'fs';
import * as path from 'path';
import {GitHost, PullRequestInput, PullRequestResult, ResolvedRepo} from './types';

/**
 * For local trials and tests: repositories are local git paths (bare or not). The branch is
 * pushed to that repository, and the "pull request" is written to DATA_DIR/local-prs as
 * markdown + JSON, so the whole pipeline can be exercised without a git server.
 */
export class LocalGitHost implements GitHost {
    readonly kind = 'local';
    constructor(private prDir: string) {}

    async resolve(repo: string): Promise<ResolvedRepo> {
        const abs = path.resolve(repo);
        if (!fs.existsSync(abs)) throw new Error(`Local repository not found: ${abs}`);
        return {cloneUrl: abs, displayName: path.basename(abs).replace(/\.git$/, '')};
    }

    async openOrUpdatePullRequest(repo: string, pr: PullRequestInput): Promise<PullRequestResult> {
        fs.mkdirSync(this.prDir, {recursive: true});
        const slug = path.basename(path.resolve(repo)).replace(/\.git$/, '');
        const file = path.join(this.prDir, `${slug}.json`);
        const created = !fs.existsSync(file);
        const previous = created ? undefined : JSON.parse(fs.readFileSync(file, 'utf8'));
        const number = previous?.number ?? (fs.readdirSync(this.prDir).filter(f => f.endsWith('.json')).length + 1);
        fs.writeFileSync(file, JSON.stringify({...pr, number, repo, updatedAt: new Date().toISOString()}, null, 2));
        fs.writeFileSync(path.join(this.prDir, `${slug}.md`), `# ${pr.title}\n\n${pr.branch} → ${pr.base}${pr.draft ? ' (draft)' : ''} · labels: ${pr.labels.join(', ')}\n\n${pr.body}\n`);
        return {url: `file://${path.join(this.prDir, `${slug}.md`)}`, number, created};
    }
}
