import * as path from 'path';
import {z} from 'zod';

const bool = z.enum(['true', 'false', '1', '0']).transform(v => v === 'true' || v === '1');
const csv = z.string().transform(v => v.split(',').map(s => s.trim()).filter(Boolean));

/**
 * All configuration comes from environment variables (12-factor), validated at startup.
 * See .env.example for documentation of every variable.
 */
const Env = z.object({
    PORT: z.coerce.number().int().default(8080),
    DATA_DIR: z.string().default('./data'),
    PUBLIC_URL: z.string().optional(),
    API_TOKEN: z.string().min(16, 'API_TOKEN must be at least 16 characters'),
    CONCURRENCY: z.coerce.number().int().min(1).max(64).default(2),
    REPOS_FILE: z.string().default('./repos.txt'),
    REPOS_FILE_POLL_SEC: z.coerce.number().int().min(0).default(60),

    GIT_HOST: z.enum(['github', 'local']).default('github'),
    GITHUB_API_URL: z.string().default('https://api.github.com'),
    GITHUB_WEB_URL: z.string().default('https://github.com'),
    GITHUB_TOKEN: z.string().optional(),
    GITHUB_APP_ID: z.string().optional(),
    GITHUB_APP_PRIVATE_KEY: z.string().optional(),
    GITHUB_APP_PRIVATE_KEY_FILE: z.string().optional(),

    BRANCH_NAME: z.string().default('react-19-upgrade'),
    PR_TITLE: z.string().default('chore: upgrade to React 19'),
    PR_LABELS: csv.default(['react-19', 'automated-migration']),
    BOT_NAME: z.string().default('react19-migration-bot'),
    BOT_EMAIL: z.string().default('react19-migration-bot@users.noreply.github.com'),

    RUN_TESTS: bool.default(true),
    INSTALL_TIMEOUT_SEC: z.coerce.number().int().default(900),
    TEST_TIMEOUT_SEC: z.coerce.number().int().default(900),

    AGENT_ENABLED: bool.default(true),
    AGENT_MODEL: z.string().default('claude-opus-5-5'),
    AGENT_EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('high'),
    AGENT_MAX_ITERATIONS: z.coerce.number().int().min(1).max(200).default(40),
    AGENT_FALLBACKS: bool.default(true),
    AGENT_MESSAGE_THREADS: bool.default(true),
});

export type Config = z.infer<typeof Env> & {dataDir: string; workDir: string; reportsDir: string; dbPath: string};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
    const parsed = Env.safeParse(env);
    if (!parsed.success) {
        const issues = parsed.error.issues.map(i => `  ${i.path.join('.')}: ${i.message}`).join('\n');
        throw new Error(`Invalid configuration:\n${issues}`);
    }
    const c = parsed.data;
    if (c.GIT_HOST === 'github' && !c.GITHUB_TOKEN && !(c.GITHUB_APP_ID && (c.GITHUB_APP_PRIVATE_KEY || c.GITHUB_APP_PRIVATE_KEY_FILE))) {
        throw new Error('Invalid configuration:\n  GIT_HOST=github needs GITHUB_TOKEN, or GITHUB_APP_ID with GITHUB_APP_PRIVATE_KEY(_FILE)');
    }
    const dataDir = path.resolve(c.DATA_DIR);
    return {
        ...c,
        dataDir,
        workDir: path.join(dataDir, 'work'),
        reportsDir: path.join(dataDir, 'reports'),
        dbPath: path.join(dataDir, 'jobs.sqlite'),
    };
}

/** The agent runs only when enabled and Anthropic credentials are present. */
export function agentAvailable(c: Config, env: NodeJS.ProcessEnv = process.env): boolean {
    return c.AGENT_ENABLED && Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);
}
