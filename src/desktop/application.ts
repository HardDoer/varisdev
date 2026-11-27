import '../runtime/settings-entry.mjs';
import type {ImageContent} from '@earendil-works/pi-ai';
import {environmentSettings} from '../runtime/environment.mjs';
import {openBrowser} from '../runtime/browser.mjs';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  shell,
  Tray,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from 'electron';
import {isAbsolute, join} from 'node:path';
import {spawn} from 'node:child_process';
import {
  accessSync,
  closeSync,
  openSync,
  constants,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import {RuntimeManager, defaultDataDir} from '../runtime/manager.ts';
import {
  prepareWindowsLauncher,
  windowsAppId,
} from '../runtime/windows-launcher.ts';
import {
  publicUpdateStatus,
  requireUpdateRestart,
  updateMessage,
  updateRestartCommand,
} from './updates.ts';
import type {DesktopStartup} from './startup.ts';
import {fileURLToPath} from 'node:url';
import {DashboardInputError} from '../dashboard/errors.ts';
import {
  DashboardHub,
  type StoppedMessages,
  type AgentSessionRequest,
  type AgentSessionResult,
} from '../dashboard/hub.ts';
import type {DashboardSnapshot} from '../dashboard/state.ts';
import {ExternalSessionRequests} from './ipc.ts';
import {DesktopCommands} from './commands.ts';
import {
  DesktopCompletionSound,
  playDesktopCompletionSound,
} from './completion-sound.ts';
import {DesktopSnapshotDelivery} from './snapshot-delivery.ts';
import {DesktopPreferences} from './preferences.ts';
import {DesktopWhatsNew} from './whats-new.ts';
import {DesktopTray} from './tray.ts';
import {DesktopTerminals} from './terminal.ts';
import {DesktopTerminalProfiles} from './terminal-profiles.ts';
import {openConversationFile, openConversationURL} from './files.ts';
import {DesktopAccounts} from './accounts.ts';
import {DesktopToolSettings} from './tool-settings.ts';
import {
  hasConversationImage,
  readConversationImage,
} from '../conversation-images.ts';
import type {ConversationImageResponse} from '../visualizations.ts';
import type {
  SessionFeatures,
  SessionConfiguration,
} from '../dashboard/features.ts';

const createDashboardParent: typeof import('../dashboard/parent.ts').createDashboardParent =
  async (...args) => {
    const {createDashboardParent} = await import('../dashboard/parent.ts');
    return createDashboardParent(...args);
  };

app.setName('VarisDev');
if (process.platform === 'win32') app.setAppUserModelId(windowsAppId);
const installRoot =
  process.env.VARISDEV_INSTALL_ROOT ??
  fileURLToPath(new URL('../../../../', import.meta.url));
const runtime = new RuntimeManager({
  installRoot,
  runningRoot: fileURLToPath(new URL('../../../../', import.meta.url)),
});
await runtime.refreshEnvironment();
const profile =
  process.env.PIDEV_DESKTOP_DATA_DIR ?? join(defaultDataDir(), 'desktop');
mkdirSync(join(profile, 'temp'), {recursive: true});
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setPath('temp', join(profile, 'temp'));
const preferences = new DesktopPreferences(profile);
const terminalProfiles = new DesktopTerminalProfiles(preferences);
const terminals = new DesktopTerminals(
  event => {
    if (mainWindow && !mainWindow.isDestroyed())
      mainWindow.webContents.send('pidev:terminal', event);
  },
  undefined,
  {profiles: terminalProfiles},
);
const whatsNew = new DesktopWhatsNew(
  preferences,
  runtime.status().currentVersion,
);

const pageUrl = new URL(
  '../../../../assets/dashboard/index.html',
  import.meta.url,
);
const preloadPath = fileURLToPath(
  new URL('../../../../assets/desktop/preload.cjs', import.meta.url),
);
const iconPath = fileURLToPath(
  new URL(
    `../../../../assets/desktop/robot-crow.${process.platform === 'win32' ? 'ico' : 'png'}`,
    import.meta.url,
  ),
);
const cwdArgument = process.argv
  .find(argument => argument.startsWith('--pidev-cwd='))
  ?.slice('--pidev-cwd='.length);
const launchCwd =
  cwdArgument && isAbsolute(cwdArgument) ? cwdArgument : process.cwd();
const projectArgument = process.argv
  .find(argument => argument.startsWith('--varisdev-project='))
  ?.slice('--varisdev-project='.length);
const launchProject =
  projectArgument && isAbsolute(projectArgument) ? projectArgument : undefined;
const replacingTerminal = process.argv.includes('--pidev-startup');
let transferringStartup = replacingTerminal;
let startupInteractionWaiting = false;
const standalone = process.argv.includes('--varisdev-launcher');
const primaryInstance =
  !standalone || app.requestSingleInstanceLock({project: launchProject});
let desktopReady = false;
const startupComplete = Promise.withResolvers<void>();
const pendingProjects: Array<string | undefined> = [];
let receiveStartup: ((startup: DesktopStartup) => void) | undefined;
const startupRequest = replacingTerminal
  ? new Promise<DesktopStartup>(resolve => {
      receiveStartup = resolve;
    })
  : undefined;
const hub = new DashboardHub(
  undefined,
  (request, interaction) =>
    createDashboardParent(request, undefined, undefined, interaction),
  launchCwd,
);
const toolSettings = new DesktopToolSettings({
  sessionFeatures: sessionId => hub.sessionFeatures(sessionId),
});
let mainWindow: BrowserWindow | undefined;
let desktopTray: DesktopTray | undefined;
const completionSound = new DesktopCompletionSound(hub, {
  window: () => mainWindow,
  play: shouldPlay =>
    playDesktopCompletionSound({
      path: fileURLToPath(
        new URL('../../../../assets/windows_98_ding.wav', import.meta.url),
      ),
      shouldPlay,
      beep: () => shell.beep(),
    }),
});
const desktopCommands = new DesktopCommands({
  clipboard,
  lastAssistantText: sessionId => hub.lastAssistantText(id(sessionId)),
  showQuitConfirmation: options => dialog.showMessageBox(mainWindow!, options),
  quit: () => app.quit(),
});
const accounts = new DesktopAccounts({
  openBrowser: url =>
    openBrowser(url, {fallback: target => shell.openExternal(target)}),
  changed: state => {
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      !mainWindow.webContents.isDestroyed()
    )
      mainWindow.webContents.send('varisdev:accounts', state);
  },
});
const snapshotDelivery = new DesktopSnapshotDelivery(hub);
let shuttingDown = false;
let cleanupFinished = false;
let restarting = false;
let closeConfirmationReady = false;
let closeConfirmationId = 0;
let closeConfirmation:
  {id: number; resolve: (accepted: boolean) => void} | undefined;
let sessionOperations = 0;
const closingSessions = new Set<string>();
let updateTimer: NodeJS.Timeout | undefined;
const sessionActions = new Set([
  'pidev:create-session',
  'pidev:close-session',
  'pidev:rename-session',
  'pidev:prompt-session',
  'pidev:agent-session',
  'pidev:save-agent-template',
  'pidev:delete-agent-template',
  'pidev:configure-session',
  'pidev:compact-session',
  'pidev:reload-session',
]);
let attachedSessionId: string | undefined;
const requests = new ExternalSessionRequests(
  request =>
    new Promise<void>((resolve, reject) => {
      if (!process.connected || !process.send) {
        reject(new Error('The attached workspace disconnected.'));
        return;
      }
      process.send(request, error => (error ? reject(error) : resolve()));
    }),
  () => !!process.connected,
);
const externalControl = {
  prompt: (sessionId: string, prompt: string, images?: ImageContent[]) =>
    requests.request('prompt', sessionId, images ? {prompt, images} : prompt),
  abort: (sessionId: string) =>
    requests.request<StoppedMessages>('abort', sessionId),
  agentSession: (sessionId: string, request: AgentSessionRequest) =>
    requests.request<AgentSessionResult>('agentSession', sessionId, request),
  cancelAgent: (sessionId: string, agentId: string) =>
    requests.request('cancelAgent', sessionId, agentId),
  features: (sessionId: string) =>
    requests.request<SessionFeatures>('features', sessionId),
  configure: (sessionId: string, input: SessionConfiguration) =>
    requests.request('configure', sessionId, input),
  compact: (sessionId: string, instructions?: string) =>
    requests.request('compact', sessionId, instructions),
  reload: (sessionId: string) => requests.request('reload', sessionId),
};

function isLocalPage(url: string): boolean {
  try {
    const target = new URL(url);
    target.hash = '';
    return target.href === pageUrl.href;
  } catch {
    return false;
  }
}

function trusted(
  event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
): boolean {
  return (
    !!mainWindow &&
    !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame &&
    isLocalPage(event.senderFrame.url)
  );
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 256) {
    throw new DashboardInputError('Choose a valid workspace.');
  }
  return value;
}

function handle(
  channel: string,
  action: (...args: unknown[]) => unknown,
): void {
  ipcMain.handle(channel, async (event, ...args: unknown[]) => {
    if (!trusted(event) || shuttingDown || restarting) {
      return {ok: false, error: 'This desktop window is unavailable.'};
    }
    const sessionAction = sessionActions.has(channel);
    if (sessionAction) sessionOperations++;
    try {
      return {ok: true, value: await action(...args)};
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof Error && error.message
            ? updateMessage(error.message)
            : 'The request could not be completed.',
      };
    } finally {
      if (sessionAction) sessionOperations--;
    }
  });
}

function terminalWorkspace(workspaceId: unknown) {
  const selected = hub
    .deliverySnapshot()
    .sessions.find(item => item.session.id === id(workspaceId));
  if (!selected || closingSessions.has(selected.session.id))
    throw new DashboardInputError('Choose an open workspace.');
  return selected.session;
}

function ownedTerminal(terminalId: unknown): string {
  const selected = id(terminalId);
  const workspaceId = terminals.workspaceFor(selected);
  if (!workspaceId) throw new DashboardInputError('Choose an open terminal.');
  terminalWorkspace(workspaceId);
  return selected;
}

async function openWorkspaceTerminal(
  workspaceId: unknown,
  terminalId?: unknown,
  profileId?: unknown,
  create = false,
) {
  const selected = terminalWorkspace(workspaceId);
  if (profileId !== undefined && typeof profileId !== 'string')
    throw new DashboardInputError('Choose an installed shell profile.');
  const terminal = await (create
    ? terminals.create(selected.id, selected.cwd, profileId)
    : terminals.open(
        selected.id,
        selected.cwd,
        terminalId === undefined ? undefined : id(terminalId),
      ));
  if (
    closingSessions.has(selected.id) ||
    !hub
      .deliverySnapshot()
      .sessions.some(item => item.session.id === selected.id)
  ) {
    terminals.closeWorkspace(selected.id);
    throw new DashboardInputError('This workspace has closed.');
  }
  return terminal;
}

function installHandlers(): void {
  ipcMain.on('varisdev:register-close-confirmation', event => {
    if (trusted(event)) closeConfirmationReady = true;
  });
  ipcMain.on('varisdev:show-close-confirmation', (event, requestId) => {
    if (
      closeConfirmation &&
      closeConfirmation.id === requestId &&
      trusted(event)
    )
      showWindow();
  });
  handle('varisdev:answer-close-confirmation', (requestId, accepted) => {
    if (closeConfirmation && closeConfirmation.id === requestId)
      finishCloseConfirmation(accepted === true);
  });
  handle('pidev:desktop-command', (action, input) =>
    desktopCommands.execute(action, input),
  );
  handle('varisdev:get-tool-settings', sessionId =>
    toolSettings.getToolSettings(
      sessionId === undefined ? undefined : id(sessionId),
    ),
  );
  handle('varisdev:save-tool-settings', (section, value, sessionId) =>
    toolSettings.saveToolSettings(
      section,
      value,
      sessionId === undefined ? undefined : id(sessionId),
    ),
  );
  handle('varisdev:get-whats-new', async () => {
    await startupComplete.promise;
    return whatsNew.get();
  });
  handle('varisdev:mark-whats-new-seen', version => whatsNew.markSeen(version));
  handle('varisdev:get-agent-notice', () => ({
    acknowledged: preferences.agentNoticeAcknowledged(),
  }));
  handle('varisdev:acknowledge-agent-notice', () =>
    preferences.acknowledgeAgentNotice(),
  );
  handle('varisdev:get-environment', () => environmentSettings().get());
  handle('varisdev:save-environment', (name, value) =>
    environmentSettings().save(name, value),
  );
  handle('varisdev:get-accounts', () => accounts.get());
  handle('varisdev:account-start', (provider, method) =>
    accounts.start(provider, method),
  );
  handle('varisdev:account-respond', (attempt, prompt, value) =>
    accounts.respond(attempt, prompt, value),
  );
  handle('varisdev:account-cancel', attempt => accounts.cancel(attempt));
  handle('varisdev:account-link', (attempt, index) =>
    accounts.openLink(attempt, index),
  );
  handle('varisdev:get-update-status', () =>
    publicUpdateStatus(runtime.status()),
  );
  handle('varisdev:check-updates', async () =>
    publicUpdateStatus(await runtime.check()),
  );
  handle('varisdev:install-update', async () =>
    publicUpdateStatus(await runtime.update()),
  );
  handle('varisdev:restart-update', restartForUpdate);
  handle('varisdev:conversation-image', (imageId, variant = 'thumbnail') => {
    if (
      typeof imageId !== 'string' ||
      imageId.length > 96 ||
      (variant !== 'thumbnail' && variant !== 'full')
    )
      throw new DashboardInputError('Choose a valid conversation image.');
    if (!hasConversationImage(imageId) && attachedSessionId)
      return requests.request<ConversationImageResponse>(
        'conversationImage',
        attachedSessionId,
        {imageId, variant},
      );
    return readConversationImage(imageId, variant);
  });
  handle('varisdev:app-themes', async sessionId => {
    const selected =
      sessionId === undefined
        ? undefined
        : hub
            .deliverySnapshot()
            .sessions.find(item => item.session.id === id(sessionId));
    if (sessionId !== undefined && !selected)
      throw new DashboardInputError('Choose a valid workspace.');
    const {loadPluginThemes} = await import('./plugin-themes.ts');
    return loadPluginThemes({cwd: selected?.session.cwd ?? launchCwd});
  });
  handle('pidev:get-state', () => hub.deliverySnapshot());
  handle('pidev:recent-projects', () => preferences.recentProjects());
  handle('pidev:list-sessions', cwd => hub.listSessions(cwd));
  handle('pidev:open-workspace-configuration', async cwd => {
    const folder = await hub.workspaceConfigurationFolder(cwd);
    const error = await shell.openPath(folder);
    if (error) throw new DashboardInputError(error);
  });
  handle('pidev:create-session', async input => {
    const previousIds = hub
      .deliverySnapshot()
      .sessions.map(item => item.session.id);
    try {
      const result = await hub.createSession(input);
      const cwd = hub
        .deliverySnapshot()
        .sessions.find(item => item.session.id === result.id)!.session.cwd;
      try {
        preferences.rememberFolder(cwd);
      } catch (error) {
        // The conversation is already open. A history write failure must not
        // tell the renderer to retry creation and produce another session.
        console.error('Could not remember the recent project:', error);
      }
      return result;
    } finally {
      // Resume may replace sessions without going through the explicit close
      // handler. Release their native terminals even after a partial failure.
      const retained = new Set(
        hub.deliverySnapshot().sessions.map(item => item.session.id),
      );
      for (const sessionId of previousIds)
        if (!retained.has(sessionId)) terminals.closeWorkspace(sessionId);
    }
  });
  handle('pidev:close-session', async sessionId => {
    const parentId = id(sessionId);
    closingSessions.add(parentId);
    try {
      terminals.closeWorkspace(parentId);
      await hub.closeSession(parentId);
    } finally {
      closingSessions.delete(parentId);
    }
  });
  handle('pidev:rename-session', (sessionId, input) =>
    hub.renameSession(id(sessionId), input),
  );
  handle('pidev:prompt-session', (sessionId, input) =>
    hub.promptSession(id(sessionId), input),
  );
  handle('pidev:abort-session', sessionId => hub.abortSession(id(sessionId)));
  handle('pidev:list-agent-templates', cwd => hub.listAgentTemplates(cwd));
  handle('pidev:save-agent-template', (cwd, input) =>
    hub.saveAgentTemplate(cwd, input),
  );
  handle('pidev:delete-agent-template', (cwd, input) =>
    hub.deleteAgentTemplate(cwd, input),
  );
  handle('pidev:agent-session', async (sessionId, request) => {
    const workspaceId = id(sessionId);
    const result = await hub.agentSession(workspaceId, request);
    if (result && 'workspaceClosed' in result && result.workspaceClosed)
      terminals.closeWorkspace(workspaceId);
    return result;
  });
  handle('pidev:cancel-agent', (sessionId, agentId) =>
    hub.cancelAgent(id(sessionId), agentId),
  );
  handle('pidev:respond-to-dialog', (sessionId, dialogId, value) =>
    hub.respondToDialog(id(sessionId), dialogId, value),
  );
  handle('pidev:session-features', sessionId =>
    hub.sessionFeatures(id(sessionId)),
  );
  handle('pidev:configure-session', (sessionId, input) =>
    hub.configureSession(id(sessionId), input),
  );
  handle('pidev:compact-session', (sessionId, instructions) =>
    hub.compactSession(id(sessionId), instructions),
  );
  handle('pidev:reload-session', sessionId => hub.reloadSession(id(sessionId)));
  handle('pidev:workspace', sessionId => hub.workspace(id(sessionId)));
  handle('pidev:read-markdown', (sessionId, path) =>
    hub.readMarkdown(id(sessionId), path),
  );
  handle('pidev:save-markdown', (sessionId, path, content, version) =>
    hub.saveMarkdown(id(sessionId), path, content, version),
  );
  handle('pidev:terminal-profiles', () => terminalProfiles.get());
  handle('pidev:default-terminal-profile', profileId =>
    terminalProfiles.setDefault(profileId),
  );
  handle('pidev:save-terminal-profile', input => terminalProfiles.save(input));
  handle('pidev:remove-terminal-profile', profileId =>
    terminalProfiles.remove(profileId),
  );
  handle('pidev:choose-terminal-executable', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Choose a terminal application',
      properties: ['openFile'],
      buttonLabel: 'Choose application',
      ...(process.platform === 'win32'
        ? {filters: [{name: 'Executables', extensions: ['exe', 'com']}]}
        : {}),
    });
    return result.canceled ? undefined : result.filePaths[0];
  });
  handle('pidev:list-terminals', async workspaceId => {
    const selected = terminalWorkspace(workspaceId);
    const snapshots = await terminals.listReady(selected.id);
    terminalWorkspace(selected.id);
    return snapshots;
  });
  handle('pidev:create-terminal', (workspaceId, profileId) =>
    openWorkspaceTerminal(workspaceId, undefined, profileId, true),
  );
  handle('pidev:open-terminal', (workspaceId, terminalId) =>
    openWorkspaceTerminal(workspaceId, terminalId),
  );
  handle('pidev:terminal-write', (terminalId, data) =>
    terminals.write(ownedTerminal(terminalId), data),
  );
  handle('pidev:terminal-resize', (terminalId, cols, rows) =>
    terminals.resize(ownedTerminal(terminalId), cols, rows),
  );
  handle('pidev:terminal-close', terminalId =>
    terminals.close(ownedTerminal(terminalId)),
  );
  handle('pidev:open-external', url =>
    openConversationURL(url, target =>
      openBrowser(target, {fallback: value => shell.openExternal(value)}),
    ),
  );
  handle('pidev:open-file', (sessionId, path) => {
    const selected = hub
      .deliverySnapshot()
      .sessions.find(item => item.session.id === id(sessionId));
    if (!selected) throw new DashboardInputError('Choose a valid workspace.');
    return openConversationFile(selected.session.cwd, path, shell.openPath);
  });
  handle('pidev:choose-folder', async () => {
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Choose a project folder',
      defaultPath: preferences.folder(launchCwd),
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: 'Open folder',
    });
    return result.canceled ? undefined : result.filePaths[0];
  });
}

function installMenu(): void {
  const menu: MenuItemConstructorOptions[] = [];
  if (process.platform === 'darwin') menu.push({role: 'appMenu'});
  menu.push(
    {
      label: 'File',
      submenu: [{role: 'quit', label: 'Quit VarisDev'}],
    },
    {role: 'editMenu'},
    {
      label: 'View',
      submenu: [
        {role: 'reload'},
        {type: 'separator'},
        {role: 'resetZoom'},
        {role: 'zoomIn'},
        {role: 'zoomOut'},
        {type: 'separator'},
        {role: 'togglefullscreen'},
      ],
    },
    {
      label: 'Updates',
      submenu: [
        {
          label: 'Check for updates…',
          click: () => {
            showWindow();
            mainWindow?.webContents.send('varisdev:show-updates');
            void runtime.check().catch(() => {});
          },
        },
      ],
    },
    {role: 'windowMenu'},
  );
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
}

function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  snapshotDelivery.refresh();
}

function finishCloseConfirmation(accepted: boolean): void {
  const confirmation = closeConfirmation;
  closeConfirmation = undefined;
  confirmation?.resolve(accepted);
}

function resetCloseConfirmation(): void {
  closeConfirmationReady = false;
  finishCloseConfirmation(false);
}

function sendConfigurationClose(
  channel:
    'varisdev:confirm-close-configurations' | 'varisdev:closing-configurations',
  id?: number,
): boolean {
  const window = mainWindow;
  if (!window || window.isDestroyed() || window.webContents.isDestroyed())
    return false;
  try {
    window.webContents.send(channel, id);
    return true;
  } catch (error) {
    console.error('Could not reach the agent configurations editor:', error);
    return false;
  }
}

function confirmCloseConfigurations(): Promise<boolean> {
  if (!closeConfirmationReady) return Promise.resolve(true);
  const {promise, resolve} = Promise.withResolvers<boolean>();
  const id = ++closeConfirmationId;
  closeConfirmation = {id, resolve};
  if (!sendConfigurationClose('varisdev:confirm-close-configurations', id))
    finishCloseConfirmation(false);
  return promise;
}

function installTray(): void {
  let tray: Tray | undefined;
  try {
    const size = process.platform === 'darwin' ? 18 : 22;
    tray = new Tray(
      process.platform === 'win32'
        ? iconPath
        : nativeImage
            .createFromPath(iconPath)
            .resize({width: size, height: size}),
    );
    desktopTray = new DesktopTray(hub, {
      tray,
      buildMenu: template => Menu.buildFromTemplate(template),
      showWindow,
      quit: () => app.quit(),
    });
  } catch (error) {
    tray?.destroy();
    console.error('Could not create the system tray icon:', error);
  }
}

async function createWindow(): Promise<void> {
  const windowsLauncher =
    process.platform === 'win32'
      ? await prepareWindowsLauncher({
          installRoot,
          runtimeRoot: fileURLToPath(new URL('../../../../', import.meta.url)),
          profile,
          dataDir: runtime.dataDir,
          nodeExecutable: process.env.VARISDEV_NODE_EXECUTABLE,
        })
      : undefined;
  mainWindow = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1100,
    minHeight: 760,
    backgroundColor: '#10171d',
    title: 'VarisDev',
    icon: iconPath,
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  snapshotDelivery.attach(mainWindow);
  if (windowsLauncher) mainWindow.setAppDetails(windowsLauncher.appDetails);
  mainWindow.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  mainWindow.webContents.on(
    'did-start-navigation',
    (_event, _url, inPlace, isMainFrame) => {
      if (!isMainFrame) return;
      if (!inPlace) resetCloseConfirmation();
      accounts.cancel(accounts.snapshot().attempt?.id);
    },
  );
  mainWindow.webContents.on('render-process-gone', resetCloseConfirmation);
  mainWindow.on('unresponsive', () => finishCloseConfirmation(false));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isLocalPage(url)) event.preventDefault();
  });
  mainWindow.webContents.on('will-frame-navigate', event => {
    if (!event.isMainFrame || !isLocalPage(event.url)) event.preventDefault();
  });
  mainWindow.webContents.on('will-attach-webview', event =>
    event.preventDefault(),
  );
  mainWindow.webContents.session.setPermissionRequestHandler(
    (_contents, _permission, callback) => callback(false),
  );
  mainWindow.webContents.session.setPermissionCheckHandler(() => false);
  mainWindow.on('page-title-updated', event => event.preventDefault());
  mainWindow.on('close', event => {
    if (cleanupFinished) return;
    event.preventDefault();
    if (shuttingDown || restarting || closeConfirmation) return;
    if (desktopTray?.isAvailable()) mainWindow!.hide();
    else app.quit();
  });
  mainWindow.once('ready-to-show', showWindow);
  mainWindow.once('closed', () => {
    resetCloseConfirmation();
    mainWindow = undefined;
  });
  await mainWindow.loadFile(fileURLToPath(pageUrl));
}

async function restartForUpdate(selectedSessionId?: unknown): Promise<void> {
  if (closeConfirmation) return;
  const selectedId =
    selectedSessionId === undefined
      ? hub.deliverySnapshot().selectedSessionId
      : id(selectedSessionId);
  function checkRestart() {
    const snapshot = hub.deliverySnapshot();
    const selected = snapshot.sessions.find(
      item => item.session.id === selectedId,
    );
    if (selectedId !== undefined && !selected)
      throw new DashboardInputError('Choose a valid workspace.');
    requireUpdateRestart(runtime.status(), snapshot, sessionOperations);
    if (accounts.snapshot().attempt)
      throw new Error('Finish or cancel account setup before restarting.');
    return selected;
  }
  checkRestart();
  if (!(await confirmCloseConfigurations())) return;
  const selected = checkRestart();
  restarting = true;
  const command = updateRestartCommand(
    installRoot,
    process.env.VARISDEV_NODE_EXECUTABLE,
    process.execPath,
    selected?.session.cwd,
  );
  const restartEnvironment = [
    ...new Set([
      'ELECTRON_RUN_AS_NODE',
      'VARISDEV_DESKTOP_RESTORE',
      ...Object.keys(process.env).filter(
        key => process.env[key] !== command.env[key],
      ),
    ]),
  ];
  const previousEnvironment = Object.fromEntries(
    restartEnvironment.map(key => [key, process.env[key]]),
  );
  try {
    accessSync(command.executable, constants.X_OK);
    accessSync(command.args[0], constants.R_OK);
    if (
      !statSync(command.executable).isFile() ||
      !statSync(command.args[0]).isFile()
    )
      throw new Error('The VarisDev launcher is not a file.');
    const saved = hub.restartSnapshots();
    const selectedIndex = saved.findIndex(parent =>
      parent.entries.some(
        entry => entry.type === 'session' && entry.id === selectedId,
      ),
    );
    if (selectedIndex > 0) saved.unshift(...saved.splice(selectedIndex, 1));
    if (saved.length) {
      const restorePath = join(profile, 'update-restart.json');
      writeFileSync(restorePath, JSON.stringify(saved), {mode: 0o600});
      command.env.VARISDEV_DESKTOP_RESTORE = restorePath;
      command.args.splice(1, 1, '--overview');
    }
    requireUpdateRestart(
      runtime.status(),
      hub.deliverySnapshot(),
      sessionOperations,
    );
    if (!process.env.VARISDEV_NODE_EXECUTABLE) {
      // ELECTRON_RUN_AS_NODE also affects Electron's relaunch helper. Use a
      // separate CLI process that waits until this desktop has fully exited.
      command.env.VARISDEV_RESTART_PID = String(process.pid);
      const log = openSync(join(profile, 'startup.log'), 'a');
      try {
        const child = spawn(command.executable, command.args, {
          cwd: installRoot,
          env: command.env,
          detached: true,
          stdio: ['ignore', log, log],
        });
        await new Promise<void>((resolve, reject) => {
          child.once('error', reject);
          child.once('spawn', resolve);
        });
        child.unref();
      } finally {
        closeSync(log);
      }
    } else {
      for (const key of restartEnvironment) {
        if (command.env[key] === undefined) delete process.env[key];
        else process.env[key] = command.env[key];
      }
      // Electron starts the original CLI only after this process has exited.
      app.relaunch({execPath: command.executable, args: command.args});
    }
    void shutdown();
  } catch (error) {
    for (const key of restartEnvironment) {
      if (previousEnvironment[key] === undefined) delete process.env[key];
      else process.env[key] = previousEnvironment[key];
    }
    restarting = false;
    throw error;
  }
}

const openingProjects = new Map<string, Promise<string>>();
async function openProject(project?: string): Promise<void> {
  showWindow();
  if (!project || shuttingDown || restarting) return;
  const existing = hub
    .deliverySnapshot()
    .sessions.find(
      item => item.session.cwd === project && item.session.status !== 'closed',
    );
  let sessionId = existing?.session.id;
  if (!sessionId) {
    let opening = openingProjects.get(project);
    if (!opening) {
      sessionOperations++;
      opening = hub
        .createSession({cwd: project})
        .then(result => {
          preferences.rememberFolder(project);
          return result.id;
        })
        .finally(() => {
          sessionOperations--;
          openingProjects.delete(project);
        });
      openingProjects.set(project, opening);
    }
    sessionId = await opening;
  }
  mainWindow?.webContents.send('varisdev:select-session', sessionId);
}

app.on('second-instance', (_event, _argv, _cwd, data: unknown) => {
  const project =
    data &&
    typeof data === 'object' &&
    'project' in data &&
    typeof data.project === 'string' &&
    isAbsolute(data.project)
      ? data.project
      : undefined;
  if (!desktopReady) pendingProjects.push(project);
  else
    void openProject(project).catch(error => {
      if (!shuttingDown)
        dialog.showErrorBox(
          'Could not open project',
          updateMessage(String(error)),
        );
    });
});

async function restoreAfterUpdate(): Promise<boolean> {
  const restorePath = process.env.VARISDEV_DESKTOP_RESTORE;
  delete process.env.VARISDEV_DESKTOP_RESTORE;
  if (!restorePath || restorePath !== join(profile, 'update-restart.json'))
    return false;
  const saved = JSON.parse(
    readFileSync(restorePath, 'utf8'),
  ) as DesktopStartup[];
  for (const startup of saved) {
    const parent = await hub.startParent({cwd: startup.cwd}, (request, ui) =>
      createDashboardParent(request, undefined, startup, ui),
    );
    hub.adoptSession(parent);
    preferences.rememberFolder(startup.cwd);
  }
  unlinkSync(restorePath);
  return saved.length > 0;
}

const unsubscribeUpdates = runtime.subscribe(status => {
  if (
    mainWindow &&
    !mainWindow.isDestroyed() &&
    !mainWindow.webContents.isDestroyed()
  ) {
    mainWindow.webContents.send(
      'varisdev:update-status',
      publicUpdateStatus(status),
    );
  }
});

let terminalWorkspaceIds = new Set(
  hub.deliverySnapshot().sessions.map(item => item.session.id),
);
const unsubscribe = hub.subscribe(() => {
  const retained = new Set(
    hub.deliverySnapshot().sessions.map(item => item.session.id),
  );
  for (const workspaceId of terminalWorkspaceIds)
    if (!retained.has(workspaceId)) terminals.closeWorkspace(workspaceId);
  terminalWorkspaceIds = retained;
  if (transferringStartup && process.connected) {
    const waiting = Boolean(hub.deliverySnapshot().startup?.ui.dialogs.length);
    if (waiting !== startupInteractionWaiting) {
      startupInteractionWaiting = waiting;
      process.send?.({type: 'startup-interaction', waiting});
    }
  }
});

function externalSnapshot(value: unknown): value is DashboardSnapshot {
  if (!value || typeof value !== 'object') return false;
  const snapshot = value as Partial<DashboardSnapshot>;
  return (
    !!snapshot.session &&
    typeof snapshot.session.id === 'string' &&
    typeof snapshot.session.name === 'string' &&
    typeof snapshot.session.cwd === 'string' &&
    Array.isArray(snapshot.agents) &&
    Array.isArray(snapshot.events) &&
    Array.isArray(snapshot.changes)
  );
}

process.on('message', (message: unknown) => {
  // Shutdown can be waiting for the attached session's abort reply.
  if (requests.reply(message)) return;
  if (shuttingDown || !message || typeof message !== 'object') return;
  if (
    'type' in message &&
    message.type === 'startup' &&
    'startup' in message &&
    receiveStartup
  ) {
    receiveStartup(message.startup as DesktopStartup);
    receiveStartup = undefined;
    return;
  }
  const payload = message as {
    type?: unknown;
    snapshot?: unknown;
    controllable?: unknown;
    sessionId?: unknown;
  };
  if (payload.type === 'snapshot' && externalSnapshot(payload.snapshot)) {
    const nextId =
      payload.controllable === true ? payload.snapshot.session.id : undefined;
    if (attachedSessionId !== nextId)
      requests.disconnect('The attached workspace changed.');
    attachedSessionId = nextId;
    hub.updateExternal(payload.snapshot, false);
    hub.setExternalControl(nextId ? externalControl : undefined);
  } else if (
    payload.type === 'detach' &&
    payload.sessionId === attachedSessionId
  ) {
    attachedSessionId = undefined;
    requests.disconnect('The attached workspace changed.');
    hub.closeExternal();
  } else if (payload.type === 'show') {
    showWindow();
  } else if (payload.type === 'close') {
    app.quit();
  }
});
process.on('disconnect', () => {
  attachedSessionId = undefined;
  requests.disconnect();
  hub.closeExternal();
});

let agentHistoryMaintenance:
  | ReturnType<typeof import('../agents/retention.ts').watchAgentHistory>
  | undefined;

async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (closeConfirmationReady)
    sendConfigurationClose('varisdev:closing-configurations');
  snapshotDelivery.dispose();
  clearInterval(updateTimer);
  unsubscribe();
  completionSound.dispose();
  desktopTray?.dispose();
  try {
    await runtime.waitForUpdate();
    terminals.dispose();
    await accounts.dispose();
    await agentHistoryMaintenance?.close();
    if (
      attachedSessionId &&
      hub
        .deliverySnapshot()
        .sessions.some(item => item.session.id === attachedSessionId)
    ) {
      try {
        await Promise.all([
          hub.abortSession(attachedSessionId),
          hub.cancelAgent(attachedSessionId, 'all'),
        ]);
      } catch (error) {
        console.error('Could not stop the attached workspace:', error);
      }
    }
    await hub.close();
  } catch (error) {
    console.error('Could not finish closing dashboard sessions:', error);
  } finally {
    unsubscribeUpdates();
    requests.disconnect('The factory window closed.');
    cleanupFinished = true;
    app.quit();
  }
}

app.on('before-quit', event => {
  if (cleanupFinished) return;
  event.preventDefault();
  if (shuttingDown || restarting || closeConfirmation) return;
  if (!closeConfirmationReady) {
    void shutdown();
    return;
  }
  void confirmCloseConfigurations().then(accepted => {
    if (accepted) void shutdown();
  });
});
app.on('window-all-closed', () => app.quit());
app.on('activate', showWindow);

if (!primaryInstance) {
  if (process.connected && process.send)
    process.send({type: 'ready'}, () => app.exit(0));
  else app.exit(0);
} else
  void app
    .whenReady()
    .then(async () => {
      app.dock?.setIcon(iconPath);
      installHandlers();
      installMenu();
      installTray();
      await createWindow();
      if (startupRequest) {
        process.send?.({type: 'startup-request'});
        const startup = await startupRequest;
        const parent = await hub.startParent(
          {cwd: startup.cwd},
          (request, ui) =>
            createDashboardParent(request, undefined, startup, ui),
        );
        try {
          const {createWorkspaceConfiguration} =
            await import('../dashboard/workspace-config.ts');
          const {desktopInitialPrompts} =
            await import('../dashboard/startup.ts');
          const settings = createWorkspaceConfiguration(
            startup.cwd,
          ).settingsManager;
          const prompts = await desktopInitialPrompts(
            startup.argv,
            settings.getImageAutoResize(),
          );
          hub.adoptSession(parent, prompts);
          preferences.rememberFolder(startup.cwd);
        } catch (error) {
          await parent.close();
          throw error;
        }
        transferringStartup = false;
        process.send?.({type: 'startup-ready'});
      } else {
        const restored = await restoreAfterUpdate();
        if (launchProject && !restored) {
          await hub.createSession({cwd: launchProject});
          preferences.rememberFolder(launchProject);
        }
        if (process.connected) process.send?.({type: 'ready'});
      }
      desktopReady = true;
      const {watchAgentHistory} = await import('../agents/retention.ts');
      const {getAgentDir} = await import('../runtime/pi-config.ts');
      agentHistoryMaintenance = watchAgentHistory(
        getAgentDir(),
        async () => {},
      );
      void runtime.cleanupRuntimes();
      for (const project of pendingProjects.splice(0))
        await openProject(project);
      startupComplete.resolve();
      if (!process.env.PI_OFFLINE) {
        void runtime.check().catch(() => {});
        updateTimer = setInterval(
          () => {
            if (['idle', 'available', 'error'].includes(runtime.status().phase))
              void runtime.check().catch(() => {});
          },
          6 * 60 * 60 * 1000,
        );
        updateTimer.unref();
      }
    })
    .catch(error => {
      if (shuttingDown) return;
      console.error('Could not start VarisDev:', error);
      if (process.connected) {
        process.send?.({
          type: 'startup-error',
          error: updateMessage(
            error instanceof Error ? error.message : String(error),
          ),
        });
        app.quit();
        return;
      }
      dialog.showErrorBox(
        'VarisDev could not start',
        updateMessage(error instanceof Error ? error.message : String(error)),
      );
      app.quit();
    });
