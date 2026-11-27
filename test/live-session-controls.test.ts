import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {createServer, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  ModelRegistry,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import {
  createDashboardParent,
  type DesktopDashboardParent,
} from '../src/dashboard/parent.ts';
import {DashboardHub} from '../src/dashboard/hub.ts';
import {clearSessionQueue} from '../src/dashboard/stopped-messages.ts';
import {AgentOrchestrator} from '../src/agents/orchestrator.ts';
import {createSessionWorker} from '../src/agents/session.ts';
import {runAgentSessionRequest} from '../src/dashboard/agent-session.ts';
import type {ImageContent} from '@earendil-works/pi-ai';
import type {DashboardState} from '../src/dashboard/state.ts';
import {registerFactory} from '../src/dashboard/index.ts';
import {registerAgentTools} from '../src/tools/agents.ts';
import type {FactoryControl} from '../src/desktop/launcher.ts';
import {DesktopToolSettings} from '../src/desktop/tool-settings.ts';

async function until(condition: () => boolean) {
  const end = Date.now() + 5000;
  while (!condition()) {
    assert.ok(Date.now() < end, 'Expected live session state');
    await delay(5);
  }
}

function reply(response: ServerResponse, tool = false) {
  response.writeHead(200, {'content-type': 'text/event-stream'});
  response.end(
    `data: ${JSON.stringify({
      id: 'fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture',
      choices: [
        {
          index: 0,
          delta: tool
            ? {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'read-fixture',
                    type: 'function',
                    function: {
                      name: 'read',
                      arguments: JSON.stringify({path: 'fixture.txt'}),
                    },
                  },
                ],
              }
            : {role: 'assistant', content: 'Finished'},
          finish_reason: tool ? 'tool_calls' : 'stop',
        },
      ],
    })}\n\ndata: [DONE]\n\n`,
  );
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'varisdev-live-controls-'));
  const agentDir = join(root, 'config');
  const cwd = join(root, 'project');
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await mkdir(join(cwd, '.git'), {recursive: true});
  await mkdir(agentDir, {recursive: true});
  await writeFile(join(cwd, 'fixture.txt'), 'Live control fixture');
  const requests: Array<{
    model: string;
    reasoning_effort?: string;
    messages: Array<{role: string; content: unknown}>;
  }> = [];
  let held: ServerResponse | undefined;
  let disconnected = false;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    if (requests.length === 1) {
      held = response;
      response.once('close', () => {
        disconnected = true;
      });
    } else reply(response);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const provider = 'live-controls';
  const config = {
    api: 'openai-completions' as const,
    apiKey: 'fixture-key',
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    models: ['one', 'two'].map(id => ({
      id,
      name: id,
      reasoning: true,
      input: ['text' as const],
      contextWindow: 128000,
      maxTokens: 1000,
      compat: {supportsReasoningEffort: true},
      cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
    })),
  };
  await writeFile(
    join(agentDir, 'models.json'),
    JSON.stringify({providers: {[provider]: config}}),
  );
  await writeFile(
    join(agentDir, 'settings.json'),
    JSON.stringify({
      defaultProvider: provider,
      defaultModel: 'one',
      defaultThinkingLevel: 'low',
      retry: {enabled: false},
      compaction: {keepRecentTokens: 1},
    }),
  );
  let cleanup: () => Promise<void> = async () => {};
  t.after(async () => {
    held?.destroy();
    try {
      await cleanup();
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      await rm(root, {recursive: true, force: true});
    }
  });
  return {
    root,
    agentDir,
    cwd,
    provider,
    config,
    requests,
    get held() {
      return held;
    },
    get disconnected() {
      return disconnected;
    },
    cleanup: (operation: typeof cleanup) => {
      cleanup = operation;
    },
  };
}

const queuedImages: ImageContent[] = [
  {type: 'image', mimeType: 'image/png', data: 'YWJj'},
  {type: 'image', mimeType: 'image/webp', data: 'ZGVm'},
];

void test(
  'queue recovery drains both Pi queues once and preserves modes and image order',
  {timeout: 10000},
  async t => {
    const env = await fixture(t);
    const runtime = await ModelRuntime.create({
      authPath: join(env.agentDir, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    const settingsManager = SettingsManager.inMemory({
      steeringMode: 'one-at-a-time',
      followUpMode: 'one-at-a-time',
    });
    const loader = new DefaultResourceLoader({
      cwd: env.cwd,
      agentDir: env.agentDir,
      settingsManager,
      noExtensions: true,
    });
    await loader.reload();
    const {session} = await createAgentSession({
      cwd: env.cwd,
      agentDir: env.agentDir,
      modelRuntime: runtime,
      settingsManager,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(env.cwd),
    });
    env.cleanup(async () => session.dispose());
    const clear = session.clearQueue.bind(session);
    const clearing = t.mock.method(session, 'clearQueue', () => {
      assert.equal(session.agent.steeringMode, 'one-at-a-time');
      assert.equal(session.agent.followUpMode, 'one-at-a-time');
      return clear();
    });
    await session.steer('mixed steering', queuedImages.slice(0, 1));
    await session.steer('', queuedImages.slice(1));
    await session.followUp('mixed follow-up', queuedImages.slice(1));
    await session.followUp('', queuedImages.slice(0, 1));
    assert.deepEqual(clearSessionQueue(session), {
      steering: ['mixed steering', ''],
      followUp: ['mixed follow-up', ''],
      images: [...queuedImages, queuedImages[1], queuedImages[0]],
    });
    assert.equal(clearing.mock.callCount(), 1);
    assert.equal(session.agent.hasQueuedMessages(), false);
    assert.equal(settingsManager.getSteeringMode(), 'one-at-a-time');
    assert.equal(settingsManager.getFollowUpMode(), 'one-at-a-time');
    await session.followUp('', queuedImages);
    assert.deepEqual(clearSessionQueue(session), {
      steering: [],
      followUp: [''],
      images: queuedImages,
    });
    assert.equal(
      clearing.mock.callCount(),
      2,
      'Follow-up images are not duplicated when steering is empty',
    );
    await session.steer('text only');
    assert.deepEqual(clearSessionQueue(session), {
      steering: ['text only'],
      followUp: [],
    });
    assert.deepEqual(clearSessionQueue(session), {steering: [], followUp: []});
  },
);

void test(
  'owned Main Stop restores mixed and image-only steering attachments',
  {timeout: 15000},
  async t => {
    const env = await fixture(t);
    const parent = await createDashboardParent({cwd: env.cwd});
    env.cleanup(() => parent.close());
    const running = parent.prompt('Hold while images are queued');
    await until(() => !!env.held);
    await parent.prompt('mixed steering', queuedImages.slice(0, 1));
    await parent.prompt('', queuedImages.slice(1));
    assert.deepEqual(await parent.abort(), {
      steering: ['mixed steering', ''],
      followUp: [],
      images: queuedImages,
    });
    await running;
    assert.deepEqual(await parent.abort(), {steering: [], followUp: []});
    await parent.prompt('Resume without stopped images');
    assert.equal(env.requests.length, 2);
    assert.doesNotMatch(JSON.stringify(env.requests[1].messages), /image_url/);
  },
);

void test(
  'primary agent Stop restores mixed and image-only steering attachments',
  {timeout: 15000},
  async t => {
    const env = await fixture(t);
    const runtime = await ModelRuntime.create({
      authPath: join(env.agentDir, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    runtime.registerProvider(env.provider, env.config);
    const registry = new ModelRegistry(runtime);
    const manager = new AgentOrchestrator();
    env.cleanup(() => manager.close());
    const {id} = manager.spawn(
      {
        name: 'Image recovery',
        task: 'Hold while images are queued',
        cwd: env.cwd,
        model: `${env.provider}/one`,
        agentMode: 'primary',
      },
      id =>
        createSessionWorker({
          id,
          parentSessionId: 'image-recovery-parent',
          cwd: env.cwd,
          name: 'Image recovery',
          model: runtime.getModel(env.provider, 'one')!,
          modelRegistry: registry,
          thinkingLevel: 'low',
          agentToolsExtension: pi => {
            registerAgentTools(pi);
          },
        }),
    );
    await until(() => !!env.held);
    await runAgentSessionRequest(manager, {
      agentId: id,
      action: 'prompt',
      prompt: 'mixed steering',
      images: queuedImages.slice(0, 1),
    });
    await runAgentSessionRequest(manager, {
      agentId: id,
      action: 'prompt',
      prompt: '',
      images: queuedImages.slice(1),
    });
    assert.deepEqual(
      await runAgentSessionRequest(manager, {agentId: id, action: 'abort'}),
      {
        steering: ['mixed steering', ''],
        followUp: [],
        images: queuedImages,
      },
    );
    assert.deepEqual(await manager.abort(id), {steering: [], followUp: []});
    await manager.send(id, 'Resume without stopped images');
    await manager.wait([id]);
    assert.equal(manager.get(id).status, 'completed');
    assert.equal(env.requests.length, 2);
    assert.doesNotMatch(JSON.stringify(env.requests[1].messages), /image_url/);
  },
);

async function respond(
  parent: DesktopDashboardParent,
  value?: string | boolean,
) {
  await until(() => parent.ui.snapshot().dialogs.length > 0);
  parent.ui.respond(parent.ui.snapshot().dialogs[0].id, value);
}

for (const scenario of ['owned', 'tree', 'fork']) {
  void test(
    scenario === 'owned'
      ? 'owned model, thinking and report controls preserve active provider work'
      : `${scenario} browsing preserves provider work until committed navigation`,
    {timeout: 15000},
    async t => {
      const env = await fixture(t);
      const parent = await createDashboardParent({cwd: env.cwd});
      const hub = new DashboardHub(undefined, async () => parent);
      hub.adoptSession(parent);
      env.cleanup(() => hub.close());
      const id = parent.state.snapshot().session.id;
      await hub.promptSession(id, {prompt: 'Perform the read task'});
      await until(() => !!env.held);
      for (const command of ['/tree', '/fork']) {
        const browsing = parent.prompt(command);
        await respond(parent);
        await browsing;
        assert.equal(env.disconnected, false);
        assert.equal(env.requests.length, 1);
      }
      if (scenario !== 'owned') {
        const committing = parent.prompt('/' + scenario);
        await until(() => parent.ui.snapshot().dialogs.length > 0);
        await until(
          () =>
            parent.ui
              .snapshot()
              .dialogs[0]?.terminal?.output.includes(
                scenario === 'tree' ? 'Session Tree' : 'Fork from Message',
              ) === true,
        );
        const dialog = parent.ui.snapshot().dialogs[0];
        parent.ui.respond(dialog.id, {
          input: scenario === 'tree' ? '\x01thinking\r' : '\r',
        });
        if (scenario === 'tree') {
          await until(
            () =>
              parent.ui.snapshot().dialogs[0]?.title === 'Summarize branch?',
          );
          parent.ui.respond(parent.ui.snapshot().dialogs[0].id, 'No summary');
        }
        await committing;
        await until(() => env.disconnected);
        assert.equal(env.requests.length, 1);
        assert.equal(parent.state.snapshot().session.status, 'idle');
        if (scenario === 'fork') assert.ok(parent.ui.snapshot().navigation);
        return;
      }
      await parent.prompt(`/model ${env.provider}/two`);
      await parent.prompt('/thinking high');
      await parent.prompt('/name Active controls');
      for (const command of ['/settings', '/scoped-models', '/session']) {
        const operation = parent.prompt(command);
        await respond(parent);
        await operation;
      }
      const sharing = parent.prompt('/share');
      await respond(parent);
      await sharing;
      const reporting = parent.prompt('/bug');
      await until(
        () =>
          parent.ui
            .snapshot()
            .dialogs[0]?.terminal?.output.includes('What went wrong?') === true,
      );
      const report = parent.ui.snapshot().dialogs[0];
      assert.equal(report.kind, 'terminal');
      parent.ui.respond(report.id, {input: '\x1b'});
      await until(
        () =>
          parent.ui
            .snapshot()
            .dialogs[0]?.terminal?.output.includes('Bug report cancelled') ===
          true,
      );
      parent.ui.respond(report.id, {input: '\r'});
      await reporting;
      const exporting = parent.prompt(
        `/export ${join(env.root, 'live.jsonl')}`,
      );
      await respond(parent, true);
      await exporting;
      assert.match(
        await readFile(join(env.root, 'live.jsonl'), 'utf8'),
        /Perform the read task/,
      );
      assert.equal(
        parent.state.snapshot().session.model,
        `${env.provider}/two`,
      );
      assert.equal(parent.state.snapshot().session.thinkingLevel, 'high');
      assert.equal(env.disconnected, false);
      assert.equal(env.requests.length, 1);
      assert.equal(
        JSON.parse(await readFile(join(env.agentDir, 'settings.json'), 'utf8'))
          .defaultModel,
        'one',
      );
      await hub.configureSession(id, {
        provider: env.provider,
        modelId: 'two',
        persist: true,
      });
      assert.equal(
        JSON.parse(await readFile(join(env.agentDir, 'settings.json'), 'utf8'))
          .defaultModel,
        'two',
      );
      await parent.prompt('/thinking high');
      reply(env.held!, true);
      await until(() => parent.state.snapshot().session.status === 'idle');
      assert.equal(env.requests.length, 2);
      assert.equal(env.requests[0].model, 'one');
      assert.equal(env.requests[1].model, 'two');
      assert.equal(env.requests[1].reasoning_effort, 'high');
      assert.equal(
        env.requests[1].messages.filter(message => message.role === 'user')
          .length,
        1,
      );
    },
  );
}

void test(
  'attached model, scope and thinking controls preserve active work and native commands never reach the model',
  {timeout: 15000},
  async t => {
    const env = await fixture(t);
    let control: FactoryControl | undefined;
    let attachedState: DashboardState | undefined;
    const runtime = await ModelRuntime.create({
      authPath: join(env.agentDir, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false,
    });
    runtime.registerProvider(env.provider, env.config);
    await runtime.refresh({allowNetwork: false});
    const settingsManager = SettingsManager.create(env.cwd, env.agentDir);
    const loader = new DefaultResourceLoader({
      cwd: env.cwd,
      agentDir: env.agentDir,
      settingsManager,
      noExtensions: true,
      extensionFactories: [
        pi =>
          registerFactory(pi, registerAgentTools(pi), {
            isOpen: () => false,
            async launch(state, current) {
              attachedState = state;
              control = current;
              return {
                show() {},
                attach() {},
                detach() {},
                close() {},
                connected: true,
              };
            },
            detach() {},
          }),
      ],
    });
    await loader.reload();
    const {session} = await createAgentSession({
      cwd: env.cwd,
      agentDir: env.agentDir,
      modelRuntime: runtime,
      settingsManager,
      resourceLoader: loader,
      sessionManager: SessionManager.create(env.cwd),
      model: runtime.getModel(env.provider, 'one')!,
    });
    await session.bindExtensions({mode: 'rpc'});
    env.cleanup(async () => {
      await session.abort();
      await session.extensionRunner.emit({
        type: 'session_shutdown',
        reason: 'quit',
      });
      session.dispose();
    });
    await session.prompt('/factory');
    assert.ok(control);
    const toolSettings = new DesktopToolSettings({
      sessionFeatures: async () => control!.features(),
    });
    session.setScopedModels([
      {model: runtime.getModel(env.provider, 'one')!, thinkingLevel: 'high'},
    ]);
    const scoped = await control.features();
    assert.deepEqual(scoped.scopedModels, [
      {
        model: {provider: env.provider, id: 'one', name: 'one'},
        thinkingLevel: 'high',
      },
    ]);
    assert.deepEqual(
      (await toolSettings.getToolSettings('attached')).models,
      scoped.scopedModels!.map(scoped => scoped.model),
    );
    const run = session.prompt('Perform the read task');
    await until(() => !!env.held);
    session.setScopedModels([{model: runtime.getModel(env.provider, 'two')!}]);
    assert.deepEqual((await toolSettings.getToolSettings('attached')).models, [
      {provider: env.provider, id: 'two', name: 'two'},
    ]);
    session.setScopedModels([]);
    assert.deepEqual(
      (await toolSettings.getToolSettings('attached')).models,
      (await control.features()).models,
    );
    await control.prompt(`/model ${env.provider}/two`);
    await control.prompt('/thinking high');
    await control.prompt('/name Attached workspace');
    assert.equal(session.sessionManager.getSessionName(), 'Attached workspace');
    assert.equal(attachedState!.snapshot().session.name, 'Attached workspace');
    for (const command of ['/model', '/settings', '/share', '/bug', '/export'])
      await assert.rejects(
        Promise.resolve().then(() => control!.prompt(command)),
        /attached terminal/,
      );
    assert.equal(session.model?.id, 'two');
    assert.equal(session.thinkingLevel, 'high');
    assert.equal(session.getSteeringMessages().length, 0);
    assert.equal(env.disconnected, false);
    assert.equal(env.requests.length, 1);
    reply(env.held!, true);
    await run;
    assert.equal(env.requests.length, 2);
    assert.equal(env.requests[1].model, 'two');
    assert.equal(env.requests[1].reasoning_effort, 'high');
    assert.equal(
      env.requests[1].messages.filter(message => message.role === 'user')
        .length,
      1,
    );
  },
);

void test(
  'native controls and extension commands remain available during SDK manual compaction',
  {timeout: 15000},
  async t => {
    const env = await fixture(t);
    await mkdir(join(env.agentDir, 'extensions'), {recursive: true});
    await writeFile(
      join(env.agentDir, 'extensions', 'compaction.js'),
      `
    import {writeFileSync} from 'node:fs';
    export default pi => {
      pi.registerCommand('release-compaction', {handler() {pi.events.emit('fixture:release', {});}});
      pi.on('session_before_compact', async event => {
        writeFileSync(${JSON.stringify(join(env.root, 'compacting'))}, 'waiting');
        await new Promise(resolve => {
          const off = pi.events.on('fixture:release', () => {off(); resolve();});
          event.signal.addEventListener('abort', () => {off(); resolve();}, {once:true});
        });
        return {cancel:true};
      });
    }
  `,
    );
    const manager = SessionManager.create(env.cwd);
    manager.appendModelChange(env.provider, 'one');
    manager.appendMessage({
      role: 'user',
      content: 'Earlier context '.repeat(100),
      timestamp: 1,
    });
    manager.appendMessage({
      role: 'assistant',
      content: [{type: 'text', text: 'Earlier response'}],
      api: 'openai-completions',
      provider: env.provider,
      model: 'one',
      stopReason: 'stop',
      timestamp: 2,
      usage: {
        input: 1000,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1010,
        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
      },
    });
    manager.appendMessage({
      role: 'user',
      content: 'Keep this most recent request',
      timestamp: 3,
    });
    const parent = await createDashboardParent({
      cwd: env.cwd,
      resume: {id: manager.getSessionId(), path: manager.getSessionFile()!},
    });
    env.cleanup(() => parent.close());
    const compacting = parent.compact().catch(error => error as Error);
    await until(() => existsSync(join(env.root, 'compacting')));
    await parent.prompt(`/model ${env.provider}/two`);
    await parent.prompt('/thinking high');
    assert.equal(existsSync(join(env.root, 'compacting')), true);
    await assert.rejects(
      parent.prompt('Ordinary prompt during manual compaction'),
      /compaction/,
    );
    await parent.prompt('/release-compaction');
    const result = await compacting;
    assert.ok(result instanceof Error);
    assert.match(result.message, /cancelled/i);
    assert.equal(parent.state.snapshot().session.model, `${env.provider}/two`);
    assert.equal(parent.state.snapshot().session.thinkingLevel, 'high');
    assert.equal(env.requests.length, 0);
  },
);
