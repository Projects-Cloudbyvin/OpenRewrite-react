import {JavaScript, RecipeMarketplace} from '@openrewrite/rewrite';
import {ReplaceReactDomRender} from './replace-reactdom-render';
import {FindReact19BreakingApis} from './find-react19-breaking-apis';
import {UseRefRequiredArgument} from './use-ref-required-argument';
import {UpgradeToReact19} from './upgrade-to-react-19';

export {ReplaceReactDomRender} from './replace-reactdom-render';
export {FindReact19BreakingApis} from './find-react19-breaking-apis';
export {UseRefRequiredArgument} from './use-ref-required-argument';
export {UpgradeToReact19} from './upgrade-to-react-19';

/** Called by the Moderne CLI to discover the recipes in this package. */
export async function activate(marketplace: RecipeMarketplace) {
    await marketplace.install(UpgradeToReact19, JavaScript);
    await marketplace.install(ReplaceReactDomRender, JavaScript);
    await marketplace.install(UseRefRequiredArgument, JavaScript);
    await marketplace.install(FindReact19BreakingApis, JavaScript);
}
