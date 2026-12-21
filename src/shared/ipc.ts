/**
 * IPC contract shared by main, preload, and renderer.
 *
 * This module is intentionally free of runtime dependencies (no zod) so the
 * sandboxed preload script can import the channel table. Runtime validation
 * of every request happens in the main process (see main/ipc/schemas.ts).
 */
import type { AppSummary, CommandShell, CompatibilityReport } from './domain/compatibility';
import type { AppError, Result } from './domain/errors';
import type { Message } from './domain/messages';
import type {
  CreateProfileInput,
  IsolationLevel,
  LaunchMethod,
  Profile,
  SignInTarget,
  UpdateProfileInput,
} from './domain/profile';
import type { Settings, SettingsPatch, TerminalId } from './domain/settings';
import type { LinkId } from './links';

export const IPC_CHANNELS = {
  getSnapshot: 'snapshot:get',
  refreshApps: 'apps:refresh',
  createProfile: 'profiles:create',
  updateProfile: 'profiles:update',
  deleteProfile: 'profiles:delete',
  launchProfile: 'profiles:launch',
  verifyProfile: 'profiles:verify',
  openProfileDirectory: 'profiles:open-directory',
  copyLaunchCommand: 'profiles:copy-command',
  updateSettings: 'settings:update',
  chooseDirectory: 'dialog:choose-directory',
  getDiagnostics: 'diagnostics:get',
  copyDiagnostics: 'diagnostics:copy',
  openLogsDirectory: 'diagnostics:open-logs',
  openLink: 'links:open',
  getRuntime: 'runtime:get',
  setManualCheck: 'profiles:set-manual-check',
  openSignInBrowser: 'profiles:open-sign-in-browser',
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

export interface ProfileView extends Profile {
  /** Resolved configuration directory, or null for `app-default` storage. */
  dataDirectory: string | null;
  compatibility: CompatibilityReport;
}

export interface EnvironmentSummary {
  platform: 'darwin' | 'win32' | 'linux' | 'other';
  arch: string;
  /** Names (never values) of credential-override variables in Profile Switcher's own environment. */
  credentialOverrideVariables: string[];
  /** Names of provider-selection variables (e.g. Bedrock/Vertex) in the environment. */
  providerOverrideVariables: string[];
  /** Terminal choices that apply to this OS. */
  terminals: TerminalId[];
  /** Browsers that can be opened with a separate profile for signing in. */
  browsers: {
    installed: Array<{ id: string; name: string }>;
    /** The OS default browser, when it is one of the supported ones. */
    defaultId: string | null;
    /** The browser the current setting resolves to; null when off or none is available. */
    resolved: { id: string; name: string } | null;
    /** Whether separate browser windows can be opened on this OS. */
    supported: boolean;
  };
}

export interface AppInfo {
  name: string;
  version: string;
  appId: string;
  electron: string;
  chrome: string;
  node: string;
}

export interface Snapshot {
  appInfo: AppInfo;
  environment: EnvironmentSummary;
  profiles: ProfileView[];
  apps: AppSummary[];
  settings: Settings;
  /** One-off notices, e.g. metadata recovered from a backup. */
  notices: Message[];
  /** True when the metadata file was written by a newer version; writes are refused. */
  readOnly: boolean;
  lastLaunchedProfileId: string | null;
  /** Live instances per profile at the time of the snapshot. */
  runtime: RuntimeSnapshot;
}

/**
 * How a launched process is followed:
 * - `pid-file`: the launched shell records its own PID before exec'ing the
 *   application (macOS/Linux terminals), so the real process can be found.
 * - `child`: Profile Switcher started the application process directly and
 *   holds its handle (Windows console programs).
 * - `marker`: the application was started with a unique final argument (its
 *   profile's data folder), and its main process is found by that argument
 *   (desktop applications started through macOS `open` or a launcher stub).
 * - `none`: the process cannot be followed reliably (e.g. macOS `open`).
 */
export type ProcessTracking = 'pid-file' | 'child' | 'marker' | 'none';

/**
 * Observed state of one launched instance. `running` is reported only when a
 * live process was found AND identified as the launched application; a
 * successful spawn alone never produces `running`.
 */
export type InstanceState = 'starting' | 'running' | 'unconfirmed' | 'untracked';

export interface InstanceStatus {
  launchId: string;
  pid: number | null;
  startedAt: string;
  state: InstanceState;
  /**
   * Whether the isolation variable (e.g. CLAUDE_CONFIG_DIR) was read back from
   * the running process and matched. Only possible where the OS exposes a
   * process's environment to its owner (Linux).
   */
  configDirectory: 'verified' | 'mismatch' | 'not-checked';
}

/** Live instances per profile ID. Exited instances are not listed. */
export type RuntimeSnapshot = Record<string, InstanceStatus[]>;

export interface LaunchReport {
  launchId: string;
  /** Profiles whose instances were closed first, at the user's request (Switch mode). */
  closedProfileIds: string[];
  tracking: ProcessTracking;
  method: LaunchMethod;
  isolation: IsolationLevel;
  /** Terminal used, for terminal launches. */
  terminal: string | null;
  /** PID of the process Profile Switcher spawned (a terminal or the app), if known. */
  pid: number | null;
  notes: Message[];
}

export interface VerificationReport {
  verifiedAt: string;
  appVersion: string | null;
  expectedConfigDirectory: string;
  reportedConfigDirectory: string | null;
  /** Null when the application does not report which folder it used. */
  configDirectoryMatches: boolean | null;
  /** Null when the application did not report sign-in state. */
  loggedIn: boolean | null;
  authMethod: string | null;
  /** Account details reported by the application. Shown transiently; never persisted. */
  account: { email: string | null; organization: string | null; subscription: string | null };
  strippedVariables: string[];
  /**
   * Other profiles of the same application that are signed in to the same
   * account right now. Empty when the application does not report accounts.
   */
  sameAccountProfileIds: string[];
}

export interface DirectoryChoice {
  path: string;
  exists: boolean;
  isEmpty: boolean;
}

export interface DiagnosticsReport {
  generatedAt: string;
  text: string;
  paths: { metadataFile: string; profilesRoot: string; logsDirectory: string };
}

export interface DeleteResult {
  snapshot: Snapshot;
  /** Directory that was intentionally left on disk, if any. */
  retainedDirectory: string | null;
}

/** A running instance of another profile that Switch mode would close. */
export interface SwitchCandidate {
  profileId: string;
  launchId: string;
  pid: number;
}

/**
 * What to do about other running profiles of the same application:
 * - absent: follow the application's launch mode; in Switch mode, return
 *   `confirm-switch` instead of launching when others are running.
 * - `keep`: launch alongside them.
 * - `close`: ask exactly these instances to quit, wait for them to exit,
 *   then launch. Instances not listed are never touched.
 */
export type SwitchDecision = { action: 'keep' } | { action: 'close'; launchIds: string[] };

/**
 * The step before a profile's first sign-in. Sign-in pages approve whichever
 * account the browser is signed in to, so a second profile signed in from the
 * same browser gets (or replaces) the first one's account.
 */
export interface SignInStep {
  target: SignInTarget;
  /** The application that is about to sign in. */
  appName: string;
  /** Host name of the page where the user signs in to the right account. */
  site: string;
  /** Browser that opens this profile's own window; null when none is available or it is off. */
  browser: string | null;
  /** Why `browser` is null: turned off in Settings, or no supported browser was found. */
  browserUnavailable: 'off' | 'not-found' | null;
  /** False when the OS default browser cannot be opened with a separate profile (e.g. Safari). */
  defaultBrowserSupported: boolean;
  /** The application opens its sign-in page in that window by itself. */
  automatic: boolean;
  /** Names of the same application's other profiles, whose accounts could be mixed up. */
  otherProfiles: string[];
  /**
   * Running instances that could receive this profile's sign-in instead of
   * it (Claude Desktop's sign-in link reaches only one running instance).
   * They must be closed before the sign-in.
   */
  mustClose: SwitchCandidate[];
  /** The sign-in returns through an OS-wide link, so instances started elsewhere must be closed too. */
  linkReachesAnyInstance: boolean;
}

/** The user's confirmation of a SignInStep. */
export interface SignInDecision {
  /** Launch IDs from `mustClose` the user agreed to close. */
  closeLaunchIds: string[];
}

export interface LaunchRequest {
  switch?: SwitchDecision;
  /** Absent until the user has confirmed the sign-in step. */
  signIn?: SignInDecision;
  /** Only go through the sign-in step (before copying a launch command); launch nothing. */
  prepareOnly?: boolean;
  /**
   * `desktop` opens the profile's desktop companion (Claude Code profile →
   * Claude Desktop with this profile's own data folder) instead of the
   * application itself.
   */
  target?: SignInTarget;
}

export type LaunchResult =
  | { kind: 'launched'; snapshot: Snapshot; report: LaunchReport }
  /** Nothing was launched: the profile has not signed in yet and the user must confirm how. */
  | { kind: 'confirm-sign-in'; step: SignInStep }
  /** Answer to `prepareOnly`: the profile may be started. */
  | { kind: 'ready'; snapshot: Snapshot }
  | {
      kind: 'confirm-switch';
      /** Confirmed running instances of other profiles of the same application. */
      running: SwitchCandidate[];
      /** Other profiles of the same application that may be open but cannot be closed reliably. */
      untrackedProfileIds: string[];
    };

export interface CreateResult {
  snapshot: Snapshot;
  profileId: string;
}

/** The API exposed to the renderer as `window.profileSwitcher`. */
export interface ProfileSwitcherApi {
  getSnapshot(): Promise<Result<Snapshot>>;
  refreshApps(): Promise<Result<Snapshot>>;
  createProfile(input: CreateProfileInput): Promise<Result<CreateResult>>;
  updateProfile(input: UpdateProfileInput): Promise<Result<Snapshot>>;
  deleteProfile(id: string): Promise<Result<DeleteResult>>;
  launchProfile(id: string, request: LaunchRequest): Promise<Result<LaunchResult>>;
  /** Records (true) or clears (false) the user's own check of an experimental profile. */
  setManualCheck(id: string, checked: boolean): Promise<Result<Snapshot>>;
  verifyProfile(id: string): Promise<Result<VerificationReport>>;
  openProfileDirectory(id: string): Promise<Result<null>>;
  /** Opens the profile's own browser window at the account's site. */
  openSignInBrowser(id: string, target: SignInTarget): Promise<Result<{ browser: string }>>;
  copyLaunchCommand(id: string, shell: CommandShell): Promise<Result<{ command: string }>>;
  updateSettings(patch: SettingsPatch): Promise<Result<Snapshot>>;
  chooseDirectory(
    purpose: 'profile-data' | 'working-directory',
  ): Promise<Result<DirectoryChoice | null>>;
  getDiagnostics(): Promise<Result<DiagnosticsReport>>;
  copyDiagnostics(): Promise<Result<null>>;
  openLogsDirectory(): Promise<Result<null>>;
  openLink(id: LinkId): Promise<Result<null>>;
  getRuntime(): Promise<Result<RuntimeSnapshot>>;
}

export type { AppError, CommandShell, Result };
