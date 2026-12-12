import {RecipeSpec} from '@openrewrite/rewrite/test';
import {npm, packageJson, tsx} from '@openrewrite/rewrite/javascript';
import {withDir} from 'tmp-promise';
import {UseRefRequiredArgument} from '../src';
import {REACT_18_PACKAGE_JSON} from './fixtures';

describe('UseRefRequiredArgument', () => {
    jest.setTimeout(120_000);
    const spec = new RecipeSpec();
    beforeEach(() => { spec.recipe = new UseRefRequiredArgument(); });

    const run = (...sources: any[]) => withDir(async repo => {
        await spec.rewriteRun(npm(repo.path, ...sources, packageJson(REACT_18_PACKAGE_JSON)));
    }, {unsafeCleanup: true});

    test('adds undefined, or null for DOM element refs, keeping type arguments', () => run(
        tsx(
            `
            import { useRef } from 'react';
            const a = useRef();
            const b = useRef<HTMLDivElement>();
            const t = useRef<number>();
            const c = useRef(null);
            `,
            `
            import { useRef } from 'react';
            const a = useRef(undefined);
            const b = useRef<HTMLDivElement>(null);
            const t = useRef<number>(undefined);
            const c = useRef(null);
            `
        )
    ));

    test('works with React.useRef', () => run(
        tsx(
            `
            import React from 'react';
            const a = React.useRef();
            `,
            `
            import React from 'react';
            const a = React.useRef(undefined);
            `
        )
    ));
});
