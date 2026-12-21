import { AppFailure } from '@shared/domain/errors';
import { msg, type Message } from '@shared/domain/messages';
import type {
  CommandShell,
  CompatibilityReport,
  DetectionResult,
} from '@shared/domain/compatibility';
import type { VerificationReport } from '@shared/ipc';
import { applyEnvChanges, presentVariables, type EnvChanges } from '../launch/environment';
import { isCleanAbsolutePath, isSupportedPlatform, pathApiFor } from '../platform';
import type { RunResult, SystemContext } from '../system';
import { findExecutable, parseVersion, systemEnv } from './detection';
import { invocation } from './env-home-cli';
import type {
  AppAdapter,
  CliLaunchPlan,
  DetectContext,
  EvaluationInput,
  ExperimentalIsolation,
  LaunchPlanInput,
} from './types';

export const CURSOR_AGENT_ID = 'cursor-agent';

const VERSION_TIMEOUT_MS = 15_000;
const VERIFY_TIMEOUT_MS = 30_000;

/**
 * Every variable the CLI treats as a credential (from its own list, version
 * 2026.12.15). It hides the same ones from the commands it runs.
 */
export const CURSOR_AGENT_CREDENTIAL_VARS = [
  'CURSOR_API_KEY',
  'CURSOR_API_KEY_FILE',
  'CURSOR_AUTH_TOKEN',
  'CURSOR_AUTH_TOKEN_FILE',
  'CURSOR_REFRESH_TOKEN',
  'CURSOR_SERVICE_ACCOUNT_KEY',
  'GROK_BUILD_API_KEY',
  'GROK_BUILD_API_KEY_FILE',
  'GROK_BUILD_AUTH_TOKEN',
  'GROK_BUILD_AUTH_TOKEN_FILE',
  'GROK_BUILD_SERVICE_ACCOUNT_KEY',
] as const;

/** Set by Profile Switcher for a profile's own folder; removed for the application default. */
const ISOLATION_VARS = [
  'AGENT_CLI_CREDENTIAL_STORE',
  'CURSOR_CONFIG_DIR',
  'CURSOR_DATA_DIR',
] as const;

/** Where the CLI keeps the sign-in of a profile folder on Linux. */
export function cursorAgentAuthFile(system: SystemContext, dataDirectory: string): string {
  return pathApiFor(system.platform).join(dataDirectory, 'config', 'cursor', 'auth.json');
}

function isolationVariables(system: SystemContext, directory: string): Record<string, string> {
  const p = pathApiFor(system.platform);
  return {
    // Without this the CLI prefers the desktop keyring, one entry for every folder.
    AGENT_CLI_CREDENTIAL_STORE: 'file',
    // The sign-in file is $XDG_CONFIG_HOME/cursor/auth.json; CURSOR_CONFIG_DIR does not move it.
    XDG_CONFIG_HOME: p.join(directory, 'config'),
    CURSOR_CONFIG_DIR: p.join(directory, 'cursor'),
    CURSOR_DATA_DIR: p.join(directory, 'cursor'),
    // The CLI then prints its sign-in link instead of opening the shared default browser.
    NO_OPEN_BROWSER: '1',
  };
}

/** Reads `agent status --format json`. Null when the output is not recognized. */
export function parseCursorAgentStatus(
  result: RunResult,
): { loggedIn: boolean; email: string | null; team: string | null } | null {
  let data: unknown;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null) return null;
  const { isAuthenticated, userInfo } = data as Record<string, unknown>;
  if (typeof isAuthenticated !== 'boolean') return null;
  const user = (typeof userInfo === 'object' && userInfo !== null ? userInfo : {}) as Record<
    string,
    unknown
  >;
  const text = (value: unknown) =>
    typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, 200) : null;
  return { loggedIn: isAuthenticated, email: text(user.email), team: text(user.teamName) };
}

/**
 * Cursor's command-line agent (`cursor-agent`, also installed as `agent`).
 *
 * By default it stores the sign-in outside its configuration folder: the
 * macOS Keychain, the Linux desktop keyring (or `~/.config/cursor/auth.json`),
 * or a file under `%APPDATA%\Cursor` on Windows. `CURSOR_CONFIG_DIR` does not
 * change that: with version 2026.12.15 a second configuration folder reports
 * the first one's sign-in.
 *
 * On Linux the sign-in follows a profile when the CLI is told to use its file
 * store (`AGENT_CLI_CREDENTIAL_STORE=file`) and `XDG_CONFIG_HOME` points into
 * the profile folder. Checked with the real CLI against a local stand-in
 * server: two folders held two accounts, and signing one out left the other
 * alone. Cursor does not document the store variable, so this is an
 * EXPERIMENTAL, opt-in feature.
 *
 * On macOS and Windows the same file is found through HOME and APPDATA.
 * Changing those would break Git, npm, and other tools the agent runs, so
 * only the ordinary shared launch is offered there.
 */
export class CursorAgentAdapter implements AppAdapter {
  readonly id = CURSOR_AGENT_ID;
  readonly displayName = 'Cursor Agent CLI';
  readonly kind = 'cli' as const;
  readonly supportedPlatforms = ['darwin', 'win32', 'linux'] as const;
  readonly storageKinds = ['app-default'] as const;
  readonly defaultStorageKind = 'app-default' as const;
  readonly isolationDocumented = false;
  readonly mechanism = msg('mechanism.cursorAgent');
  readonly supportsWorkingDirectory = true;
  readonly supportsVerification = true;
  readonly supportsCopyCommand = true;
  readonly credentialVariables = CURSOR_AGENT_CREDENTIAL_VARS;
  readonly accountUrl = 'https://cursor.com/dashboard';
  readonly experimental: ExperimentalIsolation = {
    feature: 'cursorAgentIsolation',
    platforms: ['linux'],
    storageKinds: ['managed', 'custom'],
    mechanism: msg('mechanism.cursorAgent.experimental'),
  };

  reservedDirectories(system: SystemContext): string[] {
    const p = pathApiFor(system.platform);
    const home = system.homeDir;
    const dirs = [p.join(home, '.cursor')];
    if (system.platform === 'linux') {
      const xdg = systemEnv(system, 'XDG_CONFIG_HOME');
      const config = xdg && isCleanAbsolutePath(xdg, 'linux') ? xdg : p.join(home, '.config');
      dirs.push(p.join(config, 'cursor'));
    }
    return dirs;
  }

  shellsFor(platform: NodeJS.Platform): CommandShell[] {
    return platform === 'win32' ? ['powershell', 'cmd'] : ['posix', 'fish'];
  }

  private knownLocations(system: SystemContext): string[] {
    const p = pathApiFor(system.platform);
    const home = system.homeDir;
    if (system.platform === 'win32') {
      const local = systemEnv(system, 'LOCALAPPDATA') ?? p.join(home, 'AppData', 'Local');
      return [p.join(local, 'cursor-agent', 'cursor-agent.cmd')];
    }
    return [p.join(home, '.local', 'bin', 'cursor-agent')];
  }

  async detect(system: SystemContext, context?: DetectContext): Promise<DetectionResult> {
    const checkedAt = new Date().toISOString();
    const none = { executablePath: null, version: null, source: null, checkedAt };
    if (!isSupportedPlatform(system.platform)) return { status: 'unsupported-platform', ...none };
    // Only the unambiguous name: `agent` may be any program.
    const match = await findExecutable(system, 'cursor-agent', this.knownLocations(system));
    if (!match) return { status: 'not-found', ...none };

    // The CLI writes cli-config.json on start, so it runs in the scratch folder.
    let version: string | null = null;
    if (context?.scratchDir) {
      const env = applyEnvChanges(
        system.env,
        {
          set: { CURSOR_CONFIG_DIR: context.scratchDir, CURSOR_DATA_DIR: context.scratchDir },
          unset: [...CURSOR_AGENT_CREDENTIAL_VARS],
          prependPath: [pathApiFor(system.platform).dirname(match.path)],
        },
        system.platform,
      );
      try {
        const call = invocation(system, match.path, ['--version']);
        const result = await system.runner.run(call.file, call.args, {
          env,
          cwd: context.scratchDir,
          timeoutMs: VERSION_TIMEOUT_MS,
          maxOutputBytes: 4096,
          windowsVerbatimArguments: call.windowsVerbatimArguments,
        });
        if (result.exitCode === 0) version = parseVersion(result.stdout);
      } catch {
        version = null;
      }
    }
    return {
      status: 'found',
      executablePath: match.path,
      version,
      source: match.source,
      checkedAt,
    };
  }

  evaluate(input: EvaluationInput): CompatibilityReport {
    const { profile, fsState, detection, system, experimental } = input;
    const app = this.displayName;
    const own = profile.storage.kind !== 'app-default';
    const isolation = own ? ('experimental' as const) : ('shared' as const);
    const unavailable = { available: false, isolation };
    const report = (
      state: CompatibilityReport['state'],
      summary: Message,
      rest: Partial<CompatibilityReport> = {},
    ): CompatibilityReport => ({
      state,
      launch: unavailable,
      summary,
      guarantees: [],
      limitations: [],
      guidance: [],
      ...rest,
    });

    if (detection.status === 'unsupported-platform')
      return report('Unsupported', msg('compat.unsupportedPlatform.summary', { app }));

    const shared: Message[] = [
      msg('compat.cli.limitation.projectFiles', { files: '.cursor/, AGENTS.md' }),
      msg('compat.cli.limitation.entitlements'),
    ];
    if (own && system.platform !== 'linux')
      return report('Unsupported', msg('compat.cursorAgent.linuxOnly.summary'), {
        guidance: [msg('compat.cursorAgent.guidance.useEditor')],
      });
    if (own && !experimental.cursorAgentIsolation) {
      // Never a shared launch instead: that would use another account.
      return report('Unsupported', msg('compat.cursorAgent.disabled.summary'), {
        guidance: [msg('compat.cursorAgent.guidance.enable')],
      });
    }

    const errors: Message[] = [];
    if (fsState.dataDirectory === 'missing' && !fsState.dataDirectoryRecreatable)
      errors.push(msg('compat.configError.directoryMissing'));
    if (fsState.dataDirectory === 'not-directory')
      errors.push(msg('compat.configError.directoryNotDirectory'));
    if (fsState.workingDirectory === 'invalid')
      errors.push(msg('compat.configError.workingDirectoryMissing'));
    if (errors[0]) {
      return report('ConfigurationError', errors[0], {
        limitations: errors.slice(1),
        guidance: [
          fsState.workingDirectory === 'invalid'
            ? msg('compat.guidance.editWorkingDirectory')
            : msg('compat.guidance.recreateProfile'),
        ],
      });
    }
    if (detection.status === 'not-found') {
      return report('ApplicationNotFound', msg('compat.appNotFound.summary', { app }), {
        guidance: [
          msg('compat.cli.guidance.install', { app }),
          msg('compat.guidance.refreshDetection'),
        ],
      });
    }

    if (!own) {
      return report('Unsupported', msg('compat.cursorAgent.shared.summary'), {
        launch: { available: true, isolation },
        limitations: [msg('compat.cursorAgent.shared.limitation'), ...shared],
        guidance: [
          system.platform === 'linux'
            ? msg('compat.cursorAgent.guidance.enable')
            : msg('compat.cursorAgent.guidance.useEditor'),
        ],
      });
    }

    const inherited = profile.launch.inheritCredentialEnv
      ? presentVariables(system.env, CURSOR_AGENT_CREDENTIAL_VARS, system.platform)
      : [];
    const check = profile.manualCheck;
    const checked =
      inherited.length === 0 && check !== null && check.appVersion === detection.version;
    return report(
      checked ? 'Supported' : 'NeedsVerification',
      inherited.length > 0
        ? msg('compat.cli.needsVerification.credentialEnv', { variables: inherited.join(', ') })
        : checked
          ? msg('compat.cursorAgent.checked.summary')
          : msg('compat.cursorAgent.isolated.summary'),
      {
        launch: { available: true, isolation },
        guarantees: [msg('compat.cursorAgent.guarantee.folder')],
        limitations: [
          msg('compat.cursorAgent.limitation.undocumented'),
          msg('compat.cursorAgent.limitation.xdg'),
          ...shared,
        ],
        guidance: [
          msg('compat.cursorAgent.guidance.signIn'),
          msg('compat.cli.guidance.verify', { app }),
        ],
      },
    );
  }

  private envChanges(input: LaunchPlanInput, executable: string): EnvChanges {
    const { profile, dataDirectory, system } = input;
    const credentials = profile.launch.inheritCredentialEnv ? [] : CURSOR_AGENT_CREDENTIAL_VARS;
    const own = profile.storage.kind !== 'app-default' && dataDirectory !== null;
    return {
      set: own ? isolationVariables(system, dataDirectory) : {},
      unset: own ? [...credentials] : [...credentials, ...ISOLATION_VARS],
      prependPath: [pathApiFor(system.platform).dirname(executable)],
    };
  }

  buildLaunchPlan(input: LaunchPlanInput): CliLaunchPlan {
    const { profile, dataDirectory, detection, system, experimental } = input;
    if (detection.status !== 'found' || !detection.executablePath)
      throw new AppFailure('APP_NOT_FOUND', { app: this.displayName });
    const own = profile.storage.kind !== 'app-default';
    if (own && (system.platform !== 'linux' || !experimental.cursorAgentIsolation))
      throw new AppFailure('LAUNCH_NOT_AVAILABLE', { state: 'Unsupported' });
    if (own && !dataDirectory) throw new AppFailure('DIRECTORY_MISSING');
    return {
      type: 'cli',
      executable: detection.executablePath,
      args: [],
      env: this.envChanges(input, detection.executablePath),
      cwd: profile.launch.workingDirectory ?? system.homeDir,
      isolation: own ? 'experimental' : 'shared',
    };
  }

  /**
   * Asks the CLI for its sign-in with the profile's launch environment. The
   * CLI does not say where the sign-in came from, so for a profile folder the
   * existence of its sign-in file is checked too (never its contents): signed
   * in without that file means the CLI used a shared store after all.
   */
  async verify(input: LaunchPlanInput): Promise<VerificationReport> {
    const plan = this.buildLaunchPlan(input);
    const { system, profile, dataDirectory } = input;
    const call = invocation(system, plan.executable, ['status', '--format', 'json']);
    const result = await system.runner.run(call.file, call.args, {
      env: applyEnvChanges(system.env, plan.env, system.platform),
      cwd: system.homeDir,
      timeoutMs: VERIFY_TIMEOUT_MS,
      maxOutputBytes: 64 * 1024,
      windowsVerbatimArguments: call.windowsVerbatimArguments,
    });
    if (result.timedOut)
      throw new AppFailure('VERIFICATION_FAILED', { reason: 'timeout' }, 'status timed out');
    if (result.exitCode === null)
      throw new AppFailure('VERIFICATION_FAILED', { reason: 'not-started' }, 'status not started');
    const status = parseCursorAgentStatus(result);
    if (!status) {
      throw new AppFailure(
        'VERIFICATION_FAILED',
        { reason: 'unreadable-output' },
        `status exit=${String(result.exitCode)}; output not recognized`,
      );
    }
    const own = profile.storage.kind !== 'app-default' && dataDirectory !== null;
    const usesOwnFile =
      own && status.loggedIn
        ? ((await system.files.stat(cursorAgentAuthFile(system, dataDirectory)))?.isFile ?? false)
        : null;
    return {
      verifiedAt: new Date().toISOString(),
      appVersion: input.detection.version,
      expectedConfigDirectory: own ? dataDirectory : (this.reservedDirectories(system)[0] ?? ''),
      reportedConfigDirectory: usesOwnFile ? dataDirectory : null,
      configDirectoryMatches: usesOwnFile,
      loggedIn: status.loggedIn,
      authMethod: null,
      account: { email: status.email, organization: status.team, subscription: null },
      sameAccountProfileIds: [],
      strippedVariables: presentVariables(
        system.env,
        plan.env.unset.filter((name) => !(ISOLATION_VARS as readonly string[]).includes(name)),
        system.platform,
      ),
    };
  }
}
