import {RecipeSpec} from '@openrewrite/rewrite/test';
import {jsx, npm, packageJson, tsx} from '@openrewrite/rewrite/javascript';
import {withDir} from 'tmp-promise';
import {ReplaceReactDomRender} from '../src';
import {REACT_18_PACKAGE_JSON} from './fixtures';

describe('ReplaceReactDomRender', () => {
    jest.setTimeout(120_000);
    const spec = new RecipeSpec();
    beforeEach(() => { spec.recipe = new ReplaceReactDomRender(); });

    const run = (...sources: any[]) => withDir(async repo => {
        await spec.rewriteRun(npm(repo.path, ...sources, packageJson(REACT_18_PACKAGE_JSON)));
    }, {unsafeCleanup: true});

    test('default import ReactDOM.render', () => run(
        tsx(
            `
            import React from 'react';
            import ReactDOM from 'react-dom';
            import App from './App';

            ReactDOM.render(<App />, document.getElementById('root'));
            `,
            `
            import React from 'react';
            import App from './App';
            import {createRoot} from 'react-dom/client';

            createRoot(document.getElementById('root')!).render(<App />);
            `
        )
    ));

    test('named import render', () => run(
        tsx(
            `
            import { render } from 'react-dom';

            render(<div>hi</div>, document.body);
            `,
            `
            import { createRoot } from 'react-dom/client';

            createRoot(document.body).render(<div>hi</div>);
            `
        )
    ));

    test('hydrate becomes hydrateRoot with swapped args', () => run(
        tsx(
            `
            import * as ReactDOM from 'react-dom';

            ReactDOM.hydrate(<main />, document.getElementById('root'));
            `,
            `
            import {hydrateRoot} from 'react-dom/client';

            hydrateRoot(document.getElementById('root')!, <main />);
            `
        )
    ));

    test('keeps react-dom import still used for other APIs', () => run(
        tsx(
            `
            import ReactDOM from 'react-dom';

            ReactDOM.render(<p />, document.body);
            ReactDOM.createPortal(<p />, document.body);
            `,
            `
            import ReactDOM from 'react-dom';
            import {createRoot} from 'react-dom/client';

            createRoot(document.body).render(<p />);
            ReactDOM.createPortal(<p />, document.body);
            `
        )
    ));

    test('no non-null assertion in plain JS files', () => run(
        jsx(
            `
            import ReactDOM from 'react-dom';

            ReactDOM.render(<p />, document.getElementById('root'));
            `,
            `
            import {createRoot} from 'react-dom/client';

            createRoot(document.getElementById('root')).render(<p />);
            `
        )
    ));

    test('does not touch unrelated render()', () => run(
        tsx(
            `
            function render(a: any, b: any) {}
            render(1, 2);
            `
        )
    ));

    test('leaves 3-arg callback form alone', () => run(
        tsx(
            `
            import ReactDOM from 'react-dom';

            ReactDOM.render(<p />, document.body, () => console.log('done'));
            `
        )
    ));
});
