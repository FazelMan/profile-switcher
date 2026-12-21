import { describe, expect, it } from 'vitest';
import {
  CURSOR_AGENT_CREDENTIAL_VARS,
  CursorAgentAdapter,
  parseCursorAgentStatus,
} from '../../src/main/adapters/cursor-agent';
import { experimentalFor } from '../../src/main/adapters/types';
import type { DetectionResult } from '../../src/shared/domain/compatibility';
import type { Profile } from '../../src/shared/domain/profile';
import { fakeFiles, fakeRunner, fakeSystem } from '../helpers/fake-system';

const adapter = new CursorAgentAdapter();
const DIR = '/data/profiles/cursor-agent/work-abc234';
const AUTH = `${DIR}/config/cursor/auth.json`;
const ON = { claudeDesktopIsolation: false, cursorAgentIsolation: true };
const OFF = { claudeDesktopIsolation: false, cursorAgentIsolation: false };
const found: DetectionResult = {
  status: 'found',
  executablePath: '/home/tester/.local/bin/cursor-agent',
  version: '2026.12.15-99da7c2',
  source: 'known-location',
  checkedAt: '',
};

function profile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: 'work-abc234',
    appId: 'cursor-agent',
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
const input = (over: Partial<Parameters<typeof adapter.buildLaunchPlan>[0]> = {}) => ({
  profile: profile(),
  dataDirectory: DIR as string | null,
  detection: found,
  system: fakeSystem(),
  experimental: ON,
  ...over,
});
const evaluate = (over: Parameters<typeof input>[0] = {}) =>
  adapter.evaluate({
    ...input(over),
    fsState: {
      dataDirectory: 'ok',
      dataDirectoryRecreatable: true,
      workingDirectory: 'not-set',
    },
  });

describe('Cursor Agent CLI adapter', () => {
  it('keeps the sign-in in the profile folder: file store, and the folder it really follows', () => {
    const plan = adapter.buildLaunchPlan(input());
    expect(plan.isolation).toBe('experimental');
    expect(plan.env.set).toEqual({
      AGENT_CLI_CREDENTIAL_STORE: 'file',
      XDG_CONFIG_HOME: `${DIR}/config`,
      CURSOR_CONFIG_DIR: `${DIR}/cursor`,
      CURSOR_DATA_DIR: `${DIR}/cursor`,
      NO_OPEN_BROWSER: '1',
    });
    expect(plan.env.unset).toEqual([...CURSOR_AGENT_CREDENTIAL_VARS]);
  });

  it('starts the shared default without any of those settings', () => {
    const plan = adapter.buildLaunchPlan(
      input({ profile: profile({ storage: { kind: 'app-default' } }), dataDirectory: null }),
    );
    expect(plan.isolation).toBe('shared');
    expect(plan.env.set).toEqual({});
    expect(plan.env.unset).toEqual(
      expect.arrayContaining(['CURSOR_CONFIG_DIR', 'AGENT_CLI_CREDENTIAL_STORE']),
    );
    expect(plan.env.unset).not.toContain('XDG_CONFIG_HOME');
  });

  it('offers own folders only on Linux and only when turned on; never a shared launch instead', () => {
    expect(experimentalFor(adapter, 'linux')).toBeDefined();
    expect(experimentalFor(adapter, 'darwin')).toBeUndefined();
    expect(experimentalFor(adapter, 'win32')).toBeUndefined();
    const refused = [
      input({ experimental: OFF }),
      input({ system: fakeSystem({ platform: 'darwin' }) }),
    ];
    for (const over of refused) {
      expect(evaluate(over)).toMatchObject({ state: 'Unsupported', launch: { available: false } });
      expect(() => adapter.buildLaunchPlan(over)).toThrow();
    }
    expect(evaluate().state).toBe('NeedsVerification');
    const checked = profile({ manualCheck: { at: '', appVersion: found.version } });
    expect(evaluate({ profile: checked }).state).toBe('Supported');
  });

  it('verifies with the CLI and notices a sign-in that did not come from the profile folder', async () => {
    const status = { isAuthenticated: true, userInfo: { email: 'ana@example.com' } };
    const runner = fakeRunner(() => ({ exitCode: 0, stdout: JSON.stringify(status) }));
    const own = await adapter.verify(
      input({ system: fakeSystem({ runner, files: fakeFiles({ [AUTH]: 'file' }) }) }),
    );
    expect(runner.calls[0]?.args).toEqual(['status', '--format', 'json']);
    expect(own).toMatchObject({
      loggedIn: true,
      configDirectoryMatches: true,
      account: { email: 'ana@example.com' },
    });
    const shared = await adapter.verify(input({ system: fakeSystem({ runner }) }));
    expect(shared).toMatchObject({ loggedIn: true, configDirectoryMatches: false });
  });

  it('parses the real status output', () => {
    const result = { exitCode: 0, stderr: '', timedOut: false };
    expect(
      parseCursorAgentStatus({
        ...result,
        stdout:
          '{ "status": "unauthenticated", "isAuthenticated": false, "message": "Not logged in" }',
      }),
    ).toEqual({ loggedIn: false, email: null, team: null });
    expect(parseCursorAgentStatus({ ...result, stdout: 'Not logged in' })).toBeNull();
  });
});
