import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {accessSync, constants, statSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test, type TestContext} from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import {
  publicUpdateStatus,
  requireUpdateRestart,
  updateMessage,
  updateRestartCommand,
} from '../src/desktop/updates.ts';
import {releaseURL} from '../src/runtime/distribution.mjs';
import {RuntimeManager, type UpdateStatus} from '../src/runtime/manager.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(fulfill => {
    resolve = fulfill;
  });
  return {promise, resolve};
}

async function put(path: string, value = '') {
  await mkdir(dirname(path), {recursive: true});
  await writeFile(path, value);
}

async function updatingRuntime(t: TestContext, fail: boolean) {
  const directory = await mkdtemp(join(tmpdir(), 'desktop-update-shutdown-'));
  const installRoot = join(directory, 'install');
  const dataDir = join(directory, 'data');
  const installing = deferred();
  const finishInstall = deferred();
  let installs = 0;
  t.after(async () => {
    finishInstall.resolve();
    await runtime.waitForUpdate();
    await rm(directory, {recursive: true, force: true});
  });
  await put(
    join(installRoot, 'package.json'),
    JSON.stringify({name: 'varisdev', version: '0.1.0'}),
  );
  await put(
    join(installRoot, 'build-info.json'),
    JSON.stringify({revision: 'a'.repeat(40), source: releaseURL}),
  );
  await put(
    join(installRoot, 'node_modules/npm/package.json'),
    '{"exports":{"./package.json":"./package.json"}}',
  );
  const revision = 'b'.repeat(40);
  const runtime = new RuntimeManager({
    installRoot,
    dataDir,
    hooks: {
      readRelease: async () => ({
        version: '0.2.0',
        revision,
        url: 'https://example.com/varisdev.tgz',
        sha256: 'a'.repeat(64),
      }),
      downloadRelease: async (_release, destination) => put(destination),
      run: async (_command, args, options) => {
        if (args[1] !== 'install') return;
        installs++;
        installing.resolve();
        await finishInstall.promise;
        if (fail) throw new Error('Fixture installer failed');
        const root = join(
          options.cwd,
          process.platform === 'win32' ? 'node_modules' : 'lib/node_modules',
          'varisdev',
        );
        await put(
          join(root, 'package.json'),
          JSON.stringify({name: 'varisdev', version: '0.2.0'}),
        );
        await put(join(root, 'build-info.json'), JSON.stringify({revision}));
        await put(
          join(
            root,
            'desktop/node_modules/@earendil-works/pi-coding-agent/package.json',
          ),
          '{"version":"1.4.0"}',
        );
        for (const file of [
          'bin/varisdev.mjs',
          'src/runtime/environment.mjs',
          'src/runtime/node-version.mjs',
          'assets/dashboard/index.html',
          'assets/desktop/preload.cjs',
          'desktop/build/src/runtime/cli.js',
          'desktop/build/src/desktop/main.js',
          'desktop/build/src/dashboard/parent.js',
        ])
          await put(join(root, file));
      },
      smokeImport: async () => {},
    },
  });
  return {
    runtime,
    installing,
    finishInstall,
    lock: join(dataDir, 'update.lock'),
    installs: () => installs,
  };
}

async function desktopLifecycle(
  runtime: RuntimeManager,
  closeError?: Error,
  trayAvailable = false,
) {
  const source = await readFile(
    new URL('../src/desktop/application.ts', import.meta.url),
    'utf8',
  );
  const parsed = ts.createSourceFile(
    'application.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const pieces: string[] = [];
  for (const statement of parsed.statements) {
    if (
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some(
        declaration =>
          declaration.name.getText(parsed) === 'unsubscribeUpdates',
      )
    )
      pieces.push(statement.getText(parsed));
    if (statement.getText(parsed).startsWith("app.on('before-quit',"))
      pieces.push(statement.getText(parsed));
    if (!ts.isFunctionDeclaration(statement)) continue;
    const name = statement.name?.text;
    if (
      name &&
      [
        'isLocalPage',
        'trusted',
        'handle',
        'showWindow',
        'finishCloseConfirmation',
        'sendConfigurationClose',
        'confirmCloseConfigurations',
        'restartForUpdate',
        'shutdown',
      ].includes(name)
    )
      pieces.push(statement.getText(parsed));
    for (const item of statement.body?.statements ?? []) {
      const body = item.getText(parsed);
      if (
        (name === 'createWindow' &&
          body.startsWith("mainWindow.on('close',")) ||
        (name === 'installHandlers' &&
          [
            "ipcMain.on('varisdev:register-close-confirmation',",
            "ipcMain.on('varisdev:show-close-confirmation',",
            "handle('varisdev:answer-close-confirmation',",
            "handle('varisdev:install-update',",
            "handle('varisdev:restart-update',",
          ].some(prefix => body.startsWith(prefix)))
      )
        pieces.push(body);
    }
  }

  const exited = deferred();
  const closingSessions = deferred();
  const finishSessions = deferred();
  const app = new EventEmitter() as EventEmitter & {quit(): void};
  let didExit = false;
  app.quit = () => {
    let prevented = false;
    app.emit('before-quit', {
      preventDefault: () => {
        prevented = true;
      },
    });
    if (!prevented) {
      didExit = true;
      exited.resolve();
    }
  };
  const window = new EventEmitter();
  const pageUrl = new URL('file:///varisdev/index.html');
  const updates: UpdateStatus[] = [];
  const closeRequests: number[] = [];
  const errors: unknown[][] = [];
  let updateUnsubscribes = 0;
  let committedConfigurationsClose = 0;
  let relaunches = 0;
  const webContents = {
    mainFrame: {url: pageUrl.href},
    isDestroyed: () => false,
    send: (channel: string, value: unknown) => {
      if (channel === 'varisdev:confirm-close-configurations')
        closeRequests.push(value as number);
      else if (channel === 'varisdev:closing-configurations')
        committedConfigurationsClose++;
      else {
        assert.equal(channel, 'varisdev:update-status');
        updates.push(value as UpdateStatus);
      }
    },
  };
  let hidden = false;
  let trayDisposed = false;
  Object.assign(window, {
    webContents,
    isDestroyed: () => false,
    hide: () => {
      hidden = true;
    },
    show: () => {
      hidden = false;
    },
    focus: () => {},
    isMinimized: () => false,
  });
  const handlers = new Map<
    string,
    (
      event: unknown,
      ...args: unknown[]
    ) => Promise<{ok: boolean; value?: {phase: string}}>
  >();
  const sender = {sender: webContents, senderFrame: webContents.mainFrame};
  const ipcMain = new EventEmitter();
  let sessionCloses = 0;
  let snapshotDisposals = 0;
  const context = {
    app: Object.assign(app, {relaunch: () => relaunches++}),
    mainWindow: window,
    runtime: {
      status: () => runtime.status(),
      update: () => runtime.update(),
      waitForUpdate: () => runtime.waitForUpdate(),
      subscribe: (listener: (status: UpdateStatus) => void) => {
        const unsubscribe = runtime.subscribe(listener);
        return () => {
          updateUnsubscribes++;
          unsubscribe();
        };
      },
    },
    pageUrl,
    URL,
    publicUpdateStatus,
    requireUpdateRestart,
    updateMessage,
    updateRestartCommand,
    accessSync,
    statSync,
    constants,
    installRoot: process.cwd(),
    process: {
      env: {VARISDEV_NODE_EXECUTABLE: process.execPath},
      execPath: process.execPath,
    },
    ipcMain: Object.assign(ipcMain, {
      handle: (channel: string, action: (event: unknown) => Promise<never>) =>
        handlers.set(channel, action),
    }),
    shuttingDown: false,
    cleanupFinished: false,
    restarting: false,
    closeConfirmationReady: false,
    closeConfirmationId: 0,
    closeConfirmation: undefined,
    snapshotDelivery: {refresh: () => {}, dispose: () => snapshotDisposals++},
    updateTimer: undefined,
    sessionActions: new Set(),
    sessionOperations: 0,
    attachedSessionId: undefined,
    clearTimeout,
    clearInterval,
    unsubscribe: () => {},
    completionSound: {dispose: () => {}},
    desktopTray: {
      isAvailable: () => trayAvailable && !trayDisposed,
      dispose: () => {
        trayDisposed = true;
      },
    },
    terminals: {dispose: () => {}},
    accounts: {snapshot: () => ({}), dispose: async () => {}},
    agentHistoryMaintenance: undefined,
    requests: {disconnect: () => {}},
    console: {error: (...args: unknown[]) => errors.push(args)},
    hub: {
      deliverySnapshot: () => ({sessions: []}),
      restartSnapshots: () => [],
      close: async () => {
        sessionCloses++;
        closingSessions.resolve();
        await finishSessions.promise;
        if (closeError) throw closeError;
      },
    },
  };
  vm.runInNewContext(
    ts.transpileModule(pieces.join('\n'), {
      compilerOptions: {target: ts.ScriptTarget.ES2024},
    }).outputText,
    context,
  );
  return {
    app,
    window,
    exited,
    waitForSessionClose: async () => {
      await Promise.race([closingSessions.promise, exited.promise]);
      if (!sessionCloses)
        throw new Error('Desktop exited before session shutdown started.', {
          cause: errors[0]?.[1],
        });
    },
    finishSessions,
    updates,
    errors,
    updateUnsubscribes: () => updateUnsubscribes,
    didExit: () => didExit,
    hidden: () => hidden,
    trayDisposed: () => trayDisposed,
    sessionCloses: () => sessionCloses,
    snapshotDisposals: () => snapshotDisposals,
    closeRequests,
    committedConfigurationsClose: () => committedConfigurationsClose,
    relaunches: () => relaunches,
    registerConfirmation: () =>
      ipcMain.emit('varisdev:register-close-confirmation', sender),
    answerConfirmation: (
      requestId: number,
      accepted: boolean,
      trusted = true,
    ) =>
      handlers.get('varisdev:answer-close-confirmation')!(
        trusted ? sender : {...sender, senderFrame: {}},
        requestId,
        accepted,
      ),
    install: () => handlers.get('varisdev:install-update')!(sender),
    restart: () => handlers.get('varisdev:restart-update')!(sender),
  };
}

for (const outcome of ['success', 'failure'] as const)
  for (const quit of ['app', 'window'] as const)
    void test(
      `${quit === 'window' ? 'window without tray' : quit} quit waits for a pending installer and session shutdown after update ${outcome}`,
      {timeout: 10_000},
      async t => {
        const update = await updatingRuntime(t, outcome === 'failure');
        const desktop = await desktopLifecycle(update.runtime);
        t.after(() => desktop.finishSessions.resolve());
        desktop.registerConfirmation();
        const installing = desktop.install();
        await update.installing.promise;
        const owner = await readFile(join(update.lock, 'owner.json'), 'utf8');
        assert.equal(JSON.parse(owner).pid, process.pid);
        const beforeQuit = desktop.updates.length;

        if (quit === 'app') desktop.app.quit();
        else {
          let prevented = false;
          desktop.window.emit('close', {
            preventDefault: () => {
              prevented = true;
            },
          });
          assert.equal(prevented, true);
        }
        desktop.app.quit();
        assert.equal(desktop.closeRequests.length, 1);
        assert.equal(desktop.snapshotDisposals(), 0);
        await desktop.answerConfirmation(desktop.closeRequests[0], true);
        assert.equal((await desktop.install()).ok, false);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(
          desktop.didExit(),
          false,
          'The updater owner must stay alive',
        );
        assert.equal(desktop.sessionCloses(), 0);
        assert.equal(desktop.snapshotDisposals(), 1);
        assert.equal(desktop.updateUnsubscribes(), 0);
        assert.equal(update.installs(), 1);
        assert.equal(
          await readFile(join(update.lock, 'owner.json'), 'utf8'),
          owner,
        );

        update.finishInstall.resolve();
        const result = await installing;
        assert.equal(result.ok, true);
        assert.equal(
          result.value?.phase,
          outcome === 'success' ? 'ready' : 'error',
        );
        await desktop.waitForSessionClose();
        await assert.rejects(stat(update.lock), {code: 'ENOENT'});
        const closingUpdates = desktop.updates.slice(beforeQuit);
        assert.equal(
          closingUpdates.at(-1)?.phase,
          outcome === 'success' ? 'ready' : 'error',
          'Keep forwarding update status while the visible window waits to quit',
        );
        if (outcome === 'success')
          assert.ok(
            closingUpdates.some(
              status => status.progress?.stage === 'verifying',
            ),
          );
        assert.equal(desktop.sessionCloses(), 1);
        assert.equal(
          desktop.didExit(),
          false,
          'Session shutdown must still finish',
        );

        desktop.finishSessions.resolve();
        await desktop.exited.promise;
        assert.equal(desktop.sessionCloses(), 1);
        assert.equal(desktop.updateUnsubscribes(), 1);
        assert.deepEqual(desktop.errors, []);
      },
    );

void test(
  'unexpected session shutdown failure still unsubscribes from updates and quits',
  {timeout: 10_000},
  async t => {
    const update = await updatingRuntime(t, false);
    const error = new Error('Fixture session shutdown failed');
    const desktop = await desktopLifecycle(update.runtime, error);
    t.after(() => desktop.finishSessions.resolve());
    desktop.app.quit();
    await desktop.waitForSessionClose();
    desktop.finishSessions.resolve();
    await desktop.exited.promise;
    assert.equal(desktop.updateUnsubscribes(), 1);
    assert.equal(desktop.snapshotDisposals(), 1);
    assert.equal(desktop.errors.length, 1);
    assert.equal(desktop.errors[0][1], error);
    await update.runtime.check();
    assert.equal(
      desktop.updates.length,
      0,
      'The update subscription must be removed',
    );
  },
);

void test(
  'closing to tray keeps an update and sessions alive; explicit quit still waits for cleanup',
  {timeout: 10_000},
  async t => {
    const update = await updatingRuntime(t, false);
    const desktop = await desktopLifecycle(update.runtime, undefined, true);
    t.after(() => desktop.finishSessions.resolve());
    desktop.registerConfirmation();
    const installing = desktop.install();
    await update.installing.promise;
    let prevented = false;
    desktop.window.emit('close', {
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(desktop.hidden(), true);
    assert.equal(desktop.didExit(), false);
    assert.equal(desktop.sessionCloses(), 0);
    assert.equal(desktop.trayDisposed(), false);
    // IPC remains usable after hiding; the running installer is reused.
    const secondInstall = desktop.install();
    desktop.app.quit();
    assert.equal(desktop.closeRequests.length, 1);
    await desktop.answerConfirmation(desktop.closeRequests[0], true);
    assert.equal(desktop.hidden(), true, 'Clean tray quit stays hidden');
    assert.equal(desktop.trayDisposed(), true);
    assert.equal((await desktop.install()).ok, false);
    assert.equal(desktop.sessionCloses(), 0);
    update.finishInstall.resolve();
    assert.equal((await installing).ok, true);
    assert.equal((await secondInstall).ok, true);
    await desktop.waitForSessionClose();
    assert.equal(desktop.didExit(), false);
    desktop.finishSessions.resolve();
    await desktop.exited.promise;
    assert.equal(desktop.sessionCloses(), 1);
    assert.deepEqual(desktop.errors, []);
  },
);

void test(
  'canceling update restart keeps the desktop available and schedules no relaunch',
  {timeout: 10_000},
  async t => {
    const update = await updatingRuntime(t, false);
    const desktop = await desktopLifecycle(update.runtime);
    t.after(() => desktop.finishSessions.resolve());
    const installing = desktop.install();
    await update.installing.promise;
    update.finishInstall.resolve();
    assert.equal((await installing).value?.phase, 'ready');
    desktop.registerConfirmation();

    const firstRestart = desktop.restart();
    const [firstRequest] = desktop.closeRequests;
    assert.equal(typeof firstRequest, 'number');
    assert.equal(desktop.relaunches(), 0);
    desktop.app.quit();
    assert.deepEqual(desktop.closeRequests, [firstRequest]);
    assert.equal(
      (await desktop.answerConfirmation(firstRequest, true, false)).ok,
      false,
    );
    assert.equal(desktop.relaunches(), 0);
    await desktop.answerConfirmation(firstRequest, false);
    assert.equal((await firstRestart).ok, true);
    assert.equal(desktop.relaunches(), 0);
    assert.equal(desktop.committedConfigurationsClose(), 0);
    assert.equal(desktop.snapshotDisposals(), 0);

    const restart = desktop.restart();
    const nextRequest = desktop.closeRequests.at(-1)!;
    assert.notEqual(nextRequest, firstRequest);
    await desktop.answerConfirmation(firstRequest, true);
    assert.equal(desktop.relaunches(), 0);
    await desktop.answerConfirmation(nextRequest, true);
    assert.equal((await restart).ok, true);
    assert.equal(desktop.relaunches(), 1);
    assert.equal(desktop.committedConfigurationsClose(), 1);
    await desktop.waitForSessionClose();
    desktop.finishSessions.resolve();
    await desktop.exited.promise;
  },
);
