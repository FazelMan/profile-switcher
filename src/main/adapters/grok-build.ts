import { msg } from '@shared/domain/messages';
import { pathApiFor } from '../platform';
import type { SystemContext } from '../system';
import { systemEnv } from './detection';
import { EnvHomeCliAdapter } from './env-home-cli';

export const GROK_BUILD_ID = 'grok-build';

/**
 * xAI's Grok Build, the terminal coding agent started with `grok` (formerly
 * called Grok CLI).
 *
 * Mechanism: `GROK_HOME`, documented by xAI as the override for Grok's
 * configuration folder (default `~/.grok`). The browser sign-in (SpaceXAI
 * OAuth, OIDC, or device code) is stored in `$GROK_HOME/auth.json`, together
 * with config.toml, sessions, memory, skills, and MCP credentials. Checked
 * against the xai-org/grok-build source: no OS keychain is used, and only
 * `GROK_AUTH_PATH` moves auth.json elsewhere, so that variable is removed
 * from every launch with a profile folder.
 *
 * `XAI_API_KEY` is a fallback key used when no session token is stored; it
 * is removed by default like other credential variables. An external auth
 * provider (`GROK_AUTH_PROVIDER_COMMAND`) mints the same token for every
 * profile, so profiles are marked Needs verification while it is set.
 *
 * Sign-in pages are opened with Rust's webbrowser crate, which reads BROWSER
 * on Linux (splitting it at whitespace and ':') but not on macOS. Grok has
 * no command that reports the sign-in without starting a session, so Verify
 * is not offered.
 */
function knownLocations(system: SystemContext): string[] {
  const p = pathApiFor(system.platform);
  const home = system.homeDir;
  if (system.platform === 'win32') {
    const profile = systemEnv(system, 'USERPROFILE') ?? home;
    const local = systemEnv(system, 'LOCALAPPDATA') ?? p.join(home, 'AppData', 'Local');
    return [
      p.join(profile, '.grok', 'bin', 'grok.exe'),
      p.join(local, 'Microsoft', 'WinGet', 'Links', 'grok.exe'),
    ];
  }
  return [
    p.join(home, '.grok', 'bin', 'grok'),
    p.join(home, '.local', 'bin', 'grok'),
    '/opt/homebrew/bin/grok',
    '/usr/local/bin/grok',
    '/usr/bin/grok',
  ];
}

export function createGrokBuildAdapter(): EnvHomeCliAdapter {
  return new EnvHomeCliAdapter({
    id: GROK_BUILD_ID,
    displayName: 'Grok Build',
    executableName: 'grok',
    homeVariable: 'GROK_HOME',
    reservedDirectories: (system) => [pathApiFor(system.platform).join(system.homeDir, '.grok')],
    knownLocations,
    credentialVariables: ['XAI_API_KEY'],
    providerVariables: [{ name: 'GROK_AUTH_PROVIDER_COMMAND', active: 'non-empty' }],
    locationVariables: ['GROK_AUTH_PATH'],
    honorsBrowserVariable: { platforms: ['linux'], splitsValue: true },
    accountUrl: 'https://grok.com/',
    mechanism: msg('mechanism.grokBuild'),
    projectFiles: 'AGENTS.md, .grok/',
    messages: {
      credentials: msg('compat.grokBuild.guarantee.credentials'),
      signIn: msg('compat.grokBuild.guidance.signIn'),
      extraLimitations: [
        msg('compat.grokBuild.limitation.signInBrowser'),
        msg('compat.grokBuild.limitation.noStatus'),
      ],
    },
  });
}
