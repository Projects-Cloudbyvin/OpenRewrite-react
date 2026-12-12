import type {Finding} from '@cloudbyvin/react19-recipes/dist/runner/run-local';
import type {TscError} from '@cloudbyvin/react19-recipes/dist/runner/html-report';
import type {AgentOutcome} from './agent';
import type {TestOutcome} from './node-project';

export interface PrFacts {
    recipeFiles: string[];
    packageJsons: string[];
    agent: AgentOutcome | null;
    agentSkippedReason?: string;
    remainingFixes: Finding[];
    remainingIntroducedErrors: TscError[];
    typeErrorsBefore: number | null;
    testsBefore: TestOutcome | null;
    testsAfter: TestOutcome | null;
    reportUrl?: string;
    jobId: number;
}

/** A PR needs human work before it can be considered (opened as draft + needs-human label). */
export function needsHuman(f: PrFacts): boolean {
    return f.remainingFixes.length > 0 || f.remainingIntroducedErrors.length > 0
        || (f.testsAfter === 'fail' && f.testsBefore !== 'fail');
}

const list = (items: string[], max = 50) =>
    items.slice(0, max).map(i => `- ${i}`).join('\n') + (items.length > max ? `\n- …and ${items.length - max} more` : '');

export function renderPrBody(f: PrFacts): string {
    const status = needsHuman(f)
        ? '⚠️ **Needs human work before review.** Some items could not be fixed automatically; see "Still to do".'
        : '✅ **Ready for review.** No known React 19 issues remain; types and tests are no worse than before.';

    const checks = [
        `| Typecheck | ${f.typeErrorsBefore === null ? 'no TypeScript' : `${f.remainingIntroducedErrors.length} new errors (baseline had ${f.typeErrorsBefore})`} |`,
        `| Tests | before: ${f.testsBefore ?? 'not run'} · after: ${f.testsAfter ?? 'not run'} |`,
        `| Remaining React 19 items | ${f.remainingFixes.length} |`,
    ];

    const sections: string[] = [
        `## React 18 → 19 upgrade`,
        status,
        `| Check | Result |\n|---|---|\n${checks.join('\n')}`,
        `### 1. Codemod (OpenRewrite recipes, deterministic)`,
        f.recipeFiles.length ? list(f.recipeFiles) : '_No source changes needed._',
        f.packageJsons.length ? `Dependencies bumped to React 19 in: ${f.packageJsons.map(p => `\`${p}\``).join(', ')} (lock file regenerated).` : '',
        `### 2. Agent fixes (Claude, separate commit)`,
    ];
    if (f.agent?.ran) {
        sections.push(f.agent.fixed.length ? list(f.agent.fixed) : '_The agent made no fixes._');
        if (f.agent.notes) sections.push(`> ${f.agent.notes.replace(/\n/g, '\n> ')}`);
    } else {
        sections.push(`_Not run: ${f.agentSkippedReason ?? 'nothing to fix'}._`);
    }

    const todo: string[] = [
        ...f.remainingFixes.map(x => `\`${x.file}:${x.line}\` ${x.message}`),
        ...f.remainingIntroducedErrors.map(e => `\`${e.file}:${e.line}\` ${e.code} ${e.message}`),
        ...(f.agent?.unresolved ?? []).map(u => `\`${u.file}${u.line ? `:${u.line}` : ''}\` (agent) ${u.reason}`),
    ];
    if (f.testsAfter === 'fail' && f.testsBefore !== 'fail') todo.push('Tests fail after the upgrade but passed before.');
    if (todo.length) sections.push(`### Still to do`, list([...new Set(todo)]));

    sections.push(
        `### Reviewer checklist`,
        [
            '- [ ] Read the agent commit separately from the codemod commit',
            '- [ ] App starts and the main flows work (`npm start` / preview deployment)',
            '- [ ] No behaviour change beyond what React 19 requires',
        ].join('\n'),
        f.reportUrl ? `Full report with side-by-side diffs: ${f.reportUrl}` : '',
        `<sub>Opened by react19-migration-agent (job #${f.jobId}). This bot never merges; a human must approve.</sub>`,
    );
    return sections.filter(Boolean).join('\n\n');
}
