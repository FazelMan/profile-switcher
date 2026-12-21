import { AppFailure } from '@shared/domain/errors';
import { msg, type Message } from '@shared/domain/messages';
import type { CompatibilityReport, DetectionResult } from '@shared/domain/compatibility';
import { isCleanAbsolutePath, pathApiFor } from '../platform';
import type { SystemContext } from '../system';
import { parseVersion, systemEnv } from './detection';
import type { AppAdapter, DesktopLaunchPlan, EvaluationInput, LaunchPlanInput } from './types';

export const CURSOR_ID = 'cursor';

/** Subfolders of a profile's folder: Cursor's user data, and its extensions. */
export const CURSOR_DATA_SUBDIR = 'data';
export const CURSOR_EXTENSIONS_SUBDIR = 'extensions';

const APPIMAGE_NAME = /^cursor[-_. ]?(\d+\.\d+\.\d+)?.*\.appimage$/i;

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const pb = b.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * The Cursor editor.
 *
 * Mechanism: Cursor's own command-line options `--user-data-dir` and
 * `--extensions-dir`, inherited from VS Code, whose help text says
 * `--user-data-dir` "can be used to open multiple distinct instances". Each
 * profile gets `<folder>/data` for Cursor's settings, state, and stored
 * sign-in, and `<folder>/extensions` for its extensions (by default those
 * live in `~/.cursor/extensions`, shared by every instance). An instance with
 * another data folder is a separate process, so profiles run side by side.
 *
 * Cursor does not document where the account sign-in is kept; it is in the
 * data folder's application state, which is why separate data folders keep
 * separate accounts. The compatibility notes say so, and Profile Switcher
 * never reads, writes, or copies anything inside either folder.
 *
 * The final argument, `--user-data-dir=<folder>/data`, identifies the
 * profile's main process for tracking.
 */
export class CursorAdapter implements AppAdapter {
  readonly id = CURSOR_ID;
  readonly displayName = 'Cursor';
  readonly kind = 'desktop' as const;
  readonly supportedPlatforms = ['darwin', 'win32', 'linux'] as const;
  readonly storageKinds = ['managed', 'custom', 'app-default'] as const;
  readonly defaultStorageKind = 'managed' as const;
  readonly isolationDocumented = true;
  readonly mechanism = msg('mechanism.cursor');
  readonly supportsWorkingDirectory = true;
  readonly supportsVerification = false;
  readonly supportsCopyCommand = false;
  readonly accountUrl = 'https://cursor.com/dashboard';

  reservedDirectories(system: SystemContext): string[] {
    const p = pathApiFor(system.platform);
    const home = system.homeDir;
    const shared = p.join(home, '.cursor');
    if (system.platform === 'darwin')
      return [p.join(home, 'Library', 'Application Support', 'Cursor'), shared];
    if (system.platform === 'win32') {
      const appData = systemEnv(system, 'APPDATA') ?? p.join(home, 'AppData', 'Roaming');
      return [p.join(appData, 'Cursor'), shared];
    }
    const xdg = systemEnv(system, 'XDG_CONFIG_HOME');
    const config = xdg && isCleanAbsolutePath(xdg, 'linux') ? xdg : p.join(home, '.config');
    return [p.join(config, 'Cursor'), shared];
  }

  private installCandidates(system: SystemContext): string[] {
    const p = pathApiFor(system.platform);
    const home = system.homeDir;
    if (system.platform === 'darwin') {
      return ['/Applications/Cursor.app', p.join(home, 'Applications', 'Cursor.app')];
    }
    if (system.platform === 'win32') {
      const local = systemEnv(system, 'LOCALAPPDATA') ?? p.join(home, 'AppData', 'Local');
      const programFiles = systemEnv(system, 'ProgramFiles') ?? 'C:\\Program Files';
      return [
        p.join(local, 'Programs', 'cursor', 'Cursor.exe'),
        p.join(programFiles, 'cursor', 'Cursor.exe'),
        p.join(programFiles, 'Cursor', 'Cursor.exe'),
      ];
    }
    // The application binary itself, not the `bin/cursor` launcher script:
    // started directly, its process carries the profile's marker argument.
    return [
      '/usr/share/cursor/cursor',
      '/opt/Cursor/cursor',
      '/opt/cursor/cursor',
      p.join(home, '.local', 'share', 'cursor', 'cursor'),
    ];
  }

  /**
   * Folders where Linux users usually keep a Cursor AppImage. Not Downloads:
   * files land there from the browser and from unpacked archives (which keep
   * the executable bit), and the newest-looking name would be started.
   */
  private appImageFolders(system: SystemContext): string[] {
    const p = pathApiFor('linux');
    const home = system.homeDir;
    return [
      p.join(home, 'Applications'),
      p.join(home, 'AppImages'),
      p.join(home, '.local', 'bin'),
      '/opt',
    ];
  }

  private async findAppImage(
    system: SystemContext,
  ): Promise<{ path: string; version: string | null } | null> {
    const p = pathApiFor('linux');
    for (const folder of this.appImageFolders(system)) {
      const entries = (await system.files.listDirectory(folder)) ?? [];
      const images: { path: string; version: string | null }[] = [];
      for (const entry of entries) {
        const match = APPIMAGE_NAME.exec(entry);
        if (!match) continue;
        const candidate = p.join(folder, entry);
        if (!isCleanAbsolutePath(candidate, 'linux')) continue;
        const stat = await system.files.stat(candidate);
        if (!stat?.isFile || !(await system.files.isExecutable(candidate))) continue;
        images.push({ path: candidate, version: match[1] ?? null });
      }
      if (images.length === 0) continue;
      images.sort((a, b) => compareVersions(a.version ?? '0', b.version ?? '0'));
      return images.at(-1) ?? null;
    }
    return null;
  }

  private async packageVersion(system: SystemContext, installDir: string): Promise<string | null> {
    const p = pathApiFor(system.platform);
    const text = await system.files.readTextFile(
      p.join(installDir, 'resources', 'app', 'package.json'),
      256 * 1024,
    );
    if (!text) return null;
    try {
      const version = (JSON.parse(text) as { version?: unknown }).version;
      return typeof version === 'string' ? parseVersion(version) : null;
    } catch {
      return null;
    }
  }

  async detect(system: SystemContext): Promise<DetectionResult> {
    const checkedAt = new Date().toISOString();
    if (!(this.supportedPlatforms as readonly string[]).includes(system.platform)) {
      return {
        status: 'unsupported-platform',
        executablePath: null,
        version: null,
        source: null,
        checkedAt,
      };
    }
    const p = pathApiFor(system.platform);
    for (const candidate of this.installCandidates(system)) {
      if (!isCleanAbsolutePath(candidate, system.platform)) continue;
      const stat = await system.files.stat(candidate);
      if (system.platform === 'darwin') {
        if (!stat?.isDirectory) continue;
        const plist = await system.files.readTextFile(
          p.join(candidate, 'Contents', 'Info.plist'),
          64 * 1024,
        );
        const match = plist
          ? /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)
          : null;
        return {
          status: 'found',
          executablePath: candidate,
          version: match?.[1] ? parseVersion(match[1]) : null,
          source: 'known-location',
          checkedAt,
        };
      }
      if (!stat?.isFile) continue;
      if (system.platform === 'linux' && !(await system.files.isExecutable(candidate))) continue;
      return {
        status: 'found',
        executablePath: candidate,
        version: await this.packageVersion(system, p.dirname(candidate)),
        source: 'known-location',
        checkedAt,
      };
    }
    if (system.platform === 'linux') {
      const image = await this.findAppImage(system);
      if (image) {
        return {
          status: 'found',
          executablePath: image.path,
          version: image.version,
          source: 'known-location',
          checkedAt,
        };
      }
    }
    return { status: 'not-found', executablePath: null, version: null, source: null, checkedAt };
  }

  evaluate({ profile, fsState, detection }: EvaluationInput): CompatibilityReport {
    const app = this.displayName;
    const isolatedStorage = profile.storage.kind !== 'app-default';
    const isolation = isolatedStorage ? ('isolated' as const) : ('shared' as const);

    if (detection.status === 'unsupported-platform') {
      return {
        state: 'Unsupported',
        launch: { available: false, isolation },
        summary: msg('compat.unsupportedPlatform.summary', { app }),
        guarantees: [],
        limitations: [],
        guidance: [],
      };
    }

    const configErrors: Message[] = [];
    if (fsState.dataDirectory === 'missing' && !fsState.dataDirectoryRecreatable)
      configErrors.push(msg('compat.configError.directoryMissing'));
    if (fsState.dataDirectory === 'not-directory')
      configErrors.push(msg('compat.configError.directoryNotDirectory'));
    if (fsState.workingDirectory === 'invalid')
      configErrors.push(msg('compat.configError.workingDirectoryMissing'));
    if (configErrors.length > 0) {
      return {
        state: 'ConfigurationError',
        launch: { available: false, isolation },
        summary: configErrors[0] as Message,
        guarantees: [],
        limitations: configErrors.slice(1),
        guidance: [
          fsState.workingDirectory === 'invalid'
            ? msg('compat.guidance.editWorkingDirectory')
            : msg('compat.guidance.recreateProfile'),
        ],
      };
    }

    if (detection.status === 'not-found') {
      return {
        state: 'ApplicationNotFound',
        launch: { available: false, isolation },
        summary: msg('compat.appNotFound.summary', { app }),
        guarantees: [],
        limitations: [],
        guidance: [msg('compat.cursor.guidance.install'), msg('compat.guidance.refreshDetection')],
      };
    }

    const sharedLimitations: Message[] = [
      msg('compat.cli.limitation.projectFiles', { files: '.cursor/, AGENTS.md' }),
      msg('compat.cli.limitation.entitlements'),
    ];

    if (!isolatedStorage) {
      return {
        state: 'Supported',
        launch: { available: true, isolation: 'shared' },
        summary: msg('compat.cursor.shared.summary'),
        guarantees: [],
        limitations: [msg('compat.cursor.shared.limitation'), ...sharedLimitations],
        guidance: [],
      };
    }

    const guarantees = [
      msg('compat.cursor.guarantee.folders'),
      msg('compat.cursor.guarantee.concurrent'),
      msg('compat.cursor.guarantee.untouched'),
    ];
    const limitations = [
      msg('compat.cursor.limitation.signInLocation'),
      msg('compat.cursor.limitation.signInBrowser'),
      msg('compat.cursor.limitation.sharedHome'),
      ...sharedLimitations,
    ];
    const guidance = [msg('compat.cursor.guidance.signIn'), msg('compat.cursor.guidance.check')];
    if (detection.version === null) {
      return {
        state: 'NeedsVerification',
        launch: { available: true, isolation },
        summary: msg('compat.cli.versionUnknown.summary', { app }),
        guarantees,
        limitations,
        guidance,
      };
    }
    return {
      state: 'Supported',
      launch: { available: true, isolation },
      summary: msg('compat.cursor.isolated.summary', { version: detection.version }),
      guarantees,
      limitations,
      guidance,
    };
  }

  buildLaunchPlan({
    profile,
    dataDirectory,
    detection,
    system,
  }: LaunchPlanInput): DesktopLaunchPlan {
    if (detection.status === 'unsupported-platform') {
      throw new AppFailure('APP_UNSUPPORTED_PLATFORM', { app: this.displayName });
    }
    if (detection.status !== 'found' || !detection.executablePath) {
      throw new AppFailure('APP_NOT_FOUND', { app: this.displayName });
    }
    const folder = profile.launch.workingDirectory;
    const open = folder && isCleanAbsolutePath(folder, system.platform) ? [folder] : [];
    if (profile.storage.kind === 'app-default') {
      return {
        type: 'desktop',
        target: detection.executablePath,
        args: open,
        marker: null,
        isolation: 'shared',
      };
    }
    if (!dataDirectory || !isCleanAbsolutePath(dataDirectory, system.platform)) {
      throw new AppFailure('DIRECTORY_MISSING');
    }
    const p = pathApiFor(system.platform);
    const marker = `--user-data-dir=${p.join(dataDirectory, CURSOR_DATA_SUBDIR)}`;
    return {
      type: 'desktop',
      target: detection.executablePath,
      args: [
        `--extensions-dir=${p.join(dataDirectory, CURSOR_EXTENSIONS_SUBDIR)}`,
        ...open,
        marker,
      ],
      marker,
      isolation: 'isolated',
    };
  }
}
