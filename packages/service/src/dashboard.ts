import {Job, JobStatus} from './db';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]!));

const LABEL: Record<JobStatus, string> = {
    queued: 'Queued', running: 'Running', pr_opened: 'PR opened', no_changes: 'No changes', blocked: 'Blocked', failed: 'Failed',
};

/** Server-rendered status page. No external assets; refreshes itself every 15 s. */
export function renderDashboard(jobs: Job[], counts: Record<JobStatus, number>): string {
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const ready = jobs.filter(j => j.status === 'pr_opened' && j.summary && !j.summary.draft).length;
    const needsWork = jobs.filter(j => j.status === 'pr_opened' && j.summary?.draft).length;
    const tiles: [string, number | string, string][] = [
        ['Repositories', total, ''],
        ['PRs ready for review', ready, 'ok'],
        ['PRs needing work', needsWork, 'warn'],
        ['Running / queued', `${counts.running} / ${counts.queued}`, ''],
        ['Blocked / failed', `${counts.blocked} / ${counts.failed}`, counts.failed + counts.blocked ? 'bad' : ''],
    ];
    const rows = jobs.map(j => {
        const s = j.summary;
        const result = j.status === 'pr_opened'
            ? `<a href="${esc(j.prUrl)}" target="_blank" rel="noopener">${s?.draft ? 'Draft PR' : 'PR'}</a>`
            : esc(j.error ?? '');
        return `<tr data-status="${j.status}">
<td class="num">${j.id}</td><td>${esc(j.repo)}</td>
<td><span class="pill ${j.status}${s?.draft ? ' draft' : ''}">${LABEL[j.status]}${j.step ? ` · ${esc(j.step)}` : ''}</span></td>
<td class="num">${s ? `${s.recipeFiles} / ${s.agentFiles}` : ''}</td>
<td class="num">${s ? `${s.manualFixesFound - s.manualFixesRemaining} of ${s.manualFixesFound}` : ''}</td>
<td class="num">${s?.typeErrorsIntroduced ?? ''}</td>
<td>${s ? `${s.testsBefore ?? '–'} → ${s.testsAfter ?? '–'}` : ''}</td>
<td class="result">${result}</td>
<td><a href="/jobs/${j.id}/report">report</a> · <a href="/jobs/${j.id}/log">log</a></td>
<td class="muted">${esc(j.updatedAt.replace('T', ' ').slice(0, 16))}</td></tr>`;
    }).join('\n');

    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="15"><title>React 19 migration</title>
<style>
:root{--bg:#fff;--fg:#1a1a1a;--muted:#6b6b6b;--line:#e5e5e5;--card:#f7f7f7;--ok:#1a7f37;--warn:#9a6700;--bad:#cf222e;--info:#0969da}
@media (prefers-color-scheme:dark){:root{--bg:#111;--fg:#e8e8e8;--muted:#9a9a9a;--line:#2a2a2a;--card:#1a1a1a;--ok:#3fb950;--warn:#d29922;--bad:#f85149;--info:#58a6ff}}
body{margin:0;font:14px/1.45 system-ui,sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:1400px;margin:0 auto;padding:24px}
h1{font-size:20px;margin:0 0 4px}.sub{color:var(--muted);margin:0 0 20px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px;margin-bottom:20px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px 14px}
.tile b{display:block;font-size:22px;font-variant-numeric:tabular-nums}.tile span{color:var(--muted);font-size:12px}
.tile.ok b{color:var(--ok)}.tile.warn b{color:var(--warn)}.tile.bad b{color:var(--bad)}
.filters{margin-bottom:10px;display:flex;gap:8px;flex-wrap:wrap}
.filters button{background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:999px;padding:4px 12px;cursor:pointer}
.filters button.on{border-color:var(--info);color:var(--info)}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;color:var(--muted);font-weight:600}.num{text-align:right;font-variant-numeric:tabular-nums}.muted{color:var(--muted);white-space:nowrap}
td.result{max-width:420px;overflow-wrap:anywhere}
a{color:var(--info)}
.pill{font-size:12px;border-radius:999px;padding:2px 8px;border:1px solid currentColor;white-space:nowrap}
.pill.pr_opened{color:var(--ok)}.pill.pr_opened.draft{color:var(--warn)}.pill.failed,.pill.blocked{color:var(--bad)}
.pill.running{color:var(--info)}.pill.queued,.pill.no_changes{color:var(--muted)}
</style></head><body><main>
<h1>React 18 → 19 migration</h1>
<p class="sub">Every change lands as a pull request; a human reviews and merges. This page refreshes every 15 seconds.</p>
<div class="tiles">${tiles.map(([l, v, cls]) => `<div class="tile ${cls}"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join('')}</div>
<div class="filters">${['all', ...Object.keys(LABEL)].map(s => `<button data-f="${s}"${s === 'all' ? ' class="on"' : ''}>${s === 'all' ? 'All' : LABEL[s as JobStatus]}</button>`).join('')}</div>
<table><thead><tr><th class="num">#</th><th>Repository</th><th>Status</th><th class="num">Files (codemod / agent)</th>
<th class="num">Flagged items fixed</th><th class="num">New type errors</th><th>Tests</th><th>Result</th><th></th><th>Updated</th></tr></thead>
<tbody>${rows || '<tr><td colspan="10" class="muted">No jobs yet. POST /api/jobs to queue repositories.</td></tr>'}</tbody></table>
</main><script>
document.querySelectorAll('.filters button').forEach(b=>b.onclick=()=>{
document.querySelectorAll('.filters button').forEach(x=>x.classList.toggle('on',x===b));
document.querySelectorAll('tbody tr[data-status]').forEach(r=>r.style.display=b.dataset.f==='all'||r.dataset.status===b.dataset.f?'':'none');});
</script></body></html>`;
}
