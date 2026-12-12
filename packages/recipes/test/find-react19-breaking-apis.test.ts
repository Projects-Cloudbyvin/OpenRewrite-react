import {RecipeSpec} from '@openrewrite/rewrite/test';
import {npm, packageJson, tsx} from '@openrewrite/rewrite/javascript';
import {withDir} from 'tmp-promise';
import {FindReact19BreakingApis} from '../src';
import {REACT_18_PACKAGE_JSON} from './fixtures';

describe('FindReact19BreakingApis', () => {
    jest.setTimeout(120_000);
    const spec = new RecipeSpec();
    beforeEach(() => { spec.recipe = new FindReact19BreakingApis(); });

    const run = (...sources: any[]) => withDir(async repo => {
        await spec.rewriteRun(npm(repo.path, ...sources, packageJson(REACT_18_PACKAGE_JSON)));
    }, {unsafeCleanup: true});

    test('flags findDOMNode and unmountComponentAtNode', () => run(
        tsx(
            `
            import ReactDOM from 'react-dom';

            const node = ReactDOM.findDOMNode(this);
            ReactDOM.unmountComponentAtNode(document.body);
            `,
            `
            import ReactDOM from 'react-dom';

            const node = /*~~(ReactDOM.findDOMNode is removed in React 19; use a DOM ref instead)~~>*/ReactDOM.findDOMNode(this);
            /*~~(unmountComponentAtNode is removed in React 19; call root.unmount() on the createRoot() root)~~>*/ReactDOM.unmountComponentAtNode(document.body);
            `
        )
    ));

    test('flags propTypes and defaultProps assignments', () => run(
        tsx(
            `
            function Button(props: any) { return <button />; }
            Button.propTypes = {};
            Button.defaultProps = { size: 'md' };
            `,
            `
            function Button(props: any) { return <button />; }
            /*~~(propTypes are silently ignored in React 19; migrate to TypeScript types)~~>*/Button.propTypes = {};
            /*~~(defaultProps are removed for function components in React 19 (classes still OK); use default parameters)~~>*/Button.defaultProps = { size: 'md' };
            `
        )
    ));

    test('flags string refs but not object refs', () => run(
        tsx(
            `
            const a = <input ref="name" />;
            const b = <input ref={myRef} />;
            `,
            `
            const a = <input /*~~(String refs are removed in React 19; use useRef/createRef or a callback ref)~~>*/ref="name" />;
            const b = <input ref={myRef} />;
            `
        )
    ));

    test('flags render with callback', () => run(
        tsx(
            `
            import ReactDOM from 'react-dom';
            ReactDOM.render(<p />, document.body, () => {});
            `,
            `
            import ReactDOM from 'react-dom';
            /*~~(ReactDOM.render callback is removed in React 19; migrate to createRoot + useEffect)~~>*/ReactDOM.render(<p />, document.body, () => {});
            `
        )
    ));

    test('no false positives on modern code', () => run(
        tsx(
            `
            import { useRef } from 'react';
            import { createRoot } from 'react-dom/client';
            function App() { const r = useRef(null); return <div ref={r} />; }
            createRoot(document.body).render(<App />);
            `
        )
    ));
});
