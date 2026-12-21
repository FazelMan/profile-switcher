import { describe, expect, it } from 'vitest';
import { CursorAdapter } from '../../src/main/adapters/cursor';
import type { ProfileFsState } from '../../src/main/adapters/types';
import type { DetectionResult } from '../../src/shared/domain/compatibility';
import type { Profile } from '../../src/shared/domain/profile';
import { fakeFiles, fakeSystem } from '../helpers/fake-system';

const NO_EXPERIMENTS = { claudeDesktopIsolation: false, cursorAgentIsolation: false };
const adapter = new CursorAdapter();
const DIR = '/data/profiles/cursor/work-abc234';
const okFs: ProfileFsState = {
  dataDirectory: 'ok',
  dataDirectoryRecreatable: true,
  workingDirectory: 'not-set',
};
const found: DetectionResult = {
  status: 'found',
  executablePath: '/usr/share/cursor/cursor',
  version: '1.7.52',
  source: 'known-location',
  checkedAt: '',
};

function profile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: 'work-abc234',
    appId: 'cursor',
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

describe('Cursor adapter', () => {
  it('is a desktop app on every supported system, with separate folders by default', () => {
    expect(adapter.kind).toBe('desktop');
    expect(adapter.supportedPlatforms).toEqual(['darwin', 'win32', 'linux']);
    expect(adapter.defaultStorageKind).toBe('managed');
    expect(adapter.supportsWorkingDirectory).toBe(true);
    expect(adapter.supportsVerification).toBe(false);
  });

  it("reserves Cursor's own data folder and ~/.cursor on each system", () => {
    expect(adapter.reservedDirectories(fakeSystem())).toEqual([
      '/home/tester/.config/Cursor',
      '/home/tester/.cursor',
    ]);
    expect(
      adapter.reservedDirectories(
        fakeSystem({ env: { XDG_CONFIG_HOME: '/home/tester/cfg', PATH: '/usr/bin' } }),
      ),
    ).toEqual(['/home/tester/cfg/Cursor', '/home/tester/.cursor']);
    expect(
      adapter.reservedDirectories(fakeSystem({ platform: 'darwin', homeDir: '/Users/t' })),
    ).toEqual(['/Users/t/Library/Application Support/Cursor', '/Users/t/.cursor']);
    expect(
      adapter.reservedDirectories(
        fakeSystem({
          platform: 'win32',
          homeDir: 'C:\\Users\\t',
          env: { APPDATA: 'C:\\Users\\t\\AppData\\Roaming' },
        }),
      ),
    ).toEqual(['C:\\Users\\t\\AppData\\Roaming\\Cursor', 'C:\\Users\\t\\.cursor']);
  });

  it('finds the Linux package binary and reads its version from package.json', async () => {
    const system = fakeSystem({
      files: fakeFiles(
        { '/usr/share/cursor/cursor': 'exec' },
        { '/usr/share/cursor/resources/app/package.json': '{"name":"cursor","version":"1.7.52"}' },
      ),
    });
    expect(await adapter.detect(system)).toMatchObject({
      status: 'found',
      executablePath: '/usr/share/cursor/cursor',
      version: '1.7.52',
    });
  });

  it('finds the newest Cursor AppImage in ~/Applications', async () => {
    const system = fakeSystem({
      files: fakeFiles({
        '/home/tester/Applications': 'dir',
        '/home/tester/Applications/Cursor-1.6.0-x86_64.AppImage': 'exec',
        '/home/tester/Applications/Cursor-1.7.52-x86_64.AppImage': 'exec',
        '/home/tester/Applications/Cursor-9.9.9-x86_64.AppImage': 'file',
        '/home/tester/Applications/Other-2.0.0.AppImage': 'exec',
      }),
    });
    expect(await adapter.detect(system)).toMatchObject({
      status: 'found',
      executablePath: '/home/tester/Applications/Cursor-1.7.52-x86_64.AppImage',
      version: '1.7.52',
    });
    expect((await adapter.detect(fakeSystem())).status).toBe('not-found');
    const downloads = fakeSystem({
      files: fakeFiles({
        '/home/tester/Downloads': 'dir',
        '/home/tester/Downloads/Cursor-9.9.9-x86_64.AppImage': 'exec',
      }),
    });
    expect((await adapter.detect(downloads)).status).toBe('not-found');
  });

  it('finds the macOS bundle and the Windows user install', async () => {
    const mac = fakeSystem({
      platform: 'darwin',
      homeDir: '/Users/t',
      files: fakeFiles(
        { '/Applications/Cursor.app': 'dir' },
        {
          '/Applications/Cursor.app/Contents/Info.plist':
            '<key>CFBundleShortVersionString</key>\n<string>1.7.52</string>',
        },
      ),
    });
    expect(await adapter.detect(mac)).toMatchObject({
      executablePath: '/Applications/Cursor.app',
      version: '1.7.52',
    });
    const exe = 'C:\\Users\\t\\AppData\\Local\\Programs\\cursor\\Cursor.exe';
    const win = fakeSystem({
      platform: 'win32',
      homeDir: 'C:\\Users\\t',
      env: { LOCALAPPDATA: 'C:\\Users\\t\\AppData\\Local' },
      files: fakeFiles(
        { [exe]: 'file' },
        {
          'C:\\Users\\t\\AppData\\Local\\Programs\\cursor\\resources\\app\\package.json':
            '{"version":"1.7.52"}',
        },
      ),
    });
    expect(await adapter.detect(win)).toMatchObject({ executablePath: exe, version: '1.7.52' });
  });

  it('opens a profile with its own data and extensions folders, data folder last as the marker', () => {
    const plan = adapter.buildLaunchPlan({
      profile: profile({
        launch: { workingDirectory: '/home/tester/src/app', inheritCredentialEnv: false },
      }),
      dataDirectory: DIR,
      detection: found,
      system: fakeSystem(),
      experimental: NO_EXPERIMENTS,
    });
    expect(plan).toEqual({
      type: 'desktop',
      target: '/usr/share/cursor/cursor',
      args: [
        `--extensions-dir=${DIR}/extensions`,
        '/home/tester/src/app',
        `--user-data-dir=${DIR}/data`,
      ],
      marker: `--user-data-dir=${DIR}/data`,
      isolation: 'isolated',
    });

    const shared = adapter.buildLaunchPlan({
      profile: profile({ storage: { kind: 'app-default' } }),
      dataDirectory: null,
      detection: found,
      system: fakeSystem(),
      experimental: NO_EXPERIMENTS,
    });
    expect(shared).toMatchObject({ args: [], marker: null, isolation: 'shared' });
    expect(() =>
      adapter.buildLaunchPlan({
        profile: profile(),
        dataDirectory: DIR,
        detection: { ...found, status: 'not-found', executablePath: null },
        system: fakeSystem(),
        experimental: NO_EXPERIMENTS,
      }),
    ).toThrow();
  });

  it('reports what is and is not guaranteed', () => {
    const evaluate = (p: Profile, detection = found, fsState = okFs) =>
      adapter.evaluate({
        profile: p,
        dataDirectory: DIR,
        fsState,
        detection,
        system: fakeSystem(),
        experimental: NO_EXPERIMENTS,
      });
    const ok = evaluate(profile());
    expect(ok.state).toBe('Supported');
    expect(ok.launch).toEqual({ available: true, isolation: 'isolated' });
    expect(ok.limitations.map((m) => m.code)).toEqual(
      expect.arrayContaining([
        'compat.cursor.limitation.signInLocation',
        'compat.cursor.limitation.signInBrowser',
        'compat.cursor.limitation.sharedHome',
      ]),
    );
    expect(evaluate(profile(), { ...found, version: null }).state).toBe('NeedsVerification');
    expect(evaluate(profile({ storage: { kind: 'app-default' } })).launch.isolation).toBe('shared');
    expect(evaluate(profile(), found, { ...okFs, workingDirectory: 'invalid' }).state).toBe(
      'ConfigurationError',
    );
    expect(evaluate(profile(), { ...found, status: 'not-found', executablePath: null }).state).toBe(
      'ApplicationNotFound',
    );
  });
});
