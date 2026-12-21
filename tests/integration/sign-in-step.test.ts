import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultRegistry } from '../../src/main/adapters/registry';
import { Launcher } from '../../src/main/launch/launcher';
import { resolveAppPaths, type AppPaths } from '../../src/main/paths';
import { ProfileService } from '../../src/main/profiles/profile-service';
import { ProcessCloser } from '../../src/main/runtime/process-closer';
import { ProcessTracker } from '../../src/main/runtime/process-tracker';
import { MetadataStore } from '../../src/main/storage/metadata-store';
import type { SystemContext } from '../../src/main/system';
import { createProfileInputSchema, type CreateProfileInput } from '../../src/shared/domain/profile';
import {
  fakeProcesses,
  fakeRunner,
  fakeSpawner,
  nullLogger,
  realFsSystem,
  SIGN_IN_CONFIRMED,
} from '../helpers/fake-system';

const CHROME = '/Applications/Google Chrome.app';
const CLAUDE = '/Applications/Claude.app';
const TERMINAL = '/System/Applications/Utilities/Terminal.app';

let root: string;
let home: string;
let paths: AppPaths;
/** Accounts the stand-in Claude Code reports, by configuration folder. */
let accounts: Map<string, string>;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'ps-sign-in-'));
  home = path.join(root, 'home');
  mkdirSync(path.join(root, 'bin'), { recursive: true });
  mkdirSync(home);
  writeFileSync(path.join(root, 'bin', 'claude'), '#!/bin/sh\n', { mode: 0o755 });
  accounts = new Map();
  paths = resolveAppPaths({
    platform: process.platform,
    homeDir: home,
    env: { PROFILE_SWITCHER_DATA_DIR: path.join(root, 'data') },
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The production service and launcher with macOS rules; only the OS itself is faked. */
async function mac(options: { installed?: string[]; defaultBrowser?: string } = {}) {
  const installed = new Set(options.installed ?? [CHROME, CLAUDE]);
  const processes = fakeProcesses({});
  const quitRequests: number[] = [];
  let pid = 100;
  const runner = fakeRunner((call) => {
    if (call.file === '/usr/bin/plutil')
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          LSHandlers: [
            {
              LSHandlerURLScheme: 'https',
              LSHandlerRoleAll: options.defaultBrowser ?? 'com.google.chrome',
            },
          ],
        }),
      };
    if (call.file === '/usr/bin/open' && call.args.includes(CLAUDE))
      processes.table[pid++] = {
        commandLine: `${CLAUDE}/Contents/MacOS/Claude ${call.args.slice(call.args.indexOf('--args') + 1).join(' ')}`,
      };
    if (call.args.includes('--version')) return { exitCode: 0, stdout: '2.1.354 (Claude Code)' };
    if (call.args.includes('status')) {
      const dir = call.env.CLAUDE_CONFIG_DIR ?? '';
      const email = accounts.get(dir);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ loggedIn: email !== undefined, configDirectory: dir, email }),
      };
    }
    return { exitCode: 0 };
  });
  const base = realFsSystem(home);
  const system: SystemContext = {
    ...base,
    platform: 'darwin',
    env: { PATH: path.join(root, 'bin'), HOME: home },
    runner,
    spawner: fakeSpawner(),
    processes,
    files: {
      ...base.files,
      stat: async (p) =>
        installed.has(p) || p === TERMINAL
          ? { isFile: false, isDirectory: true }
          : p.startsWith('/Applications') || p.startsWith('/System')
            ? null
            : base.files.stat(p),
    },
  };
  const svc = new ProfileService({
    store: new MetadataStore({ filePath: paths.metadataFile, logger: nullLogger }),
    registry: createDefaultRegistry(),
    system,
    paths,
    launcher: new Launcher(system, paths.launchersDir, nullLogger),
    tracker: new ProcessTracker(system, paths.runtimeDir, nullLogger),
    closer: new ProcessCloser({
      requestQuit: async (target) => {
        quitRequests.push(target);
        Reflect.deleteProperty(processes.table, target);
        return true;
      },
      processes,
      logger: nullLogger,
      timeoutMs: 50,
      pollMs: 5,
    }),
    logger: nullLogger,
    randomBytes: (n) => randomBytes(n),
    appInfo: { name: '', version: '', appId: '', electron: '', chrome: '', node: '' },
  });
  await svc.initialize();
  const opened = () =>
    runner.calls.filter((call) => call.file === '/usr/bin/open').map((call) => call.args);
  return { svc, opened, quitRequests, installed };
}

const create = (svc: ProfileService, name: string, overrides: Partial<CreateProfileInput> = {}) =>
  svc.create(
    createProfileInputSchema.parse({
      name,
      appId: 'claude-code',
      color: 'blue',
      storage: { kind: 'managed' },
      ...overrides,
    }),
  );

describe.skipIf(process.platform === 'win32')('the step before a first sign-in', () => {
  it('starts nothing until the user has confirmed it, then asks no more', async () => {
    const { svc, opened } = await mac();
    await create(svc, 'Personal');
    const work = await create(svc, 'Work');
    const outcome = await svc.launch(work);
    expect(outcome).toEqual({
      kind: 'confirm-sign-in',
      step: {
        target: 'app',
        appName: 'Claude Code',
        site: 'claude.ai',
        browser: 'Google Chrome',
        browserUnavailable: null,
        defaultBrowserSupported: true,
        automatic: true,
        otherProfiles: ['Personal'],
        mustClose: [],
        linkReachesAnyInstance: false,
      },
    });
    expect(opened()).toEqual([]);

    expect((await svc.launch(work, SIGN_IN_CONFIRMED)).kind).toBe('launched');
    expect((await svc.launch(work)).kind).toBe('launched');
    // Saved: a restarted Profile Switcher does not ask again.
    const restarted = await mac();
    expect((await restarted.svc.launch(work)).kind).toBe('launched');
  });

  it('opens a separate Chrome window per profile at the account page', async () => {
    const { svc, opened } = await mac();
    const personal = await create(svc, 'Personal');
    const work = await create(svc, 'Work');
    for (const id of [personal, work])
      expect(await svc.openSignInBrowser(id, 'app')).toEqual({ browser: 'Google Chrome' });
    const dir = (id: string) => path.join(paths.profilesRoot, '_browser', id);
    expect(opened()).toEqual(
      [personal, work].map((id) => [
        '-n',
        '-a',
        CHROME,
        '--args',
        `--user-data-dir=${dir(id)}`,
        '--no-first-run',
        '--no-default-browser-check',
        'https://claude.ai/',
      ]),
    );
    expect(statSync(dir(work)).mode & 0o077).toBe(0);
  });

  it('says why when no separate browser is possible, and sees a newly installed one', async () => {
    const { svc, installed } = await mac({ installed: [], defaultBrowser: 'com.apple.safari' });
    const work = await create(svc, 'Work');
    expect(await svc.launch(work)).toMatchObject({
      step: {
        browser: null,
        browserUnavailable: 'not-found',
        defaultBrowserSupported: false,
        automatic: false,
      },
    });
    await expect(svc.openSignInBrowser(work, 'app')).rejects.toMatchObject({
      appError: { code: 'BROWSER_NOT_AVAILABLE' },
    });
    installed.add(CHROME);
    await svc.refreshDetection();
    expect(await svc.launch(work)).toMatchObject({
      step: { browser: 'Google Chrome', defaultBrowserSupported: false },
    });
    await svc.updateSettings({ signInBrowser: 'off' });
    expect(await svc.launch(work)).toMatchObject({
      step: { browser: null, browserUnavailable: 'off' },
    });
  });

  it('is not needed for a profile that uses the application default', async () => {
    const { svc } = await mac();
    const id = await create(svc, 'Default', { storage: { kind: 'app-default' } });
    expect((await svc.launch(id)).kind).toBe('launched');
    await expect(svc.openSignInBrowser(id, 'app')).rejects.toMatchObject({
      appError: { code: 'VALIDATION_FAILED' },
    });
  });

  it('closes other Claude Desktop profiles first: the sign-in link reaches any open window', async () => {
    const { svc, opened, quitRequests } = await mac();
    await svc.updateSettings({
      experimental: { claudeDesktopIsolation: true, cursorAgentIsolation: false },
    });
    const personal = await create(svc, 'Personal');
    const work = await create(svc, 'Work');
    await svc.launch(personal, { target: 'desktop', ...SIGN_IN_CONFIRMED });
    const launches = opened().length;

    const outcome = await svc.launch(work, { target: 'desktop' });
    if (outcome.kind !== 'confirm-sign-in') throw new Error(outcome.kind);
    const { step } = outcome;
    expect(step).toMatchObject({
      target: 'desktop',
      appName: 'Claude Desktop',
      automatic: false,
      linkReachesAnyInstance: true,
      mustClose: [{ profileId: personal, pid: 100 }],
    });
    // Confirming without agreeing to close it is not enough.
    expect((await svc.launch(work, { target: 'desktop', ...SIGN_IN_CONFIRMED })).kind).toBe(
      'confirm-sign-in',
    );
    expect(quitRequests).toEqual([]);
    expect(opened()).toHaveLength(launches);

    const done = await svc.launch(work, {
      target: 'desktop',
      signIn: { closeLaunchIds: step.mustClose.map((instance) => instance.launchId) },
    });
    expect(done).toMatchObject({ kind: 'launched', report: { closedProfileIds: [personal] } });
    expect(quitRequests).toEqual([100]);
    // Once both are signed in, they run side by side.
    expect((await svc.launch(personal, { target: 'desktop' })).kind).toBe('launched');
    expect(quitRequests).toEqual([100]);
  });
});

describe.skipIf(process.platform === 'win32')('verification', () => {
  it('warns when another profile is signed in to the same account', async () => {
    const { svc } = await mac();
    const personal = await create(svc, 'Personal');
    const work = await create(svc, 'Work');
    const dirs = new Map(
      (await svc.snapshot()).profiles.map((p) => [p.id, p.dataDirectory ?? ''] as const),
    );
    accounts.set(dirs.get(personal)!, 'ana@example.com');
    accounts.set(dirs.get(work)!, 'Ana@Example.com');
    expect((await svc.verify(work)).sameAccountProfileIds).toEqual([personal]);
    accounts.set(dirs.get(work)!, 'ana@work.example');
    expect((await svc.verify(work)).sameAccountProfileIds).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('folders of deleted profiles', () => {
  it('are offered again and continued only on explicit choice, with everything in them', async () => {
    const { svc } = await mac();
    const app = async () => (await svc.snapshot()).apps.find((a) => a.id === 'claude-code')!;
    const first = await create(svc, 'Work');
    const dir = path.join((await app()).managedRoot, first);
    writeFileSync(path.join(dir, 'history.jsonl'), 'chat');
    expect((await app()).savedFolders).toEqual([]);
    await svc.delete(first);
    expect((await app()).savedFolders).toEqual([first]);

    const fresh = await create(svc, 'Work');
    expect(fresh).not.toBe(first);
    const again = await create(svc, 'Work again', { storage: { kind: 'managed', reuseId: first } });
    expect(again).toBe(first);
    expect(existsSync(path.join(dir, 'history.jsonl'))).toBe(true);
    expect((await app()).savedFolders).toEqual([]);
  });

  it('refuses folders in use, links, and names that were never offered', async () => {
    const { svc } = await mac();
    const used = await create(svc, 'Work');
    const { managedRoot } = (await svc.snapshot()).apps.find((a) => a.id === 'claude-code')!;
    writeFileSync(path.join(managedRoot, used, 'x'), '');
    mkdirSync(path.join(root, 'outside'));
    writeFileSync(path.join(root, 'outside', 'x'), '');
    symlinkSync(path.join(root, 'outside'), path.join(managedRoot, 'link-abc234'));
    for (const reuseId of [used, 'link-abc234', 'gone-abc234']) {
      await expect(
        create(svc, `Reuse ${reuseId}`, { storage: { kind: 'managed', reuseId } }),
      ).rejects.toMatchObject({ appError: { code: 'SAVED_FOLDER_NOT_AVAILABLE' } });
    }
    expect(
      createProfileInputSchema.safeParse({
        name: 'X',
        appId: 'claude-code',
        color: 'blue',
        storage: { kind: 'managed', reuseId: '../../etc' },
      }).success,
    ).toBe(false);
  });
});
