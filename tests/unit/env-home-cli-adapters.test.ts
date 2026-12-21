import { describe, expect, it } from 'vitest';
import { createCodexCliAdapter, parseCodexLoginStatus } from '../../src/main/adapters/codex-cli';
import { createGeminiCliAdapter } from '../../src/main/adapters/gemini-cli';
import { createGrokBuildAdapter } from '../../src/main/adapters/grok-build';
import { browserVariableUsable, type ProfileFsState } from '../../src/main/adapters/types';
import type { DetectionResult } from '../../src/shared/domain/compatibility';
import type { Profile } from '../../src/shared/domain/profile';
import { fakeFiles, fakeRunner, fakeSystem } from '../helpers/fake-system';

const NO_EXPERIMENTS = { claudeDesktopIsolation: false, cursorAgentIsolation: false };
const okFs: ProfileFsState = {
  dataDirectory: 'ok',
  dataDirectoryRecreatable: true,
  workingDirectory: 'not-set',
};

const cases = [
  {
    adapter: createCodexCliAdapter(),
    exe: '/usr/local/bin/codex',
    variable: 'CODEX_HOME',
    credential: 'OPENAI_API_KEY',
    versionOutput: 'codex-cli 0.162.1',
    version: '0.162.1',
    reserved: '/home/tester/.codex',
  },
  {
    adapter: createGeminiCliAdapter(),
    exe: '/usr/local/bin/gemini',
    variable: 'GEMINI_CLI_HOME',
    credential: 'GEMINI_API_KEY',
    versionOutput: '0.63.0',
    version: '0.63.0',
    reserved: '/home/tester/.gemini',
  },
  {
    adapter: createGrokBuildAdapter(),
    exe: '/usr/local/bin/grok',
    variable: 'GROK_HOME',
    credential: 'XAI_API_KEY',
    versionOutput: 'grok 0.1.42',
    version: '0.1.42',
    reserved: '/home/tester/.grok',
  },
] as const;

function profile(appId: string, overrides: Partial<Profile> = {}): Profile {
  return {
    id: 'work-abc234',
    appId,
    name: 'Work',
    description: '',
    color: 'blue',
    storage: { kind: 'managed' },
    launch: { workingDirectory: null, inheritCredentialEnv: false },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    lastLaunch: null,
    manualCheck: null,
    signInConfirmed: [],
    ...overrides,
  };
}

const DIR = '/data/profiles/x/work-abc234';

describe.each(cases)('$adapter.displayName adapter', (c) => {
  const found: DetectionResult = {
    status: 'found',
    executablePath: c.exe,
    version: c.version,
    source: 'path',
    checkedAt: '',
  };

  it('declares a documented isolation mechanism and its reserved default folder', () => {
    expect(c.adapter.isolationDocumented).toBe(true);
    expect(c.adapter.storageKinds).toEqual(['managed', 'custom', 'app-default']);
    expect(c.adapter.reservedDirectories(fakeSystem())).toEqual([c.reserved]);
    expect(c.adapter.credentialVariables).toContain(c.credential);
  });

  it('reads the version with its folder pointed at a scratch folder, never the default', async () => {
    const runner = fakeRunner(() => ({ exitCode: 0, stdout: c.versionOutput }));
    const system = fakeSystem({
      env: { PATH: '/usr/local/bin', HOME: '/home/tester', [c.credential]: 'secret' },
      files: fakeFiles({ [c.exe]: 'exec' }),
      runner,
    });
    const detection = await c.adapter.detect(system, { scratchDir: '/run/probe/x' });
    expect(detection).toMatchObject({ status: 'found', executablePath: c.exe, version: c.version });
    expect(runner.calls[0]?.args).toEqual(['--version']);
    expect(runner.calls[0]?.env[c.variable]).toBe('/run/probe/x');
    expect(runner.calls[0]?.env[c.credential]).toBeUndefined();

    const noScratch = fakeRunner();
    const without = await c.adapter.detect({ ...system, runner: noScratch });
    expect(without.version).toBeNull();
    expect(noScratch.calls).toEqual([]);
  });

  it('launches with the profile folder in the documented variable and no credential override', () => {
    const plan = c.adapter.buildLaunchPlan({
      profile: profile(c.adapter.id),
      dataDirectory: DIR,
      detection: found,
      system: fakeSystem(),
      experimental: NO_EXPERIMENTS,
    });
    expect(plan).toMatchObject({ type: 'cli', executable: c.exe, isolation: 'isolated' });
    expect(plan.env.set).toEqual({ [c.variable]: DIR });
    expect(plan.env.unset).toContain(c.credential);

    const shared = c.adapter.buildLaunchPlan({
      profile: profile(c.adapter.id, { storage: { kind: 'app-default' } }),
      dataDirectory: null,
      detection: found,
      system: fakeSystem(),
      experimental: NO_EXPERIMENTS,
    });
    expect(shared.env.set).toEqual({});
    expect(shared.env.unset).toContain(c.variable);
    expect(shared.isolation).toBe('shared');
  });

  it('reports Supported only when nothing can override the profile’s sign-in', () => {
    const evaluate = (p: Profile, env: Record<string, string> = {}, detection = found) =>
      c.adapter.evaluate({
        profile: p,
        dataDirectory: DIR,
        fsState: okFs,
        detection,
        system: fakeSystem({ env: { PATH: '/usr/bin', ...env } }),
        experimental: NO_EXPERIMENTS,
      });
    const ok = evaluate(profile(c.adapter.id));
    expect(ok.state).toBe('Supported');
    expect(ok.summary).toEqual({
      code: 'compat.cli.isolated.summary',
      params: { app: c.adapter.displayName, variable: c.variable, version: c.version },
    });

    const inherited = evaluate(
      profile(c.adapter.id, { launch: { workingDirectory: null, inheritCredentialEnv: true } }),
      { [c.credential]: 'x' },
    );
    expect(inherited.state).toBe('NeedsVerification');

    expect(evaluate(profile(c.adapter.id), {}, { ...found, version: null }).state).toBe(
      'NeedsVerification',
    );
    expect(
      evaluate(profile(c.adapter.id), {}, { ...found, status: 'not-found', executablePath: null })
        .state,
    ).toBe('ApplicationNotFound');
    expect(evaluate(profile(c.adapter.id, { storage: { kind: 'app-default' } })).launch).toEqual({
      available: true,
      isolation: 'shared',
    });
  });
});

describe('Gemini CLI specifics', () => {
  const adapter = createGeminiCliAdapter();
  const evaluate = (env: Record<string, string>) =>
    adapter.evaluate({
      profile: profile('gemini-cli'),
      dataDirectory: DIR,
      fsState: okFs,
      detection: {
        status: 'found',
        executablePath: '/usr/bin/gemini',
        version: '0.63.0',
        source: 'path',
        checkedAt: '',
      },
      system: fakeSystem({ env: { PATH: '/usr/bin', ...env } }),
      experimental: NO_EXPERIMENTS,
    });

  it('needs verification while sign-ins go to the shared keychain entry or a cloud provider', () => {
    expect(evaluate({ GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: 'true' }).state).toBe(
      'NeedsVerification',
    );
    expect(evaluate({ GOOGLE_GENAI_USE_VERTEXAI: 'true' }).state).toBe('NeedsVerification');
    expect(evaluate({ GOOGLE_APPLICATION_CREDENTIALS: '/k.json' }).state).toBe('NeedsVerification');
    expect(evaluate({ GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: 'false' }).state).toBe('Supported');
  });

  it('offers no Verify, because Gemini CLI cannot report its sign-in', () => {
    expect(adapter.supportsVerification).toBe(false);
    expect(evaluate({}).limitations.map((m) => m.code)).toContain(
      'compat.geminiCli.limitation.noStatus',
    );
  });
});

describe('Codex CLI verification', () => {
  const adapter = createCodexCliAdapter();
  const input = (stderr: string, exitCode: number) => ({
    profile: profile('codex-cli'),
    dataDirectory: DIR,
    detection: {
      status: 'found' as const,
      executablePath: '/usr/bin/codex',
      version: '0.162.1',
      source: 'path' as const,
      checkedAt: '',
    },
    system: fakeSystem({
      env: { PATH: '/usr/bin', OPENAI_API_KEY: 'sk-secret' },
      runner: fakeRunner(() => ({ exitCode, stderr })),
    }),
    experimental: NO_EXPERIMENTS,
  });

  it('runs codex login status with the profile folder and reports what Codex says', async () => {
    const i = input('Logged in using ChatGPT\n', 0);
    const report = await adapter.verify(i);
    const call = (i.system.runner as ReturnType<typeof fakeRunner>).calls[0]!;
    expect(call.args).toEqual(['login', 'status']);
    expect(call.env.CODEX_HOME).toBe(DIR);
    expect(call.env.OPENAI_API_KEY).toBeUndefined();
    expect(report).toMatchObject({
      loggedIn: true,
      authMethod: 'ChatGPT',
      expectedConfigDirectory: DIR,
      reportedConfigDirectory: null,
      configDirectoryMatches: null,
      strippedVariables: ['OPENAI_API_KEY'],
    });
    expect(JSON.stringify(report)).not.toContain('sk-secret');
  });

  it('parses signed-out, API-key, and missing-folder outputs', async () => {
    expect((await adapter.verify(input('Not logged in\n', 1))).loggedIn).toBe(false);
    expect(
      parseCodexLoginStatus({
        exitCode: 0,
        stdout: '',
        stderr: 'Logged in using an API key - sk-ab***',
        timedOut: false,
      }),
    ).toEqual({ loggedIn: true, authMethod: 'API key' });
    await expect(
      adapter.verify(
        input(
          'Error loading configuration: CODEX_HOME points to "/x", but that path does not exist',
          1,
        ),
      ),
    ).rejects.toMatchObject({ appError: { code: 'VERIFICATION_FAILED' } });
  });
});

describe('Grok Build specifics', () => {
  const adapter = createGrokBuildAdapter();
  const found: DetectionResult = {
    status: 'found',
    executablePath: '/home/tester/.grok/bin/grok',
    version: '0.1.42',
    source: 'known-location',
    checkedAt: '',
  };
  const evaluate = (env: Record<string, string>) =>
    adapter.evaluate({
      profile: profile('grok-build'),
      dataDirectory: DIR,
      fsState: okFs,
      detection: found,
      system: fakeSystem({ env: { PATH: '/usr/bin', ...env } }),
      experimental: NO_EXPERIMENTS,
    });

  it('finds the installer’s own copy under ~/.grok/bin when grok is not on PATH', async () => {
    const system = fakeSystem({
      env: { PATH: '/usr/bin', HOME: '/home/tester' },
      files: fakeFiles({ '/home/tester/.grok/bin/grok': 'exec' }),
    });
    expect(await adapter.detect(system)).toMatchObject({
      status: 'found',
      executablePath: '/home/tester/.grok/bin/grok',
      source: 'known-location',
    });
  });

  it('always removes GROK_AUTH_PATH, which would move the sign-in out of the profile folder', () => {
    for (const inheritCredentialEnv of [false, true]) {
      const plan = adapter.buildLaunchPlan({
        profile: profile('grok-build', {
          launch: { workingDirectory: null, inheritCredentialEnv },
        }),
        dataDirectory: DIR,
        detection: found,
        system: fakeSystem(),
        experimental: NO_EXPERIMENTS,
      });
      expect(plan.env.set).toEqual({ GROK_HOME: DIR });
      expect(plan.env.unset).toContain('GROK_AUTH_PATH');
      expect(plan.env.unset.includes('XAI_API_KEY')).toBe(!inheritCredentialEnv);
    }
    const shared = adapter.buildLaunchPlan({
      profile: profile('grok-build', { storage: { kind: 'app-default' } }),
      dataDirectory: null,
      detection: found,
      system: fakeSystem(),
      experimental: NO_EXPERIMENTS,
    });
    expect(shared.env.unset).not.toContain('GROK_AUTH_PATH');
  });

  it('needs verification while an external auth provider mints one token for every profile', () => {
    expect(evaluate({ GROK_AUTH_PROVIDER_COMMAND: '/usr/local/bin/sso' }).state).toBe(
      'NeedsVerification',
    );
    expect(evaluate({ GROK_AUTH_PROVIDER_COMMAND: '' }).state).toBe('Supported');
  });

  it('offers no Verify, because Grok cannot report its sign-in from the command line', () => {
    expect(adapter.supportsVerification).toBe(false);
    expect(evaluate({}).limitations.map((m) => m.code)).toEqual(
      expect.arrayContaining([
        'compat.grokBuild.limitation.noStatus',
        'compat.grokBuild.limitation.signInBrowser',
      ]),
    );
  });

  it('uses BROWSER only on Linux, and only with an opener path Grok will not split', () => {
    expect(browserVariableUsable(adapter, 'linux')).toBe(true);
    expect(browserVariableUsable(adapter, 'darwin')).toBe(false);
    expect(browserVariableUsable(adapter, 'win32')).toBe(false);
    expect(browserVariableUsable(adapter, 'linux', '/home/t/.local/state/x/p.browser.sh')).toBe(
      true,
    );
    expect(browserVariableUsable(adapter, 'linux', '/home/t q/.local/state/p.browser.sh')).toBe(
      false,
    );
    expect(browserVariableUsable(adapter, 'linux', '/mnt/a:b/p.browser.sh')).toBe(false);
    expect(browserVariableUsable(createCodexCliAdapter(), 'linux')).toBe(true);
    expect(browserVariableUsable(createGeminiCliAdapter(), 'linux')).toBe(false);
  });
});
