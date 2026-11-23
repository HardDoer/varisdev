import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {
  createServer,
  type IncomingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import type {AddressInfo} from 'node:net';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {
  AgentSession,
  ModelRegistry,
  ModelRuntime,
  ProjectTrustStore,
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import type {CredentialStore} from '@earendil-works/pi-ai';
import {piModuleURL} from '../src/runtime/pi-paths.ts';
import {saveToolSettings} from '../src/tools/settings.ts';
import type {AgentSessionController} from '../src/agents/team.ts';
import {observeDashboardSession} from '../src/dashboard/observe.ts';
import type {DashboardState} from '../src/dashboard/state.ts';
import {createDashboardParent} from '../src/dashboard/parent.ts';
import {DashboardHub, type DashboardParent} from '../src/dashboard/hub.ts';

const {AuthStorage} = (await import(
  piModuleURL('core/auth-storage.js').href
)) as {
  AuthStorage: {create(path: string): CredentialStore};
};

interface ProviderRequest {
  model: string;
  reasoning_effort?: string;
  messages: Array<{role: string; content: unknown}>;
  tools: Array<{function: {name: string}}>;
}

interface CapturedRequest {
  body: ProviderRequest;
  headers: IncomingHttpHeaders;
  worker: boolean;
}

function reply(
  response: ServerResponse,
  output: string | {name: string; arguments: Record<string, unknown>},
): void {
  const tool = typeof output !== 'string';
  const delta = tool
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_${randomUUID()}`,
            type: 'function',
            function: {
              name: output.name,
              arguments: JSON.stringify(output.arguments),
            },
          },
        ],
      }
    : {role: 'assistant', content: output};
  response.writeHead(200, {'content-type': 'text/event-stream'});
  response.end(
    `data: ${JSON.stringify({
      id: 'completion',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'dashboard-model',
      choices: [{index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop'}],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: {cached_tokens: 25, cache_write_tokens: 5},
      },
    })}\n\ndata: [DONE]\n\n`,
  );
}

async function waitFor(
  check: () => boolean,
  description: string,
): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check() && Date.now() < deadline) await delay(10);
  assert.ok(check(), description);
}

function holdCredentialChecks(
  t: TestContext,
  providerId: string,
  completeOnAbort = false,
) {
  const credentials = Promise.withResolvers<void>();
  const checks: Array<{runtime: ModelRuntime; signal?: AbortSignal}> = [];
  let active = false;
  let blocked = true;
  const release = () => {
    blocked = false;
    credentials.resolve();
  };
  t.after(release);
  const hasConfiguredAuth = ModelRuntime.prototype.hasConfiguredAuth;
  const checkAuth = ModelRuntime.prototype.checkAuth;
  t.mock.method(
    ModelRuntime.prototype,
    'hasConfiguredAuth',
    function (this: ModelRuntime, provider: string) {
      return active && provider === providerId
        ? false
        : hasConfiguredAuth.call(this, provider);
    },
  );
  t.mock.method(
    ModelRuntime.prototype,
    'checkAuth',
    async function (
      this: ModelRuntime,
      ...args: Parameters<ModelRuntime['checkAuth']>
    ) {
      if (active && args[0] === providerId) {
        const signal = args[1]?.signal;
        checks.push({runtime: this, signal});
        if (blocked) {
          const aborted = Promise.withResolvers<void>();
          const cancel = () =>
            completeOnAbort
              ? aborted.resolve()
              : aborted.reject(signal!.reason);
          signal?.throwIfAborted();
          signal?.addEventListener('abort', cancel, {once: true});
          try {
            await Promise.race([credentials.promise, aborted.promise]);
          } finally {
            signal?.removeEventListener('abort', cancel);
          }
          // Also exercise an auth result that succeeds as cancellation fires.
          if (completeOnAbort && signal?.aborted)
            return {type: 'api_key' as const};
        }
      }
      return checkAuth.apply(this, args);
    },
  );
  return {
    checks,
    start: () => {
      active = true;
      blocked = true;
    },
    allowNewChecks: () => {
      blocked = false;
    },
    release,
  };
}

void test(
  'dashboard parents use real SDK sessions, inherited credentials, native tools, workers and independent histories',
  {timeout: 25000},
  async t => {
    const temporaryRoot = join(process.cwd(), '.varisdev', 'tmp');
    await mkdir(temporaryRoot, {recursive: true});
    const directory = await mkdtemp(
      join(temporaryRoot, 'varisdev-dashboard-parent-'),
    );
    const agentDir = join(directory, 'config');
    const cwd = join(directory, 'chosen-project');
    const otherCwd = join(directory, 'other-project');
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const providerId = 'dashboard-parent-test';
    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const registry = new ModelRegistry(runtime);
    const requests: CapturedRequest[] = [];
    const serverErrors: unknown[] = [];
    let heldResponse: ServerResponse | undefined;
    let steeringResponse: ServerResponse | undefined;
    let heldDisconnected = false;
    let workerResultResponse: ServerResponse | undefined;
    let independentWorkFinished = false;
    const isAgentResult = (message: ProviderRequest['messages'][number]) => {
      if (message.role !== 'user') return false;
      const content =
        typeof message.content === 'string'
          ? message.content
          : Array.isArray(message.content)
            ? message.content.map(block => block.text ?? '').join('')
            : '';
      try {
        return Array.isArray(JSON.parse(content).agents);
      } catch {
        return false;
      }
    };
    async function startHeld(parent: DashboardParent, prompt: string) {
      const count = parent.state.snapshot().agents.length;
      const run = parent.prompt(prompt);
      await waitFor(
        () =>
          parent.state.snapshot().agents.length > count &&
          parent.state.snapshot().session.response ===
            'Background worker started.',
        'parent finishes its independent work',
      );
      await parent.abort();
      await run;
    }
    const server = createServer(async (request, response) => {
      try {
        let text = '';
        for await (const chunk of request) text += chunk;
        const body = JSON.parse(text) as ProviderRequest;
        const worker = body.messages.some(
          message =>
            message.role === 'user' &&
            /Write the worker fixture and report\.|hold-worker until cancelled/.test(
              JSON.stringify(message.content),
            ),
        );
        requests.push({body, headers: request.headers, worker});
        if (
          JSON.stringify(body.messages).includes(
            'You are a context summarization assistant',
          )
        ) {
          reply(response, 'COMPACTED: preserve the recorded decision.');
          return;
        }
        const userIndex = body.messages.findLastIndex(
          message => message.role === 'user' && !isAgentResult(message),
        );
        const prompt = JSON.stringify(body.messages[userIndex]?.content ?? '');
        const toolResults = body.messages
          .slice(userIndex + 1)
          .filter(message => message.role === 'tool');
        if (worker) {
          if (prompt.includes('hold-worker')) {
            heldResponse = response;
            response.once('close', () => {
              heldDisconnected = true;
            });
          } else if (toolResults.length === 0) {
            reply(response, {
              name: 'write',
              arguments: {path: 'worker.txt', content: 'Worker wrote this.\n'},
            });
          } else if (independentWorkFinished)
            reply(response, 'Completed worker result.');
          else workerResultResponse = response;
        } else if (prompt.includes('steer-held-parent')) {
          steeringResponse = response;
        } else if (prompt.includes('steering-parent')) {
          assert.ok(
            body.messages.some(message => message.role === 'tool'),
            'Steering is delivered after the in-flight tool executes',
          );
          reply(response, 'Steered during the unfinished task.');
        } else if (prompt.includes('independent-parent')) {
          reply(response, 'Independent parent answer.');
        } else if (prompt.includes('follow-up-parent')) {
          reply(response, 'Follow-up parent answer.');
        } else if (prompt.includes('start-held-worker')) {
          reply(
            response,
            toolResults.length === 0
              ? {
                  name: 'agent_spawn',
                  arguments: {
                    name: 'Held worker',
                    task: 'hold-worker until cancelled',
                  },
                }
              : 'Background worker started.',
          );
        } else {
          const outputs = [
            {
              name: 'write',
              arguments: {
                path: 'parent.txt',
                content: 'Parent wrote this.\n',
              },
            },
            {
              name: 'agent_spawn',
              arguments: {
                name: 'Writer worker',
                task: 'Write the worker fixture and report.',
              },
            },
            'Parent independent work finished.',
          ];
          const receivedResults = body.messages
            .slice(userIndex + 1)
            .some(isAgentResult);
          reply(
            response,
            receivedResults
              ? 'Parent completed the delegated task.'
              : (outputs[toolResults.length] ?? 'Unexpected extra turn.'),
          );
          if (toolResults.length >= 2) {
            independentWorkFinished = true;
            if (workerResultResponse) {
              reply(workerResultResponse, 'Completed worker result.');
              workerResultResponse = undefined;
            }
          }
        }
      } catch (error) {
        serverErrors.push(error);
        response.writeHead(500);
        response.end('Fixture failed');
      }
    });
    const parents: DashboardParent[] = [];
    t.after(async () => {
      try {
        await Promise.all(parents.map(parent => parent.close()));
      } finally {
        heldResponse?.destroy();
        steeringResponse?.destroy();
        registry.unregisterProvider(providerId);
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        if (previousAgentDir === undefined)
          delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
        await rm(directory, {recursive: true, force: true});
      }
    });
    await Promise.all([
      mkdir(join(cwd, '.git'), {recursive: true}),
      mkdir(join(otherCwd, '.git'), {recursive: true}),
      mkdir(agentDir, {recursive: true}),
    ]);
    await writeFile(
      join(cwd, 'AGENTS.md'),
      'Chosen project context marker: all work belongs in this folder.',
    );
    await writeFile(
      join(otherCwd, 'AGENTS.md'),
      'Independent project context marker: keep this history separate.',
    );
    await writeFile(
      join(agentDir, 'settings.json'),
      JSON.stringify({
        retry: {enabled: false},
        steeringMode: 'all',
        compaction: {enabled: false, keepRecentTokens: 48},
      }),
    );
    new ProjectTrustStore(agentDir).set(otherCwd, true);
    await saveToolSettings('agents', {
      allowedModels: [`${providerId}/dashboard-model`],
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    registry.registerProvider(providerId, {
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      apiKey: 'configured-fallback-key',
      headers: {'x-inherited-provider': 'parent-provider'},
      models: [
        {
          id: 'dashboard-model',
          name: 'Dashboard fixture model',
          reasoning: true,
          input: ['text'],
          cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
          contextWindow: 128000,
          maxTokens: 1000,
          headers: {'x-inherited-model': 'parent-model'},
          compat: {supportsReasoningEffort: true},
        },
        {
          id: 'dashboard-alternate',
          name: 'Alternate dashboard model',
          reasoning: true,
          input: ['text'],
          cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
          contextWindow: 128000,
          maxTokens: 1000,
        },
      ],
    });
    await runtime.setRuntimeApiKey(providerId, 'runtime-parent-key');
    const inherited = {
      model: registry.find(providerId, 'dashboard-model')!,
      modelRegistry: registry,
      thinkingLevel: 'high' as const,
    };
    const parent = await createDashboardParent(
      {
        cwd,
        name: 'Chosen parent',
        instructions: 'Template instance instruction marker.',
        model: `${providerId}/dashboard-model`,
        thinkingLevel: 'high',
      },
      inherited,
    );
    parents.push(parent);
    const initial = parent.state.snapshot();
    assert.equal(initial.session.cwd, cwd);
    assert.equal(initial.session.name, 'Chosen parent');
    assert.equal(initial.session.status, 'idle');
    assert.equal(initial.session.model, `${providerId}/dashboard-model`);
    assert.ok(
      (await parent.features()).models.some(
        model =>
          model.provider === providerId && model.id === 'dashboard-model',
      ),
      'Inherited providers are available before the first turn',
    );
    const activities: string[] = [];
    const unsubscribe = parent.state.subscribe(() => {
      activities.push(parent!.state.snapshot().session.activity);
    });
    t.after(unsubscribe);
    await parent.prompt(
      'Write a parent file, delegate the worker file, and collect the result.',
    );
    await waitFor(
      () => parent!.state.snapshot().session.status === 'idle',
      'parent becomes idle after its SDK run',
    );
    const completed = parent.state.snapshot();
    assert.equal(
      completed.session.response,
      'Parent completed the delegated task.',
    );
    assert.deepEqual(
      completed.conversation.map(message => [message.role, message.toolName]),
      [
        ['user', undefined],
        ['tool', 'write'],
        ['tool', 'agent_spawn'],
        ['assistant', undefined],
        ['assistant', undefined],
      ],
    );
    const tools = completed.conversation.filter(
      message => message.role === 'tool',
    );
    assert.ok(
      tools.every(
        message => message.status === 'completed' && message.finishedAt,
      ),
    );
    assert.equal(JSON.parse(tools[0].input!).path, 'parent.txt');
    assert.match(tools[0].text, /Successfully wrote/);
    assert.match(tools[1].input ?? '', /Writer worker/);
    assert.match(
      JSON.stringify(requests.findLast(item => !item.worker)!.body.messages),
      /Completed worker result/,
    );
    assert.equal(new Set(tools.map(message => message.toolCallId)).size, 2);
    assert.equal(
      completed.conversation[0].text,
      'Write a parent file, delegate the worker file, and collect the result.',
    );
    assert.equal(
      completed.conversation.at(-1)?.text,
      'Parent completed the delegated task.',
    );
    assert.ok(completed.conversation.every(message => !message.streaming));
    assert.equal(completed.usage.calls.length, 4);
    assert.deepEqual(
      [
        completed.usage.input,
        completed.usage.output,
        completed.usage.cacheRead,
        completed.usage.cacheWrite,
        completed.usage.totalTokens,
        completed.usage.cost,
      ],
      [280, 80, 100, 20, 480, 0],
      'SDK provider usage includes the four parent calls and excludes worker calls',
    );
    assert.deepEqual(
      completed.usage.calls.map(call => call.toolNames),
      [['write'], ['agent_spawn'], [], []],
    );
    assert.ok(completed.session.sessionFile);
    let restoredState: DashboardState | undefined;
    let startObserver:
      ((event: never, ctx: ExtensionContext) => unknown) | undefined;
    const reloadedSession = SessionManager.open(completed.session.sessionFile!);
    observeDashboardSession(
      {
        events: {on: () => () => {}},
        getThinkingLevel: () => 'high',
        on(name: string, handler: typeof startObserver) {
          if (name === 'session_start') startObserver = handler;
        },
      } as unknown as ExtensionAPI,
      {
        snapshot: () => undefined,
        subscribe: () => () => {},
      } as unknown as AgentSessionController,
      state => {
        restoredState = state;
      },
    );
    await startObserver!(
      {type: 'session_start'} as never,
      {
        cwd,
        sessionManager: reloadedSession,
        isIdle: () => true,
        getContextUsage: () => undefined,
      } as unknown as ExtensionContext,
    );
    assert.deepEqual(
      restoredState!
        .snapshot()
        .conversation.map(message => [
          message.id,
          message.role,
          message.toolName,
          message.toolCallId,
          message.input,
          message.text,
          message.at,
          message.status,
        ]),
      completed.conversation.map(message => [
        message.id,
        message.role,
        message.toolName,
        message.toolCallId,
        message.input,
        message.text,
        message.at,
        message.status,
      ]),
      'reopening the persisted SDK branch restores the live conversation',
    );
    assert.deepEqual(
      restoredState!.snapshot().usage,
      completed.usage,
      'reopening SDK history restores provider counts and call IDs',
    );
    assert.ok(activities.includes('Using write'));
    assert.equal(
      await readFile(join(cwd, 'parent.txt'), 'utf8'),
      'Parent wrote this.\n',
    );
    assert.equal(
      await readFile(join(cwd, 'worker.txt'), 'utf8'),
      'Worker wrote this.\n',
    );
    assert.equal(completed.agents.length, 1);
    assert.equal(completed.agents[0].status, 'completed');
    assert.equal(completed.agents[0].output, 'Completed worker result.');
    assert.equal(completed.agents[0].usage?.totalTokens, 240);
    assert.deepEqual(
      completed.agents[0].usage?.calls.map(call => call.toolNames),
      [['write'], []],
      'real delegated provider usage reaches the dashboard separately from parent usage',
    );
    assert.equal(completed.changes.length, 2);
    const parentChange = completed.changes.find(
      change => change.unitId === 'parent',
    );
    assert.ok(
      parentChange,
      'native parent write is attributed to the parent session',
    );
    assert.equal(parentChange.path, join(cwd, 'parent.txt'));
    assert.equal(parentChange.tool, 'write');
    assert.equal(parentChange.summary, 'Created file');
    assert.match(parentChange.diff, /\+Parent wrote this\./);
    const workerChange = completed.changes.find(
      change => change.unitId === completed.agents[0].id,
    );
    assert.ok(workerChange, 'native worker write is attributed to its worker');
    assert.equal(workerChange.path, join(cwd, 'worker.txt'));
    assert.equal(workerChange.unitName, 'Writer worker');
    assert.match(workerChange.diff, /\+Worker wrote this\./);
    assert.equal(completed.agents[0].cwd, cwd);
    assert.equal(completed.agents[0].model, `${providerId}/dashboard-model`);
    assert.match(
      JSON.stringify(requests[0].body.messages),
      /Chosen project context marker/,
    );
    assert.match(
      JSON.stringify(requests[0].body.messages),
      /Template instance instruction marker/,
    );
    assert.ok(
      parent
        .restartSnapshot()
        .argv.includes('Template instance instruction marker.'),
      'restart keeps the resolved template instructions',
    );
    assert.match(
      JSON.stringify(requests.find(item => item.worker)!.body.messages),
      /Chosen project context marker/,
    );
    const names = requests[0].body.tools.map(tool => tool.function.name);
    for (const name of [
      'read',
      'bash',
      'edit',
      'write',
      'browse',
      'download',
      'json_query',
      'agent_spawn',
      'agent_list',
    ]) {
      assert.ok(
        names.includes(name),
        `${name} is available to dashboard parents`,
      );
    }
    for (const captured of requests) {
      assert.equal(captured.headers.authorization, 'Bearer runtime-parent-key');
      assert.equal(captured.headers['x-inherited-provider'], 'parent-provider');
      assert.equal(captured.headers['x-inherited-model'], 'parent-model');
      assert.equal(captured.body.model, 'dashboard-model');
      assert.equal(captured.body.reasoning_effort, 'high');
    }
    assert.match(
      JSON.stringify(requests.findLast(item => !item.worker)!.body.messages),
      /Completed worker result/,
    );

    await runtime.setRuntimeApiKey(providerId, 'rotated-runtime-key');
    await parent.prompt('follow-up-parent: summarize the prior result.');
    const followup = requests.at(-1)!;
    assert.match(
      JSON.stringify(followup.body.messages),
      /Parent completed the delegated task/,
    );
    assert.match(JSON.stringify(followup.body.messages), /Parent wrote this/);
    assert.equal(followup.headers.authorization, 'Bearer rotated-runtime-key');
    assert.equal(
      parent.state.snapshot().session.response,
      'Follow-up parent answer.',
    );
    assert.equal(parent.state.snapshot().session.id, initial.session.id);

    const other = await createDashboardParent(
      {cwd: otherCwd, name: 'Other parent'},
      inherited,
    );
    parents.push(other);
    assert.notEqual(other.state.snapshot().session.id, initial.session.id);
    assert.equal(other.state.snapshot().session.cwd, otherCwd);
    await other.prompt('independent-parent: introduce this project.');
    const independent = requests.at(-1)!;
    const independentHistory = JSON.stringify(independent.body.messages);
    assert.match(independentHistory, /Independent project context marker/);
    assert.doesNotMatch(
      independentHistory,
      /Chosen project context marker|Parent completed the delegated task|follow-up-parent/,
    );
    assert.equal(
      other.state.snapshot().session.response,
      'Independent parent answer.',
    );
    assert.equal(
      parent.state.snapshot().session.response,
      'Follow-up parent answer.',
    );
    assert.deepEqual(other.state.snapshot().agents, []);
    assert.deepEqual(other.state.snapshot().changes, []);

    const resumedTemplate = await createDashboardParent(
      {
        cwd,
        resume: {
          id: initial.session.id,
          path: completed.session.sessionFile!,
        },
      },
      inherited,
    );
    parents.push(resumedTemplate);
    await resumedTemplate.prompt(
      'follow-up-parent: confirm restored instructions.',
    );
    assert.match(
      JSON.stringify(requests.at(-1)!.body.messages),
      /Template instance instruction marker/,
      'saved conversations retain their resolved instructions',
    );

    const directAgentId = completed.agents[0].id;
    assert.ok(parent.agentSession);
    const directFeatures = await parent.agentSession({
      agentId: directAgentId,
      action: 'features',
    });
    assert.ok(directFeatures && 'models' in directFeatures);
    assert.equal(directFeatures.model?.id, 'dashboard-model');
    await parent.agentSession({
      agentId: directAgentId,
      action: 'configure',
      configuration: {thinkingLevel: 'low'},
    });
    await parent.agentSession({agentId: directAgentId, action: 'reload'});
    await assert.rejects(
      other.agentSession!({
        agentId: directAgentId,
        action: 'prompt',
        prompt: 'wrong-owner-marker',
      }),
      /Unknown agent/,
    );
    const parentResponse = parent.state.snapshot().session.response;
    await parent.agentSession({
      agentId: directAgentId,
      action: 'prompt',
      prompt: 'direct-worker-marker',
    });
    await waitFor(
      () =>
        requests.some(
          item =>
            item.worker &&
            JSON.stringify(item.body.messages).includes('direct-worker-marker'),
        ),
      'direct worker prompt reaches its SDK session',
    );
    await waitFor(
      () =>
        parent.state.snapshot().agents.find(agent => agent.id === directAgentId)
          ?.status === 'completed',
      'direct worker completes',
    );
    const directRequest = requests.findLast(item => item.worker)!;
    assert.equal(directRequest.body.reasoning_effort, 'low');
    assert.equal(parent.state.snapshot().session.response, parentResponse);
    assert.equal(parent.state.snapshot().session.thinkingLevel, 'high');

    await t.test(
      'Main stays available after closing additional agents and when restoring older workspaces',
      async () => {
        const main = await createDashboardParent({cwd: otherCwd}, inherited);
        parents.push(main);
        const hub = new DashboardHub(undefined, async () => main);
        hub.adoptSession(main);
        const workspaceId = main.state.snapshot().session.id;
        heldResponse = undefined;
        heldDisconnected = false;
        await startHeld(
          main,
          'start-held-worker: keep Main and its child available.',
        );
        const child = main.state.snapshot().agents[0];
        steeringResponse = undefined;
        const rootRun = main.prompt(
          'steer-held-parent: Main is working beside its child.',
        );
        await waitFor(() => !!steeringResponse, 'Main runs beside its child');
        await assert.rejects(
          hub.agentSession(workspaceId, {agentId: 'parent', action: 'close'}),
          /Main agent cannot be closed/,
        );
        await assert.rejects(
          main.agentSession!({
            agentId: 'parent',
            action: 'close',
            confirmWorkspaceClose: true,
          }),
          /Main agent cannot be closed/,
        );
        assert.equal(main.state.snapshot().session.primaryClosed, false);
        assert.equal(main.state.snapshot().session.status, 'running');
        assert.equal(main.state.snapshot().agents[0].status, 'running');
        assert.equal(heldDisconnected, false);
        await main.abort();
        await rootRun;
        reply(heldResponse!, 'Completed after Main close was rejected.');
        await waitFor(
          () => main.state.snapshot().agents[0].status === 'completed',
          'child finishes',
        );
        await main.reload();
        assert.equal(main.state.snapshot().session.primaryClosed, false);
        assert.equal(
          await hub.agentSession(workspaceId, {
            agentId: child.id,
            action: 'close',
          }),
          undefined,
        );
        assert.equal(
          hub.snapshot().sessions.length,
          1,
          'closing the final additional agent keeps the workspace open',
        );
        await main.prompt('follow-up-parent: Main is still available.');
        assert.equal(main.lastAssistantText?.(), 'Follow-up parent answer.');

        heldResponse = undefined;
        await startHeld(
          main,
          'start-held-worker: retain a primary for legacy resume.',
        );
        const retained = main.state
          .snapshot()
          .agents.find(agent => agent.status === 'running')!;
        reply(heldResponse!, 'Retained primary result.');
        await waitFor(
          () =>
            main.state.snapshot().agents.find(agent => agent.id === retained.id)
              ?.status === 'completed',
          'retained primary finishes',
        );
        const savedPath = main.state.snapshot().session.sessionFile!;
        await hub.closeSession(workspaceId);
        assert.equal(hub.snapshot().sessions.length, 0);
        const legacy = SessionManager.open(savedPath);
        legacy.appendCustomEntry('varisdev.primary-closed', {closed: true});
        const resumed = await createDashboardParent(
          {cwd: otherCwd, resume: {id: workspaceId, path: savedPath}},
          inherited,
        );
        parents.push(resumed);
        assert.equal(
          resumed.state.snapshot().session.primaryClosed,
          false,
          'legacy closure does not remove Main even with a retained primary',
        );
        assert.equal(
          resumed.state
            .snapshot()
            .agents.find(agent => agent.id === retained.id)?.resumable,
          true,
        );
        assert.equal((await resumed.features()).agentProfile, undefined);
        await resumed.prompt('follow-up-parent: Main reopened.');
        assert.equal(resumed.lastAssistantText?.(), 'Follow-up parent answer.');
        await resumed.reload();
        assert.equal(resumed.state.snapshot().session.primaryClosed, false);
        const stored = SessionManager.open(savedPath).getEntries();
        assert.equal(
          stored.filter(
            entry =>
              entry.type === 'custom' &&
              entry.customType === 'varisdev.main-agent',
          ).length,
          1,
        );
        const reopening = stored.findLast(
          entry =>
            entry.type === 'custom' &&
            entry.customType === 'varisdev.primary-closed',
        );
        assert.ok(reopening?.type === 'custom');
        assert.deepEqual(reopening.data, {closed: false});
        await resumed.close();
        await hub.close();

        const blank = await createDashboardParent(
          {cwd: otherCwd, name: 'Empty Main workspace'},
          inherited,
        );
        parents.push(blank);
        const savedBlank = blank.state.snapshot().session;
        await blank.close();
        const blankResumed = await createDashboardParent(
          {
            cwd: otherCwd,
            resume: {id: savedBlank.id, path: savedBlank.sessionFile!},
          },
          inherited,
        );
        parents.push(blankResumed);
        assert.equal(
          blankResumed.state.snapshot().session.primaryClosed,
          false,
        );
        assert.equal(
          blankResumed.state.snapshot().session.name,
          'Empty Main workspace',
        );
        assert.deepEqual(blankResumed.state.snapshot().agents, []);
        await blankResumed.close();
        heldResponse = undefined;
        heldDisconnected = false;
        steeringResponse = undefined;
      },
    );

    await parent.reload();
    const steeredRun = parent.prompt(
      'steer-held-parent: begin a task with a tool call.',
    );
    await waitFor(
      () => !!steeringResponse,
      'parent reaches its first model request',
    );
    await parent.prompt(
      'steering-parent: change approach before the task finishes.',
    );
    await parent.prompt(
      'steering-parent: also include this correction in the next model turn.',
    );
    const steeringMessages = [
      'steering-parent: change approach before the task finishes.',
      'steering-parent: also include this correction in the next model turn.',
    ];
    assert.deepEqual(parent.state.snapshot().queue, {
      steering: steeringMessages,
      followUp: [],
    });
    assert.deepEqual(other.state.snapshot().queue, {
      steering: [],
      followUp: [],
    });
    const queueCopy = parent.state.snapshot().queue!;
    queueCopy.steering.length = 0;
    assert.equal(parent.state.snapshot().queue!.steering.length, 2);
    const nextTurnIndex = requests.length;
    reply(steeringResponse!, {
      name: 'write',
      arguments: {
        path: 'steering-boundary.txt',
        content: 'Current turn completed its tool call.',
      },
    });
    await steeredRun;
    const nextTurn = requests[nextTurnIndex].body.messages;
    assert.deepEqual(
      nextTurn
        .filter(message => message.role === 'user')
        .slice(-2)
        .map(message => message.content),
      steeringMessages.map(text => [{type: 'text', text}]),
      'Every pending steering message reaches the very next model call',
    );
    assert.equal(requests.length, nextTurnIndex + 1);
    assert.deepEqual(parent.state.snapshot().queue, {
      steering: [],
      followUp: [],
    });
    assert.equal(
      parent.state.snapshot().session.response,
      'Steered during the unfinished task.',
    );
    assert.equal(
      await readFile(join(cwd, 'steering-boundary.txt'), 'utf8'),
      'Current turn completed its tool call.',
    );
    assert.match(
      JSON.stringify(requests.at(-1)!.body.messages),
      /steering-parent: change approach/,
    );

    steeringResponse = undefined;
    const cancelledSteerRun = parent.prompt('steer-held-parent: cancellation');
    await waitFor(() => !!steeringResponse, 'parent waits before cancellation');
    await parent.prompt('Do not deliver this queued steering message.');
    await parent.prompt('Keep this second correction for the next prompt.');
    assert.equal(parent.state.snapshot().queue!.steering.length, 2);
    assert.deepEqual(await parent.abort(), {
      steering: [
        'Do not deliver this queued steering message.',
        'Keep this second correction for the next prompt.',
      ],
      followUp: [],
    });
    await cancelledSteerRun;
    assert.deepEqual(parent.state.snapshot().queue, {
      steering: [],
      followUp: [],
    });
    assert.ok(
      !parent.state
        .snapshot()
        .conversation.some(
          message =>
            message.role === 'user' &&
            message.text === 'Do not deliver this queued steering message.',
        ),
    );

    await startHeld(
      parent,
      'start-held-worker: leave a worker running in the background.',
    );
    await waitFor(
      () => heldResponse !== undefined,
      'background worker reaches the local provider',
    );
    assert.ok(
      parent.state
        .snapshot()
        .agents.some(
          agent => agent.name === 'Held worker' && agent.status === 'running',
        ),
    );
    const heldAgent = parent.state
      .snapshot()
      .agents.find(agent => agent.name === 'Held worker')!;
    steeringResponse = undefined;
    const parentRun = parent.prompt(
      'steer-held-parent: stop parent while agents continue',
    );
    await waitFor(
      () => !!steeringResponse && !steeringResponse.destroyed,
      'parent working alongside agent',
    );
    await parent.prompt('Recover steering while agent continues.');
    assert.deepEqual(await parent.abort(), {
      steering: ['Recover steering while agent continues.'],
      followUp: [],
    });
    await parentRun;
    assert.equal(
      parent.state.snapshot().agents.find(agent => agent.id === heldAgent.id)!
        .status,
      'running',
    );
    assert.equal(heldDisconnected, false);
    await assert.rejects(parent.cancelAgent('missing-agent'), /Unknown agent/);
    await parent.cancelAgent(heldAgent.id);
    await waitFor(
      () =>
        parent.state.snapshot().agents.find(agent => agent.id === heldAgent.id)!
          .status === 'cancelled',
      'explicit cancellation finishes running agent',
    );
    heldDisconnected = false;
    heldResponse = undefined;
    for (let index = 0; index < 6; index++) {
      await startHeld(
        parent,
        'start-held-worker: create background worker ' + index,
      );
    }
    await waitFor(
      () =>
        parent.state
          .snapshot()
          .agents.filter(
            agent => agent.name === 'Held worker' && agent.status === 'running',
          ).length === 5,
      'five background agents and the starting conversation fill the default limit',
    );
    assert.equal(
      parent.state.snapshot().agents.filter(agent => agent.status === 'queued')
        .length,
      1,
    );
    steeringResponse = undefined;
    const queuedParentRun = parent.prompt(
      'steer-held-parent: stop with queued and running agents',
    );
    await waitFor(() => !!steeringResponse, 'parent alongside queued agents');
    await parent.abort();
    await queuedParentRun;
    assert.equal(
      parent.state.snapshot().agents.filter(agent => agent.status === 'running')
        .length,
      5,
    );
    assert.equal(
      parent.state.snapshot().agents.filter(agent => agent.status === 'queued')
        .length,
      1,
    );
    steeringResponse = undefined;
    const independentParentRun = parent.prompt(
      'steer-held-parent: manual agent cancellation preserves parent',
    );
    await waitFor(
      () => !!steeringResponse,
      'parent working during manual cancellation',
    );
    await parent.cancelAgent('all');
    await waitFor(
      () =>
        parent.state
          .snapshot()
          .agents.filter(agent => agent.name === 'Held worker')
          .every(agent => agent.status === 'cancelled'),
      'cancel all queued and running agents',
    );
    assert.equal(parent.state.snapshot().session.status, 'running');
    assert.equal(steeringResponse!.destroyed, false);
    await parent.abort();
    await independentParentRun;
    heldDisconnected = false;
    heldResponse = undefined;
    await startHeld(parent, 'start-held-worker: shutdown still cancels agent');
    await waitFor(() => !!heldResponse, 'shutdown worker reaches provider');
    const closing = parent.close();
    assert.equal(parent.close(), closing);
    await closing;
    await waitFor(
      () => heldDisconnected,
      'closing the parent cancels its active worker request',
    );
    assert.equal(parent.state.snapshot().session.status, 'closed');
    await assert.rejects(parent.prompt('must not run'), /closed/);
    await other.prompt(
      'independent-parent: still available after sibling shutdown.',
    );
    assert.equal(other.state.snapshot().session.status, 'idle');
    await other.close();
    assert.equal(other.state.snapshot().session.status, 'closed');

    for (const mode of ['compact', 'slash'] as const) {
      await t.test(
        `stop cancels ${mode} while SDK compaction awaits abort cleanup`,
        async cancellation => {
          const cancelled = await createDashboardParent(
            {cwd: otherCwd, name: `Cancelled ${mode}`},
            inherited,
          );
          parents.push(cancelled);
          await cancelled.prompt(
            'independent-parent: record the decision. '.repeat(20),
          );
          await cancelled.prompt(
            'independent-parent: continue the review. '.repeat(20),
          );
          const initialEntries = cancelled.restartSnapshot().entries;
          const enteredCleanup = Promise.withResolvers<AgentSession>();
          const releaseCleanup = Promise.withResolvers<void>();
          cancellation.after(() => releaseCleanup.resolve());
          const abort = AgentSession.prototype.abort;
          let intercepted = false;
          const barrier = cancellation.mock.method(
            AgentSession.prototype,
            'abort',
            async function (this: AgentSession) {
              if (!intercepted) {
                intercepted = true;
                enteredCleanup.resolve(this);
                await releaseCleanup.promise;
              }
              return abort.call(this);
            },
          );
          const summaryRequests = () =>
            requests.filter(request =>
              JSON.stringify(request.body.messages).includes(
                'You are a context summarization assistant',
              ),
            ).length;
          const summariesBefore = summaryRequests();
          const operation =
            mode === 'compact'
              ? cancelled.compact('Keep the decision.')
              : cancelled.prompt('/compact Keep the decision.');
          // Attach a handler before Stop can reject the public compact promise.
          const settled = Promise.allSettled([operation]);
          const sdkSession = await enteredCleanup.promise;
          let stopped = false;
          const stopping = cancelled.abort().then(() => {
            stopped = true;
          });
          await delay(10);
          assert.equal(stopped, false, 'Stop waits for the pending compaction');
          assert.equal(sdkSession.isCompacting, false);
          releaseCleanup.resolve();
          await Promise.all([settled, stopping]);
          barrier.mock.restore();
          assert.equal(
            summaryRequests(),
            summariesBefore,
            'Cancelled compaction sends no successful summary request',
          );
          assert.deepEqual(cancelled.restartSnapshot().entries, initialEntries);
          const file = cancelled.state.snapshot().session.sessionFile!;
          assert.equal(
            SessionManager.open(file)
              .getEntries()
              .some(entry => entry.type === 'compaction'),
            false,
            'Cancelled compaction is not persisted',
          );
          assert.equal(cancelled.state.snapshot().session.status, 'idle');
          // A later compaction must not inherit the stopped operation's signal.
          if (mode === 'compact') await cancelled.compact('Keep the decision.');
          else await cancelled.prompt('/compact Keep the decision.');
          assert.equal(summaryRequests(), summariesBefore + 1);
          assert.equal(
            SessionManager.open(file)
              .getEntries()
              .filter(entry => entry.type === 'compaction').length,
            1,
          );
          await cancelled.prompt(
            'independent-parent: continue after compaction.',
          );
          assert.equal(
            cancelled.state.snapshot().session.response,
            'Independent parent answer.',
          );
          await cancelled.close();
        },
      );
    }

    for (const action of ['abort', 'close', 'steer'] as const) {
      await t.test(
        `${action} during credential preflight`,
        async cancellation => {
          if (action === 'steer') {
            const prompts = join(otherCwd, '.pi', 'prompts');
            await mkdir(prompts, {recursive: true});
            await writeFile(
              join(prompts, 'preflight-steer.md'),
              'independent-parent: TEMPLATE $@',
            );
          }
          const credentials = holdCredentialChecks(cancellation, providerId);
          const cancelled = await createDashboardParent(
            {cwd: otherCwd, name: `Cancelled during ${action}`},
            inherited,
          );
          parents.push(cancelled);
          credentials.start();
          const requestCount = requests.length;
          const initialPrompt =
            'independent-parent: initial request before credentials resolve.';
          const received: Array<{pending?: string; delivered: boolean}> = [];
          const unsubscribe = cancelled.state.subscribe(() => {
            const view = cancelled.state.deliverySnapshot();
            received.push({
              pending: view.pendingPrompt?.text,
              delivered: view.conversation.some(
                message =>
                  message.role === 'user' && message.text === initialPrompt,
              ),
            });
          });
          cancellation.after(unsubscribe);
          const prompting = cancelled.prompt(initialPrompt);
          await waitFor(
            () => credentials.checks.length > 0,
            'SDK prompt waits for credentials',
          );
          assert.equal(
            cancelled.state.snapshot().pendingPrompt?.text,
            initialPrompt,
          );
          assert.deepEqual(cancelled.state.snapshot().conversation, []);
          if (action === 'steer') {
            await cancelled.prompt(
              'independent-parent: first correction during preflight.',
            );
            await cancelled.prompt(
              '/preflight-steer second correction during preflight.',
            );
            const corrections = [
              'independent-parent: first correction during preflight.',
              'independent-parent: TEMPLATE second correction during preflight.',
            ];
            assert.deepEqual(cancelled.state.snapshot().queue, {
              steering: corrections,
              followUp: [],
            });
            assert.equal(requests.length, requestCount);
            assert.equal(
              cancelled.state.snapshot().pendingPrompt?.text,
              initialPrompt,
            );
            credentials.release();
            await prompting;
            assert.equal(cancelled.state.snapshot().pendingPrompt, undefined);
            assert.ok(received.some(view => view.delivered));
            assert.ok(
              received.every(view => !(view.pending && view.delivered)),
            );
            assert.equal(
              requests.length,
              requestCount + 1,
              'Preflight steering uses the initial run without starting extra turns',
            );
            assert.deepEqual(
              requests[requestCount].body.messages
                .filter(message => message.role === 'user')
                .map(message => message.content),
              [initialPrompt, ...corrections].map(text => [
                {type: 'text', text},
              ]),
              'The initial prompt and all preflight corrections reach the first model call in order',
            );
            assert.deepEqual(cancelled.state.snapshot().queue, {
              steering: [],
              followUp: [],
            });
            await cancelled.close();
            return;
          }
          await Promise.all([prompting, cancelled[action]()]);
          assert.equal(
            credentials.checks[0].signal?.aborted,
            true,
            `${action} cancels credential preflight without releasing credentials`,
          );
          credentials.release();
          await delay(10);
          const cancelledSnapshot = cancelled.state.snapshot();
          assert.equal(cancelledSnapshot.pendingPrompt, undefined);
          assert.deepEqual(cancelledSnapshot.conversation, []);
          assert.equal(
            requests.length,
            requestCount,
            'cancelled preflight sends no provider request',
          );
          assert.equal(
            cancelledSnapshot.events.some(event => event.kind === 'tool'),
            false,
          );
          assert.deepEqual(cancelledSnapshot.agents, []);
          assert.deepEqual(cancelledSnapshot.changes, []);
          assert.deepEqual(cancelledSnapshot.usage.calls, []);
          assert.equal(
            cancelledSnapshot.session.status,
            action === 'close' ? 'closed' : 'idle',
          );
          if (action !== 'close') {
            await cancelled.prompt(
              'independent-parent: continue after the cancelled preflight.',
            );
            assert.equal(requests.length, requestCount + 1);
            assert.equal(
              cancelled.state.snapshot().session.response,
              'Independent parent answer.',
            );
            await cancelled.close();
          } else {
            await assert.rejects(
              cancelled.prompt('must stay closed'),
              /closed/,
            );
          }
        },
      );
    }

    for (const action of ['abort', 'close'] as const) {
      for (const method of ['configure', 'slash'] as const) {
        await t.test(
          `${action} cancels ${method} model credential preflight`,
          async cancellation => {
            const credentials = holdCredentialChecks(
              cancellation,
              providerId,
              method === 'configure',
            );
            const cancelled = await createDashboardParent(
              {cwd: otherCwd, name: `Cancelled ${method} model change`},
              inherited,
            );
            parents.push(cancelled);
            await cancelled.prompt(
              'independent-parent: history before model change.',
            );
            const before = cancelled.state.snapshot();
            const file = before.session.sessionFile!;
            const history = await readFile(file, 'utf8');
            const settingsPath = join(agentDir, 'settings.json');
            const settings = await readFile(settingsPath, 'utf8');
            const requestCount = requests.length;
            credentials.start();
            const operation =
              method === 'configure'
                ? cancelled.configure({
                    provider: providerId,
                    modelId: 'dashboard-alternate',
                    thinkingLevel: 'low',
                    persist: true,
                  })
                : cancelled.prompt(`/model ${providerId}/dashboard-alternate`);
            const settled = Promise.allSettled([operation]);
            await waitFor(
              () => credentials.checks.length > 0,
              'Model selection waits for credentials',
            );
            await cancelled[action]();
            const [result] = await settled;
            assert.equal(
              result.status,
              method === 'configure' ? 'rejected' : 'fulfilled',
            );
            if (result.status === 'rejected')
              assert.equal((result.reason as Error).name, 'AbortError');
            assert.equal(credentials.checks[0].signal?.aborted, true);
            const after = cancelled.state.snapshot();
            assert.equal(after.session.model, before.session.model);
            assert.equal(
              after.session.thinkingLevel,
              before.session.thinkingLevel,
            );
            assert.deepEqual(after.conversation, before.conversation);
            assert.deepEqual(after.usage, before.usage);
            assert.equal(
              after.session.status,
              action === 'close' ? 'closed' : 'idle',
            );
            assert.equal(await readFile(file, 'utf8'), history);
            assert.equal(await readFile(settingsPath, 'utf8'), settings);
            assert.equal(requests.length, requestCount);
            // A late credential result cannot write the cancelled model selection.
            credentials.release();
            await delay(10);
            assert.equal(await readFile(file, 'utf8'), history);
            assert.equal(await readFile(settingsPath, 'utf8'), settings);
            assert.equal(
              cancelled.state.snapshot().session.model,
              before.session.model,
            );
            if (action === 'abort') {
              await cancelled.configure({
                provider: providerId,
                modelId: 'dashboard-alternate',
                thinkingLevel: 'low',
              });
              assert.equal(credentials.checks.at(-1)!.signal?.aborted, false);
              await cancelled.prompt(
                'independent-parent: continue with the new model.',
              );
              assert.equal(requests.length, requestCount + 1);
              assert.equal(requests.at(-1)!.body.model, 'dashboard-alternate');
              assert.equal(
                cancelled.state.snapshot().session.thinkingLevel,
                'low',
              );
            } else {
              await assert.rejects(
                cancelled.configure({thinkingLevel: 'low'}),
                /closed/,
              );
            }
            await cancelled.close();
          },
        );
      }
    }

    await t.test(
      'credential cancellation preserves concurrent parents and caller signals',
      async cancellation => {
        const credentials = holdCredentialChecks(cancellation, providerId);
        const first = await createDashboardParent({cwd: otherCwd}, inherited);
        const second = await createDashboardParent({cwd: otherCwd}, inherited);
        parents.push(first, second);
        credentials.start();
        const firstPrompt = first.prompt(
          'independent-parent: cancelled parent.',
        );
        const secondPrompt = second.prompt(
          'independent-parent: concurrent parent.',
        );
        await waitFor(
          () => credentials.checks.length === 2,
          'Both parents await credentials',
        );
        const [firstCheck, secondCheck] = credentials.checks;
        assert.notEqual(firstCheck.runtime, secondCheck.runtime);
        const caller = new AbortController();
        const callerCheck = firstCheck.runtime.checkAuth(providerId, {
          signal: caller.signal,
        });
        const callerSettled = assert.rejects(callerCheck, {name: 'AbortError'});
        caller.abort();
        await callerSettled;
        assert.equal(firstCheck.signal?.aborted, false);
        assert.equal(secondCheck.signal?.aborted, false);
        const closeCaller = new AbortController();
        const closeCheck = secondCheck.runtime.checkAuth(providerId, {
          signal: closeCaller.signal,
        });
        const closeSettled = assert.rejects(closeCheck, {name: 'AbortError'});
        const combinedCloseSignal = credentials.checks.at(-1)!.signal;
        await Promise.all([firstPrompt, first.abort()]);
        assert.equal(firstCheck.signal?.aborted, true);
        assert.equal(secondCheck.signal?.aborted, false);
        credentials.allowNewChecks();
        // Stop renews only the first parent's signal, while the second stays pending.
        await first.prompt(
          'independent-parent: fresh request before old credentials resolve.',
        );
        assert.equal(credentials.checks.at(-1)!.signal?.aborted, false);
        await Promise.all([second.close(), secondPrompt, closeSettled]);
        assert.equal(combinedCloseSignal?.aborted, true);
        assert.equal(closeCaller.signal.aborted, false);
        credentials.release();
        await first.close();
      },
    );

    await t.test(
      'cancelled credential preflight preserves and resumes the existing branch',
      async cancellation => {
        const checkAuth = ModelRuntime.prototype.checkAuth;
        const credentials = holdCredentialChecks(cancellation, providerId);
        const historical = await createDashboardParent(
          {cwd: otherCwd, name: 'Existing preflight history'},
          inherited,
        );
        parents.push(historical);
        await historical.prompt(
          'independent-parent: establish history before cancellation.',
        );
        const before = historical.state.snapshot();
        const conversationIdentity = (snapshot: DashboardState) =>
          snapshot
            .snapshot()
            .conversation.map(message => [
              message.id,
              message.role,
              message.text,
              message.error,
            ]);
        const beforeConversation = conversationIdentity(historical.state);
        assert.ok(before.session.sessionFile);
        assert.equal(before.session.response, 'Independent parent answer.');

        credentials.start();

        const requestCount = requests.length;
        const cancelledText =
          'independent-parent: this cancelled preflight must stay abandoned.';
        const prompting = historical.prompt(cancelledText);
        await waitFor(
          () => credentials.checks.length > 0,
          'existing session waits for credentials',
        );
        await Promise.all([prompting, historical.abort()]);
        assert.equal(credentials.checks[0].signal?.aborted, true);
        credentials.release();
        await delay(10);
        const after = historical.state.snapshot();
        assert.equal(requests.length, requestCount);
        assert.deepEqual(
          conversationIdentity(historical.state),
          beforeConversation,
        );
        assert.doesNotMatch(
          JSON.stringify(after.conversation),
          new RegExp(cancelledText),
        );
        assert.deepEqual(after.usage, before.usage);
        assert.equal(after.session.response, before.session.response);
        await historical.close();
        cancellation.mock.restoreAll();
        assert.deepEqual(
          SessionManager.open(before.session.sessionFile).buildSessionContext()
            .model,
          {provider: providerId, modelId: 'dashboard-model'},
          'Cancellation persists the original model selection',
        );

        // A provider can authenticate before its availability snapshot catches up.
        const configuredAuth = ModelRuntime.prototype.hasConfiguredAuth;
        cancellation.mock.method(
          ModelRuntime.prototype,
          'hasConfiguredAuth',
          function (this: ModelRuntime, provider: string) {
            return this !== runtime && provider === providerId
              ? false
              : configuredAuth.call(this, provider);
          },
        );
        let resumeAuthChecks = 0;
        cancellation.mock.method(
          ModelRuntime.prototype,
          'checkAuth',
          function (
            this: ModelRuntime,
            ...args: Parameters<ModelRuntime['checkAuth']>
          ) {
            if (this !== runtime && args[0] === providerId) resumeAuthChecks++;
            return checkAuth.apply(this, args);
          },
        );

        const resumed = await createDashboardParent(
          {
            cwd: otherCwd,
            name: 'Resumed preflight history',
            resume: {
              id: before.session.id,
              path: before.session.sessionFile,
            },
          },
          inherited,
        );
        parents.push(resumed);
        const restored = resumed.state.snapshot();
        assert.equal(restored.session.model, `${providerId}/dashboard-model`);
        assert.ok(
          resumeAuthChecks > 0,
          'Resume verifies the saved provider auth',
        );
        assert.deepEqual(
          conversationIdentity(resumed.state),
          beforeConversation,
        );
        assert.doesNotMatch(
          JSON.stringify(restored.conversation),
          new RegExp(cancelledText),
        );
        assert.deepEqual(restored.usage, before.usage);
        assert.equal(restored.session.response, before.session.response);

        await resumed.prompt(
          'independent-parent: continue only the preserved history.',
        );
        assert.equal(requests.length, requestCount + 1);
        const resumedMessages = JSON.stringify(requests.at(-1)!.body.messages);
        assert.match(resumedMessages, /establish history before cancellation/);
        assert.doesNotMatch(resumedMessages, new RegExp(cancelledText));
        await resumed.close();
      },
    );

    assert.equal(
      JSON.parse(await readFile(join(agentDir, 'settings.json'), 'utf8'))
        .steeringMode,
      'all',
      'Explicit steering preferences remain in Pi settings',
    );

    // Standalone desktop parents select the user's configured model and auth.
    await writeFile(
      join(agentDir, 'settings.json'),
      JSON.stringify({
        defaultProvider: providerId,
        defaultModel: 'dashboard-model',
        defaultThinkingLevel: 'high',
        retry: {enabled: false},
      }),
    );
    await mkdir(join(otherCwd, '.pi'), {recursive: true});
    await writeFile(
      join(otherCwd, '.pi', 'settings.json'),
      JSON.stringify({defaultThinkingLevel: 'medium'}),
    );
    await writeFile(
      join(agentDir, 'auth.json'),
      JSON.stringify({
        [providerId]: {type: 'api_key', key: 'saved-desktop-key'},
      }),
    );
    await writeFile(
      join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          [providerId]: {
            api: 'openai-completions',
            baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
            headers: {'x-desktop-provider': 'configured-provider'},
            models: [
              {
                id: 'dashboard-model',
                reasoning: true,
                input: ['text'],
                contextWindow: 128000,
                maxTokens: 1000,
                compat: {supportsReasoningEffort: true},
              },
            ],
          },
        },
      }),
    );
    await t.test(
      'standalone startup waits for provider registration to publish model availability',
      async startup => {
        const registrationRefresh = Promise.withResolvers<void>();
        const refresh = ModelRuntime.prototype.refresh;
        const heldRuntimes = new Set<ModelRuntime>();
        startup.mock.method(
          ModelRuntime.prototype,
          'refresh',
          function (
            this: ModelRuntime,
            options?: Parameters<ModelRuntime['refresh']>[0],
          ) {
            if (!heldRuntimes.size) {
              // Pi starts a background refresh when registering its llama provider.
              heldRuntimes.add(this);
              return registrationRefresh.promise.then(() =>
                refresh.call(this, options),
              );
            }
            if (heldRuntimes.has(this)) {
              // The superseded services refresh returns without publishing.
              setImmediate(registrationRefresh.resolve);
              return Promise.resolve({aborted: false, errors: new Map()});
            }
            return refresh.call(this, options);
          },
        );
        const starting = await createDashboardParent({cwd: otherCwd});
        parents.push(starting);
        assert.equal(
          starting.state.snapshot().session.model,
          `${providerId}/dashboard-model`,
        );
        await starting.close();
      },
    );

    const standalone = await createDashboardParent({
      cwd: otherCwd,
      name: 'Standalone desktop parent',
    });
    parents.push(standalone);
    assert.equal(
      standalone.state.snapshot().session.model,
      `${providerId}/dashboard-model`,
    );
    const standaloneStart = requests.length;
    await standalone.prompt(
      'Write files with the configured standalone model.',
    );
    const standaloneRequests = requests.slice(standaloneStart);
    assert.ok(standaloneRequests.some(captured => captured.worker));
    for (const captured of standaloneRequests) {
      assert.equal(captured.headers.authorization, 'Bearer saved-desktop-key');
      assert.equal(
        captured.headers['x-desktop-provider'],
        'configured-provider',
      );
      assert.equal(captured.body.reasoning_effort, 'medium');
    }
    assert.equal(standalone.state.snapshot().session.status, 'idle');
    assert.equal(
      standalone.state.snapshot().session.response,
      'Parent completed the delegated task.',
    );
    assert.equal(
      await readFile(join(otherCwd, 'worker.txt'), 'utf8'),
      'Worker wrote this.\n',
    );
    await standalone.close();
    assert.equal(standalone.state.snapshot().session.status, 'closed');

    await t.test(
      'saved OAuth without an environment key permits staged startup during a credential lock',
      async cancellation => {
        const authPath = join(agentDir, 'auth.json');
        const savedAuth = await readFile(authPath, 'utf8');
        const previousKey = process.env.OPENAI_API_KEY;
        cancellation.after(async () => {
          if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
          else process.env.OPENAI_API_KEY = previousKey;
          await writeFile(authPath, savedAuth);
        });
        delete process.env.OPENAI_API_KEY;
        const oauthAuth = JSON.stringify({
          ...JSON.parse(savedAuth),
          openai: {
            type: 'oauth',
            access: 'saved-oauth-access',
            refresh: 'saved-oauth-refresh',
            expires: Date.now() + 3_600_000,
          },
        });
        await writeFile(authPath, oauthAuth);
        const credentials = holdCredentialChecks(cancellation, 'openai');
        const oauthParent = await createDashboardParent({
          cwd: otherCwd,
          model: 'openai/gpt-4.1',
        });
        parents.push(oauthParent);
        credentials.start();
        credentials.allowNewChecks();
        await oauthParent.configure({provider: 'openai', modelId: 'gpt-4.1'});
        const oauthRuntime = credentials.checks[0].runtime;
        const caller = new AbortController();
        const auth = await oauthRuntime.checkAuth('openai', {
          signal: caller.signal,
        });
        assert.equal(process.env.OPENAI_API_KEY, undefined);
        assert.equal(auth?.type, 'oauth');
        credentials.start();
        const previousChecks = credentials.checks.length;
        const requestCount = requests.length;
        const prompting = oauthParent.prompt(
          'Cancel saved OAuth credential preflight.',
        );
        await waitFor(
          () => credentials.checks.length > previousChecks,
          'Saved OAuth prompt waits for credential preflight',
        );
        const pendingCheck = credentials.checks.at(-1)!;
        const locked = Promise.withResolvers<void>();
        const releaseLock = Promise.withResolvers<void>();
        // OAuth refresh holds the credential-store lock while obtaining new tokens.
        const modifying = AuthStorage.create(authPath).modify(
          'openai',
          async () => {
            locked.resolve();
            await releaseLock.promise;
            return undefined;
          },
        );
        await locked.promise;
        try {
          const staged = await createDashboardParent({
            cwd: otherCwd,
            model: 'openai/gpt-4.1',
          });
          parents.push(staged);
          assert.equal(staged.state.snapshot().session.model, 'openai/gpt-4.1');
          assert.equal(pendingCheck.signal?.aborted, false);
          await Promise.all([oauthParent.close(), prompting]);
          assert.equal(pendingCheck.signal?.aborted, true);
          assert.equal(caller.signal.aborted, false);
          credentials.release();
          assert.equal(requests.length, requestCount);
          assert.deepEqual(oauthParent.state.snapshot().conversation, []);
          assert.equal(await readFile(authPath, 'utf8'), oauthAuth);
          await staged.close();
        } finally {
          releaseLock.resolve();
          await modifying;
        }
      },
    );

    // Extension providers must be registered before selecting a saved default,
    // including for a brand-new parent without startup or resume metadata.
    const extensionProviderId = 'dashboard-extension-provider';
    const extensionModelId = 'extension-model';
    const extensions = join(otherCwd, '.pi', 'extensions');
    await mkdir(extensions, {recursive: true});
    await writeFile(
      join(extensions, 'provider.js'),
      `export default pi => pi.registerProvider('${extensionProviderId}', {
        api: 'openai-completions',
        baseUrl: 'http://127.0.0.1:${(server.address() as AddressInfo).port}/v1',
        headers: {'x-extension-provider': 'registered-before-selection'},
        models: [{
          id: '${extensionModelId}', name: 'Extension model', reasoning: true,
          input: ['text'], contextWindow: 128000, maxTokens: 1000,
          cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
        }],
      });`,
    );
    await writeFile(
      join(agentDir, 'settings.json'),
      JSON.stringify({
        defaultProvider: extensionProviderId,
        defaultModel: extensionModelId,
        retry: {enabled: false},
      }),
    );
    await writeFile(
      join(agentDir, 'auth.json'),
      JSON.stringify({
        [extensionProviderId]: {
          type: 'api_key',
          key: 'saved-extension-key',
        },
      }),
    );
    const extensionParent = await createDashboardParent({
      cwd: otherCwd,
      name: 'Extension-provider parent',
    });
    parents.push(extensionParent);
    assert.equal(
      extensionParent.state.snapshot().session.model,
      `${extensionProviderId}/${extensionModelId}`,
    );
    const extensionRequestStart = requests.length;
    await extensionParent.prompt(
      'independent-parent: use the saved extension provider.',
    );
    assert.equal(requests.length, extensionRequestStart + 1);
    const extensionRequest = requests.at(-1)!;
    assert.equal(extensionRequest.body.model, extensionModelId);
    assert.equal(
      extensionRequest.headers.authorization,
      'Bearer saved-extension-key',
    );
    assert.equal(
      extensionRequest.headers['x-extension-provider'],
      'registered-before-selection',
    );
    await extensionParent.close();

    assert.deepEqual(serverErrors, []);
  },
);
