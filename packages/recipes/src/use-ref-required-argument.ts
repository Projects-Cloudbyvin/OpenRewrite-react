import {ExecutionContext, Recipe, TreeVisitor} from '@openrewrite/rewrite';
import {JavaScriptVisitor, pattern, template} from '@openrewrite/rewrite/javascript';
import {J} from '@openrewrite/rewrite/java';

/**
 * `@types/react` 19 makes the `useRef` argument mandatory:
 *   useRef()                    -> useRef(undefined)
 *   useRef<Foo>()               -> useRef<Foo>(undefined)
 *   useRef<HTMLInputElement>()  -> useRef<HTMLInputElement>(null)
 * DOM element refs get `null`, because only `RefObject<T | null>` is assignable to a JSX `ref` in
 * React 19 types (React itself sets DOM refs to null). Everything else keeps `undefined`, which is
 * exactly the value the argument-less call produced at runtime.
 */
export class UseRefRequiredArgument extends Recipe {
    readonly name = 'com.cloudbyvin.react19.UseRefRequiredArgument';
    readonly displayName = 'Pass an explicit initial value to `useRef()`';
    readonly description = '`@types/react` 19 requires an argument for `useRef`. Adds `undefined` to argument-less calls.';

    async editor(): Promise<TreeVisitor<any, ExecutionContext>> {
        const noArgUseRef = pattern`useRef()`.configure({
            context: [`import { useRef } from 'react'`],
            dependencies: {'@types/react': '^18.0.0'},
        });
        const undefinedArg = template`undefined`;
        const nullArg = template`null`;
        const DOM_ELEMENT_TYPE = /^(HTML\w*Element|SVG\w*Element|Element)$/;

        return new class extends JavaScriptVisitor<ExecutionContext> {
            protected async visitMethodInvocation(method: J.MethodInvocation, ctx: ExecutionContext): Promise<J | undefined> {
                const m = (await super.visitMethodInvocation(method, ctx)) as J.MethodInvocation;
                if (m.name.simpleName !== 'useRef' || !(await noArgUseRef.match(method, this.cursor))) return m;

                // Keep the call (and any <TypeArgs>) intact; only fill in the empty argument slot.
                const slot = m.arguments.elements[0];
                const typeArg = m.typeParameters?.elements[0]?.element;
                const isDomRef = typeArg?.kind === J.Kind.Identifier && DOM_ELEMENT_TYPE.test((typeArg as J.Identifier).simpleName);
                const arg = (await (isDomRef ? nullArg : undefinedArg).apply(slot.element, this.cursor)) as any;
                return {
                    ...m,
                    arguments: {...m.arguments, elements: [{...slot, element: {...arg, prefix: slot.element.prefix}}]},
                } as J.MethodInvocation;
            }
        };
    }
}
