export interface ResolvedRepo {
    /** URL (or path) git can clone and push with; may embed a short-lived token, so never log it unredacted. */
    cloneUrl: string;
    /** Branch PRs target; undefined = use the clone's HEAD. */
    defaultBranch?: string;
    /** Human-readable name, e.g. "acme/web-app". */
    displayName: string;
}

export interface PullRequestInput {
    branch: string;
    base: string;
    title: string;
    body: string;
    draft: boolean;
    labels: string[];
}

export interface PullRequestResult { url: string; number: number; created: boolean; }

/**
 * A git hosting provider. Implementations must never merge: the service only opens or
 * updates pull requests, and branch protection on the host enforces human review.
 */
export interface GitHost {
    readonly kind: string;
    resolve(repo: string): Promise<ResolvedRepo>;
    openOrUpdatePullRequest(repo: string, pr: PullRequestInput): Promise<PullRequestResult>;
}
