import {ExecutionContext, foundSearchResult, Recipe, TreeVisitor} from '@openrewrite/rewrite';
import {capture, JavaScriptVisitor, JSX, pattern, raw} from '@openrewrite/rewrite/javascript';
import {J} from '@openrewrite/rewrite/java';

const REACT_18_TYPES = {'@types/react': '^18.0.0', '@types/react-dom': '^18.0.0'};

/** react-dom APIs that React 19 deletes and that have no safe mechanical rewrite. */
const REMOVED_REACT_DOM_CALLS: Record<string, string> = {
    findDOMNode: 'ReactDOM.findDOMNode is removed in React 19; use a DOM ref instead',
    unmountComponentAtNode: 'unmountComponentAtNode is removed in React 19; call root.unmount() on the createRoot() root',
    renderToStaticNodeStream: 'renderToStaticNodeStream is removed in React 19',
};

/** Static properties React 19 ignores or removes. */
const STATIC_PROPERTIES: Record<string, string> = {
    propTypes: 'propTypes are silently ignored in React 19; migrate to TypeScript types',
    contextTypes: 'Legacy context (contextTypes) is removed in React 19; use createContext',
    childContextTypes: 'Legacy context (childContextTypes) is removed in React 19; use createContext',
    defaultProps: 'defaultProps are removed for function components in React 19 (classes still OK); use default parameters',
};

/**
 * Search-only recipe: marks React 19 breaking changes that need a human decision.
 * Results surface as `/*~~(message)~~>*\/` markers and in the CLI's search-results data table.
 */
export class FindReact19BreakingApis extends Recipe {
    readonly name = 'com.cloudbyvin.react19.FindReact19BreakingApis';
    readonly displayName = 'Find React 19 breaking APIs that need manual migration';
    readonly description = 'Marks string refs, `findDOMNode`, `unmountComponentAtNode`, legacy context, `propTypes`/`defaultProps`, `createFactory` and the `render` callback argument, none of which can be migrated mechanically.';

    async editor(): Promise<TreeVisitor<any, ExecutionContext>> {
        const anyArgs = capture({variadic: true});
        const reactDomPatterns = Object.entries(REMOVED_REACT_DOM_CALLS).map(([fn, msg]) => ({
            msg,
            pat: pattern`${raw(fn)}(${anyArgs})`.configure({context: [`import { ${fn} } from 'react-dom'`], dependencies: REACT_18_TYPES}),
        }));
        const renderWithCallback = pattern`render(${capture()}, ${capture()}, ${capture()})`
            .configure({context: [`import { render } from 'react-dom'`], dependencies: REACT_18_TYPES});
        const createFactory = pattern`createFactory(${anyArgs})`
            .configure({context: [`import { createFactory } from 'react'`], dependencies: REACT_18_TYPES});

        return new class extends JavaScriptVisitor<ExecutionContext> {
            protected async visitMethodInvocation(method: J.MethodInvocation, ctx: ExecutionContext): Promise<J | undefined> {
                const m = (await super.visitMethodInvocation(method, ctx)) as J.MethodInvocation;
                for (const {pat, msg} of reactDomPatterns) {
                    if (await pat.match(method, this.cursor)) return foundSearchResult(m, msg);
                }
                if (await renderWithCallback.match(method, this.cursor)) {
                    return foundSearchResult(m, 'ReactDOM.render callback is removed in React 19; migrate to createRoot + useEffect');
                }
                if (await createFactory.match(method, this.cursor)) {
                    return foundSearchResult(m, 'createFactory is removed in React 19; use JSX');
                }
                return m;
            }

            /** `Foo.propTypes = ...` / `Foo.defaultProps = ...` */
            protected async visitAssignment(assignment: J.Assignment, ctx: ExecutionContext): Promise<J | undefined> {
                const a = (await super.visitAssignment(assignment, ctx)) as J.Assignment;
                const v = assignment.variable;
                if (v.kind === J.Kind.FieldAccess) {
                    const prop = (v as J.FieldAccess).name.element.simpleName;
                    if (STATIC_PROPERTIES[prop]) return foundSearchResult(a, STATIC_PROPERTIES[prop]);
                }
                return a;
            }

            /** `<input ref="name" />` — string refs are removed in React 19. */
            protected async visitJsxAttribute(attribute: JSX.Attribute, ctx: ExecutionContext): Promise<J | undefined> {
                const a = (await super.visitJsxAttribute(attribute, ctx)) as JSX.Attribute;
                const key = attribute.key.kind === J.Kind.Identifier ? (attribute.key as J.Identifier).simpleName : undefined;
                if (key === 'ref' && attribute.value?.element.kind === J.Kind.Literal) {
                    return foundSearchResult(a, 'String refs are removed in React 19; use useRef/createRef or a callback ref');
                }
                return a;
            }
        };
    }
}
