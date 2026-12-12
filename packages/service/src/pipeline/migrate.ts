import * as fs from 'fs';
import * as path from 'path';
import type {FileChange, Finding, RepoReport} from '@cloudbyvin/react19-recipes/dist/runner/run-local';
import {parseTsc, renderHtml, TscError} from '@cloudbyvin/react19-recipes/dist/runner/html-report';
import {Config, agentAvailable} from '../config';
import {JobStatus, JobSummary} from '../db';
import {run, untrustedEnv} from '../exec';
import {GitHost} from '../githost/types';
import {AgentOutcome, AgentOptions, runFixAgent} from './agent';
import {NodeProject, TestOutcome} from './node-project';
import {needsHuman, PrFacts, renderPrBody} from './pr-body';
import {Workspace} from './workspace';

export interface MigrateResult {
    status: Exclude<JobStatus, 'queued' | 'running'>;
    prUrl?: string;
    error?: string;
    summary?: JobSummary;
}

export interface MigrateDeps {
    config: Config;
    host: GitHost;
    /** Overrides for tests (e.g. a scripted Anthropic client). */
    agentOptions?: Partial<AgentOptions>;
    agentEnabled?: boolean;
    setStep: (step: string) => void;
}

const RECIPES_CLI = require.resolve('@cloudbyvin/react19-recipes/dist/runner/run-local.js');

/** Runs the OpenRewrite recipes in a child process (isolation + memory reclaimed per repo). */
async function runRecipes(dir: string, reportFile: string, opts: {dryRun: boolean}): Promise<RepoReport> {
    const args = [RECIPES_CLI, ...(opts.dryRun ? ['--dry-run', '--no-deps'] : []), '--report', reportFile, dir];
    const r = await run(process.execPath, args, {cwd: dir, env: untrustedEnv({NODE_OPTIONS: '--max-old-space-size=4096'}), timeoutSec: 1800});
    if (!fs.existsSync(reportFile)) throw new Error(`recipes failed (${r.code}): ${(r.stderr || r.stdout).slice(-2000)}`);
    const [report] = JSON.parse(fs.readFileSync(reportFile, 'utf8')) as RepoReport[];
    if (report.error) throw new Error(`recipes failed: ${report.error}`);
    return report;
}

function errorKey(e: TscError) { return `${e.file}|${e.code}|${e.message}`; }
function introduced(before: TscError[], after: TscError[]): TscError[] {
    const seen = new Set(before.map(errorKey));
    return after.filter(e => !seen.has(errorKey(e)));
}

/** Reads React's declared major version from the root package.json. */
export function reactMajor(dir: string): number | undefined {
    const file = path.join(dir, 'package.json');
    if (!fs.existsSync(file)) return undefined;
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const spec: string | undefined = pkg.dependencies?.react ?? pkg.devDependencies?.react ?? pkg.peerDependencies?.react;
    const m = spec && /(\d+)/.exec(spec);
    return m ? Number(m[1]) : undefined;
}

export async function migrate(jobId: number, repo: string, deps: MigrateDeps): Promise<MigrateResult> {
    const {config: c, host} = deps;
    const reportDir = path.join(c.reportsDir, String(jobId));
    fs.mkdirSync(reportDir, {recursive: true});
    const logFile = path.join(reportDir, 'job.log');
    const log = (line: string) => fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    const step = (s: string) => { deps.setStep(s); log(`step: ${s}`); };

    step('resolve');
    const resolved = await host.resolve(repo);
    const slug = resolved.displayName.replace(/[^A-Za-z0-9_.-]+/g, '_');
    const dir = path.join(c.workDir, String(jobId), slug);

    step('clone');
    const ws = await Workspace.create({cloneUrl: resolved.cloneUrl, dir, branch: c.BRANCH_NAME, defaultBranch: resolved.defaultBranch,
        bot: {name: c.BOT_NAME, email: c.BOT_EMAIL}});
    try {
        const foreign = await ws.foreignCommitsOnRemoteBranch();
        if (foreign.length) {
            return {status: 'blocked', error: `Branch ${c.BRANCH_NAME} has commits from ${foreign.join(', ')}; not overwriting human work. Merge or delete that branch, then retry.`};
        }
        const major = reactMajor(dir);
        if (major === undefined) return {status: 'no_changes', error: 'No react dependency in the root package.json'};
        if (major >= 19) return {status: 'no_changes', error: `Already on React ${major}`};

        const project = new NodeProject(dir, {install: c.INSTALL_TIMEOUT_SEC, test: c.TEST_TIMEOUT_SEC});

        step('install (baseline)');
        const base = await project.install();
        if (!base.ok) { log(base.log); return {status: 'failed', error: `Baseline install failed (${project.pm}): ${base.log.slice(-800)}`}; }

        step('typecheck (baseline)');
        const tscBefore = await project.typecheck();
        if (tscBefore !== undefined) fs.writeFileSync(path.join(reportDir, `${slug}.tsc.before.log`), tscBefore);
        const errorsBefore = tscBefore === undefined ? null : parseTsc(path.join(reportDir, `${slug}.tsc.before.log`)) ?? [];

        let testsBefore: TestOutcome | null = null;
        if (c.RUN_TESTS) { step('test (baseline)'); testsBefore = (await project.test()).outcome; }

        step('recipes');
        const recipeReport = await runRecipes(dir, path.join(reportDir, 'recipes.json'), {dryRun: false});
        log(`recipes changed ${recipeReport.changedFiles.length} files, flagged ${recipeReport.manualFixes.length}`);

        step('install (React 19)');
        const upgraded = await project.install();
        if (!upgraded.ok) { log(upgraded.log); return {status: 'failed', error: `Install after upgrade failed: ${upgraded.log.slice(-800)}`}; }
        if (!(await ws.commitAll(`chore(react-19): codemod and dependency upgrade\n\nApplied by react19-migration-agent (OpenRewrite recipes).`))) {
            return {status: 'no_changes'};
        }

        step('typecheck (after codemod)');
        const errorsAfterCodemod = await typeErrors(project, reportDir, slug);
        const introducedAfterCodemod = errorsBefore && errorsAfterCodemod ? introduced(errorsBefore, errorsAfterCodemod) : [];

        let agent: AgentOutcome | null = null;
        let agentSkippedReason: string | undefined;
        const agentOn = deps.agentEnabled ?? agentAvailable(c);
        if (!recipeReport.manualFixes.length && !introducedAfterCodemod.length) agentSkippedReason = 'nothing left to fix';
        else if (!agentOn) agentSkippedReason = 'agent disabled or no Anthropic credentials';
        else {
            step('agent');
            try {
                agent = await runFixAgent({
                    dir, manualFixes: recipeReport.manualFixes, introducedErrors: introducedAfterCodemod,
                    typecheck: () => project.typecheck(),
                }, {
                    model: c.AGENT_MODEL, effort: c.AGENT_EFFORT, maxIterations: c.AGENT_MAX_ITERATIONS, fallbacks: c.AGENT_FALLBACKS, threads: c.AGENT_MESSAGE_THREADS,
                    log, ...deps.agentOptions,
                });
                log(`agent: ${agent.iterations} iterations, stop=${agent.stopReason}, edited ${agent.editedFiles.join(', ') || 'nothing'}, tokens in=${agent.usage.inputTokens} out=${agent.usage.outputTokens} cache=${agent.usage.cacheReadTokens}`);
            } catch (e: any) {
                // The codemod commit is still useful; the PR goes out as draft with everything listed as to-do.
                agentSkippedReason = `agent error: ${String(e?.message ?? e).slice(0, 300)}`;
                log(agentSkippedReason);
                await ws.git('checkout', '--', '.');
                await ws.git('clean', '-fdq', '-e', 'node_modules');
            }
            if (agent?.editedFiles.length) {
                await ws.commitAll(`fix(react-19): resolve flagged items\n\nAI-assisted (Claude ${c.AGENT_MODEL}); review this commit carefully.\n\n${agent.fixed.map(f => `- ${f}`).join('\n')}`);
            }
        }

        // Independent verification: never trust the agent's own report.
        step('verify');
        const rescan = await runRecipes(dir, path.join(reportDir, 'verify.json'), {dryRun: true});
        const remainingFixes: Finding[] = rescan.manualFixes;
        const errorsFinal = await typeErrors(project, reportDir, slug);
        const remainingIntroduced = errorsBefore && errorsFinal ? introduced(errorsBefore, errorsFinal) : [];
        let testsAfter: TestOutcome | null = null;
        if (c.RUN_TESTS) { step('test (after)'); testsAfter = (await project.test()).outcome; }

        step('report');
        const changes = await finalChanges(ws);
        const reportUrl = c.PUBLIC_URL ? `${c.PUBLIC_URL.replace(/\/$/, '')}/jobs/${jobId}/report` : undefined;
        const jobReport: RepoReport = {
            ...recipeReport, repo: resolved.displayName, name: slug, changes,
            changedFiles: changes.map(x => x.path), manualFixes: remainingFixes,
        };
        fs.writeFileSync(path.join(reportDir, 'report.json'), JSON.stringify(jobReport, null, 2));
        fs.writeFileSync(path.join(reportDir, 'report.html'), renderHtml([{report: jobReport, tsc: {
            before: errorsBefore ?? undefined, after: errorsFinal ?? undefined, introduced: errorsBefore ? remainingIntroduced : undefined,
        }}]));

        const facts: PrFacts = {
            recipeFiles: recipeReport.changedFiles, packageJsons: recipeReport.packageJsonUpdated, agent, agentSkippedReason,
            remainingFixes, remainingIntroducedErrors: remainingIntroduced, typeErrorsBefore: errorsBefore?.length ?? null,
            testsBefore, testsAfter, reportUrl, jobId,
        };
        const draft = needsHuman(facts);
        const summary: JobSummary = {
            recipeFiles: recipeReport.changedFiles.length, agentFiles: agent?.editedFiles.length ?? 0,
            manualFixesFound: recipeReport.manualFixes.length, manualFixesRemaining: remainingFixes.length,
            typeErrorsBefore: errorsBefore?.length ?? null, typeErrorsIntroduced: errorsBefore ? remainingIntroduced.length : null,
            testsBefore, testsAfter, draft,
        };

        step('push');
        await ws.push();
        step('pull request');
        const pr = await host.openOrUpdatePullRequest(repo, {
            branch: c.BRANCH_NAME, base: ws.base, title: draft ? `${c.PR_TITLE} (needs work)` : c.PR_TITLE,
            body: renderPrBody(facts), draft, labels: draft ? [...c.PR_LABELS, 'needs-human'] : c.PR_LABELS,
        });
        log(`PR ${pr.created ? 'opened' : 'updated'}: ${pr.url}`);
        return {status: 'pr_opened', prUrl: pr.url, summary};
    } finally {
        ws.remove();
    }
}

async function typeErrors(project: NodeProject, reportDir: string, slug: string): Promise<TscError[] | null> {
    const out = await project.typecheck();
    if (out === undefined) return null;
    const file = path.join(reportDir, `${slug}.tsc.after.log`);
    fs.writeFileSync(file, out);
    return parseTsc(file) ?? [];
}

/** The whole branch diff (codemod + agent) as before/after pairs for the HTML report. */
async function finalChanges(ws: Workspace): Promise<FileChange[]> {
    const names = (await ws.git('diff', '--name-status', `origin/${ws.base}`, 'HEAD')).split('\n').filter(Boolean);
    const out: FileChange[] = [];
    for (const line of names) {
        const [status, ...rest] = line.split('\t');
        const file = rest[rest.length - 1];
        if (/(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(file)) continue; // too large to be useful in a diff view
        const before = status.startsWith('A') ? '' : await ws.git('show', `origin/${ws.base}:${rest[0]}`).catch(() => '');
        const after = status.startsWith('D') ? '' : fs.readFileSync(path.join(ws.dir, file), 'utf8');
        out.push({path: file, before, after, kind: status.startsWith('D') ? 'deleted' : path.basename(file) === 'package.json' ? 'package.json' : 'code'});
    }
    return out;
}
