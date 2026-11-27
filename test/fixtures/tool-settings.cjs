/* global process, __dirname, document, window, Event, setTimeout, getComputedStyle, requestAnimationFrame */
const assert = require('node:assert/strict');
const {mkdirSync, writeFileSync} = require('node:fs');
const {join, resolve} = require('node:path');
const {app, BrowserWindow, ipcMain} = require('electron');
const [directory, reportPath] = process.argv.slice(2);
const screenshotDirectory = process.env.VARISDEV_AGENT_MODELS_SCREENSHOTS;
const report = {cases: [], rendererErrors: []};
process.env.VARISDEV_CODING_AGENT_DIR = join(directory, 'agent');
process.env.PI_CODING_AGENT_DIR = join(directory, 'agent');
let browser;
const reads = [];
const writes = [];
const templateReads = [];
const viewCalls = [];
let viewError = false;
let settings = {
  agents: {allowedModels: [], maxConcurrentAgents: 6, historyRetentionDays: 7},
};
const models = [
  {provider: 'alpha', id: 'small', name: 'Swift model'},
  {provider: 'beta', id: 'large', name: 'Deep model'},
];
let acknowledged = false;
let acknowledgments = 0;
let noticeReads = 0;
let releaseNotice;
let noticeError = '';
let saveError = '';
let loadError = '';
let scopedModels;
let ackError = '';
const prompts = [];
const initialNotice = new Promise(resolve => {
  releaseNotice = resolve;
});
const at = new Date().toISOString();
function parent(id) {
  return {
    session: {
      id,
      name: id,
      cwd: directory,
      status: 'idle',
      activity: 'Ready',
      startedAt: at,
      updatedAt: at,
      owned: true,
      controllable: true,
    },
    agents: [],
    totalAgents: 0,
    events: [],
    changes: [],
    conversation: [],
    conversationTruncated: false,
    queue: {steering: [], followUp: []},
  };
}
function agent() {
  return {
    id: 'worker',
    name: 'Review agent',
    agentMode: 'subagent',
    task: 'Review project',
    cwd: directory,
    model: 'alpha/small',
    status: 'running',
    activity: 'Reviewing',
    createdAt: at,
    startedAt: at,
    output: '',
    conversation: [],
    conversationTruncated: false,
  };
}
const hub = {
  sessions: [parent('project'), parent('other')],
  selectedSessionId: 'project',
  launchCwd: directory,
};
app.setPath('userData', join(directory, 'profile'));
app.setPath('sessionData', join(directory, 'session'));
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
function handle(channel, action) {
  ipcMain.handle(channel, async (event, ...args) => {
    assert.equal(event.sender, browser.webContents);
    try {
      return {ok: true, value: await action(...args)};
    } catch (error) {
      return {ok: false, error: error.message};
    }
  });
}
const evaluate = (fn, arg) =>
  browser.webContents.executeJavaScript(
    `(${fn.toString()})(${JSON.stringify(arg)})`,
  );
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(fn) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (await evaluate(fn)) return;
    await delay(20);
  }
  const state = await evaluate(() => ({
    ready: document.readyState,
    visibility: document.visibilityState,
    error: document.getElementById('app-error')?.textContent,
  }));
  throw new Error(
    `Timed out: ${fn}\nRenderer: ${JSON.stringify(state)}\n${report.rendererErrors.join('\n')}`,
  );
}
async function click(id) {
  await evaluate(id => document.getElementById(id).click(), id);
}
async function waitForViews(count) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (viewCalls.length >= count) return;
    await delay(20);
  }
  assert.equal(viewCalls.length, count, 'agent view IPC did not arrive');
}
async function setConcurrency(value) {
  await evaluate(value => {
    const input = document.getElementById('agent-max-concurrent');
    input.value = value;
    input.dispatchEvent(new Event('input', {bubbles: true}));
  }, value);
}
async function setRetention(value) {
  await evaluate(value => {
    const input = document.getElementById('agent-history-retention');
    input.value = value;
    input.dispatchEvent(new Event('input', {bubbles: true}));
  }, value);
}
async function openConfigurations() {
  await click('open-agent-templates');
  await waitFor(
    () =>
      document.getElementById('agent-templates-dialog').open &&
      !document.getElementById('agent-template-new').disabled,
  );
}
async function search(value) {
  await evaluate(value => {
    const element = document.getElementById('tool-settings-search');
    element.value = value;
    element.dispatchEvent(new Event('input', {bubbles: true}));
  }, value);
}
async function selectModel(value) {
  await evaluate(
    value =>
      [...document.querySelectorAll('#tool-settings-models input')]
        .find(input => input.value === value)
        .click(),
    value,
  );
}
async function open() {
  await click('app-menu-button');
  await click('open-model-settings');
  await waitFor(
    () =>
      document.getElementById('tool-settings-dialog').open &&
      !document.getElementById('tool-settings-content').hidden,
  );
}
async function assertAgentModelsVisible() {
  const structure = await evaluate(() => ({
    title: document.getElementById('tool-settings-title').textContent.trim(),
    sections: ['agent-model-settings'].map(id => {
      const element = document.getElementById(id);
      return {
        heading: document
          .getElementById(element.getAttribute('aria-labelledby'))
          .textContent.trim(),
        visible: element.checkVisibility(),
      };
    }),
  }));
  assert.deepEqual(structure, {
    title: 'Agent settings',
    sections: [{heading: 'Models and history', visible: true}],
  });
}
async function auditThemeContrast() {
  return evaluate(() => {
    const parseColor = value => {
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext('2d', {willReadFrequently: true});
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = value;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)].map(
        channel => channel / 255,
      );
    };
    const luminance = value =>
      parseColor(value)
        .map(channel =>
          channel <= 0.04045
            ? channel / 12.92
            : ((channel + 0.055) / 1.055) ** 2.4,
        )
        .reduce(
          (total, channel, index) =>
            total + channel * [0.2126, 0.7152, 0.0722][index],
          0,
        );
    const contrast = (first, second) => {
      const values = [luminance(first), luminance(second)].sort(
        (left, right) => right - left,
      );
      return (values[0] + 0.05) / (values[1] + 0.05);
    };
    const root = document.documentElement;
    const original = root.dataset.theme;
    const themeIds = [...document.getElementById('factory-theme').options].map(
      option => option.value,
    );
    const results = themeIds.map(theme => {
      root.dataset.theme = theme;
      const card = id => {
        const element = document.getElementById(id);
        const label = element.querySelector('label');
        const style = getComputedStyle(element);
        return {
          background: style.backgroundColor,
          label: contrast(getComputedStyle(label).color, style.backgroundColor),
          border: contrast(style.borderTopColor, style.backgroundColor),
        };
      };
      const control = (id, cardId) => {
        const style = getComputedStyle(document.getElementById(id));
        const cardStyle = getComputedStyle(document.getElementById(cardId));
        return {
          text: contrast(style.color, style.backgroundColor),
          boundary: contrast(style.borderTopColor, cardStyle.backgroundColor),
        };
      };
      return {
        theme,
        agents: card('agent-model-settings'),
        search: control('tool-settings-search', 'agent-model-settings'),
        concurrency: control('agent-max-concurrent', 'agent-model-settings'),
        retention: control('agent-history-retention', 'agent-model-settings'),
      };
    });
    root.dataset.theme = original;
    return results;
  });
}
async function captureScreenshots(themes) {
  if (!screenshotDirectory) return;
  mkdirSync(screenshotDirectory, {recursive: true});
  for (const {theme} of themes) {
    await evaluate(async theme => {
      document.documentElement.dataset.theme = theme;
      await new Promise(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    }, theme);
    await delay(80);
    writeFileSync(
      join(screenshotDirectory, `${theme}.png`),
      (await browser.webContents.capturePage()).toPNG(),
    );
  }
  await evaluate(() => {
    document.documentElement.dataset.theme = 'factory';
  });
}
async function readDraft() {
  return evaluate(() => ({
    agents: {
      historyRetentionDays: document.getElementById('agent-history-retention')
        .valueAsNumber,
      maxConcurrentAgents: document.getElementById('agent-max-concurrent')
        .valueAsNumber,
      allowedModels: [
        ...document.querySelectorAll('#tool-settings-models input:checked'),
      ].map(input => input.value),
    },
  }));
}
async function submit(prompt) {
  await evaluate(prompt => {
    const input = document.getElementById('parent-prompt');
    input.value = prompt;
    input.dispatchEvent(new Event('input', {bubbles: true}));
    document.getElementById('prompt-form').requestSubmit();
  }, prompt);
}
async function escape() {
  browser.focus();
  browser.webContents.focus();
  browser.webContents.sendInputEvent({type: 'keyDown', keyCode: 'Escape'});
  browser.webContents.sendInputEvent({type: 'keyUp', keyCode: 'Escape'});
}
async function save() {
  await click('tool-settings-save');
  await waitFor(() => !document.getElementById('tool-settings-dialog').open);
}
function snapshot() {
  browser.webContents.send('pidev:snapshot', hub);
}
async function reload() {
  const loaded = new Promise(resolve =>
    browser.webContents.once('did-finish-load', resolve),
  );
  browser.reload();
  await loaded;
  await waitFor(() => !document.getElementById('factory-workspace').hidden);
}
async function main() {
  await app.whenReady();
  browser = new BrowserWindow({
    show: true,
    width: 1100,
    height: 760,
    webPreferences: {
      preload: resolve(__dirname, '../../assets/desktop/preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  browser.webContents.on('console-message', details => {
    if (details.level === 'error') report.rendererErrors.push(details.message);
  });
  handle('pidev:get-state', () => hub);
  handle('pidev:recent-projects', () => []);
  handle('pidev:prompt-session', (id, input) => {
    prompts.push({id, input, settings: JSON.parse(JSON.stringify(settings))});
    return {steering: [], followUp: []};
  });
  handle('varisdev:get-update-status', () => ({
    phase: 'idle',
    currentVersion: '0.1.0',
    restartRequired: false,
  }));
  handle('varisdev:app-themes', () => ({themes: [], errors: []}));
  const features = () => ({
    commands: [],
    tools: [],
    models,
    diagnostics: [],
    thinkingLevel: 'off',
    thinkingLevels: ['off'],
  });
  handle('pidev:session-features', features);
  handle('pidev:agent-session', (_id, request) => {
    if (request.action === 'view') {
      viewCalls.push({id: _id, request});
      if (viewError) throw new Error('Agent expired before view');
      return;
    }
    assert.equal(request.action, 'features');
    return features();
  });
  handle('varisdev:get-tool-settings', id => {
    reads.push(id);
    if (loadError) throw new Error(loadError);
    return {settings, models: scopedModels ?? models};
  });
  handle('varisdev:save-tool-settings', (section, value, id) => {
    writes.push({section, value, id});
    assert.equal(section, 'all');
    assert.deepEqual(Object.keys(value).sort(), ['agents']);
    if (saveError) throw new Error(saveError);
    settings = JSON.parse(JSON.stringify(value));
    return {settings, models: scopedModels ?? models};
  });
  handle('pidev:list-agent-templates', cwd => {
    templateReads.push(cwd);
    return {templates: [], allTemplates: [], sources: [], diagnostics: []};
  });
  handle('varisdev:get-agent-notice', async () => {
    noticeReads++;
    if (noticeReads === 1) await initialNotice;
    if (noticeError) throw new Error(noticeError);
    return {acknowledged};
  });
  handle('varisdev:acknowledge-agent-notice', () => {
    if (ackError) throw new Error(ackError);
    acknowledged = true;
    acknowledgments++;
  });
  await browser.loadFile(
    resolve(__dirname, '../../assets/dashboard/index.html'),
  );
  await waitFor(() => !document.getElementById('factory-workspace').hidden);
  assert.equal(reads.length, 0, 'catalog is lazy');
  assert.equal(
    await evaluate(() => document.getElementById('agent-notice-dialog').open),
    false,
  );

  loadError = 'Catalog temporarily unavailable';
  await click('app-menu-button');
  assert.deepEqual(
    await evaluate(() =>
      [
        ...document.querySelectorAll(
          '#app-menu-panel button[aria-controls="tool-settings-dialog"]',
        ),
      ].map(button => ({id: button.id, text: button.textContent.trim()})),
    ),
    [{id: 'open-model-settings', text: 'Agent settings'}],
    'the menu opens Agent settings',
  );
  assert.equal(
    await evaluate(() =>
      document.querySelector('#app-menu-panel #open-agent-templates'),
    ),
    null,
    'configurations are reached through Agent settings',
  );
  await click('open-model-settings');
  await waitFor(() => !document.getElementById('tool-settings-error').hidden);
  assert.match(
    await evaluate(
      () => document.getElementById('tool-settings-error').textContent,
    ),
    /Catalog temporarily/,
  );
  assert.equal(
    await evaluate(
      () => document.getElementById('tool-settings-save').disabled,
    ),
    true,
  );
  loadError = '';
  await click('tool-settings-retry');
  await waitFor(() => !document.getElementById('tool-settings-content').hidden);
  assert.equal(reads.at(-1), 'project');
  await assertAgentModelsVisible();
  const desktopLayout = await evaluate(() => {
    const ids = [
      'tool-settings-title',
      'open-agent-templates',
      'tool-settings-save',
    ];
    const rects = ids.map(id =>
      document.getElementById(id).getBoundingClientRect(),
    );
    return {
      visibleTogether: rects.every(
        rect => rect.top >= 0 && rect.bottom <= window.innerHeight,
      ),
    };
  });
  assert.deepEqual(desktopLayout, {visibleTogether: true});
  assert.deepEqual(
    await evaluate(() => ({
      imageSection: document.getElementById('image-model-settings'),
      imageModel: document.getElementById('image-model'),
      getToolModels: typeof window.pidev.getToolModels,
      saveToolModel: typeof window.pidev.saveToolModel,
    })),
    {
      imageSection: null,
      imageModel: null,
      getToolModels: 'undefined',
      saveToolModel: 'undefined',
    },
  );
  const themeContrast = await auditThemeContrast();
  for (const result of themeContrast) {
    for (const [section, values] of [['Agent models', result.agents]]) {
      assert.ok(
        values.label >= 4.5,
        `${result.theme} ${section} label contrast is ${values.label}`,
      );
      assert.ok(
        values.border >= 3,
        `${result.theme} ${section} border contrast is ${values.border}`,
      );
    }
    for (const [control, values] of [
      ['Agent search', result.search],
      ['Maximum concurrent agents', result.concurrency],
      ['Keep finished agents (days)', result.retention],
    ]) {
      assert.ok(
        values.text >= 4.5,
        `${result.theme} ${control} text contrast is ${values.text}`,
      );
      assert.ok(
        values.boundary >= 3,
        `${result.theme} ${control} boundary contrast is ${values.boundary}`,
      );
    }
  }
  assert.deepEqual(
    await evaluate(() => ({
      choices: [
        ...document.querySelectorAll('#tool-settings-models input'),
      ].map(input => ({
        type: input.type,
        checked: input.checked,
        disabled: input.disabled,
      })),
      saveDisabled: document.getElementById('tool-settings-save').disabled,
    })),
    {
      choices: [
        {type: 'checkbox', checked: false, disabled: false},
        {type: 'checkbox', checked: false, disabled: false},
      ],
      saveDisabled: false,
    },
  );
  assert.equal(
    await evaluate(() => document.getElementById('commit-model-settings')),
    null,
  );
  assert.equal(
    await evaluate(() => document.getElementById('commit-notice-dialog')),
    null,
  );
  await search('swift');
  await selectModel('alpha/small');
  await search('no-match');
  assert.equal(
    await evaluate(() => document.getElementById('tool-settings-empty').hidden),
    false,
  );
  await search('');
  await captureScreenshots(themeContrast);
  const initialSettings = {
    agents: {
      allowedModels: ['alpha/small'],
      maxConcurrentAgents: 6,
      historyRetentionDays: 7,
    },
  };
  assert.deepEqual(await readDraft(), initialSettings);
  await save();
  assert.deepEqual(writes[0], {
    section: 'all',
    value: initialSettings,
    id: 'project',
  });
  report.cases.push(
    'Agent settings loads and saves agent choices without image settings or IPC',
  );

  await open();
  await selectModel('alpha/small');
  await selectModel('beta/large');
  const changedSettings = {
    agents: {
      allowedModels: ['beta/large'],
      maxConcurrentAgents: 6,
      historyRetentionDays: 7,
    },
  };
  saveError = 'Disk is read only';
  await click('tool-settings-save');
  await waitFor(() => !document.getElementById('tool-settings-error').hidden);
  assert.deepEqual(settings, initialSettings);
  assert.deepEqual(await readDraft(), changedSettings);
  saveError = '';
  await save();
  assert.deepEqual(settings, changedSettings);
  for (const close of [() => click('tool-settings-close'), escape]) {
    await open();
    await selectModel('beta/large');
    await close();
    await waitFor(() => !document.getElementById('tool-settings-dialog').open);
    assert.deepEqual(settings, changedSettings);
  }
  report.cases.push(
    'save retry preserves drafts and cancellation discards them',
  );
  await open();
  hub.sessions[1].agents = [agent()];
  hub.sessions[1].totalAgents = 1;
  snapshot();
  await delay(80);
  assert.equal(
    await evaluate(() => document.getElementById('agent-notice-dialog').open),
    false,
  );
  releaseNotice();
  await delay(100);
  assert.equal(
    await evaluate(() => document.getElementById('agent-notice-dialog').open),
    false,
    'notice queues behind settings',
  );
  await click('tool-settings-close');
  await waitFor(() => document.getElementById('agent-notice-dialog').open);
  assert.equal(
    await evaluate(() => document.activeElement.id),
    'agent-notice-acknowledge',
  );
  assert.equal(hub.sessions[1].agents[0].status, 'running');
  ackError = 'Preference write failed';
  await click('agent-notice-configure');
  await waitFor(() => !document.getElementById('agent-notice-error').hidden);
  assert.equal(acknowledged, false);
  assert.equal(
    await evaluate(() => document.getElementById('tool-settings-dialog').open),
    false,
  );
  ackError = '';
  await click('agent-notice-configure');
  await waitFor(
    () =>
      document.getElementById('tool-settings-dialog').open &&
      !document.getElementById('tool-settings-content').hidden,
  );
  assert.equal(acknowledged, true);
  assert.equal(acknowledgments, 1);
  await assertAgentModelsVisible();
  assert.equal(
    await evaluate(() => document.activeElement.id),
    'tool-settings-search',
    'Agent Configure focuses the allowlist search',
  );
  assert.equal(
    await evaluate(() => document.getElementById('agent-notice-dialog').open),
    false,
  );
  await click('tool-settings-close');
  const before = reads.length;
  await reload();
  await delay(100);
  assert.equal(reads.length, before);
  assert.equal(
    await evaluate(() => document.getElementById('agent-notice-dialog').open),
    false,
  );
  report.cases.push(
    'first observed spawn in another session survives delayed preference read, queues and acknowledges before Configure; reload remembers',
  );

  hub.sessions[0].agents = [agent()];
  hub.sessions[0].totalAgents = 1;
  snapshot();
  await waitFor(() =>
    document.querySelector('#active-workers [data-context-unit="worker"]'),
  );
  await evaluate(() =>
    document
      .querySelector('#active-workers [data-context-unit="worker"]')
      .click(),
  );
  await waitFor(
    () =>
      document.getElementById('inspector-title').dataset.contextUnit ===
        'worker' &&
      document.getElementById('inspector').dataset.conversationKind ===
        'subagent',
  );
  await waitForViews(1);
  assert.deepEqual(viewCalls, [
    {id: 'project', request: {agentId: 'worker', action: 'view'}},
  ]);
  snapshot();
  snapshot();
  await delay(80);
  assert.equal(viewCalls.length, 1, 'snapshots do not refresh retention age');
  await click('back-to-parent');
  hub.sessions[0].agents[0].status = 'completed';
  hub.sessions[0].agents[0].resumable = false;
  snapshot();
  await waitFor(() => document.querySelector('.history-row'));
  viewError = true;
  await evaluate(() => document.querySelector('.history-row').click());
  await waitFor(
    () =>
      document.getElementById('inspector-title').dataset.contextUnit ===
      'worker',
  );
  await waitForViews(2);
  assert.deepEqual(viewCalls.at(-1), {
    id: 'project',
    request: {agentId: 'worker', action: 'view'},
  });
  assert.equal(
    viewCalls.length,
    2,
    'opening a closed finished agent records one view',
  );
  await delay(80);
  assert.equal(
    await evaluate(() => document.getElementById('app-error').hidden),
    true,
    'a stale view failure leaves the selected conversation usable',
  );
  viewError = false;
  hub.sessions[1].session.primaryClosed = true;
  hub.sessions[1].agents = [
    {...agent(), agentMode: 'primary', status: 'completed'},
  ];
  snapshot();
  await evaluate(() =>
    document.querySelector('[data-context-session="other"]').click(),
  );
  await waitFor(
    () =>
      document.getElementById('inspector-title').dataset.contextUnit ===
      'parent',
  );
  await delay(80);
  assert.equal(
    viewCalls.length,
    2,
    'opening Main does not refresh another agent',
  );
  await evaluate(() => document.querySelector('.history-row').click());
  await waitFor(
    () =>
      document.getElementById('inspector-title').dataset.contextUnit ===
      'worker',
  );
  await waitForViews(3);
  assert.deepEqual(viewCalls.at(-1), {
    id: 'other',
    request: {agentId: 'worker', action: 'view'},
  });
  assert.equal(
    viewCalls.length,
    3,
    'explicitly selecting a retained primary records its use',
  );
  snapshot();
  await delay(80);
  assert.equal(viewCalls.length, 3);
  await evaluate(() =>
    document.querySelector('[data-context-session="project"]').click(),
  );
  await evaluate(() => document.querySelector('.history-row').click());
  await waitFor(
    () =>
      document.getElementById('inspector-title').dataset.contextUnit ===
      'worker',
  );
  await waitForViews(4);
  assert.equal(viewCalls.length, 4);
  report.cases.push(
    'explicit agent and workspace selection records use for active and closed finished agents; snapshots and stale failures do not interrupt the view',
  );
  settings.agents.allowedModels = ['alpha/small', 'lost/old'];
  await open();
  assert.equal(reads.at(-1), 'project');
  assert.match(
    await evaluate(
      () => document.getElementById('tool-settings-models').textContent,
    ),
    /Unavailable in Pi/,
  );
  await selectModel('lost/old');
  await save();
  assert.deepEqual(settings.agents.allowedModels, ['alpha/small']);
  scopedModels = [models[1]];
  await open();
  await selectModel('alpha/small');
  await selectModel('beta/large');
  await save();
  assert.deepEqual(settings.agents.allowedModels, ['beta/large']);
  scopedModels = undefined;
  settings.agents.allowedModels = null;
  await open();
  assert.deepEqual(await readDraft(), {
    agents: {
      allowedModels: [],
      maxConcurrentAgents: 6,
      historyRetentionDays: 7,
    },
  });
  await save();
  assert.deepEqual(settings.agents.allowedModels, []);
  report.cases.push(
    'worker selection uses the parent scope; unavailable choices and legacy selections remain editable',
  );

  acknowledged = false;
  noticeError = 'Preference read failed';
  hub.sessions.forEach(session => {
    session.agents = [];
    session.totalAgents = 0;
  });
  await reload();
  await delay(80);
  assert.equal(
    await evaluate(() => document.getElementById('agent-notice-dialog').open),
    false,
    'read error stays quiet before spawn',
  );
  hub.sessions[0].agents = [agent()];
  hub.sessions[0].totalAgents = 1;
  snapshot();
  await waitFor(() => document.getElementById('agent-notice-dialog').open);
  assert.match(
    await evaluate(
      () => document.getElementById('agent-notice-error').textContent,
    ),
    /Preference read failed/,
  );
  assert.equal(
    await evaluate(
      () => document.getElementById('agent-notice-acknowledge').disabled,
    ),
    true,
  );
  noticeError = '';
  await click('agent-notice-retry');
  await waitFor(
    () => !document.getElementById('agent-notice-acknowledge').disabled,
  );
  browser.focus();
  browser.webContents.focus();
  browser.webContents.sendInputEvent({type: 'keyDown', keyCode: 'Escape'});
  browser.webContents.sendInputEvent({type: 'keyUp', keyCode: 'Escape'});
  await waitFor(() => !document.getElementById('agent-notice-dialog').open);
  assert.equal(acknowledged, true);
  assert.equal(acknowledgments, 2);
  snapshot();
  await delay(80);
  assert.equal(
    await evaluate(() => document.getElementById('agent-notice-dialog').open),
    false,
  );
  report.cases.push(
    'notice read failure retries after spawn; Escape persists acknowledgment once',
  );

  await submit('Review the working tree');
  await waitFor(() => document.getElementById('parent-prompt').value === '');
  assert.equal(prompts.length, 1);
  assert.deepEqual(prompts[0].input, {prompt: 'Review the working tree'});
  report.cases.push('ordinary prompts dispatch directly');

  await open();
  assert.equal((await readDraft()).agents.maxConcurrentAgents, 6);
  assert.match(
    await evaluate(
      () => document.getElementById('agent-max-concurrent-help').textContent,
    ),
    /Includes the main conversation/,
  );
  const beforeInvalidConcurrency = writes.length;
  for (const invalid of ['0', '1.5', '']) {
    await setConcurrency(invalid);
    assert.equal(
      await evaluate(
        () => document.getElementById('tool-settings-save').disabled,
      ),
      true,
    );
    await click('tool-settings-save');
    assert.equal(writes.length, beforeInvalidConcurrency);
  }
  await setConcurrency('1');
  await save();
  assert.equal(settings.agents.maxConcurrentAgents, 1);
  await reload();
  await open();
  assert.equal((await readDraft()).agents.maxConcurrentAgents, 1);
  await setConcurrency('4');
  await click('tool-settings-close');
  await open();
  assert.equal((await readDraft()).agents.maxConcurrentAgents, 1);
  await setConcurrency('6');
  await save();
  report.cases.push(
    'concurrency includes the primary agent, validates whole numbers, saves across reload, and cancels draft changes',
  );

  await open();
  assert.equal((await readDraft()).agents.historyRetentionDays, 7);
  assert.match(
    await evaluate(
      () => document.getElementById('agent-history-retention-help').textContent,
    ),
    /days without use, finished agents’\s+transcripts, results and history are permanently deleted\.\s+Active agents, the main conversation and the last primary\s+agent are kept\./,
  );
  const beforeInvalidRetention = writes.length;
  for (const invalid of ['0', '366', '1.5', '']) {
    await setRetention(invalid);
    assert.equal(
      await evaluate(
        () => document.getElementById('tool-settings-save').disabled,
      ),
      true,
    );
    await click('tool-settings-save');
    assert.equal(writes.length, beforeInvalidRetention);
  }
  await setRetention('1');
  await save();
  assert.equal(settings.agents.historyRetentionDays, 1);
  await open();
  await setRetention('365');
  saveError = 'Retention could not be saved';
  await click('tool-settings-save');
  await waitFor(() => !document.getElementById('tool-settings-error').hidden);
  assert.equal(settings.agents.historyRetentionDays, 1);
  assert.equal((await readDraft()).agents.historyRetentionDays, 365);
  saveError = '';
  await save();
  await reload();
  await open();
  assert.equal((await readDraft()).agents.historyRetentionDays, 365);
  for (const close of [() => click('tool-settings-close'), escape]) {
    await setRetention('14');
    await setConcurrency('3');
    await close();
    await waitFor(() => !document.getElementById('tool-settings-dialog').open);
    await open();
    assert.equal((await readDraft()).agents.historyRetentionDays, 365);
    assert.equal((await readDraft()).agents.maxConcurrentAgents, 6);
  }
  await click('tool-settings-close');
  report.cases.push(
    'finished-agent retention defaults to seven days, validates 1�365 whole days, retries saves, persists and cancels',
  );

  await open();
  await setRetention('21');
  await setConcurrency('3');
  await selectModel('beta/large');
  await search('swift');
  const configurationDraft = await readDraft();
  const beforeConfigurations = writes.length;
  for (const close of [() => click('agent-templates-close'), escape]) {
    await openConfigurations();
    assert.equal(templateReads.at(-1), directory);
    await click('agent-template-new');
    await evaluate(() => {
      const id = document.getElementById('agent-template-id');
      id.value = 'pending-agent';
      id.dispatchEvent(new Event('input', {bubbles: true}));
    });
    await close();
    await waitFor(
      () => document.getElementById('agent-template-confirmation').open,
    );
    assert.match(
      await evaluate(
        () =>
          document.getElementById('agent-template-confirmation-list')
            .textContent,
      ),
      /pending-agent/,
    );
    await click('agent-template-confirmation-cancel');
    assert.equal(
      await evaluate(() => document.getElementById('agent-template-id').value),
      'pending-agent',
    );
    await close();
    await waitFor(
      () => document.getElementById('agent-template-confirmation').open,
    );
    await click('agent-template-confirmation-accept');
    await waitFor(
      () => !document.getElementById('agent-templates-dialog').open,
    );
    assert.equal(
      await evaluate(
        () => document.getElementById('tool-settings-dialog').open,
      ),
      true,
      `Agent settings stays open after configurations ${close === escape ? 'Escape' : 'Close'}`,
    );
    assert.deepEqual(await readDraft(), configurationDraft);
    assert.equal(
      await evaluate(
        () => document.getElementById('tool-settings-search').value,
      ),
      'swift',
    );
    assert.equal(writes.length, beforeConfigurations);
  }
  await search('');
  await save();
  assert.equal(settings.agents.historyRetentionDays, 21);
  assert.equal(settings.agents.maxConcurrentAgents, 3);
  assert.deepEqual(settings.agents.allowedModels, ['beta/large']);
  await open();
  assert.deepEqual(await readDraft(), {agents: settings.agents});
  await click('tool-settings-close');
  report.cases.push(
    'Agent configurations uses the active folder and returns to unsaved models, limits, retention and search on Close or Escape',
  );

  for (const [width, height, zoom] of [
    [680, 540, 1.25],
    [440, 600, 1],
    [440, 600, 1.25],
  ]) {
    browser.setContentSize(width, height);
    browser.webContents.setZoomFactor(zoom);
    await open();
    await assertAgentModelsVisible();
    const geometry = await evaluate(() => {
      const dialog = document.getElementById('tool-settings-dialog');
      const rect = dialog.getBoundingClientRect();
      const save = document
        .getElementById('tool-settings-save')
        .getBoundingClientRect();
      const close = document
        .getElementById('tool-settings-close')
        .getBoundingClientRect();
      const configurations = document
        .getElementById('open-agent-templates')
        .getBoundingClientRect();
      const body = document.querySelector('.tool-settings-body');
      return {
        fits:
          rect.left >= 0 &&
          rect.right <= window.innerWidth &&
          rect.top >= 0 &&
          rect.bottom <= window.innerHeight,
        noHorizontalScroll:
          dialog.scrollWidth <= dialog.clientWidth &&
          body.scrollWidth <= body.clientWidth,
        actionsVisible: [save, close, configurations].every(
          rect => rect.top >= 0 && rect.bottom <= window.innerHeight,
        ),
      };
    });
    assert.deepEqual(geometry, {
      fits: true,
      noHorizontalScroll: true,
      actionsVisible: true,
    });
    const concurrencyVisible = await evaluate(() => {
      document
        .querySelector('label[for="agent-history-retention"]')
        .scrollIntoView({block: 'start'});
      const rect = document
        .getElementById('agent-history-retention')
        .getBoundingClientRect();
      const body = document
        .querySelector('.tool-settings-body')
        .getBoundingClientRect();
      return rect.top >= body.top && rect.bottom <= body.bottom;
    });
    assert.equal(concurrencyVisible, true);
    if (screenshotDirectory) {
      await evaluate(
        () =>
          new Promise(resolve =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      await delay(80);
      writeFileSync(
        join(
          screenshotDirectory,
          `retention-compact-${width}-${height}-${zoom}.png`,
        ),
        (await browser.webContents.capturePage()).toPNG(),
      );
    }
    await selectModel('alpha/small');
    const modelChoiceVisible = await evaluate(() => {
      const choice = document.querySelector('#tool-settings-models input');
      choice.closest('label').scrollIntoView({block: 'center'});
      const rect = choice.getBoundingClientRect();
      const body = document
        .querySelector('.tool-settings-body')
        .getBoundingClientRect();
      const hit = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
      return {
        inside: rect.top >= body.top && rect.bottom <= body.bottom,
        hit: hit === choice,
        checked: choice.checked,
        rect: {top: rect.top, bottom: rect.bottom},
        body: {top: body.top, bottom: body.bottom},
        target: hit?.outerHTML,
      };
    });
    assert.ok(
      modelChoiceVisible.inside &&
        modelChoiceVisible.hit &&
        modelChoiceVisible.checked,
      `agent choices remain clickable when the body scrolls: ${JSON.stringify(modelChoiceVisible)}`,
    );
    if (screenshotDirectory) {
      for (const {theme} of themeContrast) {
        await evaluate(theme => {
          document.documentElement.dataset.theme = theme;
        }, theme);
        await delay(80);
        writeFileSync(
          join(
            screenshotDirectory,
            `${theme}-compact-${width}-${height}-${zoom}.png`,
          ),
          (await browser.webContents.capturePage()).toPNG(),
        );
      }
    }
    await click('tool-settings-close');
  }
  report.cases.push(
    'settings and actions remain accessible in compact windows and zoom',
  );

  browser.setContentSize(1100, 760);
  browser.webContents.setZoomFactor(1);
  hub.sessions = [];
  delete hub.selectedSessionId;
  hub.launchCwd = join(directory, 'welcome-folder');
  snapshot();
  await waitFor(() => !document.getElementById('welcome').hidden);
  await open();
  assert.equal(reads.at(-1), undefined);
  assert.equal((await readDraft()).agents.historyRetentionDays, 21);
  await setRetention('30');
  await openConfigurations();
  assert.equal(templateReads.at(-1), hub.launchCwd);
  await click('agent-templates-close');
  await waitFor(() => !document.getElementById('agent-templates-dialog').open);
  assert.equal((await readDraft()).agents.historyRetentionDays, 30);
  await click('tool-settings-close');
  assert.equal(settings.agents.historyRetentionDays, 21);
  report.cases.push(
    'Agent settings and configurations remain accessible from welcome using the current folder without saving cancelled edits',
  );
}
main()
  .catch(error => {
    report.error = error.stack || String(error);
  })
  .finally(() => {
    writeFileSync(reportPath, JSON.stringify(report));
    browser?.destroy();
    app.exit(report.error ? 1 : 0);
  });
