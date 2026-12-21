import { AppFailure } from '@shared/domain/errors';
import type {
  AppSummary,
  CompatibilityReport,
  DetectionResult,
} from '@shared/domain/compatibility';
import type { Message } from '@shared/domain/messages';
import {
  generateProfileId,
  nameKey,
  type CreateProfileRequest,
  type LastLaunch,
  type Profile,
  type SignInTarget,
  type UpdateProfileRequest,
} from '@shared/domain/profile';
import { launchModeFor, type Settings, type SettingsPatch } from '@shared/domain/settings';
import type { StorageKind } from '@shared/domain/profile';
import type {
  AppInfo,
  CommandShell,
  EnvironmentSummary,
  LaunchReport,
  LaunchRequest,
  ProfileView,
  RuntimeSnapshot,
  SignInDecision,
  SignInStep,
  Snapshot,
  SwitchCandidate,
  VerificationReport,
} from '@shared/ipc';
import type { AdapterRegistry } from '../adapters/registry';
import {
  browserVariableUsable,
  experimentalFor,
  type AppAdapter,
  type LaunchPlan,
  type ProfileFsState,
} from '../adapters/types';
import { promises as fs } from 'node:fs';
import {
  buildBrowserOpener,
  chooseBrowser,
  defaultBrowserId,
  detectBrowsers,
  type InstalledBrowser,
} from '../browsers';
import { writeFileAtomic } from '../storage/atomic-write';
import type { Logger } from '../diagnostics/logger';
import { buildCopyCommand } from '../launch/commands';
import { activeVariables, presentVariables } from '../launch/environment';
import type { Launcher } from '../launch/launcher';
import { terminalIdsFor } from '../launch/terminals';
import { UnsafeValueError } from '../launch/quoting';
import { ownedRoots, type AppPaths } from '../paths';
import { isStrictlyInside, isSupportedPlatform, pathApiFor } from '../platform';
import type { ProcessCloser } from '../runtime/process-closer';
import type { ProcessTracker } from '../runtime/process-tracker';
import type { MetadataStore } from '../storage/metadata-store';
import type { MetadataDocument } from '../storage/schema';
import type { SystemContext } from '../system';
import {
  createPrivateDirectory,
  listSavedFolders,
  rollbackCreatedDirectories,
  validateCustomDirectory,
  validateWorkingDirectory,
} from './directory-policy';

export interface ProfileServiceDeps {
  store: MetadataStore;
  registry: AdapterRegistry;
  system: SystemContext;
  paths: AppPaths;
  launcher: Launcher;
  tracker: ProcessTracker;
  closer: ProcessCloser;
  logger: Logger;
  appInfo: AppInfo;
  randomBytes: (size: number) => Uint8Array;
  now?: () => Date;
}

/** Fallback report for profiles whose application has no registered adapter (e.g. after a downgrade). */
function unknownAppReport(appId: string): CompatibilityReport {
  return {
    state: 'ConfigurationError',
    launch: { available: false, isolation: 'shared' },
    summary: { code: 'compat.unknownApp.summary', params: { app: appId } },
    guarantees: [],
    limitations: [],
    guidance: [],
  };
}

/** Result of a launch request: launched, or the user has to decide something first. */
export type LaunchOutcome =
  | { kind: 'launched'; report: LaunchReport }
  | { kind: 'confirm-sign-in'; step: SignInStep }
  | { kind: 'ready' }
  | { kind: 'confirm-switch'; running: SwitchCandidate[]; untrackedProfileIds: string[] };

/** Storage kinds an adapter accepts right now, including enabled experimental ones. */
export function effectiveStorageKinds(
  adapter: AppAdapter,
  settings: Settings,
  platform: NodeJS.Platform,
): StorageKind[] {
  const kinds: StorageKind[] = [...adapter.storageKinds];
  const experimental = experimentalFor(adapter, platform);
  if (experimental && settings.experimental[experimental.feature]) {
    for (const kind of experimental.storageKinds) if (!kinds.includes(kind)) kinds.push(kind);
  }
  return kinds;
}

export class ProfileService {
  private readonly deps: ProfileServiceDeps;
  private readonly now: () => Date;
  private readonly detections = new Map<string, DetectionResult>();
  private browsers: { installed: InstalledBrowser[]; defaultId: string | null } = {
    installed: [],
    defaultId: null,
  };
  private notices: Message[] = [];
  /** Sign-in steps confirmed in this session, in case they could not be saved. */
  private readonly confirmedSignIns = new Set<string>();
  private detectionInFlight: Promise<void> | null = null;

  constructor(deps: ProfileServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
  }

  async initialize(): Promise<void> {
    const outcome = await this.deps.store.load();
    this.notices = outcome.notices;
    await this.deps.tracker
      .restore()
      .catch((error: unknown) => this.deps.logger.warn('runtime.restore-failed', { error }));
    await this.refreshDetection();
  }

  /** Re-runs application detection. Concurrent callers share one run. */
  async refreshDetection(): Promise<void> {
    if (!this.detectionInFlight) {
      this.detectionInFlight = (async () => {
        const results = await Promise.all(
          this.deps.registry.list().map(async (adapter) => {
            try {
              const scratchDir = await this.scratchDirFor(adapter.id);
              return [adapter.id, await adapter.detect(this.deps.system, { scratchDir })] as const;
            } catch (error) {
              this.deps.logger.error('detection.failed', { app: adapter.id, error });
              const failed: DetectionResult = {
                status: 'not-found',
                executablePath: null,
                version: null,
                source: null,
                checkedAt: this.now().toISOString(),
              };
              return [adapter.id, failed] as const;
            }
          }),
        );
        for (const [id, result] of results) this.detections.set(id, result);
        try {
          this.browsers = {
            installed: await detectBrowsers(this.deps.system),
            defaultId: await defaultBrowserId(this.deps.system),
          };
        } catch (error) {
          this.deps.logger.warn('browsers.detect-failed', { error });
        }
        this.deps.logger.info('detection.completed', {
          results: results.map(([id, r]) => ({
            id,
            status: r.status,
            version: r.version,
            source: r.source,
          })),
        });
      })().finally(() => {
        this.detectionInFlight = null;
      });
    }
    await this.detectionInFlight;
  }

  /**
   * An empty folder owned by Profile Switcher for tools that write files even
   * when only asked for their version. Null if it cannot be created.
   */
  private async scratchDirFor(appId: string): Promise<string | null> {
    const dir = pathApiFor(this.deps.system.platform).join(
      this.deps.paths.runtimeDir,
      'probe',
      appId,
    );
    try {
      await createPrivateDirectory(dir);
      return dir;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Queries

  async snapshot(): Promise<Snapshot> {
    const doc = this.deps.store.current();
    const profiles = await Promise.all(doc.profiles.map((profile) => this.view(profile)));
    const { system } = this.deps;
    const adapters = this.deps.registry.list();
    const environment: EnvironmentSummary = {
      platform: isSupportedPlatform(system.platform) ? system.platform : 'other',
      arch: system.arch,
      credentialOverrideVariables: presentVariables(
        system.env,
        [...new Set(adapters.flatMap((adapter) => adapter.credentialVariables ?? []))],
        system.platform,
      ),
      providerOverrideVariables: [
        ...new Set(
          adapters.flatMap((adapter) =>
            activeVariables(system.env, adapter.providerVariables ?? [], system.platform),
          ),
        ),
      ],
      terminals: terminalIdsFor(system.platform),
      browsers: {
        installed: this.browsers.installed.map(({ id, name }) => ({ id, name })),
        defaultId: this.browsers.defaultId,
        resolved: (() => {
          const browser = this.signInBrowser(doc.settings);
          return browser ? { id: browser.id, name: browser.name } : null;
        })(),
        supported: this.signInBrowsersSupported(),
      },
    };
    return {
      appInfo: this.deps.appInfo,
      environment,
      profiles,
      apps: await Promise.all(
        this.deps.registry.list().map((adapter) => this.appSummary(adapter, doc)),
      ),
      settings: doc.settings,
      notices: this.notices,
      readOnly: this.deps.store.isReadOnly,
      lastLaunchedProfileId: doc.lastLaunchedProfileId,
      runtime: await this.runtime(),
    };
  }

  /** Live instances for every profile. Observes processes only; never signals them. */
  async runtime(): Promise<RuntimeSnapshot> {
    const ids = new Set(this.deps.store.current().profiles.map((p) => p.id));
    return this.deps.tracker.snapshot(ids);
  }

  settings(): Settings {
    return this.deps.store.current().settings;
  }

  private detection(appId: string): DetectionResult {
    return (
      this.detections.get(appId) ?? {
        status: 'not-found',
        executablePath: null,
        version: null,
        source: null,
        checkedAt: this.now().toISOString(),
      }
    );
  }

  private managedRoot(appId: string): string {
    return pathApiFor(this.deps.system.platform).join(this.deps.paths.profilesRoot, appId);
  }

  private async appSummary(adapter: AppAdapter, doc: MetadataDocument): Promise<AppSummary> {
    const { settings } = doc;
    const { platform } = this.deps.system;
    const experimental = experimentalFor(adapter, platform);
    const managedRoot = this.managedRoot(adapter.id);
    const experimentalOn = experimental ? settings.experimental[experimental.feature] : false;
    return {
      id: adapter.id,
      displayName: adapter.displayName,
      kind: adapter.kind,
      platformSupported: (adapter.supportedPlatforms as readonly string[]).includes(
        this.deps.system.platform,
      ),
      storageKinds: effectiveStorageKinds(adapter, settings, platform),
      defaultStorageKind:
        experimental && experimentalOn
          ? (experimental.storageKinds[0] ?? adapter.defaultStorageKind)
          : adapter.defaultStorageKind,
      isolationDocumented: adapter.isolationDocumented,
      mechanism: adapter.mechanism,
      supportsWorkingDirectory: adapter.supportsWorkingDirectory,
      supportsVerification: adapter.supportsVerification,
      supportsCopyCommand: adapter.supportsCopyCommand,
      copyCommandShells: adapter.shellsFor?.(this.deps.system.platform) ?? [],
      signInBrowser:
        browserVariableUsable(adapter, platform) &&
        this.opensLinksByItself() &&
        this.signInBrowser(settings) !== null,
      desktopCompanion: (() => {
        const companion = adapter.desktopCompanion
          ? this.deps.registry.get(adapter.desktopCompanion)
          : undefined;
        if (!companion) return null;
        const supported = (companion.supportedPlatforms as readonly string[]).includes(
          this.deps.system.platform,
        );
        return {
          appId: companion.id,
          displayName: companion.displayName,
          available: supported && this.detection(companion.id).status === 'found',
        };
      })(),
      experimental: experimental
        ? {
            feature: experimental.feature,
            enabled: experimentalOn,
            storageKinds: [...experimental.storageKinds],
            mechanism: experimental.mechanism,
          }
        : null,
      managedRoot,
      savedFolders: await listSavedFolders(managedRoot, new Set(doc.profiles.map((p) => p.id))),
      detection: this.detection(adapter.id),
    };
  }

  /** Resolves the configuration directory for a profile. Managed paths are re-checked for containment. */
  dataDirectory(profile: Profile): string | null {
    const p = pathApiFor(this.deps.system.platform);
    switch (profile.storage.kind) {
      case 'managed': {
        const dir = p.join(this.deps.paths.profilesRoot, profile.appId, profile.id);
        if (!isStrictlyInside(dir, this.deps.paths.profilesRoot, this.deps.system.platform)) {
          throw new AppFailure(
            'INTERNAL_ERROR',
            undefined,
            'managed path escaped the profiles root',
          );
        }
        return dir;
      }
      case 'custom':
        return profile.storage.path;
      case 'app-default':
        return null;
    }
  }

  private async fsState(profile: Profile, dataDirectory: string | null): Promise<ProfileFsState> {
    const { files } = this.deps.system;
    let dataState: ProfileFsState['dataDirectory'] = 'not-applicable';
    if (dataDirectory) {
      const stat = await files.stat(dataDirectory);
      dataState = !stat ? 'missing' : stat.isDirectory ? 'ok' : 'not-directory';
    }
    let workingState: ProfileFsState['workingDirectory'] = 'not-set';
    if (profile.launch.workingDirectory) {
      const stat = await files.stat(profile.launch.workingDirectory);
      workingState = stat?.isDirectory ? 'ok' : 'invalid';
    }
    return {
      dataDirectory: dataState,
      dataDirectoryRecreatable: profile.storage.kind === 'managed',
      workingDirectory: workingState,
    };
  }

  private async evaluate(
    profile: Profile,
  ): Promise<{ dataDirectory: string | null; report: CompatibilityReport }> {
    const adapter = this.deps.registry.get(profile.appId);
    const dataDirectory = this.dataDirectory(profile);
    if (!adapter) return { dataDirectory, report: unknownAppReport(profile.appId) };
    const fsState = await this.fsState(profile, dataDirectory);
    const report = adapter.evaluate({
      profile,
      dataDirectory,
      fsState,
      detection: this.detection(profile.appId),
      system: this.deps.system,
      experimental: this.settings().experimental,
    });
    return { dataDirectory, report };
  }

  private async view(profile: Profile): Promise<ProfileView> {
    const { dataDirectory, report } = await this.evaluate(profile);
    return { ...profile, dataDirectory, compatibility: report };
  }

  private find(doc: MetadataDocument, id: string): Profile {
    const profile = doc.profiles.find((candidate) => candidate.id === id);
    if (!profile) throw new AppFailure('PROFILE_NOT_FOUND');
    return profile;
  }

  private requireAdapter(appId: string): AppAdapter {
    const adapter = this.deps.registry.get(appId);
    if (!adapter) throw new AppFailure('UNKNOWN_APPLICATION', { app: appId });
    return adapter;
  }

  private assertUniqueName(
    doc: MetadataDocument,
    appId: string,
    name: string,
    exceptId?: string,
  ): void {
    const key = nameKey(name);
    if (
      doc.profiles.some((p) => p.appId === appId && p.id !== exceptId && nameKey(p.name) === key)
    ) {
      throw new AppFailure('DUPLICATE_PROFILE_NAME', { name });
    }
  }

  private otherProfileDirectories(doc: MetadataDocument, exceptId?: string): string[] {
    return doc.profiles
      .filter((p) => p.id !== exceptId)
      .map((p) => this.dataDirectory(p))
      .filter((dir): dir is string => dir !== null);
  }

  private reservedDirectories(): string[] {
    return this.deps.registry
      .list()
      .flatMap((adapter) => adapter.reservedDirectories(this.deps.system));
  }

  // ---------------------------------------------------------------------------
  // Commands

  async create(input: CreateProfileRequest): Promise<string> {
    const { system, paths, logger } = this.deps;
    const adapter = this.requireAdapter(input.appId);
    if (!(adapter.supportedPlatforms as readonly string[]).includes(system.platform)) {
      throw new AppFailure('APP_UNSUPPORTED_PLATFORM', { app: adapter.displayName });
    }
    if (
      !effectiveStorageKinds(adapter, this.settings(), system.platform).includes(input.storage.kind)
    ) {
      throw new AppFailure('STORAGE_KIND_NOT_SUPPORTED', { app: adapter.displayName });
    }

    let workingDirectory: string | null = null;
    if (input.launch.workingDirectory) {
      if (!adapter.supportsWorkingDirectory)
        throw new AppFailure('VALIDATION_FAILED', { field: 'workingDirectory' });
      workingDirectory = await validateWorkingDirectory(input.launch.workingDirectory, system);
    }

    let created: { leaf: string; first: string } | null = null;
    let newId = '';
    try {
      await this.deps.store.update(async (doc) => {
        this.assertUniqueName(doc, input.appId, input.name);
        if (
          input.storage.kind === 'app-default' &&
          doc.profiles.some((p) => p.appId === input.appId && p.storage.kind === 'app-default')
        ) {
          throw new AppFailure('APP_DEFAULT_ALREADY_USED', { app: adapter.displayName });
        }

        const ids = new Set(doc.profiles.map((p) => p.id));
        let storage: Profile['storage'];
        const folderName =
          (input.storage.kind === 'managed' ? input.storage.folderHint : undefined) ?? input.name;
        let id = generateProfileId(folderName, ids, this.deps.randomBytes);

        if (input.storage.kind === 'managed' && input.storage.reuseId !== undefined) {
          // The user chose to continue with a deleted profile's folder. Only
          // folders offered by listSavedFolders qualify, so an ID in use, a
          // link, or an unrelated path is refused.
          const saved = await listSavedFolders(this.managedRoot(input.appId), ids);
          if (!saved.includes(input.storage.reuseId))
            throw new AppFailure('SAVED_FOLDER_NOT_AVAILABLE');
          id = input.storage.reuseId;
          storage = { kind: 'managed' };
        } else if (input.storage.kind === 'managed') {
          const p = pathApiFor(system.platform);
          // Without that explicit choice, a deleted profile's folder is never
          // reused, so a new profile cannot silently inherit its sign-in.
          for (
            let attempt = 0;
            (await system.files.stat(p.join(paths.profilesRoot, input.appId, id))) !== null;
            attempt += 1
          ) {
            if (attempt > 8)
              throw new AppFailure(
                'DIRECTORY_CREATE_FAILED',
                undefined,
                'could not find unused managed directory',
              );
            ids.add(id);
            id = generateProfileId(folderName, ids, this.deps.randomBytes);
          }
          const dir = p.join(paths.profilesRoot, input.appId, id);
          const first = await createPrivateDirectory(dir);
          if (first) created = { leaf: dir, first };
          storage = { kind: 'managed' };
        } else if (input.storage.kind === 'custom') {
          const result = await validateCustomDirectory({
            rawPath: input.storage.path,
            allowNonEmpty: input.storage.allowNonEmpty,
            ownedRoots: ownedRoots(paths),
            reserved: this.reservedDirectories(),
            otherProfileDirectories: this.otherProfileDirectories(doc),
            system,
          });
          if (!result.exists) {
            const first = await createPrivateDirectory(result.path);
            if (first) created = { leaf: result.path, first };
          }
          storage = { kind: 'custom', path: result.path };
        } else {
          storage = { kind: 'app-default' };
        }

        const timestamp = this.now().toISOString();
        const profile: Profile = {
          id,
          appId: input.appId,
          name: input.name,
          description: input.description,
          color: input.color,
          storage,
          launch: {
            workingDirectory,
            inheritCredentialEnv: input.launch.inheritCredentialEnv ?? false,
          },
          createdAt: timestamp,
          updatedAt: timestamp,
          lastLaunch: null,
          manualCheck: null,
          signInConfirmed: [],
        };
        newId = id;
        return { ...doc, profiles: [...doc.profiles, profile] };
      });
    } catch (error) {
      const toRollBack = created as { leaf: string; first: string } | null;
      if (toRollBack) await rollbackCreatedDirectories(toRollBack.leaf, toRollBack.first);
      throw error;
    }
    logger.info('profile.created', { id: newId, app: input.appId, storage: input.storage.kind });
    return newId;
  }

  async update(input: UpdateProfileRequest): Promise<void> {
    const { system } = this.deps;
    let workingDirectory: string | null | undefined;
    if (input.launch?.workingDirectory !== undefined) {
      workingDirectory =
        input.launch.workingDirectory === null
          ? null
          : await validateWorkingDirectory(input.launch.workingDirectory, system);
    }
    await this.deps.store.update((doc) => {
      const profile = this.find(doc, input.id);
      const adapter = this.deps.registry.get(profile.appId);
      if (workingDirectory && adapter && !adapter.supportsWorkingDirectory) {
        throw new AppFailure('VALIDATION_FAILED', { field: 'workingDirectory' });
      }
      if (input.name !== undefined)
        this.assertUniqueName(doc, profile.appId, input.name, profile.id);
      const updated: Profile = {
        ...profile,
        name: input.name ?? profile.name,
        description: input.description ?? profile.description,
        color: input.color ?? profile.color,
        launch: {
          workingDirectory:
            workingDirectory === undefined ? profile.launch.workingDirectory : workingDirectory,
          inheritCredentialEnv:
            input.launch?.inheritCredentialEnv ?? profile.launch.inheritCredentialEnv,
        },
        updatedAt: this.now().toISOString(),
      };
      return { ...doc, profiles: doc.profiles.map((p) => (p.id === profile.id ? updated : p)) };
    });
    this.deps.logger.info('profile.updated', { id: input.id });
  }

  /**
   * Removes a profile's metadata only. The profile's configuration directory
   * (which may hold the target application's sign-in and history) is left on
   * disk and its location is returned so the UI can tell the user.
   */
  async delete(id: string): Promise<string | null> {
    let retained: string | null = null;
    await this.deps.store.update((doc) => {
      const profile = this.find(doc, id);
      retained = this.dataDirectory(profile);
      return {
        ...doc,
        profiles: doc.profiles.filter((p) => p.id !== id),
        lastLaunchedProfileId: doc.lastLaunchedProfileId === id ? null : doc.lastLaunchedProfileId,
      };
    });
    this.deps.logger.info('profile.deleted', { id, directoryRetained: retained !== null });
    return retained;
  }

  async updateSettings(patch: SettingsPatch): Promise<void> {
    if (patch.launchModes) {
      for (const appId of Object.keys(patch.launchModes)) {
        if (!this.deps.registry.get(appId))
          throw new AppFailure('VALIDATION_FAILED', { field: 'launchModes' });
      }
    }
    await this.deps.store.update((doc) => ({
      ...doc,
      settings: {
        ...doc.settings,
        ...patch,
        launchModes: { ...doc.settings.launchModes, ...patch.launchModes },
      },
    }));
    this.deps.logger.info('settings.updated', { fields: Object.keys(patch) });
  }

  /**
   * Records (or clears) the user's own check that an experimental profile
   * keeps its own sign-in. It is tied to the application version detected
   * now, so an update makes the profile ask for a new check.
   */
  async setManualCheck(id: string, checked: boolean): Promise<void> {
    await this.deps.store.update((doc) => {
      const profile = this.find(doc, id);
      const adapter = this.requireAdapter(profile.appId);
      if (
        !experimentalFor(adapter, this.deps.system.platform) ||
        profile.storage.kind === 'app-default'
      )
        throw new AppFailure('VALIDATION_FAILED', { field: 'manualCheck' });
      const manualCheck = checked
        ? { at: this.now().toISOString(), appVersion: this.detection(profile.appId).version }
        : null;
      return {
        ...doc,
        profiles: doc.profiles.map((p) => (p.id === id ? { ...p, manualCheck } : p)),
      };
    });
    this.deps.logger.info('profile.manual-check', { id, checked });
  }

  /** Resolves everything needed to act on a profile and refuses unavailable actions. */
  private async prepare(id: string) {
    const doc = this.deps.store.current();
    const profile = this.find(doc, id);
    const adapter = this.requireAdapter(profile.appId);
    const { dataDirectory, report } = await this.evaluate(profile);
    if (!report.launch.available) {
      throw new AppFailure('LAUNCH_NOT_AVAILABLE', { state: report.state });
    }
    if (profile.storage.kind === 'managed' && dataDirectory) {
      // The managed directory belongs to Profile Switcher; if the user removed
      // it, recreate it empty (equivalent to a fresh, signed-out profile).
      await createPrivateDirectory(dataDirectory);
    }
    return { profile, adapter, dataDirectory, detection: this.detection(profile.appId) };
  }

  private async recordLaunch(id: string, lastLaunch: LastLaunch): Promise<void> {
    if (this.deps.store.isReadOnly) return;
    try {
      await this.deps.store.update((doc) => ({
        ...doc,
        profiles: doc.profiles.map((p) => (p.id === id ? { ...p, lastLaunch } : p)),
        lastLaunchedProfileId: lastLaunch.outcome === 'started' ? id : doc.lastLaunchedProfileId,
      }));
    } catch (error) {
      // Failing to record history must not turn a successful launch into an error.
      this.deps.logger.warn('profile.record-launch-failed', { id, error });
    }
  }

  /** Separate browser windows can be opened on every supported OS. */
  private signInBrowsersSupported(): boolean {
    return isSupportedPlatform(this.deps.system.platform);
  }

  /** Whether applications here run a command file given in BROWSER. */
  private opensLinksByItself(): boolean {
    const { platform } = this.deps.system;
    return platform === 'darwin' || platform === 'linux';
  }

  private signInBrowser(settings: Settings): InstalledBrowser | null {
    if (!this.signInBrowsersSupported()) return null;
    return chooseBrowser(settings.signInBrowser, this.browsers.installed, this.browsers.defaultId);
  }

  /** The profile's own browser folder, created if needed. Its contents are never read. */
  private async browserDirectory(profile: Profile): Promise<string> {
    const dir = pathApiFor(this.deps.system.platform).join(
      this.deps.paths.profilesRoot,
      '_browser',
      profile.id,
    );
    await createPrivateDirectory(dir);
    return dir;
  }

  /** The adapter that signs in for a target: the application, or its desktop companion. */
  private signInAdapter(adapter: AppAdapter, target: SignInTarget): AppAdapter {
    if (target === 'app') return adapter;
    const companion = adapter.desktopCompanion
      ? this.deps.registry.get(adapter.desktopCompanion)
      : undefined;
    if (!companion) throw new AppFailure('VALIDATION_FAILED', { field: 'target' });
    return companion;
  }

  /**
   * Opens the profile's own browser window at the page where the user signs
   * in to the right account. The address comes from the adapter, never from
   * the renderer.
   */
  async openSignInBrowser(id: string, target: SignInTarget): Promise<{ browser: string }> {
    const profile = this.find(this.deps.store.current(), id);
    const adapter = this.signInAdapter(this.requireAdapter(profile.appId), target);
    if (profile.storage.kind === 'app-default')
      throw new AppFailure('VALIDATION_FAILED', { field: 'storage' });
    const browser = this.signInBrowser(this.settings());
    if (!browser) throw new AppFailure('BROWSER_NOT_AVAILABLE');
    await this.deps.launcher.openBrowser(
      browser,
      await this.browserDirectory(profile),
      adapter.accountUrl,
    );
    return { browser: browser.name };
  }

  private signInConfirmed(profile: Profile, target: SignInTarget): boolean {
    return (
      profile.storage.kind === 'app-default' ||
      profile.signInConfirmed.includes(target) ||
      this.confirmedSignIns.has(`${profile.id}/${target}`)
    );
  }

  /**
   * Everything the user has to know before this profile's first sign-in, so
   * it does not end up with, or replace, another profile's account.
   */
  private async signInStep(
    profile: Profile,
    adapter: AppAdapter,
    target: SignInTarget,
    plan: LaunchPlan,
  ): Promise<SignInStep> {
    const settings = this.settings();
    const signsIn = this.signInAdapter(adapter, target);
    const browser = this.signInBrowser(settings);
    const mustClose =
      signsIn.signInReachesAnyInstance && plan.type === 'desktop'
        ? (await this.deps.tracker.markedInstances(plan.target)).filter(
            (instance) => instance.profileId !== profile.id,
          )
        : [];
    return {
      target,
      appName: signsIn.displayName,
      site: new URL(signsIn.accountUrl).hostname,
      browser: browser?.name ?? null,
      browserUnavailable: browser ? null : settings.signInBrowser === 'off' ? 'off' : 'not-found',
      defaultBrowserSupported: this.browsers.defaultId !== null,
      automatic: plan.type === 'cli' && plan.env.set.BROWSER !== undefined && browser !== null,
      otherProfiles: this.deps.store
        .current()
        .profiles.filter((p) => p.appId === profile.appId && p.id !== profile.id)
        .map((p) => p.name),
      mustClose,
      linkReachesAnyInstance: signsIn.signInReachesAnyInstance === true,
    };
  }

  /**
   * Applies the user's confirmation. Returns false when an instance that could
   * receive the sign-in is running but was not on the list the user agreed
   * to close; the step is then shown again.
   */
  private async confirmSignIn(
    profile: Profile,
    step: SignInStep,
    decision: SignInDecision,
  ): Promise<{ confirmed: boolean; closedProfileIds: string[] }> {
    const agreed = new Set(decision.closeLaunchIds);
    if (step.mustClose.some((instance) => !agreed.has(instance.launchId)))
      return { confirmed: false, closedProfileIds: [] };
    const closedProfileIds = await this.closeInstances(profile, step.mustClose);
    this.confirmedSignIns.add(`${profile.id}/${step.target}`);
    if (!this.deps.store.isReadOnly) {
      await this.deps.store
        .update((doc) => ({
          ...doc,
          profiles: doc.profiles.map((p) =>
            p.id === profile.id && !p.signInConfirmed.includes(step.target)
              ? { ...p, signInConfirmed: [...p.signInConfirmed, step.target] }
              : p,
          ),
        }))
        .catch((error: unknown) =>
          this.deps.logger.warn('profile.record-sign-in-step-failed', { id: profile.id, error }),
        );
    }
    this.deps.logger.info('sign-in.step-confirmed', {
      id: profile.id,
      target: step.target,
      separateBrowser: step.browser !== null,
    });
    return { confirmed: true, closedProfileIds };
  }

  /**
   * For applications that open their sign-in page with the command in
   * BROWSER, points BROWSER at a per-profile opener that uses a separate
   * browser profile (its own folder under the managed profiles root), so each
   * Profile Switcher profile can stay signed in to its own account in the
   * browser too. The browser folder's contents are never read.
   */
  private async withSignInBrowser(
    profile: Profile,
    adapter: AppAdapter,
    plan: LaunchPlan,
  ): Promise<LaunchPlan> {
    const { platform } = this.deps.system;
    if (plan.type !== 'cli' || !this.opensLinksByItself()) return plan;
    if (!browserVariableUsable(adapter, platform)) return plan;
    if (profile.storage.kind === 'app-default') return plan;
    const browser = this.signInBrowser(this.settings());
    if (!browser) return plan;
    const p = pathApiFor(platform);
    const opener = p.join(this.deps.paths.launchersDir, `${profile.id}.browser.sh`);
    if (!browserVariableUsable(adapter, platform, opener)) {
      this.deps.logger.warn('launch.sign-in-browser-skipped', { reason: 'opener-path' });
      return plan;
    }
    const browserDir = await this.browserDirectory(profile);
    await fs.mkdir(this.deps.paths.launchersDir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(
      opener,
      buildBrowserOpener(browser, browserDir, this.deps.system.platform),
      { mode: 0o700 },
    );
    await fs.chmod(opener, 0o700);
    return { ...plan, env: { ...plan.env, set: { ...plan.env.set, BROWSER: opener } } };
  }

  /**
   * Claude Desktop opened with this profile's account: its own data folder
   * (under the managed profiles root, keyed by profile ID) passed as
   * --user-data-dir. Rests on the experimental Claude Desktop mechanism, so it
   * requires that setting; a profile using the application default opens
   * Claude Desktop normally.
   */
  private async desktopPlan(profile: Profile, adapter: AppAdapter): Promise<LaunchPlan> {
    const companion = adapter.desktopCompanion
      ? this.deps.registry.get(adapter.desktopCompanion)
      : undefined;
    if (!companion) throw new AppFailure('VALIDATION_FAILED', { field: 'target' });
    const experimental = this.settings().experimental;
    const shared = profile.storage.kind === 'app-default';
    if (!shared && !experimental.claudeDesktopIsolation)
      throw new AppFailure('EXPERIMENTAL_DISABLED', { app: companion.displayName });
    let dataDirectory: string | null = null;
    if (!shared) {
      dataDirectory = pathApiFor(this.deps.system.platform).join(
        this.deps.paths.profilesRoot,
        '_desktop',
        profile.id,
      );
      await createPrivateDirectory(dataDirectory);
    }
    return companion.buildLaunchPlan({
      profile: {
        ...profile,
        appId: companion.id,
        storage: shared ? { kind: 'app-default' } : { kind: 'managed' },
      },
      dataDirectory,
      detection: this.detection(companion.id),
      system: this.deps.system,
      experimental,
    });
  }

  /**
   * Other profiles of the same application that are running now. Only
   * instances the tracker has confirmed as the launched application can be
   * closed; profiles with untracked launches are reported separately.
   */
  private async switchCandidates(
    profile: Profile,
  ): Promise<{ running: SwitchCandidate[]; untrackedProfileIds: string[] }> {
    const siblings = new Set(
      this.deps.store
        .current()
        .profiles.filter((p) => p.appId === profile.appId && p.id !== profile.id)
        .map((p) => p.id),
    );
    const runtime = await this.runtime();
    const running: SwitchCandidate[] = [];
    const untracked = new Set<string>();
    for (const [profileId, instances] of Object.entries(runtime)) {
      if (!siblings.has(profileId)) continue;
      for (const instance of instances) {
        if (instance.state === 'running' && instance.pid !== null)
          running.push({ profileId, launchId: instance.launchId, pid: instance.pid });
        else untracked.add(profileId);
      }
    }
    return { running, untrackedProfileIds: [...untracked] };
  }

  /**
   * Switch mode: asks exactly the instances the user confirmed to quit, and
   * waits for them to exit. Each one is re-identified right before it is
   * asked, must still belong to another profile of the same application, and
   * is never force-killed. Instances that already exited are skipped.
   */
  private async closeForSwitch(profile: Profile, launchIds: readonly string[]): Promise<string[]> {
    const doc = this.deps.store.current();
    const targets: SwitchCandidate[] = [];
    for (const launchId of new Set(launchIds)) {
      const tracked = await this.deps.tracker.status(launchId);
      if (!tracked || tracked.status.state !== 'running' || tracked.status.pid === null) continue;
      const owner = doc.profiles.find((p) => p.id === tracked.profileId);
      if (!owner || owner.appId !== profile.appId || owner.id === profile.id) {
        throw new AppFailure('VALIDATION_FAILED', { field: 'switch' });
      }
      targets.push({ profileId: owner.id, launchId, pid: tracked.status.pid });
    }
    return this.closeInstances(profile, targets);
  }

  /** Asks already identified instances to quit and waits; fails if any stays open. */
  private async closeInstances(
    profile: Profile,
    targets: readonly SwitchCandidate[],
  ): Promise<string[]> {
    if (targets.length === 0) return [];
    const doc = this.deps.store.current();
    const outcomes = await Promise.all(
      targets.map(async (target) => ({
        ...target,
        ...(await this.deps.closer.close(target.pid)),
      })),
    );
    this.deps.logger.info('switch.closed', {
      target: profile.id,
      results: outcomes.map((o) => ({ profileId: o.profileId, pid: o.pid, exited: o.exited })),
    });
    const failed = outcomes.filter((o) => !o.exited);
    if (failed.length > 0) {
      const names = [...new Set(failed.map((o) => o.profileId))]
        .map((id) => doc.profiles.find((p) => p.id === id)?.name ?? id)
        .join(', ');
      throw new AppFailure('SWITCH_CLOSE_FAILED', { names }, `${failed.length} did not exit`);
    }
    return [...new Set(outcomes.map((o) => o.profileId))];
  }

  /**
   * Launches a new instance of the profile.
   *
   * In Concurrent mode (the default) and with `switch: { action: 'keep' }`,
   * launching never stops, signals, or reuses any other instance; each launch
   * is independent and gets its own launch ID and records.
   *
   * In Switch mode without a decision, nothing is launched while other
   * profiles of the same application are running: the caller receives
   * `confirm-switch` with those instances and asks the user. Only with
   * `switch: { action: 'close', launchIds }` are exactly those instances
   * asked to quit (see closeForSwitch) before the launch.
   *
   * A profile with its own folder is not started until the user has confirmed
   * the step before its first sign-in: without `signIn`, the caller receives
   * `confirm-sign-in`.
   */
  async launch(id: string, request: LaunchRequest = {}): Promise<LaunchOutcome> {
    const { profile, adapter, dataDirectory, detection } = await this.prepare(id);
    const plan =
      request.target === 'desktop'
        ? await this.desktopPlan(profile, adapter)
        : await this.withSignInBrowser(
            profile,
            adapter,
            adapter.buildLaunchPlan({
              profile,
              dataDirectory,
              detection,
              system: this.deps.system,
              experimental: this.settings().experimental,
            }),
          );

    let closedProfileIds: string[] = [];
    const target = request.target ?? 'app';
    if (!this.signInConfirmed(profile, target)) {
      // Enforced here, not only in the UI: a profile that has not been through
      // the step is never started.
      const step = await this.signInStep(profile, adapter, target, plan);
      if (!request.signIn) return { kind: 'confirm-sign-in', step };
      const result = await this.confirmSignIn(profile, step, request.signIn);
      if (!result.confirmed) return { kind: 'confirm-sign-in', step };
      closedProfileIds = result.closedProfileIds;
    }
    if (request.prepareOnly) return { kind: 'ready' };
    if (request.switch?.action === 'close') {
      closedProfileIds = [
        ...new Set([
          ...closedProfileIds,
          ...(await this.closeForSwitch(profile, request.switch.launchIds)),
        ]),
      ];
    } else if (!request.switch && launchModeFor(this.settings(), profile.appId) === 'switch') {
      const candidates = await this.switchCandidates(profile);
      if (candidates.running.length > 0) return { kind: 'confirm-switch', ...candidates };
    }

    const { tracker, system } = this.deps;
    const launchId = Buffer.from(this.deps.randomBytes(6)).toString('hex');
    const recordPid = plan.type === 'cli' && system.platform !== 'win32';
    if (recordPid) await tracker.ensureDirectory();
    try {
      const report = await this.deps.launcher.launch(plan, {
        profileId: profile.id,
        launchId,
        preferredTerminal: this.settings().preferredTerminal,
        pidFile: recordPid ? tracker.pidFileFor(profile.id, launchId) : null,
        onExit: () => tracker.markExited(launchId),
      });
      await tracker
        .register({
          launchId,
          profileId: profile.id,
          tracking: report.tracking,
          pid: report.pid,
          executable: plan.type === 'cli' ? plan.executable : plan.target,
          marker: plan.type === 'desktop' ? plan.marker : null,
          expectedEnv: plan.type === 'cli' ? { ...plan.env.set } : {},
        })
        .catch((error: unknown) => this.deps.logger.warn('runtime.register-failed', { error }));
      await this.recordLaunch(id, {
        at: this.now().toISOString(),
        outcome: 'started',
        method: report.method,
        isolation: report.isolation,
      });
      return { kind: 'launched', report: { ...report, closedProfileIds } };
    } catch (error) {
      const code = error instanceof AppFailure ? error.appError.code : 'INTERNAL_ERROR';
      await this.recordLaunch(id, {
        at: this.now().toISOString(),
        outcome: 'failed',
        method: null,
        isolation: plan.isolation,
        errorCode: code,
      });
      throw error;
    }
  }

  async verify(id: string): Promise<VerificationReport> {
    const doc = this.deps.store.current();
    const adapter = this.requireAdapter(this.find(doc, id).appId);
    if (!adapter.supportsVerification || !adapter.verify)
      throw new AppFailure('VERIFICATION_NOT_SUPPORTED');
    const { profile, dataDirectory, detection } = await this.prepare(id);
    const report = await adapter.verify({
      profile,
      dataDirectory,
      detection,
      system: this.deps.system,
      experimental: this.settings().experimental,
    });
    // Log the outcome only; account details are never logged or persisted.
    this.deps.logger.info('profile.verified', {
      id,
      matches: report.configDirectoryMatches,
      loggedIn: report.loggedIn,
      version: report.appVersion,
    });
    const email = report.account.email?.toLowerCase();
    return email
      ? { ...report, sameAccountProfileIds: await this.sameAccount(profile, adapter, email) }
      : report;
  }

  /**
   * Other profiles of the application that report the same account now. The
   * comparison happens in memory; addresses are not logged or stored.
   */
  private async sameAccount(
    profile: Profile,
    adapter: AppAdapter,
    email: string,
  ): Promise<string[]> {
    const others = this.deps.store
      .current()
      .profiles.filter((p) => p.appId === profile.appId && p.id !== profile.id)
      .slice(0, 12);
    const check = async (other: Profile): Promise<string | null> => {
      try {
        const { dataDirectory, report } = await this.evaluate(other);
        if (!report.launch.available || !adapter.verify) return null;
        const result = await adapter.verify({
          profile: other,
          dataDirectory,
          detection: this.detection(other.appId),
          system: this.deps.system,
          experimental: this.settings().experimental,
        });
        return result.loggedIn && result.account.email?.toLowerCase() === email ? other.id : null;
      } catch {
        return null;
      }
    };
    // A few at a time: each check starts the application once.
    const matches: Array<string | null> = [];
    for (let i = 0; i < others.length; i += 3)
      matches.push(...(await Promise.all(others.slice(i, i + 3).map(check))));
    return matches.filter((id): id is string => id !== null);
  }

  async copyCommand(id: string, shell: CommandShell): Promise<string> {
    const doc = this.deps.store.current();
    const adapter = this.requireAdapter(this.find(doc, id).appId);
    if (
      !adapter.supportsCopyCommand ||
      !(adapter.shellsFor?.(this.deps.system.platform) ?? []).includes(shell)
    ) {
      throw new AppFailure('VALIDATION_FAILED', { field: 'shell' });
    }
    const { profile, dataDirectory, detection } = await this.prepare(id);
    const plan = await this.withSignInBrowser(
      profile,
      adapter,
      adapter.buildLaunchPlan({
        profile,
        dataDirectory,
        detection,
        system: this.deps.system,
        experimental: this.settings().experimental,
      }),
    );
    if (plan.type !== 'cli') throw new AppFailure('VALIDATION_FAILED', { field: 'shell' });
    try {
      return buildCopyCommand(plan, shell, profile.launch.workingDirectory !== null);
    } catch (error) {
      if (error instanceof UnsafeValueError)
        throw new AppFailure('EXECUTABLE_INVALID', undefined, error.message);
      throw error;
    }
  }

  /** Directory to reveal in the OS file manager. Never a path supplied by the renderer. */
  async directoryToOpen(id: string): Promise<string> {
    const profile = this.find(this.deps.store.current(), id);
    const dir = this.dataDirectory(profile);
    if (!dir) throw new AppFailure('OPEN_FOLDER_FAILED', { reason: 'app-default' });
    const stat = await this.deps.system.files.stat(dir);
    if (!stat?.isDirectory) throw new AppFailure('DIRECTORY_MISSING');
    return dir;
  }

  currentDetections(): ReadonlyMap<string, DetectionResult> {
    return this.detections;
  }
}
