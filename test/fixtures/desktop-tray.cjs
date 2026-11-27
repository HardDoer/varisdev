/* global process, __dirname, setTimeout, clearTimeout, clearInterval, console, document, Event */
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {readFileSync, writeFileSync} = require('node:fs');
const {join} = require('node:path');
const {pathToFileURL, URL} = require('node:url');
const vm = require('node:vm');
const ts = require('typescript');
const {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  Tray,
  nativeImage,
} = require('electron');
const [directory, reportPath, modulePath] = process.argv.slice(2);
app.setPath('userData', join(directory, 'profile'));
const report = {cases: []};
let window;
let tray;
let menu;
let tooltip;
let closedSessions = 0;
let closedAgentHistory = 0;
let releaseSessions;
let quitting = false;

async function waitFor(condition) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(
    `Timed out waiting for desktop tray state: ${JSON.stringify({
      destroyed: window.isDestroyed(),
      visible: !window.isDestroyed() && window.isVisible(),
      minimized: !window.isDestroyed() && window.isMinimized(),
      events: report.events,
    })}`,
  );
}

async function main() {
  const {DesktopTray} = await import(pathToFileURL(modulePath));
  await app.whenReady();
  const dashboard = join(__dirname, '../../assets/dashboard/index.html');
  window = new BrowserWindow({
    show: false,
    width: 1100,
    height: 760,
    webPreferences: {
      preload: join(__dirname, '../../assets/desktop/preload.cjs'),
      backgroundThrottling: false,
    },
  });
  report.events = [];
  for (const event of [
    'ready-to-show',
    'show',
    'hide',
    'close',
    'minimize',
    'restore',
  ])
    window.on(event, () => report.events.push(event));
  const events = new EventEmitter();
  const states = [];
  const source = readFileSync(
    join(__dirname, '../../src/desktop/application.ts'),
    'utf8',
  );
  const parsed = ts.createSourceFile(
    'application.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const pieces = [];
  for (const statement of parsed.statements) {
    if (statement.getText(parsed).startsWith("app.on('before-quit',"))
      pieces.push(statement.getText(parsed));
    if (!ts.isFunctionDeclaration(statement)) continue;
    const name = statement.name?.text;
    if (
      [
        'isLocalPage',
        'trusted',
        'handle',
        'showWindow',
        'installTray',
        'finishCloseConfirmation',
        'sendConfigurationClose',
        'confirmCloseConfigurations',
        'shutdown',
      ].includes(name)
    )
      pieces.push(statement.getText(parsed));
    if (name === 'installHandlers') {
      for (const item of statement.body.statements) {
        const text = item.getText(parsed);
        if (
          [
            "ipcMain.on('varisdev:register-close-confirmation',",
            "ipcMain.on('varisdev:show-close-confirmation',",
            "handle('varisdev:answer-close-confirmation',",
          ].some(prefix => text.startsWith(prefix))
        )
          pieces.push(text);
      }
    }
    if (name === 'createWindow') {
      const close = statement.body.statements.find(item =>
        item.getText(parsed).startsWith("mainWindow.on('close',"),
      );
      assert.ok(close);
      pieces.push(close.getText(parsed));
    }
  }
  const context = {
    app,
    ipcMain,
    URL,
    pageUrl: pathToFileURL(dashboard),
    mainWindow: window,
    desktopTray: undefined,
    sessionActions: new Set(),
    restarting: false,
    closeConfirmationReady: false,
    closeConfirmationId: 0,
    closeConfirmation: undefined,
    DesktopTray,
    Menu: {
      buildFromTemplate(template) {
        menu = Menu.buildFromTemplate(template);
        return menu;
      },
    },
    Tray: function (icon) {
      tray = new Tray(icon);
      const setToolTip = tray.setToolTip.bind(tray);
      tray.setToolTip = value => {
        tooltip = value;
        setToolTip(value);
      };
      return tray;
    },
    nativeImage,
    iconPath: join(
      __dirname,
      `../../assets/desktop/robot-crow.${process.platform === 'win32' ? 'ico' : 'png'}`,
    ),
    process,
    console,
    hub: {
      workStates: () => states,
      subscribe: listener => {
        events.on('change', listener);
        return () => events.off('change', listener);
      },
      close: async () => {
        closedSessions++;
        await new Promise(resolve => {
          releaseSessions = resolve;
        });
      },
    },
    shuttingDown: false,
    cleanupFinished: false,
    snapshotDelivery: {refresh: () => {}, dispose: () => {}},
    updateTimer: undefined,
    clearTimeout,
    clearInterval,
    unsubscribe: () => {},
    unsubscribeUpdates: () => {},
    completionSound: {dispose: () => {}},
    runtime: {waitForUpdate: async () => {}},
    terminals: {dispose: () => {}},
    accounts: {dispose: async () => {}},
    agentHistoryMaintenance: {
      close: async () => {
        closedAgentHistory++;
      },
    },
    requests: {disconnect: () => {}},
    attachedSessionId: undefined,
  };
  vm.createContext(context);
  vm.runInContext(
    ts.transpileModule(pieces.join('\n') + '\ninstallTray();', {
      compilerOptions: {target: ts.ScriptTarget.ES2024},
    }).outputText,
    context,
  );
  const fixtures = {
    'pidev:get-state': {sessions: [], launchCwd: directory},
    'pidev:list-agent-templates': {allTemplates: [], diagnostics: []},
    'varisdev:get-tool-settings': {models: []},
    'varisdev:get-update-status': {phase: 'idle'},
    'varisdev:get-whats-new': {seen: true},
    'varisdev:get-agent-notice': {acknowledged: true},
    'varisdev:app-themes': {themes: [], errors: []},
  };
  for (const [channel, value] of Object.entries(fixtures))
    ipcMain.handle(channel, () => ({ok: true, value}));
  await window.loadFile(dashboard);
  await waitFor(() => context.closeConfirmationReady);
  // Windows may override the first native ShowWindow call in a hidden child.
  window.showInactive();
  vm.runInContext('showWindow();', context);
  assert.ok(context.desktopTray?.isAvailable());
  await waitFor(() => window.isVisible());
  assert.equal(tooltip, 'No open workspaces');
  window.close();
  await waitFor(() => !window.isVisible());
  assert.equal(window.isDestroyed(), false);
  assert.equal(closedSessions, 0);
  report.cases.push(
    'native close hides the window while keeping sessions alive',
  );

  states.push({
    name: 'Native workspace',
    status: 'running',
    agents: ['queued'],
    awaitingInput: false,
  });
  events.emit('change');
  assert.equal(tooltip, 'Native workspace: Working');
  assert.equal(menu.items[0].label, 'Working: 1 · Queued: 1');
  assert.equal(menu.items[0].enabled, false);
  report.cases.push('hidden work updates native tooltip and context menu');

  menu.items.find(item => item.label === 'Open VarisDev').click();
  await waitFor(() => window.isVisible());
  window.minimize();
  await waitFor(() => window.isMinimized());
  tray.emit('click');
  await waitFor(() => window.isVisible() && !window.isMinimized());
  window.close();
  tray.emit('double-click');
  await waitFor(() => window.isVisible());
  report.cases.push('menu and tray activation restore the existing window');

  const evaluate = fn => window.webContents.executeJavaScript(`(${fn})()`);
  await waitFor(() =>
    evaluate(() => !document.getElementById('open-agent-templates').disabled),
  );
  await evaluate(() => document.getElementById('open-agent-templates').click());
  await waitFor(() =>
    evaluate(() => !document.getElementById('agent-template-new').disabled),
  );
  await evaluate(() => {
    document.getElementById('agent-template-new').click();
    const edit = (id, value) => {
      const input = document.getElementById(`agent-template-${id}`);
      input.value = value;
      input.dispatchEvent(new Event('input', {bubbles: true}));
    };
    edit('name', 'Tray draft');
    edit('instructions', 'Retain this configuration while hidden.');
  });
  window.close();
  await waitFor(() => !window.isVisible());
  assert.equal(context.closeConfirmationId, 0);
  const quit = () =>
    menu.items.find(item => item.label === 'Quit VarisDev').click();
  const confirmOpen = () =>
    evaluate(() => document.getElementById('agent-template-confirmation').open);
  quit();
  await waitFor(() => window.isVisible() && confirmOpen());
  assert.match(
    await evaluate(
      () =>
        document.getElementById('agent-template-confirmation-list').textContent,
    ),
    /Tray draft/,
  );
  await evaluate(() =>
    document.getElementById('agent-template-confirmation-cancel').click(),
  );
  await waitFor(() => !context.closeConfirmation);
  assert.equal(closedSessions, 0);
  assert.equal(tray.isDestroyed(), false);
  assert.deepEqual(
    await evaluate(() => ({
      open: document.getElementById('agent-templates-dialog').open,
      instructions: document.getElementById('agent-template-instructions')
        .value,
    })),
    {open: true, instructions: 'Retain this configuration while hidden.'},
  );
  report.cases.push(
    'quit from the tray names pending edits and Cancel retains the editor',
  );

  quit();
  await waitFor(confirmOpen);
  await evaluate(() =>
    document.getElementById('agent-template-confirmation-accept').click(),
  );
  await waitFor(() => !!releaseSessions);
  await waitFor(() =>
    evaluate(() => !document.getElementById('agent-templates-dialog').open),
  );
  assert.equal(tray.isDestroyed(), true);
  assert.equal(window.isDestroyed(), false);
  assert.equal(closedSessions, 1);
  assert.equal(closedAgentHistory, 1);
  assert.equal(events.listenerCount('change'), 0);
  report.cases.push(
    'tray quit waits for session cleanup and releases its resources',
  );
  quitting = true;
  writeFileSync(reportPath, JSON.stringify(report));
  releaseSessions();
}

app.on('will-quit', () => {
  if (!quitting) return;
  assert.equal(window.isDestroyed(), true);
});
main().catch(error => {
  report.fatal = error.stack;
  writeFileSync(reportPath, JSON.stringify(report));
  tray?.destroy();
  app.exit(1);
});
