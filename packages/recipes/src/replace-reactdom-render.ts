import {ExecutionContext, Recipe, TreeVisitor} from '@openrewrite/rewrite';
import {capture, JavaScriptVisitor, JS, maybeBind, maybeUnbind, pattern, raw, template} from '@openrewrite/rewrite/javascript';
import {J} from '@openrewrite/rewrite/java';

const REACT_DOM_18_TYPES = {'@types/react-dom': '^18.0.0', '@types/react': '^18.0.0'};

/**
 * React 19 removes `ReactDOM.render` and `ReactDOM.hydrate`.
 *
 *   ReactDOM.render(<App/>, el)   ->  createRoot(el).render(<App/>)
 *   ReactDOM.hydrate(<App/>, el)  ->  hydrateRoot(el, <App/>)
 *
 * Matching is semantic (type-attributed), so it works for
 * `import ReactDOM from 'react-dom'`, `import * as ReactDOM from 'react-dom'`
 * and `import { render } from 'react-dom'` alike, and does NOT touch
 * an unrelated `render()` function.
 *
 * Calls with a 3rd (callback) argument are left alone; FindReact19BreakingApis flags them.
 *
 * In TypeScript files a `document.getElementById(..)`/`querySelector(..)` container gets a
 * non-null assertion: legacy `render` accepted `null`, but `createRoot`'s `Container` does not.
 */
export class ReplaceReactDomRender extends Recipe {
    readonly name = 'com.cloudbyvin.react19.ReplaceReactDomRender';
    readonly displayName = 'Replace `ReactDOM.render`/`hydrate` with `createRoot`/`hydrateRoot`';
    readonly description = 'React 19 removes the legacy root API. Migrates `render(el, container)` to `createRoot(container).render(el)` and `hydrate(el, container)` to `hydrateRoot(container, el)`, importing from `react-dom/client`.';

    async editor(): Promise<TreeVisitor<any, ExecutionContext>> {
        const element = capture('element');
        const container = capture('container');

        const renderCall = pattern`render(${element}, ${container})`.configure({
            context: [`import { render } from 'react-dom'`],
            dependencies: REACT_DOM_18_TYPES,
        });
        const hydrateCall = pattern`hydrate(${element}, ${container})`.configure({
            context: [`import { hydrate } from 'react-dom'`],
            dependencies: REACT_DOM_18_TYPES,
        });

        const NULLABLE_DOM_LOOKUP = new Set(['getElementById', 'querySelector']);

        return new class extends JavaScriptVisitor<ExecutionContext> {
            private isTypeScript = false;

            protected async visitJsCompilationUnit(cu: JS.CompilationUnit, ctx: ExecutionContext): Promise<J | undefined> {
                this.isTypeScript = /\.(ts|tsx|mts|cts)$/.test(cu.sourcePath);
                return super.visitJsCompilationUnit(cu, ctx);
            }

            /** `#{container}!` in TS when the container is a nullable DOM lookup, else `#{container}`. */
            private containerTemplate(match: any): string {
                const c = match.get(container);
                const needsBang = this.isTypeScript && c?.kind === J.Kind.MethodInvocation
                    && NULLABLE_DOM_LOOKUP.has((c as J.MethodInvocation).name.simpleName);
                return needsBang ? '!' : '';
            }

            protected async visitMethodInvocation(method: J.MethodInvocation, ctx: ExecutionContext): Promise<J | undefined> {
                method = (await super.visitMethodInvocation(method, ctx)) as J.MethodInvocation;

                const renderMatch = await renderCall.match(method, this.cursor);
                if (renderMatch) {
                    const createRoot = maybeBind(this, {module: 'react-dom/client', member: 'createRoot', onlyIfReferenced: false})!;
                    const result = await template`${raw(createRoot)}(${container}${raw(this.containerTemplate(renderMatch))}).render(${element})`
                        .configure({context: [`import { createRoot as ${createRoot} } from 'react-dom/client'`], dependencies: {'@types/react-dom': '^19.0.0'}})
                        .apply(method, this.cursor, {values: renderMatch});
                    this.cleanupImports('render');
                    return result;
                }

                const hydrateMatch = await hydrateCall.match(method, this.cursor);
                if (hydrateMatch) {
                    const hydrateRoot = maybeBind(this, {module: 'react-dom/client', member: 'hydrateRoot', onlyIfReferenced: false})!;
                    const result = await template`${raw(hydrateRoot)}(${container}${raw(this.containerTemplate(hydrateMatch))}, ${element})`
                        .configure({context: [`import { hydrateRoot as ${hydrateRoot} } from 'react-dom/client'`], dependencies: {'@types/react-dom': '^19.0.0'}})
                        .apply(method, this.cursor, {values: hydrateMatch});
                    this.cleanupImports('hydrate');
                    return result;
                }

                return method;
            }

            private cleanupImports(member: string) {
                // Each only removes the binding if nothing else in the file still uses it.
                maybeUnbind(this, {module: 'react-dom', member});
                maybeUnbind(this, {module: 'react-dom', member: 'default'});
                maybeUnbind(this, {module: 'react-dom', member: '*'});
            }
        };
    }
}
