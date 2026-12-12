import Anthropic from '@anthropic-ai/sdk';

type Block = {type: 'text'; text: string} | {type: 'tool_use'; id: string; name: string; input: unknown};
export type Script = (req: {messages: any[]; turn: number}) => {content: Block[]; stop_reason: 'tool_use' | 'end_turn' | 'refusal'};

/**
 * A real Anthropic SDK client whose HTTP layer returns scripted Messages API responses,
 * so the SDK's tool runner loop is exercised end to end without an API key or network.
 */
export function fakeAnthropic(script: Script, requests: any[] = []): Anthropic {
    let n = 0;
    // Like the API's message threads: a reply's id maps to the full conversation up to and including it.
    const stored = new Map<string, any[]>();
    const fetchImpl = async (_url: any, init?: any): Promise<Response> => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const prev = body.thread?.type === 'continue' ? stored.get(body.thread.previous_message_id) : [];
        if (!prev) return new Response(JSON.stringify({type: 'error', error: {type: 'not_found_error', message: 'thread not found'}}), {status: 404});
        const messages = [...prev, ...body.messages];
        requests.push({...body, messages});
        const turn = messages.filter((m: any) => m.role === 'assistant').length;
        const out = script({messages, turn});
        const id = `msg_fake_${++n}`;
        stored.set(id, [...messages, {role: 'assistant', content: out.content}]);
        const msg = {
            id, type: 'message', role: 'assistant', model: body.model, content: out.content,
            stop_reason: out.stop_reason, stop_sequence: null, stop_details: null,
            usage: {input_tokens: 100, output_tokens: 50, cache_read_input_tokens: turn > 0 ? 80 : 0, cache_creation_input_tokens: 0},
        };
        return new Response(JSON.stringify(msg), {status: 200, headers: {'content-type': 'application/json', 'request-id': `req_${n}`}});
    };
    return new Anthropic({apiKey: 'sk-ant-test', fetch: fetchImpl as any, maxRetries: 0});
}

/** Text of all tool_result blocks in the last user message. */
export function lastToolResults(messages: any[]): string {
    const last = messages[messages.length - 1];
    if (!Array.isArray(last?.content)) return '';
    return last.content.filter((b: any) => b.type === 'tool_result')
        .map((b: any) => typeof b.content === 'string' ? b.content : (b.content ?? []).map((c: any) => c.text).join('')).join('\n');
}

const use = (id: string, name: string, input: unknown): Block => ({type: 'tool_use', id, name, input});

/** What a good agent does for the web-dashboard sample (defaultProps, findDOMNode, string ref). */
export const fixWebDashboard: Script = ({turn}) => {
    switch (turn) {
        case 0: return {stop_reason: 'tool_use', content: [{type: 'text', text: 'Reading the file.'}, use('t1', 'read_file', {path: 'src/App.tsx'})]};
        case 1: return {stop_reason: 'tool_use', content: [
            use('t2', 'edit_file', {path: 'src/App.tsx',
                old_text: "export function Button({ label }: { label: string }) {\n  return <button>{label}</button>;\n}\nButton.defaultProps = { label: 'Click' };\n",
                new_text: "export function Button({ label = 'Click' }: { label?: string }) {\n  return <button>{label}</button>;\n}\n"}),
            use('t3', 'edit_file', {path: 'src/App.tsx',
                old_text: 'export class Legacy extends React.Component {\n  componentDidMount() {\n    const node = ReactDOM.findDOMNode(this);',
                new_text: 'export class Legacy extends React.Component {\n  inputRef = React.createRef<HTMLInputElement>();\n  componentDidMount() {\n    const node = this.inputRef.current;'}),
            use('t4', 'edit_file', {path: 'src/App.tsx', old_text: '<input ref="legacyInput" />', new_text: '<input ref={this.inputRef} />'}),
            use('t5', 'edit_file', {path: 'src/App.tsx', old_text: "import ReactDOM from 'react-dom';\n", new_text: ''}),
        ]};
        case 2: return {stop_reason: 'tool_use', content: [use('t6', 'run_typecheck', {})]};
        case 3: return {stop_reason: 'tool_use', content: [use('t7', 'report_result', {
            fixed: ['src/App.tsx:7 defaultProps moved to parameter defaults', 'src/App.tsx:22 findDOMNode replaced with a ref', 'src/App.tsx:26 string ref replaced with createRef'],
            unresolved: [], notes: 'Legacy now uses createRef; behaviour unchanged.'})]};
        default: return {stop_reason: 'end_turn', content: [{type: 'text', text: 'Done.'}]};
    }
};

/** An agent that decides an item needs a human (JS propTypes). */
export const leaveForHuman: Script = ({turn, messages}) => {
    if (turn === 0) {
        const prompt = String(messages[0].content);
        const m = /- (\S+?):(\d+)/.exec(prompt);
        return {stop_reason: 'tool_use', content: [use('r1', 'report_result', {
            fixed: [], unresolved: [{file: m?.[1] ?? 'unknown', line: m ? Number(m[2]) : undefined, reason: 'JavaScript propTypes: team should decide whether to convert to TypeScript.'}],
            notes: 'Left for a human.'})]};
    }
    return {stop_reason: 'end_turn', content: [{type: 'text', text: 'Done.'}]};
};

/** Dispatches on the files named in the prompt, so one fake client can serve several repos. */
export const byRepo: Script = req => {
    const prompt = String(req.messages[0].content);
    return (prompt.includes('src/App.tsx') ? fixWebDashboard : leaveForHuman)(req);
};
