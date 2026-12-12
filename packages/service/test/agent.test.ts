import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {runFixAgent} from '../src/pipeline/agent';
import {fakeAnthropic, fixWebDashboard, lastToolResults, Script} from './fake-anthropic';

const APP = `import React, { useRef } from 'react';
import ReactDOM from 'react-dom';

export function Button({ label }: { label: string }) {
  return <button>{label}</button>;
}
Button.defaultProps = { label: 'Click' };

export class Legacy extends React.Component {
  componentDidMount() {
    const node = ReactDOM.findDOMNode(this);
    console.log(node);
  }
  render() {
    return <input ref="legacyInput" />;
  }
}
`;

const opts = {model: 'claude-opus-5-5', effort: 'high' as const, maxIterations: 10, fallbacks: true};

function tmpRepo(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r19-agent-'));
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src/App.tsx'), APP);
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x"}\n');
    return dir;
}

const findings = [
    {file: 'src/App.tsx', line: 7, message: 'defaultProps are removed for function components', code: "Button.defaultProps = { label: 'Click' };"},
    {file: 'src/App.tsx', line: 11, message: 'findDOMNode is removed', code: 'const node = ReactDOM.findDOMNode(this);'},
];

describe('runFixAgent', () => {
    test('drives the SDK tool runner: reads, edits, typechecks and reports', async () => {
        const dir = tmpRepo();
        const requests: any[] = [];
        let typechecks = 0;
        const outcome = await runFixAgent(
            {dir, manualFixes: findings, introducedErrors: [], typecheck: async () => { typechecks++; return ''; }},
            {...opts, client: fakeAnthropic(fixWebDashboard, requests)});

        const app = fs.readFileSync(path.join(dir, 'src/App.tsx'), 'utf8');
        expect(app).not.toContain('defaultProps');
        expect(app).not.toContain('findDOMNode');
        expect(app).toContain("label = 'Click'");
        expect(app).toContain('ref={this.inputRef}');
        expect(outcome.editedFiles).toEqual(['src/App.tsx']);
        expect(outcome.fixed).toHaveLength(3);
        expect(outcome.stopReason).toBe('end_turn');
        expect(typechecks).toBe(1);

        // Request shape: current model, adaptive thinking, effort, caching, fallbacks, our six tools.
        const first = requests[0];
        expect(first.model).toBe('claude-opus-5-5');
        expect(first.thinking).toEqual({type: 'adaptive'});
        expect(first.output_config).toEqual({effort: 'high'});
        expect(first.fallbacks).toBe('default');
        expect(first.cache_control).toEqual({type: 'ephemeral'});
        expect(first.tools.map((t: any) => t.name).sort()).toEqual(['edit_file', 'list_files', 'read_file', 'report_result', 'run_typecheck', 'search_code']);
        expect(first.messages[0].content).toContain('src/App.tsx:7');
        // The runner continues a message thread after the first turn.
        expect(requests[1].thread).toEqual({type: 'continue', previous_message_id: 'msg_fake_1'});
        // Parallel tool calls came back as one user message with four results.
        expect(lastToolResults(requests[2].messages).match(/Edited src\/App.tsx/g)).toHaveLength(4);
    });

    test('refuses paths outside the repo, protected files, and ambiguous edits', async () => {
        const dir = tmpRepo();
        const requests: any[] = [];
        const script: Script = ({turn}) => turn === 0 ? {stop_reason: 'tool_use', content: [
            {type: 'tool_use', id: 'a', name: 'read_file', input: {path: '../../etc/passwd'}},
            {type: 'tool_use', id: 'b', name: 'edit_file', input: {path: 'package.json', old_text: 'x', new_text: 'y'}},
            {type: 'tool_use', id: 'c', name: 'edit_file', input: {path: 'src/App.tsx', old_text: 'label', new_text: 'x'}},
            {type: 'tool_use', id: 'd', name: 'edit_file', input: {path: '/etc/hosts', old_text: 'a', new_text: 'b'}},
        ]} : {stop_reason: 'end_turn', content: [{type: 'text', text: 'ok'}]};
        const outcome = await runFixAgent({dir, manualFixes: findings, introducedErrors: [], typecheck: async () => ''},
            {...opts, client: fakeAnthropic(script, requests)});

        const results = lastToolResults(requests[1].messages);
        expect(results).toMatch(/outside the repository: \.\.\/\.\.\/etc\/passwd/);
        expect(results).toMatch(/Refused: package\.json may not be edited/);
        expect(results).toMatch(/occurs \d+ times/);
        expect(results).toMatch(/outside the repository: \/etc\/hosts/);
        expect(fs.readFileSync(path.join(dir, 'src/App.tsx'), 'utf8')).toBe(APP);
        expect(outcome.editedFiles).toEqual([]);
        expect(outcome.notes).toMatch(/stopped without reporting/);
    });

    test('a refusal leaves everything for the reviewer', async () => {
        const dir = tmpRepo();
        const outcome = await runFixAgent({dir, manualFixes: findings, introducedErrors: [], typecheck: async () => ''},
            {...opts, fallbacks: false, client: fakeAnthropic(() => ({stop_reason: 'refusal', content: []}))});
        expect(outcome.stopReason).toBe('refusal');
        expect(outcome.notes).toMatch(/declined/);
        expect(outcome.editedFiles).toEqual([]);
    });

    test('thread: false sends the full history every turn (zero data retention)', async () => {
        const requests: any[] = [];
        await runFixAgent({dir: tmpRepo(), manualFixes: findings, introducedErrors: [], typecheck: async () => ''},
            {...opts, threads: false, client: fakeAnthropic(fixWebDashboard, requests)});
        expect(requests.every(r => r.thread === undefined)).toBe(true);
        expect(requests[4].messages).toHaveLength(9);
    });

    test('does not call the model when there is nothing to fix', async () => {
        const requests: any[] = [];
        const outcome = await runFixAgent({dir: tmpRepo(), manualFixes: [], introducedErrors: [], typecheck: async () => ''},
            {...opts, client: fakeAnthropic(fixWebDashboard, requests)});
        expect(outcome.ran).toBe(false);
        expect(requests).toHaveLength(0);
    });
});
