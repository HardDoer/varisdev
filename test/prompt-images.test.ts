import assert from 'node:assert/strict';
import type {ChildProcess} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import type {ImageContent} from '@earendil-works/pi-ai';
import {AgentOrchestrator} from '../src/agents/orchestrator.ts';
import {runAgentSessionRequest} from '../src/dashboard/agent-session.ts';
import {
  DashboardHub,
  agentSessionRequest,
  promptRequest,
  type DashboardParent,
  type StoppedMessages,
} from '../src/dashboard/hub.ts';
import {DashboardState} from '../src/dashboard/state.ts';
import {ExternalSessionRequests} from '../src/desktop/ipc.ts';
import {createFactoryBridge} from '../src/desktop/launcher.ts';

const images: ImageContent[] = [
  {
    type: 'image',
    mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ahtoAAAAASUVORK5CYII=',
  },
  {type: 'image', mimeType: 'image/webp', data: 'YWJj'},
];

function state(id: string) {
  const at = new Date().toISOString();
  return new DashboardState({
    id,
    cwd: process.cwd(),
    name: id,
    activity: '',
    status: 'idle',
    startedAt: at,
    updatedAt: at,
  });
}

void test('image prompt validation preserves text limits and rejects invalid attachments', () => {
  assert.deepEqual(promptRequest({prompt: '  text  '}), {prompt: 'text'});
  assert.deepEqual(promptRequest({prompt: ' ', images}), {prompt: '', images});
  assert.deepEqual(
    agentSessionRequest({
      agentId: 'worker',
      action: 'prompt',
      prompt: '',
      images,
    }),
    {agentId: 'worker', action: 'prompt', prompt: '', images},
  );
  assert.equal(
    promptRequest({prompt: 'x'.repeat(64000), images}).prompt.length,
    64000,
  );
  for (const prompt of ['', ' ', 'x'.repeat(64001)])
    assert.throws(
      () => promptRequest({prompt}),
      /Prompt must contain 1 to 64000 characters/,
    );
  for (const prompt of ['x'.repeat(64001), ' '.repeat(64001)])
    assert.throws(
      () => promptRequest({prompt, images}),
      /Prompt must contain 1 to 64000 characters/,
    );
  assert.throws(
    () => promptRequest({prompt: '/model', images}),
    /Images cannot be attached to commands/,
  );
  for (const image of [
    {...images[0], mimeType: 'text/plain'},
    {...images[0], data: '!!!!'},
    {...images[0], data: ''},
    {...images[0], data: 'not-base64'},
  ])
    assert.throws(
      () => promptRequest({prompt: 'text', images: [image]}),
      /Image attachment/,
    );
  assert.throws(
    () => promptRequest({prompt: 'text', images: {}}),
    /must be an array/,
  );
  assert.throws(
    () => agentSessionRequest({agentId: 'worker', action: 'abort', images}),
    /Unknown agent conversation field/,
  );
});

void test(
  'Main prompt API delivers multiple images and an image-only prompt',
  {timeout: 5000},
  async t => {
    const delivered: Array<{prompt: string; images?: ImageContent[]}> = [];
    const parent: DashboardParent = {
      state: state('main-images'),
      async prompt(prompt, images) {
        delivered.push({prompt, images});
      },
      abort: async () => ({steering: [], followUp: []}),
      cancelAgent: async () => {},
      close: async () => {},
      restartSnapshot: () => {
        throw new Error('Unused');
      },
      features: async () => ({
        commands: [],
        models: [],
        tools: [],
        diagnostics: [],
        thinkingLevel: 'off',
        thinkingLevels: ['off'],
      }),
      configure: async () => {},
      compact: async () => {},
      reload: async () => {},
    };
    const hub = new DashboardHub(undefined, async () => parent);
    hub.adoptSession(parent);
    t.after(() => hub.close());
    await hub.promptSession('main-images', {prompt: ' Inspect these ', images});
    await hub.promptSession('main-images', {
      prompt: '',
      images: images.slice(0, 1),
    });
    assert.deepEqual(delivered, [
      {prompt: 'Inspect these', images},
      {prompt: '', images: images.slice(0, 1)},
    ]);
    await assert.rejects(
      hub.promptSession('main-images', {prompt: 'x'.repeat(64001), images}),
      /64000/,
    );
    assert.equal(delivered.length, 2);
  },
);

void test(
  'agent prompt API carries images into resumed runs and steering',
  {timeout: 5000},
  async t => {
    const manager = new AgentOrchestrator();
    t.after(() => manager.close());
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const delivered: Array<{
      kind: string;
      prompt: string;
      images?: ImageContent[];
    }> = [];
    const agent = manager.spawn(
      {
        name: 'Images',
        task: 'initial',
        cwd: process.cwd(),
        model: 'fixture/model',
        agentMode: 'primary',
      },
      async () => ({
        async run(prompt, _signal, _activity, _usage, _conversation, images) {
          delivered.push({kind: 'run', prompt, images});
          if (images?.length) {
            started.resolve();
            await released.promise;
          }
          return 'done';
        },
        async steer(prompt, _starting, images) {
          delivered.push({kind: 'steer', prompt, images});
          return true;
        },
        dispose() {},
      }),
    );
    await manager.wait([agent.id]);
    await runAgentSessionRequest(manager, {
      agentId: agent.id,
      action: 'prompt',
      prompt: '',
      images,
    });
    await started.promise;
    await runAgentSessionRequest(manager, {
      agentId: agent.id,
      action: 'prompt',
      prompt: 'Compare',
      images: images.slice(1),
    });
    released.resolve();
    await manager.wait([agent.id]);
    assert.deepEqual(delivered, [
      {kind: 'run', prompt: 'initial', images: undefined},
      {kind: 'run', prompt: '', images},
      {kind: 'steer', prompt: 'Compare', images: images.slice(1)},
    ]);
  },
);

void test(
  'agent Stop recovers an image prompt while it waits for a worker slot',
  {timeout: 5000},
  async t => {
    const manager = new AgentOrchestrator(2);
    t.after(() => manager.close());
    let runs = 0;
    const agent = manager.spawn(
      {
        name: 'Waiting images',
        task: 'initial',
        cwd: process.cwd(),
        model: 'fixture/model',
        agentMode: 'primary',
      },
      async () => ({
        async run() {
          runs++;
          return 'done';
        },
        async steer() {
          return true;
        },
        dispose() {},
      }),
    );
    await manager.wait([agent.id]);
    const busy = Promise.withResolvers<void>();
    manager.spawn(
      {name: 'Busy', task: 'hold', cwd: process.cwd(), model: 'fixture/model'},
      async () => ({
        async run(_prompt, signal) {
          busy.resolve();
          await new Promise<void>(resolve =>
            signal.addEventListener('abort', () => resolve(), {once: true}),
          );
          return '';
        },
        async steer() {
          return true;
        },
        dispose() {},
      }),
    );
    await busy.promise;
    await runAgentSessionRequest(manager, {
      agentId: agent.id,
      action: 'prompt',
      prompt: '',
      images,
    });
    assert.equal(manager.get(agent.id).status, 'queued');
    assert.deepEqual(await manager.abort(agent.id), {
      steering: [''],
      followUp: [],
      images,
    });
    assert.equal(runs, 1, 'The stopped image prompt never started');
    assert.deepEqual(await manager.abort(agent.id), {
      steering: [],
      followUp: [],
    });
  },
);

void test(
  'agent Stop also recovers images queued during steering preflight',
  {timeout: 5000},
  async t => {
    const manager = new AgentOrchestrator();
    const started = Promise.withResolvers<void>();
    const steering = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let queued: StoppedMessages = {steering: [], followUp: []};
    t.after(async () => {
      release.resolve();
      await manager.close();
    });
    const {id} = manager.spawn(
      {
        name: 'Stop preflight',
        task: 'hold',
        cwd: process.cwd(),
        model: 'fixture/model',
        agentMode: 'primary',
      },
      async () => ({
        async run(_prompt, signal) {
          started.resolve();
          await new Promise<void>(resolve =>
            signal.addEventListener('abort', () => resolve(), {once: true}),
          );
          return '';
        },
        async steer(prompt, _starting, images) {
          steering.resolve();
          await release.promise;
          queued = {steering: [prompt], followUp: [], images};
          return true;
        },
        clearQueue() {
          const recovered = queued;
          queued = {steering: [], followUp: []};
          return recovered;
        },
        dispose() {},
      }),
    );
    await started.promise;
    const sending = assert.rejects(
      runAgentSessionRequest(manager, {
        agentId: id,
        action: 'prompt',
        prompt: '',
        images,
      }),
      /Agent message cancelled/,
    );
    await steering.promise;
    const stopping = manager.abort(id);
    const concurrent = manager.abort(id);
    release.resolve();
    await sending;
    const recovered = await stopping;
    assert.deepEqual(recovered, {steering: [''], followUp: [], images});
    assert.equal(
      await concurrent,
      recovered,
      'Concurrent Stop requests share recovery',
    );
    assert.deepEqual(await manager.abort(id), {steering: [], followUp: []});
  },
);

void test(
  'attached desktop IPC transports images while retaining legacy text requests',
  {timeout: 5000},
  async t => {
    class Child extends EventEmitter {
      connected = true;
      send(message: Record<string, unknown>, callback?: () => void) {
        requests.reply(message);
        callback?.();
        return true;
      }
    }
    const child = new Child();
    const requests = new ExternalSessionRequests(
      async request => {
        child.emit('message', request);
      },
      () => true,
    );
    const bridge = createFactoryBridge(child as unknown as ChildProcess);
    t.after(() => bridge.detach());
    const delivered: Array<{prompt: string; images?: ImageContent[]}> = [];
    bridge.attach(state('attached-images'), {
      prompt(prompt, images) {
        delivered.push({prompt, images});
      },
      abort: () => ({steering: [], followUp: []}),
      cancelAgent() {},
      features: async () => ({
        commands: [],
        models: [],
        tools: [],
        diagnostics: [],
        thinkingLevel: 'off',
        thinkingLevels: ['off'],
      }),
      configure: async () => {},
      compact: async () => {},
      reload: async () => {},
    });
    bridge.ready();
    await requests.request('prompt', 'attached-images', ' Text paste ');
    await requests.request('prompt', 'attached-images', {prompt: '', images});
    assert.deepEqual(delivered, [
      {prompt: 'Text paste', images: undefined},
      {prompt: '', images},
    ]);
    await assert.rejects(
      requests.request('prompt', 'attached-images', {
        prompt: 'x',
        images: [{...images[0], data: '!'}],
      }),
      /invalid base64/,
    );
    assert.equal(delivered.length, 2);
  },
);
