import { quotePosix } from './launch/quoting';
import { isCleanAbsolutePath, pathApiFor } from './platform';
import type { SystemContext } from './system';
import { findExecutable, systemEnv } from './adapters/detection';

/**
 * Separate browser profiles for signing in.
 *
 * Claude Code signs in through the browser, and the sign-in page approves
 * whichever claude.ai account that browser is signed in to. If every profile
 * uses the same browser profile, signing a second profile in to a different
 * account means signing out of the first account in the browser.
 *
 * Profile Switcher therefore gives each profile its own browser profile (a
 * separate data folder for the user's browser) and points the conventional
 * `BROWSER` variable (which Claude Code reads to open links, per its source)
 * at a small per-profile opener, so links the
 * application opens — including its sign-in page — open in that profile's own
 * browser window. Profile Switcher never reads the browser folder.
 *
 * Applications that ignore BROWSER (and every application on Windows, where
 * a command file in BROWSER is not run) open their page in the default
 * browser. For those, Profile Switcher opens the profile's own browser window
 * itself before the first sign-in, and the user signs in there.
 *
 * Supported: Chromium-based browsers (`--user-data-dir`, a documented
 * Chromium switch) and Firefox (`-profile <dir>`) on macOS, Windows, and
 * Linux. Safari cannot be started with a separate profile from the command
 * line.
 */

export type BrowserFamily = 'chromium' | 'firefox';

export interface BrowserCandidate {
  id: string;
  name: string;
  family: BrowserFamily;
  /** macOS bundle identifier (lower case). */
  bundleId: string;
  /** macOS application name in /Applications. */
  macApp: string;
  /** Linux executable names, most specific first. */
  linuxExecutables: string[];
  /** Linux .desktop file names. */
  linuxDesktop: string[];
  /** Windows executable, relative to Program Files or the local application data folder. */
  windowsPath: string[];
  /** Start of the Windows ProgId registered for https links. */
  windowsProgId: string;
}

export const BROWSERS: readonly BrowserCandidate[] = [
  {
    id: 'chrome',
    name: 'Google Chrome',
    family: 'chromium',
    bundleId: 'com.google.chrome',
    macApp: 'Google Chrome.app',
    linuxExecutables: ['google-chrome-stable', 'google-chrome'],
    linuxDesktop: ['google-chrome.desktop'],
    windowsPath: ['Google', 'Chrome', 'Application', 'chrome.exe'],
    windowsProgId: 'ChromeHTML',
  },
  {
    id: 'edge',
    name: 'Microsoft Edge',
    family: 'chromium',
    bundleId: 'com.microsoft.edgemac',
    macApp: 'Microsoft Edge.app',
    linuxExecutables: ['microsoft-edge-stable', 'microsoft-edge'],
    linuxDesktop: ['microsoft-edge.desktop'],
    windowsPath: ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
    windowsProgId: 'MSEdgeHTM',
  },
  {
    id: 'brave',
    name: 'Brave',
    family: 'chromium',
    bundleId: 'com.brave.browser',
    macApp: 'Brave Browser.app',
    linuxExecutables: ['brave-browser', 'brave'],
    linuxDesktop: ['brave-browser.desktop'],
    windowsPath: ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'],
    windowsProgId: 'BraveHTML',
  },
  {
    id: 'chromium',
    name: 'Chromium',
    family: 'chromium',
    bundleId: 'org.chromium.chromium',
    macApp: 'Chromium.app',
    linuxExecutables: ['chromium', 'chromium-browser'],
    linuxDesktop: ['chromium.desktop', 'chromium-browser.desktop'],
    windowsPath: ['Chromium', 'Application', 'chrome.exe'],
    windowsProgId: 'ChromiumHTM',
  },
  {
    id: 'vivaldi',
    name: 'Vivaldi',
    family: 'chromium',
    bundleId: 'com.vivaldi.vivaldi',
    macApp: 'Vivaldi.app',
    linuxExecutables: ['vivaldi-stable', 'vivaldi'],
    linuxDesktop: ['vivaldi-stable.desktop'],
    windowsPath: ['Vivaldi', 'Application', 'vivaldi.exe'],
    windowsProgId: 'VivaldiHTM',
  },
  {
    id: 'firefox',
    name: 'Firefox',
    family: 'firefox',
    bundleId: 'org.mozilla.firefox',
    macApp: 'Firefox.app',
    linuxExecutables: ['firefox'],
    linuxDesktop: ['firefox.desktop', 'firefox-esr.desktop'],
    windowsPath: ['Mozilla Firefox', 'firefox.exe'],
    windowsProgId: 'FirefoxURL',
  },
];

export const BROWSER_IDS = BROWSERS.map((b) => b.id);

export interface InstalledBrowser {
  id: string;
  name: string;
  family: BrowserFamily;
  /** App bundle (macOS) or executable (Windows, Linux). */
  path: string;
}

/** Supported browsers found on this computer, in BROWSERS order. */
export async function detectBrowsers(system: SystemContext): Promise<InstalledBrowser[]> {
  const found: InstalledBrowser[] = [];
  if (system.platform === 'darwin') {
    const p = pathApiFor('darwin');
    for (const browser of BROWSERS) {
      for (const dir of ['/Applications', p.join(system.homeDir, 'Applications')]) {
        const bundle = p.join(dir, browser.macApp);
        if ((await system.files.stat(bundle))?.isDirectory) {
          found.push({ id: browser.id, name: browser.name, family: browser.family, path: bundle });
          break;
        }
      }
    }
  } else if (system.platform === 'linux') {
    for (const browser of BROWSERS) {
      for (const exe of browser.linuxExecutables) {
        const match = await findExecutable(system, exe, []);
        if (match) {
          found.push({
            id: browser.id,
            name: browser.name,
            family: browser.family,
            path: match.path,
          });
          break;
        }
      }
    }
  } else if (system.platform === 'win32') {
    const p = pathApiFor('win32');
    const roots = [
      systemEnv(system, 'ProgramFiles') ?? 'C:\\Program Files',
      systemEnv(system, 'ProgramFiles(x86)') ?? 'C:\\Program Files (x86)',
      systemEnv(system, 'LOCALAPPDATA') ?? p.join(system.homeDir, 'AppData', 'Local'),
    ].filter((root) => isCleanAbsolutePath(root, 'win32'));
    for (const browser of BROWSERS) {
      for (const root of roots) {
        const candidate = p.join(root, ...browser.windowsPath);
        if ((await system.files.stat(candidate))?.isFile) {
          found.push({
            id: browser.id,
            name: browser.name,
            family: browser.family,
            path: candidate,
          });
          break;
        }
      }
    }
  }
  return found;
}

/** Reads the ProgId from `reg query … /v ProgId` output and matches it to a supported browser. */
export function parseWindowsDefaultBrowser(output: string): string | null {
  const progId = /^\s*ProgId\s+REG_SZ\s+(\S+)\s*$/im.exec(output)?.[1]?.toLowerCase();
  if (!progId) return null;
  return BROWSERS.find((b) => progId.startsWith(b.windowsProgId.toLowerCase()))?.id ?? null;
}

/** Reads the https handler bundle ID from macOS LaunchServices (`plutil` JSON). */
export function parseMacDefaultBrowser(json: string): string | null {
  try {
    const data = JSON.parse(json) as { LSHandlers?: Array<Record<string, unknown>> };
    const handler = (data.LSHandlers ?? []).find(
      (h) => h.LSHandlerURLScheme === 'https' || h.LSHandlerURLScheme === 'http',
    );
    const role = handler?.LSHandlerRoleAll;
    return typeof role === 'string' ? role.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** The supported browser that is the OS default, or null (unsupported default or unknown). */
export async function defaultBrowserId(system: SystemContext): Promise<string | null> {
  if (system.platform === 'darwin') {
    const plist = pathApiFor('darwin').join(
      system.homeDir,
      'Library',
      'Preferences',
      'com.apple.LaunchServices',
      'com.apple.launchservices.secure.plist',
    );
    const result = await system.runner.run(
      '/usr/bin/plutil',
      ['-convert', 'json', '-o', '-', plist],
      { env: {}, timeoutMs: 5000, maxOutputBytes: 1024 * 1024 },
    );
    if (result.exitCode !== 0) return null;
    const bundleId = parseMacDefaultBrowser(result.stdout);
    return BROWSERS.find((b) => b.bundleId === bundleId)?.id ?? null;
  }
  if (system.platform === 'linux') {
    const match = await findExecutable(system, 'xdg-settings', []);
    if (!match) return null;
    const result = await system.runner.run(match.path, ['get', 'default-web-browser'], {
      env: { PATH: '/usr/bin:/bin', HOME: system.homeDir },
      timeoutMs: 5000,
      maxOutputBytes: 4096,
    });
    const desktop = result.stdout.trim();
    return BROWSERS.find((b) => b.linuxDesktop.includes(desktop))?.id ?? null;
  }
  if (system.platform === 'win32') {
    const p = pathApiFor('win32');
    const root = systemEnv(system, 'SystemRoot') ?? 'C:\\Windows';
    if (!isCleanAbsolutePath(root, 'win32')) return null;
    const result = await system.runner.run(
      p.join(root, 'System32', 'reg.exe'),
      [
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice',
        '/v',
        'ProgId',
      ],
      { env: { SystemRoot: root }, timeoutMs: 5000, maxOutputBytes: 4096 },
    );
    return result.exitCode === 0 ? parseWindowsDefaultBrowser(result.stdout) : null;
  }
  return null;
}

/**
 * The browser to use for a setting value: a specific browser if installed;
 * for `auto`, the OS default if supported, otherwise the first installed
 * supported browser.
 */
export function chooseBrowser(
  setting: string,
  installed: readonly InstalledBrowser[],
  defaultId: string | null,
): InstalledBrowser | null {
  if (setting === 'off') return null;
  if (setting !== 'auto') return installed.find((b) => b.id === setting) ?? null;
  return installed.find((b) => b.id === defaultId) ?? installed[0] ?? null;
}

/** Arguments that make `browser` use only the given profile folder. */
export function browserProfileArguments(
  browser: InstalledBrowser,
  profileDir: string,
  platform: NodeJS.Platform,
): string[] {
  if (!isCleanAbsolutePath(profileDir, platform) || !isCleanAbsolutePath(browser.path, platform)) {
    throw new Error('browser profile paths must be absolute');
  }
  return browser.family === 'chromium'
    ? [`--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check']
    : ['-profile', profileDir];
}

/**
 * A POSIX shell script that opens its first argument in `browser` with the
 * given profile folder. Every value is single-quoted; the URL arrives as "$1"
 * and is never interpolated.
 */
export function buildBrowserOpener(
  browser: InstalledBrowser,
  profileDir: string,
  platform: NodeJS.Platform,
): string {
  const profileArgs = browserProfileArguments(browser, profileDir, platform);
  const command =
    platform === 'darwin'
      ? ['/usr/bin/open', '-na', browser.path, '--args', ...profileArgs]
      : [browser.path, ...profileArgs];
  return [
    '#!/bin/sh',
    "# Generated by Profile Switcher: opens a link in this profile's own browser profile.",
    `exec ${command.map(quotePosix).join(' ')} "$1"`,
    '',
  ].join('\n');
}
