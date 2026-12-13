// Settings: three tabs — 账号管理 (this device's pairing), 同步管理 (bindings)
// and 本地日志 (diagnostics written by the worker).
//
// Deliberately not a wizard. The numbered steps live in onboarding.html, which
// a first-time user lands on; by the time someone reaches this page the pairing
// is done, so it reads as an admin panel: state first, actions next to the
// thing they act on, and a repair path only where one exists. The one thing
// this page still has to offer cold is the unpaired account tab, because
// re-pairing after a server move is an edit here, not a trip back to the guide.

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Alert,
  Badge,
  Button,
  Group,
  List,
  Modal,
  Stack,
  Switch,
  Tabs,
  Text,
} from '@mantine/core';
import { Section } from '../../ui/Section';
import { notifyError } from '../../ui/notify';
import { runtime } from '../../ui/optionsRuntime';
import { DiagnosticsPanel } from '../../ui/DiagnosticsPanel';
import { AccountTab } from '../../ui/AccountTab';
import { ResyncIntents } from '../../ui/ResyncIntents';
import { SyncTab } from '../../ui/SyncTab';
import { useSyncState } from '../../ui/useSyncState';
import { countScopeBookmarks } from '../../core/browser/scopeCount';
import type { ReconciliationIssueWire } from '../../core/protocol/types';

import type { IntentDecision } from '../../core/sync/resync';
import { originPatternFor } from '../../core/pairing/pairing';
import { BindForm } from '../../ui/BindForm';
import { mountFolderTree } from '../../ui/mountFolders';
import { FolderPickerField } from '../../ui/FolderPickerField';
import type { FolderTreeNode } from '../../ui/folderTree';
import { PairingForm, type PairingParams } from '../../ui/PairingForm';
import { errText } from '../../ui/runtime';
import { StartPageSettings } from '../../ui/StartPageSettings';
import { ActivityTab } from '../../ui/ActivityTab';
import { bindingStatus } from '../../ui/bindingStatus';
import { scopeLabel } from '../../ui/diagnosticLabels';
import { PontisLogo } from '../../ui/PontisLogo';
import { chromeApi } from '../../runtime/chromeApi';

/**
 * Which of the two packages this copy is.
 *
 * The start page belongs to the takeover build only: the standard build ships no
 * start-page entrypoint at all, so offering its settings here would configure a
 * page that does not exist. The define exists only in a production build.
 */
const newtabBuild = typeof __PONTIS_NEWTAB_BUILD__ !== 'undefined' && __PONTIS_NEWTAB_BUILD__;

type Tab = 'account' | 'sync' | 'activity' | 'start-page' | 'log';

/**
 * Where the page opens. The guide and the popup each mean a particular tab when
 * they send someone here, so making them click out of 账号管理 to get there
 * undoes the link.
 */
function initialTab(): Tab {
  const raw = window.location.hash.slice(1);
  const tabPart = raw.split('&')[0];
  if (tabPart === 'sync' || tabPart === 'log' || tabPart === 'activity') return tabPart;
  if (tabPart === 'start-page' && newtabBuild) return tabPart;
  return 'account';
}

function initialFocusBindingId(): string | null {
  const raw = window.location.hash.slice(1);
  for (const part of raw.split('&').slice(1)) {
    const [k, v] = part.split('=');
    if (k === 'binding' && v) return decodeURIComponent(v);
  }
  return null;
}

export function App() {
  const { chrome, db, bootstrap, client, adapter, pairing } = runtime;

  const [tab, setTab] = useState<Tab>(initialTab);
  const [focusBindingId, setFocusBindingId] = useState<string | null>(initialFocusBindingId);

  /** Switch tab and put it in the address.
   *
   * The hash is read on load so the guide and the popup can send someone to a
   * particular tab; without writing it back, the URL kept lying about where
   * the reader was, and a reload dropped them on 账号管理. replaceState rather
   * than location.hash so the back button does not walk through tabs the
   * reader already left. */
  const selectTab = useCallback((next: Tab) => {
    setTab(next);
    setFocusBindingId(null);
    window.history.replaceState(null, '', `#${next}`);
  }, []);
  const [unpairOpen, setUnpairOpen] = useState(false);
  /** Pairing collapses into the header once it is done; the form is for setup. */
  const [editPairing, setEditPairing] = useState(false);
  /** Which action is running: only its own button spins. */
  const sync = useSyncState();
  const {
    busy, error, setError, run, refresh,
    paired, serverHost, deviceLabel, update, installUrl,
    spaces, folders, addBinding, setAddBinding,
    bindings, sessions, attention, remountFolders, setRemountFolders, confirmUnbind, setConfirmUnbind,
    diagnostics, intents, intentChoices, setIntentChoice, setIntentChoices, defaultIntentDecision,
    issueChoices, setIssueChoices, counts,
    doBind, doUnbind, toggleSync, answerIssues, resolveIntents, doIntegrityCheck, doRemount,
  } = sync;

  // The hook keeps the last failure; this page no longer pins it above the tabs,
  // it surfaces it once as a corner notification and lets go.
  useEffect(() => {
    if (!error) return;
    notifyError(error, '操作失败');
    setError(null);
  }, [error, setError]);

  const doPair = (params: PairingParams) =>
    void run(
      'pair',
      async () => {
        // Granted inside the click gesture, before any other await: the server
        // sends no CORS headers on purpose, so without this origin permission
        // the first pairing fetch is a blocked cross-origin request.
        const origin = originPatternFor(params.serverUrl);
        const granted = await new Promise<boolean>((resolve) => {
          chrome.permissions.request({ origins: [origin] }, resolve);
        });
        if (!granted) throw new Error(`需要允许扩展访问 ${origin}`);
        const common = {
          serverUrl: params.serverUrl,
          deviceName: params.deviceName || '浏览器插件',
          browser: 'chromium',
          platform: navigator.platform,
        };
        if (params.mode === 'code') {
          await pairing.pairWithCode({ ...common, code: params.code });
        } else {
          await pairing.pair({ ...common, username: params.username, password: params.password });
        }
      },
      () => setEditPairing(false),
    );

  const doUnpair = async () => {
    // The server is told first, while the credential that authorises the call
    // still exists. If it cannot be reached the local half still goes — and the
    // account side is told about, because a device nobody revoked stays listed
    // as bound and keeps holding its space.
    const notified = await pairing.revokeSelf();
    await bootstrap.clearPairing();
    setEditPairing(true);
    await refresh();
    if (!notified) setError('没能通知服务器，这台设备在账户里仍显示为已绑定。请到设备页撤销它。');
  };

  const unbindTarget = bindings.find((b) => b.id === confirmUnbind);
  const unbindPending = unbindTarget
    ? Math.max(0, unbindTarget.receivedRevision - unbindTarget.appliedRevision)
    : 0;

  return (
    <div className="pontis-page">
      <header className="pontis-pageHead">
        <Group gap="xs" wrap="nowrap">
          <PontisLogo size={22} alt="Pontis" />
          <Text className="pontis-pageTitle">Pontis</Text>
          <Text size="md" fw={600}>
            设置
          </Text>
        </Group>
        <Text size="xs" c="dimmed">
          {paired ? `${serverHost}${deviceLabel ? ` · ${deviceLabel}` : ''}` : '尚未配对'}
        </Text>
      </header>

      <div className="pontis-pagePad">
        {!paired && (
          <Alert color="accentBlue" title="这台浏览器还没有配对" mb="md">
            <Stack gap="xs">
              <Text size="sm">
                登录后注册本设备，再选择要同步的空间和书签目录。
              </Text>
              <Group gap="xs" wrap="nowrap">
                <Button
                  size="xs"
                  component="a"
                  href={chrome.runtime.getURL('onboarding.html')}
                  target="_blank"
                >
                  打开初始设置
                </Button>
                <Text size="xs" c="dimmed">
                  或者直接在「账号管理」里登录
                </Text>
              </Group>
            </Stack>
          </Alert>
        )}

        <Tabs value={tab} onChange={(v) => selectTab((v as typeof tab) ?? 'account')}>
          <Tabs.List mb="md">
            <Tabs.Tab value="account">
              账号管理
            </Tabs.Tab>
            <Tabs.Tab
              value="sync"
              rightSection={
                attention.length > 0 ? (
                  <Badge size="xs" color="warningAmber" variant="filled" circle>
                    {attention.length}
                  </Badge>
                ) : undefined
              }
            >
              同步管理
            </Tabs.Tab>
            {newtabBuild && <Tabs.Tab value="start-page">起始页</Tabs.Tab>}
            <Tabs.Tab value="activity">活动</Tabs.Tab>
            <Tabs.Tab value="log">本地日志</Tabs.Tab>
          </Tabs.List>

          <Tabs.Panel value="account">
            <AccountTab
              paired={paired}
              serverHost={serverHost}
              deviceLabel={deviceLabel}
              bindingCount={bindings.length}
              pairBusy={busy === 'pair'}
              update={update}
              installUrl={installUrl}
              editing={editPairing}
              onEditingChange={setEditPairing}
              onPair={doPair}
              onUnpair={() => setUnpairOpen(true)}
            />
          </Tabs.Panel>

          <Tabs.Panel value="sync">
            <SyncTab sync={sync} paired={paired} focusBindingId={focusBindingId} />
          </Tabs.Panel>

          {newtabBuild && (
            <Tabs.Panel value="start-page">
              <Section
                title="起始页来源"
                hint="起始页是这套书签的快速访问视图，不是另一套收藏：它读取工作台中已有的内容，不创建第二棵树，也不改变同步范围。"
              >
                <StartPageSettings onChanged={refresh} />
              </Section>
            </Tabs.Panel>
          )}

          <Tabs.Panel value="activity">
            <ActivityTab paired={paired} />
          </Tabs.Panel>

          <Tabs.Panel value="log">
            <DiagnosticsPanel diagnostics={diagnostics} />
          </Tabs.Panel>
        </Tabs>
      </div>

      <Modal
        opened={!!unbindTarget}
        onClose={() => setConfirmUnbind(null)}
        title={`解绑「${unbindTarget?.spaceName ?? ''}」`}
      >
        <Stack gap="md">
          <Text size="sm">
            {unbindPending > 0
              ? `${unbindPending} 项还没同步的改动会被丢弃；`
              : ''}
            这台浏览器上的副本会被清空，服务器上的空间和其他设备都不受影响，书签也不会被删。
          </Text>
          <Group justify="flex-end" mt="lg">
            <Button variant="subtle" color="coolGray" onClick={() => setConfirmUnbind(null)}>
              取消
            </Button>
            <Button
              color="errorRed"
              loading={busy === `unbind:${unbindTarget?.id ?? ''}`}
              onClick={() =>
                unbindTarget && void doUnbind(unbindTarget.id).then(() => setConfirmUnbind(null))
              }
            >
              确认解绑
            </Button>
          </Group>
        </Stack>
      </Modal>

      <Modal opened={unpairOpen} onClose={() => setUnpairOpen(false)} title="解除配对">
        <Stack gap="md">
          <Text size="sm">
            这台设备会向服务器撤销自己的凭据，{bindings.length} 个绑定在服务器上一并解除；服务器上的空间和书签不变。
          </Text>
          <Text size="sm" c="dimmed">
            本机的副本不会立刻消失：重新配对会换一台设备身份，那时这些副本连同尚未上传的改动一起清除。有没同步上去的编辑，先同步再解除。
          </Text>
          <Group justify="flex-end" mt="lg">
            <Button variant="subtle" color="coolGray" onClick={() => setUnpairOpen(false)}>
              取消
            </Button>
            <Button
              color="errorRed"
              onClick={() => {
                setUnpairOpen(false);
                void doUnpair();
              }}
            >
              确认解除
            </Button>
          </Group>
        </Stack>
      </Modal>
    </div>
  );
}

/** A labelled line in the account summary. */
