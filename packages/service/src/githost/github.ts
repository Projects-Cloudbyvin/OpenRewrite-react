import * as crypto from 'crypto';
import * as fs from 'fs';
import {GitHost, PullRequestInput, PullRequestResult, ResolvedRepo} from './types';

export interface GitHubOptions {
    apiUrl: string;        // https://api.github.com or https://<ghe-host>/api/v3
    webUrl: string;        // https://github.com or https://<ghe-host>
    token?: string;        // fine-grained PAT (pilot) ...
    appId?: string;        // ... or GitHub App (recommended for rollout)
    privateKey?: string;
    fetchImpl?: typeof fetch;
}

/** Repository spec: "owner/name" or a full https URL on the configured host. */
export function parseRepo(repo: string, webUrl: string): {owner: string; name: string} {
    const trimmed = repo.replace(/\.git$/, '').replace(/\/+$/, '');
    const rel = trimmed.startsWith(webUrl) ? trimmed.slice(webUrl.length).replace(/^\//, '') : trimmed;
    const m = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(rel);
    if (!m) throw new Error(`Not a GitHub repository: "${repo}" (expected owner/name)`);
    return {owner: m[1], name: m[2]};
}

/**
 * GitHub (and GitHub Enterprise Server) over the REST API.
 * Needed permissions: Contents read/write, Pull requests read/write, Metadata read.
 * It deliberately has no merge capability.
 */
export class GitHubHost implements GitHost {
    readonly kind = 'github';
    private fetch: typeof fetch;
    private tokens = new Map<number, {token: string; expires: number}>();

    constructor(private opts: GitHubOptions) {
        this.fetch = opts.fetchImpl ?? fetch;
        if (!opts.token && !(opts.appId && opts.privateKey)) throw new Error('GitHub host needs a token or an app id + private key');
    }

    static fromConfig(c: {GITHUB_API_URL: string; GITHUB_WEB_URL: string; GITHUB_TOKEN?: string; GITHUB_APP_ID?: string; GITHUB_APP_PRIVATE_KEY?: string; GITHUB_APP_PRIVATE_KEY_FILE?: string}): GitHubHost {
        const privateKey = c.GITHUB_APP_PRIVATE_KEY_FILE ? fs.readFileSync(c.GITHUB_APP_PRIVATE_KEY_FILE, 'utf8') : c.GITHUB_APP_PRIVATE_KEY?.replace(/\\n/g, '\n');
        return new GitHubHost({apiUrl: c.GITHUB_API_URL, webUrl: c.GITHUB_WEB_URL, token: c.GITHUB_TOKEN, appId: c.GITHUB_APP_ID, privateKey});
    }

    async resolve(repo: string): Promise<ResolvedRepo> {
        const {owner, name} = parseRepo(repo, this.opts.webUrl);
        const token = await this.tokenFor(owner, name);
        const info = await this.api<{default_branch: string; archived: boolean}>(token, 'GET', `/repos/${owner}/${name}`);
        if (info.archived) throw new Error(`${owner}/${name} is archived`);
        const host = new URL(this.opts.webUrl);
        return {
            cloneUrl: `${host.protocol}//x-access-token:${token}@${host.host}/${owner}/${name}.git`,
            defaultBranch: info.default_branch,
            displayName: `${owner}/${name}`,
        };
    }

    async openOrUpdatePullRequest(repo: string, pr: PullRequestInput): Promise<PullRequestResult> {
        const {owner, name} = parseRepo(repo, this.opts.webUrl);
        const token = await this.tokenFor(owner, name);
        const existing = await this.api<any[]>(token, 'GET', `/repos/${owner}/${name}/pulls?state=open&head=${encodeURIComponent(`${owner}:${pr.branch}`)}`);
        let number: number, url: string, created = false;
        if (existing.length) {
            ({number, html_url: url} = existing[0]);
            await this.api(token, 'PATCH', `/repos/${owner}/${name}/pulls/${number}`, {title: pr.title, body: pr.body});
        } else {
            const body = {title: pr.title, head: pr.branch, base: pr.base, body: pr.body, draft: pr.draft, maintainer_can_modify: true};
            let res: any;
            try {
                res = await this.api(token, 'POST', `/repos/${owner}/${name}/pulls`, body);
            } catch (e: any) {
                // Draft PRs are unavailable on some plans; fall back to a normal PR (labels still mark it).
                if (!pr.draft || !/draft/i.test(String(e?.message))) throw e;
                res = await this.api(token, 'POST', `/repos/${owner}/${name}/pulls`, {...body, draft: false});
            }
            ({number, html_url: url} = res);
            created = true;
        }
        if (pr.labels.length) await this.api(token, 'POST', `/repos/${owner}/${name}/issues/${number}/labels`, {labels: pr.labels});
        return {url, number, created};
    }

    private async tokenFor(owner: string, name: string): Promise<string> {
        if (this.opts.token) return this.opts.token;
        const jwt = this.appJwt();
        const inst = await this.api<{id: number}>(jwt, 'GET', `/repos/${owner}/${name}/installation`, undefined, 'Bearer');
        const cached = this.tokens.get(inst.id);
        if (cached && cached.expires - Date.now() > 5 * 60_000) return cached.token;
        const t = await this.api<{token: string; expires_at: string}>(jwt, 'POST', `/app/installations/${inst.id}/access_tokens`, {}, 'Bearer');
        this.tokens.set(inst.id, {token: t.token, expires: Date.parse(t.expires_at)});
        return t.token;
    }

    /** RS256 JWT identifying the GitHub App, valid for 9 minutes. RS256 is the only algorithm GitHub accepts for App JWTs. */
    appJwt(now = Math.floor(Date.now() / 1000)): string {
        const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
        const unsigned = `${b64({alg: 'RS256', typ: 'JWT'})}.${b64({iat: now - 60, exp: now + 540, iss: this.opts.appId})}`;
        const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(this.opts.privateKey!).toString('base64url');
        return `${unsigned}.${sig}`;
    }

    private async api<T = any>(token: string, method: string, pathname: string, body?: unknown, scheme = 'token'): Promise<T> {
        const res = await this.fetch(`${this.opts.apiUrl}${pathname}`, {
            method,
            headers: {
                'Accept': 'application/vnd.github+json',
                'Authorization': `${scheme} ${token}`,
                'X-GitHub-Api-Version': '2022-11-28',
                'User-Agent': 'react19-migration-agent',
                ...(body !== undefined ? {'Content-Type': 'application/json'} : {}),
            },
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`GitHub ${method} ${pathname} → ${res.status}: ${text.slice(0, 500)}`);
        return (text ? JSON.parse(text) : undefined) as T;
    }
}
