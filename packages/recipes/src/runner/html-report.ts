#!/usr/bin/env node
/**
 * Renders one self-contained HTML page from one or more run-local JSON reports.
 *
 *   node dist/runner/html-report.js --out report.html reports/*.report.json
 *
 * Typecheck logs are picked up next to each report when present:
 *   <name>.tsc.before.log  (React 18, before migration)
 *   <name>.tsc.after.log   (React 19, after migration)
 * A type error counts as "new" when the after-log has it and the before-log does not
 * (compared by file + TS code + message, ignoring line numbers that the migration shifts).
 */
import * as fs from 'fs';
import * as path from 'path';
import {structuredPatch} from 'diff';
import type {FileChange, RepoReport} from './run-local';

export interface TscError { file: string; line: number; code: string; message: string; }
export interface TscSummary { before?: TscError[]; after?: TscError[]; introduced?: TscError[]; }
type Row = {t: 'ctx' | 'del' | 'add' | 'mod' | 'hunk'; l?: number; r?: number; a?: string; b?: string};

export function parseTsc(file: string): TscError[] | undefined {
    if (!fs.existsSync(file)) return undefined;
    const out: TscError[] = [];
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const m = /^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/.exec(line.trim());
        if (m) out.push({file: m[1], line: +m[2], code: m[3], message: m[4]});
    }
    return out;
}

export function tscFor(reportFile: string, name: string): TscSummary {
    const dir = path.dirname(reportFile);
    const before = parseTsc(path.join(dir, `${name}.tsc.before.log`));
    const after = parseTsc(path.join(dir, `${name}.tsc.after.log`));
    const key = (e: TscError) => `${e.file}|${e.code}|${e.message}`;
    const seen = new Set((before ?? []).map(key));
    return {before, after, introduced: after && before ? after.filter(e => !seen.has(key(e))) : undefined};
}

/** Side-by-side rows: a removed line next to the added line that replaced it. */
function sideBySide(change: FileChange): Row[] {
    const patch = structuredPatch(change.path, change.path, change.before, change.after, '', '', {context: 3});
    const rows: Row[] = [];
    for (const h of patch.hunks) {
        rows.push({t: 'hunk', a: `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`});
        let l = h.oldStart, r = h.newStart, dels: string[] = [], adds: string[] = [];
        const flush = () => {
            for (let i = 0; i < Math.max(dels.length, adds.length); i++) {
                const a = dels[i], b = adds[i];
                rows.push({t: a !== undefined && b !== undefined ? 'mod' : a !== undefined ? 'del' : 'add',
                    l: a !== undefined ? l++ : undefined, r: b !== undefined ? r++ : undefined, a, b});
            }
            dels = []; adds = [];
        };
        for (const line of h.lines) {
            if (line.startsWith('\\')) continue;
            const c = line[0], text = line.slice(1);
            if (c === '-') dels.push(text);
            else if (c === '+') adds.push(text);
            else { flush(); rows.push({t: 'ctx', l: l++, r: r++, a: text, b: text}); }
        }
        flush();
    }
    return rows;
}

export function renderHtml(inputs: {report: RepoReport; tsc: TscSummary}[]): string {
    const data = inputs.map(({report, tsc}) => ({
        name: report.name ?? path.basename(report.repo),
        repo: report.repo,
        error: report.error,
        dryRun: report.dryRun,
        parsedFiles: report.parsedFiles ?? 0,
        durationMs: report.durationMs ?? 0,
        generatedAt: report.generatedAt,
        manualFixes: report.manualFixes,
        tsc: {before: tsc.before?.length, after: tsc.after?.length, introduced: tsc.introduced ?? null, afterAll: tsc.after ?? null},
        changes: (report.changes ?? []).map(c => {
            const rows = sideBySide(c);
            return {path: c.path, kind: c.kind, rows,
                added: rows.filter(x => x.t === 'add' || x.t === 'mod').length,
                removed: rows.filter(x => x.t === 'del' || x.t === 'mod').length};
        }),
    }));
    const json = JSON.stringify(data).replace(/</g, '\\u003c');
    return TEMPLATE.replace('/*__DATA__*/null', json).replace('__GENERATED__', new Date().toLocaleString());
}

const TEMPLATE = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>React 19 migration report</title>
<style>
:root{--bg:#f7f7f5;--panel:#fff;--ink:#1d1d1b;--muted:#6b6a66;--line:#e4e3df;--accent:#0b6bcb;
--add:#e6f4ea;--add-ink:#14632e;--del:#fdecea;--del-ink:#9b1c1c;--warn:#fff5e0;--warn-ink:#8a5a00;--ok:#14632e;--bad:#b42318;
--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--panel:#1d1d1b;--ink:#ecebe6;--muted:#9c9a93;--line:#2f2e2b;--accent:#5aa9f5;
--add:#16301f;--add-ink:#8fd6a3;--del:#3a1d1b;--del-ink:#f2a8a0;--warn:#33280f;--warn-ink:#f0c46c;--ok:#8fd6a3;--bad:#f2a8a0}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
header{padding:28px 32px 8px;max-width:1500px;margin:auto}h1{margin:0;font-size:22px;font-weight:650}
.sub{color:var(--muted);margin-top:4px}main{max-width:1500px;margin:auto;padding:8px 32px 64px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin:18px 0 24px}
.tile{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.tile .v{font-size:26px;font-weight:650;font-variant-numeric:tabular-nums}.tile .k{color:var(--muted);font-size:12.5px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden;margin-bottom:20px}
.bar{display:flex;gap:10px;align-items:center;padding:12px 14px;border-bottom:1px solid var(--line)}
.bar input{flex:1;max-width:340px;padding:7px 10px;border:1px solid var(--line);border-radius:7px;background:var(--bg);color:var(--ink);font:inherit}
.bar select{padding:7px;border:1px solid var(--line);border-radius:7px;background:var(--bg);color:var(--ink);font:inherit}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:9px 14px;border-bottom:1px solid var(--line)}
th{font-size:12px;color:var(--muted);font-weight:600;text-transform:uppercase;letter-spacing:.03em}
td.n{font-variant-numeric:tabular-nums;text-align:right}th.n{text-align:right}tr.click{cursor:pointer}tr.click:hover td{background:var(--bg)}
.pill{display:inline-block;padding:1px 8px;border-radius:99px;font-size:12px;font-weight:600}
.p-ok{background:var(--add);color:var(--add-ink)}.p-warn{background:var(--warn);color:var(--warn-ink)}.p-bad{background:var(--del);color:var(--del-ink)}
.repo{display:none}.repo.on{display:block}.repo h2{font-size:18px;margin:0 0 2px}
.sec{padding:14px 16px;border-bottom:1px solid var(--line)}.sec:last-child{border-bottom:0}.sec h3{margin:0 0 10px;font-size:14px}
.fix{display:grid;grid-template-columns:minmax(180px,260px) 1fr;gap:4px 14px;padding:8px 0;border-top:1px dashed var(--line)}
.fix:first-of-type{border-top:0}.loc{font-family:var(--mono);font-size:12.5px;color:var(--accent);word-break:break-all}
code,.code{font-family:var(--mono);font-size:12.5px}.code{color:var(--muted);grid-column:2}
details.file{border:1px solid var(--line);border-radius:8px;margin:10px 0;overflow:hidden}
details.file summary{padding:8px 12px;cursor:pointer;background:var(--bg);font-family:var(--mono);font-size:13px;display:flex;gap:10px;align-items:center}
.stat{margin-left:auto;font-family:system-ui;font-size:12px}.stat .a{color:var(--add-ink)}.stat .d{color:var(--del-ink)}
.diff{width:100%;border-collapse:collapse;table-layout:fixed;font-family:var(--mono);font-size:12.5px}
.diff td{border:0;padding:0 8px;white-space:pre-wrap;word-break:break-all;vertical-align:top}
.diff td.ln{width:46px;text-align:right;color:var(--muted);user-select:none;padding-right:6px}
.diff td.gap{width:1px;background:var(--line);padding:0}
.diff tr.hunk td{background:var(--bg);color:var(--muted);padding:3px 8px}
.diff td.del{background:var(--del);color:var(--del-ink)}.diff td.add{background:var(--add);color:var(--add-ink)}
.empty{color:var(--muted);padding:6px 0}.back{color:var(--accent);cursor:pointer;font-size:13px;margin-bottom:8px;display:inline-block}
.errs{font-family:var(--mono);font-size:12.5px;margin:0;padding-left:18px}.errs li{margin:3px 0}
</style>
</head>
<body>
<header><h1>React 18 → 19 migration report</h1><div class="sub">Generated __GENERATED__ · recipe com.cloudbyvin.react19.UpgradeToReact19</div></header>
<main>
<div class="tiles" id="tiles"></div>
<div id="list" class="panel">
  <div class="bar"><input id="q" placeholder="Filter repositories…" autocomplete="off">
    <select id="f"><option value="">All repositories</option><option value="ready">Ready to merge</option><option value="manual">Needs manual fixes</option><option value="failed">Failed</option></select></div>
  <table><thead><tr><th>Repository</th><th>Status</th><th class="n">Files changed</th><th class="n">Manual fixes</th><th class="n">Type errors before → after</th><th class="n">New type errors</th></tr></thead><tbody id="rows"></tbody></table>
</div>
<div id="detail"></div>
</main>
<script id="data" type="application/json">/*__DATA__*/null</script>
<script>
const D = JSON.parse(document.getElementById('data').textContent);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const status = r => r.error ? ['failed','Failed','p-bad']
  : (r.manualFixes.length || (r.tsc.introduced && r.tsc.introduced.length)) ? ['manual','Needs manual fixes','p-warn']
  : r.changes.length ? ['ready','Ready to merge','p-ok'] : ['ready','No changes needed','p-ok'];
const sum = f => D.reduce((a, r) => a + f(r), 0);

document.getElementById('tiles').innerHTML = [
  [D.length, 'Repositories'],
  [D.filter(r => status(r)[0] === 'ready').length, 'Ready to merge'],
  [D.filter(r => status(r)[0] === 'manual').length, 'Need manual fixes'],
  [D.filter(r => r.error).length, 'Failed'],
  [sum(r => r.changes.length), 'Files changed'],
  [sum(r => r.manualFixes.length), 'Manual fix items'],
  [sum(r => r.tsc.introduced ? r.tsc.introduced.length : 0), 'New type errors'],
].map(([v, k]) => '<div class="tile"><div class="v">' + v + '</div><div class="k">' + k + '</div></div>').join('');

function renderRows() {
  const q = document.getElementById('q').value.toLowerCase(), f = document.getElementById('f').value;
  document.getElementById('rows').innerHTML = D.map((r, i) => [r, i])
    .filter(([r]) => r.name.toLowerCase().includes(q) && (!f || status(r)[0] === f))
    .map(([r, i]) => { const s = status(r); const t = r.tsc;
      return '<tr class="click" data-i="' + i + '"><td><b>' + esc(r.name) + '</b></td><td><span class="pill ' + s[2] + '">' + s[1] + '</span></td>'
        + '<td class="n">' + r.changes.length + '</td><td class="n">' + r.manualFixes.length + '</td>'
        + '<td class="n">' + (t.before ?? '–') + ' → ' + (t.after ?? '–') + '</td><td class="n">' + (t.introduced ? t.introduced.length : '–') + '</td></tr>'; })
    .join('') || '<tr><td colspan="6" class="empty">No repositories match.</td></tr>';
}
document.getElementById('q').oninput = renderRows;
document.getElementById('f').onchange = renderRows;
document.getElementById('rows').onclick = e => { const tr = e.target.closest('tr[data-i]'); if (tr) location.hash = 'repo-' + tr.dataset.i; };

function diffTable(rows) {
  return '<table class="diff"><colgroup><col style="width:46px"><col><col style="width:1px"><col style="width:46px"><col></colgroup>' + rows.map(x => x.t === 'hunk'
    ? '<tr class="hunk"><td colspan="5">' + esc(x.a) + '</td></tr>'
    : '<tr><td class="ln">' + (x.l ?? '') + '</td><td class="' + (x.t === 'del' || x.t === 'mod' ? 'del' : '') + '">' + esc(x.a) + '</td><td class="gap"></td>'
      + '<td class="ln">' + (x.r ?? '') + '</td><td class="' + (x.t === 'add' || x.t === 'mod' ? 'add' : '') + '">' + esc(x.b) + '</td></tr>').join('') + '</table>';
}

function renderRepo(i) {
  const r = D[i], s = status(r);
  const fixes = r.manualFixes.length ? r.manualFixes.map(f => '<div class="fix"><div class="loc">' + esc(f.file) + ':' + f.line + '</div><div>' + esc(f.message) + '</div><div class="code">' + esc(f.code) + '</div></div>').join('') : '<div class="empty">None.</div>';
  const intro = r.tsc.introduced == null ? '<div class="empty">No before/after typecheck logs for this repository.</div>'
    : r.tsc.introduced.length ? '<ul class="errs">' + r.tsc.introduced.map(e => '<li>' + esc(e.file) + ':' + e.line + ' <b>' + esc(e.code) + '</b> ' + esc(e.message) + '</li>').join('') + '</ul>'
    : '<div class="empty">None: the migration introduced no type errors.</div>';
  const files = r.changes.length ? r.changes.map(c => '<details class="file" open><summary>' + esc(c.path) + (c.kind !== 'code' ? ' <span class="pill p-warn">' + esc(c.kind) + '</span>' : '')
      + '<span class="stat"><span class="a">+' + c.added + '</span> <span class="d">−' + c.removed + '</span></span></summary>' + diffTable(c.rows) + '</details>').join('') : '<div class="empty">No file changes.</div>';
  document.getElementById('detail').innerHTML = '<div class="repo on"><span class="back" onclick="location.hash=\'\'">← All repositories</span>'
    + '<div class="panel"><div class="sec"><h2>' + esc(r.name) + ' <span class="pill ' + s[2] + '">' + s[1] + '</span></h2>'
    + '<div class="sub">' + esc(r.repo) + ' · ' + r.parsedFiles + ' files parsed · ' + (r.durationMs / 1000).toFixed(1) + 's' + (r.dryRun ? ' · dry run' : '') + '</div>'
    + (r.error ? '<pre class="code" style="color:var(--bad)">' + esc(r.error) + '</pre>' : '') + '</div>'
    + '<div class="sec"><h3>Manual fixes needed (' + r.manualFixes.length + ')</h3>' + fixes + '</div>'
    + '<div class="sec"><h3>Type errors introduced by the migration' + (r.tsc.introduced ? ' (' + r.tsc.introduced.length + ')' : '') + '</h3>' + intro + '</div>'
    + '<div class="sec"><h3>Changes (' + r.changes.length + ' files)</h3>' + files + '</div></div></div>';
}

function route() {
  const m = /^#repo-(\d+)$/.exec(location.hash);
  document.getElementById('list').style.display = m ? 'none' : '';
  document.getElementById('tiles').style.display = m ? 'none' : '';
  if (m && D[+m[1]]) { renderRepo(+m[1]); scrollTo(0, 0); } else document.getElementById('detail').innerHTML = '';
}
window.onhashchange = route;
renderRows(); route();
</script>
</body>
</html>`;

function main() {
    const args = process.argv.slice(2);
    const outIdx = args.indexOf('--out');
    const out = outIdx >= 0 ? args[outIdx + 1] : 'react19-report.html';
    const files = args.filter((a, i) => !a.startsWith('--') && !(outIdx >= 0 && i === outIdx + 1));
    if (!files.length) {
        console.error('usage: html-report [--out report.html] <report.json> [<report.json> ...]');
        process.exit(2);
    }
    const inputs = files.flatMap(f => (JSON.parse(fs.readFileSync(f, 'utf8')) as RepoReport[])
        .map(report => ({report, tsc: tscFor(f, report.name ?? path.basename(report.repo))})));
    fs.writeFileSync(out, renderHtml(inputs));
    console.log(`HTML report: ${path.resolve(out)}  (${inputs.length} repositories)`);
}

if (require.main === module) main();
