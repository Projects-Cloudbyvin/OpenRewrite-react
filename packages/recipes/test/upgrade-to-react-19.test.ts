import {RecipeSpec} from '@openrewrite/rewrite/test';
import {npm, packageJson, tsx} from '@openrewrite/rewrite/javascript';
import {withDir} from 'tmp-promise';
import {UpgradeToReact19} from '../src';
import {REACT_18_PACKAGE_JSON} from './fixtures';

/**
 * Code-only composite test. The dependency bump delegates to a Java recipe over RPC,
 * which unit tests can't reach without a JVM classpath; it's verified end-to-end with `mod run`.
 */
describe('UpgradeToReact19 (code changes)', () => {
    jest.setTimeout(120_000);
    const spec = new RecipeSpec();
    beforeEach(() => { spec.recipe = new UpgradeToReact19({upgradeDependencies: false}); });

    test('migrates a typical React 18 test file', () => withDir(async repo => {
        await spec.rewriteRun(npm(repo.path,
            tsx(
                `
                import { act } from 'react-dom/test-utils';
                import ReactDOM from 'react-dom';
                import App from './App';

                test('renders', () => {
                    const el = document.createElement('div');
                    act(() => {
                        ReactDOM.render(<App />, el);
                    });
                });
                `,
                `
                import { act } from 'react';
                import App from './App';
                import { createRoot } from 'react-dom/client';

                test('renders', () => {
                    const el = document.createElement('div');
                    act(() => {
                        createRoot(el).render(<App />);
                    });
                });
                `
            ),
            packageJson(REACT_18_PACKAGE_JSON)));
    }, {unsafeCleanup: true}));
});
