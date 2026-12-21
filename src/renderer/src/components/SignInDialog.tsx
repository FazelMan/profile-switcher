import { useId, useState } from 'react';
import { AppWindow, Check, Power, RefreshCw, TriangleAlert } from 'lucide-react';
import type { ProfileView } from '@shared/ipc';
import type { LaunchTarget, PendingSignIn } from '../hooks/useProfileActions';
import { useI18n } from '../i18n';
import { useController } from '../state';
import { Button } from './Button';
import { Modal } from './Modal';

/**
 * The step before a profile's first sign-in. A sign-in page approves
 * whichever account the browser is signed in to, so signing in a second
 * profile from the same browser gives it (or replaces) the first one's
 * account. Continuing requires opening the profile's own browser window, or,
 * where none is available, explicitly accepting that risk.
 */
export function SignInDialog({
  profile,
  pending,
  busy,
  onOpenBrowser,
  onRecheck,
  onConfirm,
  onCancel,
}: {
  profile: ProfileView;
  pending: PendingSignIn;
  busy: boolean;
  onOpenBrowser(target: LaunchTarget): Promise<boolean>;
  onRecheck(): Promise<void>;
  onConfirm(): void;
  onCancel(): void;
}) {
  const { snapshot } = useController();
  const { ui, format, list } = useI18n();
  const bodyId = useId();
  const [opened, setOpened] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [working, setWorking] = useState<'open' | 'recheck' | null>(null);
  const { step } = pending;
  const text = ui.signInDialog;
  const name = profile.name;
  const others = step.otherProfiles.length > 0 ? list(step.otherProfiles) : null;
  const nameOf = (id: string) => snapshot?.profiles.find((p) => p.id === id)?.name ?? id;
  const ready = step.browser ? opened : accepted;

  const open = async () => {
    setWorking('open');
    if (await onOpenBrowser(step.target)) setOpened(true);
    setWorking(null);
  };
  const recheck = async () => {
    setWorking('recheck');
    await onRecheck();
    setWorking(null);
  };

  return (
    <Modal
      open
      title={format(text.title, { name })}
      onClose={onCancel}
      busy={busy}
      describedBy={bodyId}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            {ui.common.cancel}
          </Button>
          <Button
            variant={step.browser ? 'primary' : 'danger'}
            icon={
              step.mustClose.length > 0 ? <Power className="icon" aria-hidden="true" /> : undefined
            }
            loading={busy}
            disabled={!ready || busy || working !== null}
            onClick={onConfirm}
          >
            {step.mustClose.length > 0 ? text.closeAndContinue : text.continue}
          </Button>
        </>
      }
    >
      <div id={bodyId} className="switch-dialog" data-testid="sign-in-dialog">
        <p>
          {others
            ? format(text.why, { app: step.appName, name, others })
            : format(text.whyFirst, { app: step.appName, name })}
        </p>

        {step.browser ? (
          <ol className="steps">
            <li>
              <p>{format(text.stepOpen, { browser: step.browser, site: step.site, name })}</p>
              <Button
                variant={opened ? 'secondary' : 'primary'}
                icon={
                  opened ? (
                    <Check className="icon" aria-hidden="true" />
                  ) : (
                    <AppWindow className="icon" aria-hidden="true" />
                  )
                }
                loading={working === 'open'}
                disabled={busy}
                onClick={() => void open()}
              >
                {format(opened ? text.openAgain : text.open, { browser: step.browser, name })}
              </Button>
              {!step.defaultBrowserSupported && (
                <p className="field-help">
                  {format(text.defaultUnsupported, { browser: step.browser })}
                </p>
              )}
            </li>
            <li>
              <p>
                {format(step.automatic ? text.stepAutomatic : text.stepManual, {
                  app: step.appName,
                  name,
                })}
              </p>
            </li>
          </ol>
        ) : (
          <>
            <div className="callout tone-error" role="alert">
              <TriangleAlert className="icon" aria-hidden="true" />
              <div>
                <p className="callout-title">
                  {step.browserUnavailable === 'off' ? text.browserOff : text.browserNotFound}
                </p>
                <p>
                  {others
                    ? format(text.risk, { app: step.appName, name, others })
                    : format(text.riskFirst, { app: step.appName, name })}
                </p>
              </div>
            </div>
            <p>{step.browserUnavailable === 'off' ? text.fixOff : text.fixNotFound}</p>
            <div className="button-row">
              <Button
                icon={<RefreshCw className="icon" aria-hidden="true" />}
                loading={working === 'recheck'}
                disabled={busy}
                onClick={() => void recheck()}
              >
                {text.recheck}
              </Button>
            </div>
            <label className="checkbox-row warning">
              <input
                type="checkbox"
                checked={accepted}
                disabled={busy}
                onChange={(event) => setAccepted(event.target.checked)}
              />
              <span>
                {others
                  ? format(text.accept, { name, others })
                  : format(text.acceptFirst, { name })}
              </span>
            </label>
          </>
        )}

        {step.linkReachesAnyInstance && (
          <div className="callout tone-warn">
            <TriangleAlert className="icon" aria-hidden="true" />
            <div>
              <p>{format(text.link, { app: step.appName })}</p>
              {step.mustClose.length > 0 && (
                <>
                  <p>{text.willClose}</p>
                  <ul className="switch-list">
                    {step.mustClose.map((instance) => (
                      <li key={instance.launchId}>
                        {format(ui.switchDialog.instance, {
                          profile: nameOf(instance.profileId),
                          pid: instance.pid,
                        })}
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </div>
          </div>
        )}

        {profile.dataDirectory && (
          <div>
            <p className="field-help">{text.keptIn}</p>
            <p className="path">{profile.dataDirectory}</p>
          </div>
        )}
      </div>
    </Modal>
  );
}
