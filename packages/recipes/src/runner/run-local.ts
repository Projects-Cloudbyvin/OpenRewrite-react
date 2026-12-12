#!/usr/bin/env node
/**
 * Local runner: applies the React 19 recipes to one or more repositories in-process,
 * without the Moderne CLI (which requires a license for non-open-source repos).
 *
 *   node dist/runner/run-local.js [--dry-run] [--no-deps] [--report out.json] [--html out.html] <repo> [<repo> ...]
 *
 * For each repo it:
 *   1. parses JS/TS/JSX/TSX + package.json with type attribution (needs node_modules installed),
 *   2. runs the code-changing recipes and writes the changed files (or prints diffs with --dry-run),
 *   3. bumps react / react-dom / @types/* in package.json to ^19 (unless --no-deps),
 *   4. runs FindReact19BreakingApis and records manual-fix items in a report (never written into source).
 */
import * as fs from 'fs';
import * as path from 'path';
import {ExecutionContext, Recipe, scheduleRun, SourceFile, TreePrinters} from '@openrewrite/rewrite';
import {ProjectParser} from '@openrewrite/rewrite/javascript';
import {UpgradeToReact19} from '../upgrade-to-react-19';
import {FindReact19BreakingApis} from '../find-react19-breaking-apis';
import {renderHtml} from './html-report';

const REACT_19_VERSIONS: Record<string, string> = {
    'react': '^19.0.0',
    'react-dom': '^19.0.0',
    '@types/react': '^19.0.0',
    '@types/react-dom': '^19.0.0',
    'react-test-renderer': '^19.0.0',
};
const DEP_SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

export interface Finding { file: string; line: number; message: string; code: string; }
/** Before/after text of one changed file; the HTML report renders these side by side. */
export interface FileChange { path: string; before: string; after: string; kind: 'code' | 'package.json' | 'deleted'; }
export interface RepoReport {
    repo: string;
    name: string;
    generatedAt: string;
    dryRun: boolean;
    parsedFiles: number;
    changedFiles: string[];
    packageJsonUpdated: string[];
    changes: FileChange[];
    manualFixes: Finding[];
    durationMs: number;
    error?: string;
}

async function parseRepo(repo: string): Promise<SourceFile[]> {
    const files: SourceFile[] = [];
    for await (const sf of new ProjectParser(repo, {ctx: new ExecutionContext()}).parse()) files.push(sf);
    return files;
}

async function print(sf: SourceFile): Promise<string> {
    return TreePrinters.print(sf);
}

async function runRecipe(recipe: Recipe, sources: SourceFile[]) {
    const run = await scheduleRun(recipe, sources, new ExecutionContext());
    return run.changeset;
}

/** Bumps React deps in place, editing only version strings so formatting is preserved. */
function bumpPackageJsons(repo: string, dryRun: boolean, changes: FileChange[]): string[] {
    const updated: string[] = [];
    const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
            if (['node_modules', '.git', 'dist', 'build'].includes(entry.name)) continue;
            const p = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(p);
            else if (entry.name === 'package.json') {
                const text = fs.readFileSync(p, 'utf8');
                const json = JSON.parse(text);
                let out = text;
                for (const section of DEP_SECTIONS) {
                    for (const [pkg, version] of Object.entries(REACT_19_VERSIONS)) {
                        const current = json[section]?.[pkg];
                        if (typeof current !== 'string' || current === version || /^(workspace:|file:|link:)/.test(current)) continue;
                        const re = new RegExp(`("${pkg.replace(/[/@]/g, m => '\\' + m)}"\\s*:\\s*)"${current.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`);
                        out = out.replace(re, `$1"${version}"`);
                    }
                }
                if (out !== text) {
                    updated.push(path.relative(repo, p));
                    changes.push({path: path.relative(repo, p), before: text, after: out, kind: 'package.json'});
                    if (!dryRun) fs.writeFileSync(p, out);
                }
            }
        }
    };
    walk(repo);
    return updated;
}

async function findManualFixes(sources: SourceFile[]): Promise<Finding[]> {
    const found: Finding[] = [];
    for (const result of await runRecipe(new FindReact19BreakingApis(), sources)) {
        if (!result.after) continue;
        const lines = (await print(result.after)).split('\n');
        lines.forEach((line, i) => {
            for (const m of line.matchAll(/\/\*~~\((.*?)\)~~>\*\//g)) {
                found.push({file: result.after!.sourcePath, line: i + 1, message: m[1], code: line.replace(/\/\*~~\(.*?\)~~>\*\//g, '').trim()});
            }
        });
    }
    return found;
}

/** Re-scans a repository for React 19 breaking APIs without changing it (used to verify agent fixes). */
export async function scanManualFixes(repo: string): Promise<Finding[]> {
    return findManualFixes(await parseRepo(repo));
}

function emptyReport(repo: string, dryRun: boolean): RepoReport {
    return {repo, name: path.basename(repo), generatedAt: new Date().toISOString(), dryRun, parsedFiles: 0,
        changedFiles: [], packageJsonUpdated: [], changes: [], manualFixes: [], durationMs: 0};
}

export async function migrateRepo(repo: string, opts: {dryRun: boolean; deps: boolean}): Promise<RepoReport> {
    const started = Date.now();
    const report = emptyReport(repo, opts.dryRun);
    if (!fs.existsSync(path.join(repo, 'node_modules'))) {
        console.warn(`  ! ${repo}: no node_modules — type attribution will be weak; run npm/yarn/pnpm install first`);
    }

    const sources = await parseRepo(repo);
    report.parsedFiles = sources.length;
    console.log(`  parsed ${sources.length} files`);

    // 1) Code changes (dependency bump is done separately below; the npm recipes need the Java RPC side).
    const changes = await runRecipe(new UpgradeToReact19({upgradeDependencies: false, includeSearch: false}), sources);
    for (const result of changes) {
        const before = result.before, after = result.after;
        if (!after) {
            if (before) {
                report.changedFiles.push(`${before.sourcePath} (deleted)`);
                report.changes.push({path: before.sourcePath, before: await print(before), after: '', kind: 'deleted'});
                if (!opts.dryRun) fs.rmSync(path.join(repo, before.sourcePath));
            }
            continue;
        }
        const beforeText = before ? await print(before) : '';
        const afterText = await print(after);
        // Skip metadata-only changes (e.g. markers on package.json) where the text is identical.
        if (before && before.sourcePath === after.sourcePath && beforeText === afterText) continue;
        report.changedFiles.push(after.sourcePath);
        report.changes.push({path: after.sourcePath, before: beforeText, after: afterText, kind: 'code'});
        if (opts.dryRun) console.log(await result.diff());
        else {
            if (before && before.sourcePath !== after.sourcePath) fs.rmSync(path.join(repo, before.sourcePath));
            fs.writeFileSync(path.join(repo, after.sourcePath), afterText);
        }
    }

    // 2) Manual-fix report from the search recipe (markers stay out of the source tree).
    report.manualFixes = await findManualFixes(sources);

    if (opts.deps) report.packageJsonUpdated = bumpPackageJsons(repo, opts.dryRun, report.changes);
    report.durationMs = Date.now() - started;
    return report;
}

async function main() {
    const args = process.argv.slice(2);
    const dryRun = args.includes('--dry-run');
    const deps = !args.includes('--no-deps');
    const reportIdx = args.indexOf('--report');
    const reportPath = reportIdx >= 0 ? args[reportIdx + 1] : undefined;
    const htmlIdx = args.indexOf('--html');
    const htmlPath = htmlIdx >= 0 ? args[htmlIdx + 1] : undefined;
    const valueIdx = new Set([reportIdx, htmlIdx].filter(i => i >= 0).map(i => i + 1));
    const repos = args
        .filter((a, i) => !a.startsWith('--') && !valueIdx.has(i))
        .map(r => path.resolve(r));
    if (!repos.length) {
        console.error('usage: run-local [--dry-run] [--no-deps] [--report out.json] [--html out.html] <repo> [<repo> ...]');
        process.exit(2);
    }

    const reports: RepoReport[] = [];
    for (const repo of repos) {
        console.log(`\n▶ ${repo}${dryRun ? ' (dry run)' : ''}`);
        try {
            const r = await migrateRepo(repo, {dryRun, deps});
            reports.push(r);
            console.log(`  changed: ${r.changedFiles.length ? r.changedFiles.join(', ') : 'none'}`);
            console.log(`  package.json: ${r.packageJsonUpdated.length ? r.packageJsonUpdated.join(', ') : 'none'}`);
            console.log(`  manual fixes needed: ${r.manualFixes.length}`);
            for (const f of r.manualFixes) console.log(`    ${f.file}:${f.line}  ${f.message}\n      > ${f.code}`);
        } catch (e: any) {
            console.error(`  ✗ ${e?.stack ?? e}`);
            reports.push({...emptyReport(repo, dryRun), error: String(e?.message ?? e)});
        }
    }
    if (reportPath) {
        fs.writeFileSync(reportPath, JSON.stringify(reports, null, 2));
        console.log(`\nreport written to ${path.resolve(reportPath)}`);
    }
    if (htmlPath) {
        fs.writeFileSync(htmlPath, renderHtml(reports.map(report => ({report, tsc: {}}))));
        console.log(`HTML report: ${path.resolve(htmlPath)}`);
    }
    process.exit(reports.some(r => r.error) ? 1 : 0);
}

if (require.main === module) main();
