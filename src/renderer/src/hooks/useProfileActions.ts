import { useCallback, useState } from 'react';
import type { AppSummary, CommandShell } from '@shared/domain/compatibility';
import type { LaunchRequest, ProfileView, SignInStep, SwitchCandidate } from '@shared/ipc';
import { useI18n } from '../i18n';
import { useController } from '../state';

/** Other running profiles that Switch mode offers to close before launching. */
export interface PendingSwitch {
  running: SwitchCandidate[];
  untrackedProfileIds: string[];
  target: LaunchTarget;
}

export type LaunchTarget = 'app' | 'desktop';

/** The step before a profile's first sign-in, and what continues after it. */
export interface PendingSignIn {
  step: SignInStep;
  /** Set when the user asked to copy the launch command rather than launch. */
  copyShell?: CommandShell;
}

/** Launch and copy-command actions shared by the dashboard card and the details dialog. */
export function useProfileActions(profile: ProfileView, app: AppSummary | undefined) {
  const { api, call, applySnapshot, notify, snapshot, refreshRuntime } = useController();
  const { ui, format, list } = useI18n();
  const [busy, setBusy] = useState<'launch' | 'desktop' | 'copy' | 'switch' | null>(null);
  /** Opening Claude Desktop needs the experimental option; the user is asked first. */
  const [desktopOptIn, setDesktopOptIn] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitch | null>(null);

  const [pendingSignIn, setPendingSignIn] = useState<PendingSignIn | null>(null);

  const copyCommand = useCallback(
    async (shell?: CommandShell) => {
      const target = shell ?? app?.copyCommandShells[0];
      if (!target) return;
      setBusy('copy');
      // A command for a profile that never signed in needs the same step as a launch.
      const ready = await call(() => api.launchProfile(profile.id, { prepareOnly: true }));
      if (!ready.ok || ready.value.kind === 'confirm-sign-in') {
        setBusy(null);
        if (ready.ok && ready.value.kind === 'confirm-sign-in')
          setPendingSignIn({ step: ready.value.step, copyShell: target });
        return;
      }
      const result = await call(() => api.copyLaunchCommand(profile.id, target));
      setBusy(null);
      if (result.ok)
        notify({ kind: 'success', title: format(ui.launch.commandCopied, { name: profile.name }) });
    },
    [api, app, call, format, notify, profile.id, profile.name, ui.launch.commandCopied],
  );

  const launchWith = useCallback(
    async (request: LaunchRequest) => {
      const target: LaunchTarget = request.target ?? 'app';
      setBusy(
        request.switch?.action === 'close' ? 'switch' : target === 'desktop' ? 'desktop' : 'launch',
      );
      const result = await call(() => api.launchProfile(profile.id, request), {
        quiet: target === 'desktop',
      });
      setBusy(null);
      if (!result.ok && result.error.code === 'EXPERIMENTAL_DISABLED') {
        setPendingSwitch(null);
        setDesktopOptIn(true);
        return;
      }
      if (!result.ok && target === 'desktop')
        notify({ kind: 'error', title: '', error: result.error });
      if (!result.ok) {
        setPendingSwitch(null);
        setPendingSignIn(null);
        // The failed attempt is recorded on the profile; refresh to show it.
        const refreshed = await api.getSnapshot().catch(() => null);
        if (refreshed?.ok) applySnapshot(refreshed.value);
        return;
      }
      const value = result.value;
      if (value.kind === 'confirm-sign-in') {
        // Nothing was launched: the user first has to go through the sign-in step.
        setPendingSignIn({ step: value.step });
        return;
      }
      setPendingSignIn(null);
      if (value.kind === 'ready') return;
      if (value.kind === 'confirm-switch') {
        // Switch mode: nothing was launched or closed; the user decides.
        setPendingSwitch({
          running: value.running,
          untrackedProfileIds: value.untrackedProfileIds,
          target,
        });
        return;
      }
      setPendingSwitch(null);
      applySnapshot(value.snapshot);
      const { report } = value;
      const closed = report.closedProfileIds.map(
        (id) => value.snapshot.profiles.find((p) => p.id === id)?.name ?? id,
      );
      notify({
        kind: 'success',
        title:
          closed.length > 0
            ? format(ui.launch.switched, {
                closed: list(closed),
                name: profile.name,
              })
            : report.terminal
              ? format(ui.launch.success, { name: profile.name, terminal: report.terminal })
              : format(ui.launch.successDirect, {
                  name: profile.name,
                  app: app?.displayName ?? profile.appId,
                }),
      });
      // Pick up the new instance sooner than the regular poll.
      setTimeout(() => void refreshRuntime(), 1_000);
    },
    [
      api,
      app,
      applySnapshot,
      call,
      format,
      list,
      notify,
      profile.appId,
      profile.id,
      profile.name,
      refreshRuntime,
      ui.launch,
    ],
  );

  const launch = useCallback(
    (target: LaunchTarget = 'app') => launchWith(target === 'desktop' ? { target } : {}),
    [launchWith],
  );

  /** The user agreed to turn on the experimental option and open Claude Desktop. */
  const confirmDesktopOptIn = useCallback(async () => {
    if (!snapshot) return;
    const result = await call(() =>
      api.updateSettings({
        experimental: { ...snapshot.settings.experimental, claudeDesktopIsolation: true },
      }),
    );
    setDesktopOptIn(false);
    if (!result.ok) return;
    applySnapshot(result.value);
    await launchWith({ target: 'desktop' });
  }, [api, applySnapshot, call, launchWith, snapshot]);

  const cancelDesktopOptIn = useCallback(() => setDesktopOptIn(false), []);

  const openSignInBrowser = useCallback(
    (target: LaunchTarget) => call(() => api.openSignInBrowser(profile.id, target)),
    [api, call, profile.id],
  );

  /** The user went through the step: continue with what they asked for. */
  const confirmSignIn = useCallback(async () => {
    if (!pendingSignIn) return;
    const { step, copyShell } = pendingSignIn;
    const signIn = { closeLaunchIds: step.mustClose.map((instance) => instance.launchId) };
    if (!copyShell) {
      await launchWith({ signIn, ...(step.target === 'desktop' ? { target: 'desktop' } : {}) });
      return;
    }
    setBusy('copy');
    const result = await call(() => api.launchProfile(profile.id, { signIn, prepareOnly: true }));
    setBusy(null);
    if (result.ok && result.value.kind === 'confirm-sign-in') {
      setPendingSignIn({ step: result.value.step, copyShell });
      return;
    }
    setPendingSignIn(null);
    if (!result.ok) return;
    if (result.value.kind === 'ready') applySnapshot(result.value.snapshot);
    await copyCommand(copyShell);
  }, [api, applySnapshot, call, copyCommand, launchWith, pendingSignIn, profile.id]);

  /** Looks for browsers again, e.g. after the user changed the default one, and refreshes the step. */
  const recheckSignIn = useCallback(async () => {
    if (!pendingSignIn) return;
    const refreshed = await call(() => api.refreshApps());
    if (refreshed.ok) applySnapshot(refreshed.value);
    const { target } = pendingSignIn.step;
    const result = await call(() =>
      api.launchProfile(profile.id, {
        prepareOnly: true,
        ...(target === 'desktop' ? { target } : {}),
      }),
    );
    if (result.ok && result.value.kind === 'confirm-sign-in')
      setPendingSignIn({ ...pendingSignIn, step: result.value.step });
  }, [api, applySnapshot, call, pendingSignIn, profile.id]);

  const cancelSignIn = useCallback(() => setPendingSignIn(null), []);

  /** Resolves a Switch-mode prompt: close exactly the listed instances, or open alongside them. */
  const resolveSwitch = useCallback(
    (choice: 'close' | 'keep') => {
      if (!pendingSwitch) return Promise.resolve();
      const target = pendingSwitch.target === 'desktop' ? { target: 'desktop' as const } : {};
      return launchWith(
        choice === 'close'
          ? {
              ...target,
              switch: {
                action: 'close',
                launchIds: pendingSwitch.running.map((instance) => instance.launchId),
              },
            }
          : { ...target, switch: { action: 'keep' } },
      );
    },
    [launchWith, pendingSwitch],
  );

  const cancelSwitch = useCallback(() => setPendingSwitch(null), []);

  const primary = useCallback(() => {
    const preferCopy =
      app?.kind === 'cli' &&
      app.supportsCopyCommand &&
      snapshot?.settings.cliLaunchBehavior === 'copy-command';
    return preferCopy ? copyCommand() : launch();
  }, [app, copyCommand, launch, snapshot?.settings.cliLaunchBehavior]);

  return {
    busy,
    launch,
    copyCommand,
    primary,
    pendingSignIn,
    openSignInBrowser,
    confirmSignIn,
    recheckSignIn,
    cancelSignIn,
    pendingSwitch,
    resolveSwitch,
    cancelSwitch,
    desktopOptIn,
    confirmDesktopOptIn,
    cancelDesktopOptIn,
  };
}
