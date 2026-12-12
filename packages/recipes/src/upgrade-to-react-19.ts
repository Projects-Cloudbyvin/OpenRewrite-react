import {Recipe} from '@openrewrite/rewrite';
import {ChangeImport, upgradeDependencyVersions} from '@openrewrite/rewrite/javascript';
import {ReplaceReactDomRender} from './replace-reactdom-render';
import {UseRefRequiredArgument} from './use-ref-required-argument';
import {FindReact19BreakingApis} from './find-react19-breaking-apis';

/**
 * Composite: the single recipe you run across all repositories.
 *
 * Order matters: code rewrites run first (they match against React 18 types),
 * the dependency bump runs last and regenerates the lock file once.
 */
export class UpgradeToReact19 extends Recipe {
    readonly name = 'com.cloudbyvin.react19.UpgradeToReact19';
    readonly displayName = 'Upgrade to React 19';
    readonly description = 'Migrates React 18 code to React 19: legacy root API, moved imports, `useRef` typing, dependency versions, and flags removed APIs that need a manual fix.';

    /**
     * upgradeDependencies=false: code changes only (e.g. when another tool owns package.json).
     * includeSearch=false: skip the search-only FindReact19BreakingApis markers.
     */
    constructor(private readonly options: {upgradeDependencies?: boolean; includeSearch?: boolean} = {}) {
        super(options);
    }

    async recipeList(): Promise<Recipe[]> {
        const recipes: Recipe[] = [
            new ReplaceReactDomRender(),
            // act moved:  import { act } from 'react-dom/test-utils'  ->  from 'react'
            new ChangeImport({oldModule: 'react-dom/test-utils', oldMember: 'act', newModule: 'react'}),
            // useFormState (canary) renamed and moved to react
            new ChangeImport({oldModule: 'react-dom', oldMember: 'useFormState', newModule: 'react', newMember: 'useActionState'}),
            new UseRefRequiredArgument(),
        ];
        if (this.options.includeSearch !== false) recipes.push(new FindReact19BreakingApis());
        if (this.options.upgradeDependencies !== false) {
            recipes.push(await upgradeDependencyVersions({
                versions: {
                    'react': '^19.0.0',
                    'react-dom': '^19.0.0',
                    '@types/react': '^19.0.0',
                    '@types/react-dom': '^19.0.0',
                    'react-test-renderer': '^19.0.0',
                },
                reconcileNpmPeerDependencies: true,
            }));
        }
        return recipes;
    }
}
