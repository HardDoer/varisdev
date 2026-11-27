/* global document */

import {setConversationProgress} from './conversation-progress.js';

const THINKING_LEVELS = new Set([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
const AGENT_MODES = new Set(['primary', 'subagent', 'all']);
const AGENT_CONTEXTS = new Set(['workspace', 'task']);
const PERMISSION_EFFECTS = new Set(['allow', 'ask', 'deny']);
const DRAFT_FIELDS = {
  'agent-template-scope': 'scope',
  'agent-template-id': 'id',
  'agent-template-name': 'name',
  'agent-template-description': 'description',
  'agent-template-mode': 'mode',
  'agent-template-context': 'context',
  'agent-template-model': 'model',
  'agent-template-thinking': 'thinkingLevel',
  'agent-template-hidden': 'hidden',
  'agent-template-disabled': 'disabled',
  'agent-template-color': 'color',
  'agent-template-steps': 'steps',
  'agent-template-instructions': 'instructions',
  'agent-template-permissions': 'permissions',
};
const DRAFT_CONFIRMATIONS = {
  save: [
    'Save configurations?',
    'You have edited these configurations:',
    'Save',
  ],
  close: [
    'Close agent configurations?',
    'Your edits to these configurations will be lost if you close:',
    'Discard and close',
  ],
  folder: [
    'Change folder?',
    'Your edits to these configurations will be lost if you change folders:',
    'Discard and change folder',
  ],
};

export function initAgentTemplates({
  api,
  selected,
  launchCwd,
  opened,
  focusPrompt,
}) {
  const $ = id => document.getElementById(id);
  const newButton = $('open-new-agent');
  const menuNewButton = $('menu-new-agent');
  const templatesButton = $('open-agent-templates');
  const newDialog = $('new-agent-dialog');
  const templatesDialog = $('agent-templates-dialog');
  const confirmationDialog = $('agent-template-confirmation');
  if (!newButton || !templatesButton || !newDialog || !templatesDialog) {
    return {
      render() {},
      dispose() {},
      async confirmCloseConfigurations() {
        return true;
      },
    };
  }

  const listeners = [];
  let disposed = false;
  const createState = {
    cwd: '',
    busy: false,
    choosing: false,
    failure: '',
    request: 0,
    createdId: undefined,
    opened: false,
    prompted: false,
    submission: undefined,
    recentFolders: [],
    recentLoading: false,
    recentFailure: '',
    recentRequest: 0,
  };
  const templateState = {
    cwd: '',
    data: undefined,
    toolSettings: undefined,
    modelFailure: '',
    busy: false,
    loading: false,
    choosing: false,
    failure: '',
    message: '',
    request: 0,
    selectedKey: undefined,
    draft: undefined,
    drafts: new Map(),
    nextNewKey: 0,
    deleteConfirmation: false,
    operation: '',
  };
  let resolveConfirmation;
  let closeRequest;

  function listen(element, event, callback) {
    element.addEventListener(event, callback);
    listeners.push(() => element.removeEventListener(event, callback));
  }
  function errorText(error) {
    return error?.message || String(error);
  }
  function currentCwd() {
    return selected?.()?.session?.cwd || launchCwd?.() || '';
  }
  function hideMenu() {
    const menu = $('app-menu-panel');
    if (menu?.matches(':popover-open')) menu.hidePopover();
  }
  function scopeName(scope) {
    if (scope === 'workspace') return 'Workspace (this machine)';
    if (scope === 'repository') return 'Repository';
    if (scope === 'builtin') return 'Built-in';
    return 'Global';
  }
  function scopeReference(scope) {
    return scope === 'workspace' ? 'workspace' : scope;
  }
  function templateKey(template) {
    return `${template.scope}:${template.id}`;
  }
  function templateIdentity(template) {
    return `${template.scope}:${template.sourcePath}`;
  }
  function templateDirectory(data, scope) {
    return data?.sources?.find(item => item.scope === scope)?.directory || '';
  }
  function pathIn(directory, name) {
    if (!directory || !name) return directory || '';
    const separator =
      directory.includes('\\') && !directory.includes('/') ? '\\' : '/';
    return `${directory.replace(/[\\/]$/, '')}${separator}${name}.md`;
  }
  function setError(element, message) {
    element.textContent = message;
    element.hidden = !message;
  }
  function closeDialog(dialog) {
    if (dialog.open) dialog.close();
  }

  function renderAvailability() {
    const createUnavailable = !(api?.createSession && api?.promptSession);
    newButton.disabled = createUnavailable;
    if (menuNewButton) menuNewButton.disabled = createUnavailable;
    templatesButton.disabled = !(
      api?.listAgentTemplates &&
      api?.saveAgentTemplate &&
      api?.deleteAgentTemplate
    );
  }

  function createWorking() {
    return createState.busy || createState.choosing;
  }
  function renderCreate() {
    const working = createWorking();
    const created = Boolean(createState.createdId);
    $('new-agent-folder').textContent = createState.cwd || 'Choose a folder';
    $('new-agent-folder').title = createState.cwd;
    $('new-agent-workspace').classList.toggle(
      'has-selection',
      !!createState.cwd,
    );
    $('new-agent-workspace-label').textContent = createState.cwd
      ? 'Selected workspace'
      : 'Workspace';
    const recent = $('new-agent-recent');
    recent.value = createState.recentFolders.includes(createState.cwd)
      ? createState.cwd
      : '';
    recent.title = recent.value;
    recent.classList.toggle('has-selection', !!recent.value);
    $('new-agent-choose-folder').disabled =
      working || created || !api?.chooseFolder;
    $('new-agent-recent').disabled =
      createState.busy ||
      createState.choosing ||
      created ||
      createState.recentLoading ||
      !createState.recentFolders.length;
    $('new-agent-recent-workspaces').hidden = !api?.recentProjects;
    $('new-agent-recent-status').textContent = createState.recentLoading
      ? 'Loading recent workspaces…'
      : !createState.recentFolders.length && !createState.recentFailure
        ? 'No recent workspaces yet.'
        : '';
    setError($('new-agent-recent-error'), createState.recentFailure);
    $('new-agent-name').disabled = createState.busy || created;
    $('new-agent-name').placeholder =
      createState.cwd.split(/[\\/]/).filter(Boolean).at(-1) || createState.cwd;
    $('new-agent-task').disabled = createState.busy || created;
    $('new-agent-close').disabled = createState.busy;
    $('new-agent-cancel').disabled = createState.busy;
    $('new-agent-create').disabled =
      working || !createState.cwd || !api?.createSession;
    $('new-agent-create').textContent = created
      ? 'Retry'
      : 'Start conversation';
    let status = '';
    if (createState.choosing) status = 'Choosing folder…';
    else if (createState.busy) {
      status = !createState.createdId
        ? 'Creating conversation…'
        : !createState.opened
          ? 'Opening conversation…'
          : 'Sending initial message…';
    } else if (created && !createState.opened)
      status = 'Conversation created. Opening needs to be retried.';
    else if (created && !createState.prompted)
      status = 'Conversation created. The initial message needs to be retried.';
    setConversationProgress($('new-agent-status'), status, working);
    setError($('new-agent-error'), createState.failure);
  }
  function resetCreate() {
    createState.request++;
    createState.recentRequest++;
    createState.recentFolders = [];
    createState.recentLoading = false;
    createState.recentFailure = '';
    $('new-agent-recent').replaceChildren();
    createState.cwd = '';
    createState.busy = false;
    createState.choosing = false;
    createState.failure = '';
    createState.createdId = undefined;
    createState.opened = false;
    createState.prompted = false;
    createState.submission = undefined;
    $('new-agent-form').reset();
    renderCreate();
  }
  function templateName(template) {
    return template.name || template.id;
  }
  async function openCreate() {
    if (disposed || newButton.disabled || newDialog.open) return;
    hideMenu();
    resetCreate();
    createState.cwd = currentCwd();
    renderCreate();
    newDialog.showModal();
    $('new-agent-name').focus();
    await loadRecentWorkspaces();
  }
  async function loadRecentWorkspaces() {
    if (!api?.recentProjects || disposed) return;
    const request = ++createState.recentRequest;
    createState.recentLoading = true;
    createState.recentFailure = '';
    renderCreate();
    try {
      const folders = await api.recentProjects();
      if (disposed || request !== createState.recentRequest) return;
      createState.recentFolders = folders;
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = 'Choose a recent workspace…';
      placeholder.disabled = true;
      $('new-agent-recent').replaceChildren(
        placeholder,
        ...folders.map(cwd => {
          const option = document.createElement('option');
          option.value = cwd;
          const name = cwd.split(/[\\/]/).filter(Boolean).at(-1) || cwd;
          option.textContent = `${name} · ${cwd}`;
          option.title = cwd;
          return option;
        }),
      );
    } catch (error) {
      if (!disposed && request === createState.recentRequest)
        createState.recentFailure = `Could not load recent workspaces: ${errorText(error)}`;
    } finally {
      if (!disposed && request === createState.recentRequest) {
        createState.recentLoading = false;
        renderCreate();
      }
    }
  }
  async function selectCreateWorkspace(cwd) {
    if (
      disposed ||
      !newDialog.open ||
      createState.busy ||
      createState.choosing ||
      createState.createdId ||
      !cwd
    )
      return;
    createState.cwd = cwd;
    renderCreate();
  }
  async function chooseCreateFolder() {
    if (createWorking() || createState.createdId || !api?.chooseFolder) return;
    const request = ++createState.request;
    createState.choosing = true;
    createState.failure = '';
    renderCreate();
    let cwd;
    try {
      cwd = await api.chooseFolder();
    } catch (error) {
      if (!disposed && request === createState.request)
        createState.failure = errorText(error);
    } finally {
      if (!disposed && request === createState.request) {
        createState.choosing = false;
        renderCreate();
      }
    }
    if (!disposed && request === createState.request)
      await selectCreateWorkspace(cwd);
  }
  async function submitCreate(event) {
    event.preventDefault();
    if (createWorking() || !createState.cwd || disposed) return;
    createState.busy = true;
    createState.failure = '';
    renderCreate();
    try {
      if (!createState.createdId) {
        const submission = {
          cwd: createState.cwd,
          name: $('new-agent-name').value.trim(),
          task: $('new-agent-task').value.trim(),
        };
        const {cwd, name} = submission;
        const result = await api.createSession({
          cwd,
          ...(name ? {name} : {}),
        });
        if (!result.id)
          throw new Error('The created conversation did not return an ID.');
        createState.createdId = result.id;
        createState.submission = submission;
        renderCreate();
      }
      if (!createState.opened) {
        await opened(createState.createdId);
        createState.opened = true;
        renderCreate();
      }
      if (!createState.prompted && createState.submission.task) {
        await api.promptSession(createState.createdId, {
          prompt: createState.submission.task,
        });
      }
      createState.prompted = true;
      closeDialog(newDialog);
      focusPrompt();
    } catch (error) {
      if (!disposed) createState.failure = errorText(error);
    } finally {
      createState.busy = false;
      if (!disposed && newDialog.open) renderCreate();
    }
  }

  function allTemplates() {
    return templateState.data?.allTemplates || [];
  }
  function templateByKey(key) {
    return allTemplates().find(template => templateIdentity(template) === key);
  }
  function selectedTemplate() {
    return templateByKey(templateState.selectedKey);
  }
  function duplicateTemplate(template) {
    return allTemplates().some(
      item =>
        item !== template &&
        item.scope === template.scope &&
        item.id === template.id,
    );
  }
  function draftLabel(key, draft) {
    const template = templateByKey(key);
    const name = draft.name.trim() || template?.name || draft.id || 'New agent';
    return [
      draft.id && draft.id !== name ? `${name} (${draft.id})` : name,
      scopeName(draft.scope),
      ...(template && duplicateTemplate(template) ? [template.sourcePath] : []),
    ].join(' · ');
  }
  function booleanValue(value) {
    return typeof value === 'boolean' ? String(value) : '';
  }
  function blankDraft() {
    return {
      scope: 'workspace',
      id: '',
      name: '',
      description: '',
      mode: 'primary',
      context: '',
      model: '',
      thinkingLevel: '',
      hidden: '',
      disabled: '',
      color: '',
      steps: '',
      instructions: '',
      permissions: '',
      sourcePath: '',
    };
  }
  function draftFrom(template) {
    return {
      scope: template.scope,
      id: template.id,
      name: template.name || '',
      description: template.description || '',
      mode: template.mode || '',
      context: template.context || '',
      model: template.model || '',
      thinkingLevel: template.thinkingLevel || '',
      hidden: booleanValue(template.hidden),
      disabled: booleanValue(template.disabled),
      color: template.color || '',
      steps: template.steps === undefined ? '' : String(template.steps),
      instructions: template.instructions || '',
      permissions: template.permissions
        ? JSON.stringify(template.permissions, null, 2)
        : '',
      sourcePath: template.sourcePath || '',
    };
  }
  function editableDraft(template) {
    const draft = draftFrom(template);
    return template.scope === 'builtin'
      ? {...draft, scope: 'workspace', sourcePath: ''}
      : draft;
  }
  function clearDrafts() {
    templateState.selectedKey = undefined;
    templateState.draft = undefined;
    templateState.drafts.clear();
    templateState.nextNewKey = 0;
    templateState.deleteConfirmation = false;
  }
  function selectDraft(key) {
    templateState.selectedKey = key;
    const template = templateByKey(key);
    templateState.draft =
      templateState.drafts.get(key) ||
      (template ? editableDraft(template) : key ? blankDraft() : undefined);
    templateState.deleteConfirmation = false;
  }
  function confirmDrafts(action, labels) {
    const [title, message, button] = DRAFT_CONFIRMATIONS[action];
    $('agent-template-confirmation-title').textContent = title;
    $('agent-template-confirmation-message').textContent = message;
    $('agent-template-confirmation-list').replaceChildren(
      ...labels.map(label => {
        const item = document.createElement('li');
        item.textContent = label;
        return item;
      }),
    );
    const accept = $('agent-template-confirmation-accept');
    accept.textContent = button;
    accept.className = action === 'save' ? 'primary-button' : 'danger-button';
    return new Promise(resolve => {
      resolveConfirmation = resolve;
      confirmationDialog.showModal();
    });
  }
  function finishConfirmation(accepted) {
    const resolve = resolveConfirmation;
    resolveConfirmation = undefined;
    closeDialog(confirmationDialog);
    resolve?.(accepted);
  }
  function pendingLabels() {
    return [...templateState.drafts].map(([key, draft]) =>
      draftLabel(key, draft),
    );
  }
  async function confirmCloseConfigurations({
    keepDrafts = false,
    onPrompt,
  } = {}) {
    if (!templatesDialog.open || disposed) return true;
    if (templateState.busy) return false;
    if (!closeRequest) {
      // A native close request can arrive during a Save or folder confirmation.
      finishConfirmation(false);
      const labels = pendingLabels();
      if (labels.length) {
        closeRequest = confirmDrafts('close', labels).finally(() => {
          closeRequest = undefined;
        });
      }
    }
    if (closeRequest) {
      onPrompt?.();
      if (!(await closeRequest)) return false;
    }
    if (!keepDrafts && templatesDialog.open) {
      closeDialog(templatesDialog);
      resetTemplates();
    }
    return true;
  }
  function renderModelOptions() {
    const settings = templateState.toolSettings;
    const models = new Map(
      (settings?.models || []).map(model => [
        `${model.provider}/${model.id}`,
        model,
      ]),
    );
    const saved = templateState.draft?.model;
    const values = new Set(models.keys());
    if (saved) values.add(saved);
    const inherit = document.createElement('option');
    inherit.value = '';
    inherit.textContent = settings?.settings.agents.allowedModels?.length
      ? 'Use agent model settings'
      : 'Inherit';
    $('agent-template-model').replaceChildren(
      inherit,
      ...[...values].sort().map(value => {
        const model = models.get(value);
        const option = document.createElement('option');
        const reason = settings && !model ? ' (unavailable)' : '';
        option.value = value;
        option.textContent =
          (model ? `${model.name} (${value})` : value) + reason;
        option.disabled = !model;
        return option;
      }),
    );
  }
  function renderTemplateList() {
    const templates = allTemplates();
    const scopes = ['workspace', 'repository', 'global', 'builtin'];
    const scopedTemplates = scopes.map(scope => [
      scope,
      templates
        .map((template, index) => ({template, index}))
        .filter(entry => entry.template.scope === scope)
        .sort(
          (a, b) =>
            a.template.id.localeCompare(b.template.id) || a.index - b.index,
        )
        .map(entry => entry.template),
    ]);
    const working =
      templateState.busy || templateState.loading || templateState.choosing;
    const newDrafts = [...templateState.drafts].filter(([key]) =>
      key.startsWith('new:'),
    );
    const picker = $('agent-template-picker');
    const hasSelection =
      selectedTemplate() || templateState.drafts.has(templateState.selectedKey);
    if (picker) {
      const optionFor = (key, text) => {
        const option = document.createElement('option');
        option.value = key;
        option.textContent = text;
        return option;
      };
      const placeholder = optionFor(
        '',
        templateState.draft ? 'New agent' : 'Select an agent',
      );
      placeholder.disabled = true;
      picker.replaceChildren(
        placeholder,
        ...newDrafts.map(([key, draft]) =>
          optionFor(key, `${draftLabel(key, draft)} · Unsaved`),
        ),
        ...scopedTemplates.flatMap(([scope, scoped]) =>
          scoped.map(template => {
            const key = templateIdentity(template);
            return optionFor(
              key,
              [
                templateName(template),
                scopeName(scope),
                ...(duplicateTemplate(template) ? [template.sourcePath] : []),
                ...(templateState.drafts.has(key) ? ['Unsaved'] : []),
              ].join(' · '),
            );
          }),
        ),
      );
      picker.value = hasSelection ? templateState.selectedKey : '';
      picker.disabled = working;
    }
    const nodes = [];
    if (newDrafts.length) {
      const heading = document.createElement('h4');
      heading.textContent = 'Unsaved new configurations';
      nodes.push(heading);
      for (const [key, draft] of newDrafts) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'agent-template-list-item';
        button.dataset.templateIdentity = key;
        const active = key === templateState.selectedKey;
        button.classList.toggle('selected', active);
        button.setAttribute('aria-pressed', String(active));
        button.disabled = working;
        button.textContent = draftLabel(key, draft);
        button.addEventListener('click', () => openDraft(key));
        nodes.push(button);
      }
    }
    for (const [scope, scoped] of scopedTemplates) {
      if (!scoped.length) continue;
      const heading = document.createElement('h4');
      heading.textContent = scopeName(scope);
      nodes.push(heading);
      for (const template of scoped) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'agent-template-list-item';
        button.dataset.templateKey = templateKey(template);
        const key = templateIdentity(template);
        button.dataset.templateIdentity = key;
        const active = key === templateState.selectedKey;
        button.classList.toggle('selected', active);
        button.setAttribute('aria-pressed', String(active));
        button.disabled = working;
        const nameRow = document.createElement('span');
        nameRow.className = 'agent-template-list-name';
        if (/^#[0-9a-f]{6}$/i.test(template.color || '')) {
          const color = document.createElement('i');
          color.className = 'agent-template-list-color';
          color.style.backgroundColor = template.color;
          color.setAttribute('aria-hidden', 'true');
          nameRow.append(color);
        }
        const name = document.createElement('strong');
        name.textContent = templateName(template);
        nameRow.append(name);
        const id = document.createElement('span');
        id.className = 'mono';
        id.textContent = template.id;
        button.append(nameRow, id);
        if (template.description) {
          const description = document.createElement('span');
          description.textContent = template.description;
          button.append(description);
        }
        if (duplicateTemplate(template)) {
          const source = document.createElement('small');
          source.className = 'mono';
          source.textContent = template.sourcePath;
          button.append(source);
        }
        const profile = [
          template.mode,
          template.context === 'task'
            ? 'Task only'
            : template.context === 'workspace'
              ? 'Workspace context'
              : '',
          template.hidden ? 'Hidden' : '',
          template.disabled ? 'Disabled' : '',
          templateState.drafts.has(key) ? 'Unsaved' : '',
        ].filter(Boolean);
        if (profile.length) {
          const status = document.createElement('small');
          status.textContent = profile.join(' · ');
          button.append(status);
        }
        const laterInScope = templates
          .slice(templates.indexOf(template) + 1)
          .some(
            item => item.scope === template.scope && item.id === template.id,
          );
        const higherScope = laterInScope
          ? scope
          : scopes
              .slice(0, scopes.indexOf(scope))
              .find(candidate =>
                templates.some(
                  item => item.scope === candidate && item.id === template.id,
                ),
              );
        if (higherScope) {
          const override = document.createElement('small');
          override.textContent = `Customized in ${scopeReference(higherScope)}`;
          button.append(override);
        }
        button.addEventListener('click', () => openDraft(key));
        nodes.push(button);
      }
    }
    $('agent-template-list').replaceChildren(...nodes);
    $('agent-template-list-empty').hidden =
      templates.length > 0 || newDrafts.length > 0;
  }
  function draftSourcePath() {
    const draft = templateState.draft;
    if (!draft) return '';
    const original = selectedTemplate();
    if (original && original.scope === draft.scope && original.id === draft.id)
      return original.sourcePath || draft.sourcePath;
    return pathIn(templateDirectory(templateState.data, draft.scope), draft.id);
  }
  function renderDraft() {
    const draft = templateState.draft;
    const form = $('agent-template-form');
    form.hidden = !draft;
    $('agent-template-editor-empty').hidden = Boolean(draft);
    if (!draft) return;
    const selected = selectedTemplate();
    const existing = Boolean(selected && selected.scope !== 'builtin');
    const working =
      templateState.busy || templateState.loading || templateState.choosing;
    for (const [id, field] of Object.entries(DRAFT_FIELDS)) {
      $(id).value = draft[field];
      $(id).disabled = working;
    }
    $('agent-template-scope').disabled ||= existing;
    $('agent-template-id').disabled ||= existing;
    $('agent-template-model').disabled ||= !templateState.toolSettings;
    renderDraftDetails();
    $('agent-template-delete').hidden =
      !existing || templateState.deleteConfirmation;
    $('agent-template-delete').disabled = working;
    $('agent-template-delete-confirmation').hidden =
      !existing || !templateState.deleteConfirmation;
    $('agent-template-delete-cancel').disabled = working;
    $('agent-template-delete-confirm').disabled = working;
  }
  function renderDraftDetails() {
    const draft = templateState.draft;
    const color = $('agent-template-color-indicator');
    const validColor = /^#[0-9a-f]{6}$/i.test(draft.color);
    color.style.backgroundColor = validColor ? draft.color : '';
    color.classList.toggle('empty', !validColor);
    $('agent-template-context-note').hidden = draft.context !== 'task';
    $('agent-template-source').textContent =
      draftSourcePath() || 'Available after choosing a folder';
    $('agent-template-save').disabled =
      !templateState.drafts.size ||
      !templateState.cwd ||
      templateState.busy ||
      templateState.loading ||
      templateState.choosing;
  }
  function renderDiagnostics() {
    const diagnostics = templateState.data?.diagnostics || [];
    const root = $('agent-templates-diagnostics');
    root.hidden = diagnostics.length === 0;
    root.replaceChildren(
      ...diagnostics.map(diagnostic => {
        const item = document.createElement('p');
        const source = document.createElement('strong');
        source.textContent = `${scopeName(diagnostic.scope)} · ${diagnostic.sourcePath}`;
        const message = document.createElement('span');
        message.textContent = diagnostic.message;
        item.append(source, message);
        return item;
      }),
    );
  }
  function renderTemplates() {
    const working =
      templateState.busy || templateState.loading || templateState.choosing;
    $('agent-templates-folder').textContent =
      templateState.cwd || 'Choose a folder';
    $('agent-templates-choose-folder').disabled = working || !api?.chooseFolder;
    $('agent-templates-close').disabled = templateState.busy;
    $('agent-template-new').disabled = working || !templateState.cwd;
    let status = templateState.message;
    if (templateState.choosing) status = 'Choosing folder…';
    else if (templateState.loading) status = 'Loading agent configurations…';
    else if (templateState.busy)
      status = templateState.operation === 'delete' ? 'Deleting…' : 'Saving…';
    else if (!templateState.cwd)
      status = 'Choose a folder to load agent configurations.';
    $('agent-templates-status').textContent = status;
    setError(
      $('agent-templates-error'),
      [templateState.failure, templateState.modelFailure]
        .filter(Boolean)
        .join('\n'),
    );
    renderDiagnostics();
    renderTemplateList();
    renderModelOptions();
    renderDraft();
  }
  function restoreTemplateFocus() {
    if (
      templatesDialog.open &&
      !confirmationDialog.open &&
      !templatesDialog.contains(document.activeElement)
    )
      $(
        templateState.draft ? 'agent-template-name' : 'agent-template-new',
      ).focus({preventScroll: true});
  }
  function resetTemplates() {
    templateState.request++;
    templateState.cwd = '';
    templateState.data = undefined;
    templateState.toolSettings = undefined;
    templateState.modelFailure = '';
    templateState.busy = false;
    templateState.loading = false;
    templateState.choosing = false;
    templateState.failure = '';
    templateState.message = '';
    clearDrafts();
    templateState.operation = '';
    renderTemplates();
  }
  async function loadTemplates() {
    if (!templateState.cwd || disposed) {
      renderTemplates();
      return;
    }
    const request = ++templateState.request;
    templateState.loading = true;
    templateState.failure = '';
    templateState.message = '';
    templateState.toolSettings = undefined;
    templateState.modelFailure = '';
    renderTemplates();
    try {
      const [data, models] = await Promise.all([
        api.listAgentTemplates(templateState.cwd),
        api.getToolSettings(selected?.()?.session?.id).then(
          value => ({value}),
          error => ({error: errorText(error)}),
        ),
      ]);
      if (disposed || request !== templateState.request) return;
      templateState.data = data;
      templateState.toolSettings = models.value;
      templateState.modelFailure = models.error
        ? `Could not load agent models: ${models.error}`
        : '';
    } catch (error) {
      if (!disposed && request === templateState.request)
        templateState.failure = errorText(error);
    } finally {
      if (!disposed && request === templateState.request) {
        templateState.loading = false;
        renderTemplates();
      }
    }
  }
  async function openTemplates() {
    if (disposed || templatesButton.disabled || templatesDialog.open) return;
    hideMenu();
    resetTemplates();
    templateState.cwd = currentCwd();
    renderTemplates();
    templatesDialog.showModal();
    await loadTemplates();
    if (!disposed && templatesDialog.open) $('agent-template-new').focus();
  }
  async function chooseTemplatesFolder() {
    if (
      templateState.busy ||
      templateState.loading ||
      templateState.choosing ||
      !api?.chooseFolder
    )
      return;
    const request = ++templateState.request;
    const current = () =>
      !disposed && request === templateState.request && templatesDialog.open;
    templateState.choosing = true;
    templateState.failure = '';
    templateState.message = '';
    renderTemplates();
    let changed = false;
    try {
      const cwd = await api.chooseFolder();
      if (!current() || closeRequest || !cwd || cwd === templateState.cwd)
        return;
      const labels = pendingLabels();
      if (labels.length && !(await confirmDrafts('folder', labels))) return;
      if (!current()) return;
      templateState.cwd = cwd;
      templateState.data = undefined;
      clearDrafts();
      changed = true;
    } catch (error) {
      if (current()) templateState.failure = errorText(error);
    } finally {
      if (current()) {
        templateState.choosing = false;
        renderTemplates();
        restoreTemplateFocus();
      }
    }
    if (changed) {
      await loadTemplates();
      restoreTemplateFocus();
    }
  }
  function openDraft(key, focusField = 'name') {
    if (templateState.busy || templateState.loading || templateState.choosing)
      return;
    selectDraft(key);
    templateState.message = '';
    renderTemplates();
    $(`agent-template-${focusField}`).focus();
  }
  function createTemplate() {
    if (!templateState.cwd) return;
    openDraft(`new:${++templateState.nextNewKey}`, 'id');
  }
  function readDraft(event) {
    const {selectedKey: key, draft: previous, drafts} = templateState;
    if (!previous || resolveConfirmation || event.target.disabled) return;
    const field = DRAFT_FIELDS[event.target.id];
    const value = event.target.value;
    if (previous[field] === value) return;
    const template = selectedTemplate();
    const baseline = template ? editableDraft(template) : blankDraft();
    const draft = {...previous, [field]: value};
    templateState.draft = draft;
    const wasDirty = drafts.has(key);
    const isDirty = Object.keys(baseline).some(
      field => draft[field] !== baseline[field],
    );
    if (isDirty) drafts.set(key, draft);
    else drafts.delete(key);
    if (
      wasDirty !== isDirty ||
      (!template && ['scope', 'id', 'name'].includes(field))
    )
      renderTemplateList();
    renderDraftDetails();
  }
  function optionalBoolean(value, label) {
    if (value === '') return undefined;
    if (!['true', 'false'].includes(value))
      throw new Error(`${label} must use one of the listed values.`);
    return value === 'true';
  }
  function optionalSteps(value) {
    if (!value.trim()) return undefined;
    const steps = Number(value);
    if (!Number.isSafeInteger(steps) || steps < 1)
      throw new Error('Steps must be a positive integer.');
    return steps;
  }
  function optionalPermissions(value) {
    if (!value.trim()) return undefined;
    let permissions;
    try {
      permissions = JSON.parse(value);
    } catch (error) {
      throw new Error(`Permissions must be valid JSON. ${errorText(error)}`);
    }
    if (!Array.isArray(permissions))
      throw new Error('Permissions must be a JSON list.');
    for (const [index, permission] of permissions.entries()) {
      const validObject =
        permission &&
        typeof permission === 'object' &&
        !Array.isArray(permission);
      const keys = validObject ? Object.keys(permission) : [];
      if (
        !validObject ||
        keys.some(key => !['action', 'resource', 'effect'].includes(key)) ||
        typeof permission.action !== 'string' ||
        !permission.action ||
        typeof permission.resource !== 'string' ||
        !permission.resource ||
        !PERMISSION_EFFECTS.has(permission.effect)
      )
        throw new Error(
          `Permission ${index + 1} must contain action, resource, and an allow, ask, or deny effect.`,
        );
    }
    return permissions;
  }
  function updateSavedTemplate(saved) {
    const current = templateState.data || {
      templates: [],
      allTemplates: [],
      sources: [],
      diagnostics: [],
    };
    const templates = [...(current.allTemplates || [])];
    const index = templates.findIndex(
      template => templateIdentity(template) === templateIdentity(saved),
    );
    if (index === -1) templates.push(saved);
    else templates[index] = saved;
    templateState.data = {...current, allTemplates: templates};
  }
  function draftInput(draft) {
    const {scope, id} = draft;
    const color = draft.color.trim();
    if (!id) throw new Error('ID is required.');
    if (draft.mode && !AGENT_MODES.has(draft.mode))
      throw new Error('Mode must be primary, subagent, or all.');
    if (draft.context && !AGENT_CONTEXTS.has(draft.context))
      throw new Error('Context must be workspace or task.');
    if (draft.thinkingLevel && !THINKING_LEVELS.has(draft.thinkingLevel))
      throw new Error('Choose a listed thinking level.');
    if (color && !/^#[0-9a-f]{6}$/i.test(color))
      throw new Error('Color must be a six-digit hex value such as #ff6b6b.');
    const steps = optionalSteps(draft.steps);
    const permissions = optionalPermissions(draft.permissions);
    const hidden = optionalBoolean(draft.hidden, 'Visibility');
    const disabled = optionalBoolean(draft.disabled, 'Availability');
    return {
      scope,
      id,
      ...(draft.sourcePath ? {sourcePath: draft.sourcePath} : {}),
      ...(draft.name.trim() ? {name: draft.name.trim()} : {}),
      ...(draft.description.trim()
        ? {description: draft.description.trim()}
        : {}),
      ...(draft.mode ? {mode: draft.mode} : {}),
      ...(draft.context ? {context: draft.context} : {}),
      ...(draft.model.trim() ? {model: draft.model.trim()} : {}),
      ...(draft.thinkingLevel ? {thinkingLevel: draft.thinkingLevel} : {}),
      ...(hidden !== undefined ? {hidden} : {}),
      ...(disabled !== undefined ? {disabled} : {}),
      ...(color ? {color} : {}),
      ...(steps !== undefined ? {steps} : {}),
      ...(draft.instructions.trim()
        ? {instructions: draft.instructions.trim()}
        : {}),
      ...(permissions !== undefined ? {permissions} : {}),
    };
  }
  function saveDestination(input) {
    const directory = templateDirectory(templateState.data, input.scope);
    const path = input.sourcePath || pathIn(directory, input.id);
    if (/^(?:[a-z]:[\\/]|\\\\)/i.test(path))
      return path.replaceAll('\\', '/').toLowerCase();
    return path || `${input.scope}:${input.id}`;
  }
  async function saveTemplates(event) {
    event.preventDefault();
    if (
      disposed ||
      resolveConfirmation ||
      templateState.busy ||
      templateState.loading ||
      templateState.choosing ||
      !templateState.cwd ||
      !templateState.drafts.size
    )
      return;
    const entries = [];
    const destinations = new Map();
    for (const [key, draft] of templateState.drafts) {
      const label = draftLabel(key, draft);
      try {
        const input = draftInput(draft);
        const destination = saveDestination(input);
        const other = destinations.get(destination);
        if (other)
          throw new Error(
            `This draft and ${other} would save to the same file.`,
          );
        destinations.set(destination, label);
        entries.push({key, label, input});
      } catch (error) {
        templateState.failure = `${label}: ${errorText(error)}`;
        templateState.message = '';
        renderTemplates();
        return;
      }
    }
    if (
      !(await confirmDrafts(
        'save',
        entries.map(entry => entry.label),
      )) ||
      disposed
    )
      return;
    templateState.busy = true;
    templateState.operation = 'save';
    templateState.failure = '';
    templateState.message = '';
    renderTemplates();
    const failures = [];
    let selection = templateState.selectedKey;
    for (const {key, label, input} of entries) {
      try {
        const saved = await api.saveAgentTemplate(templateState.cwd, input);
        if (disposed) return;
        updateSavedTemplate(saved);
        templateState.drafts.delete(key);
        if (selection === key) selection = templateIdentity(saved);
      } catch (error) {
        if (disposed) return;
        failures.push(`${label}: ${errorText(error)}`);
      }
    }
    selectDraft(selection);
    const saved = entries.length - failures.length;
    templateState.failure = failures.join('\n');
    templateState.message = !failures.length
      ? 'Saved.'
      : saved
        ? `Saved ${saved} of ${entries.length} configurations.`
        : '';
    templateState.busy = false;
    templateState.operation = '';
    renderTemplates();
    restoreTemplateFocus();
  }
  function askDeleteTemplate() {
    if (
      !templateState.selectedKey ||
      selectedTemplate()?.scope === 'builtin' ||
      templateState.busy
    )
      return;
    templateState.deleteConfirmation = true;
    templateState.failure = '';
    templateState.message = '';
    renderDraft();
    $('agent-template-delete-confirm').focus();
  }
  function cancelDeleteTemplate() {
    templateState.deleteConfirmation = false;
    renderDraft();
    $('agent-template-delete').focus();
  }
  async function deleteTemplate() {
    const template = selectedTemplate();
    if (!template || template.scope === 'builtin' || templateState.busy) return;
    templateState.busy = true;
    templateState.operation = 'delete';
    templateState.failure = '';
    templateState.message = '';
    renderTemplates();
    try {
      await api.deleteAgentTemplate(templateState.cwd, {
        scope: template.scope,
        id: template.id,
        sourcePath: template.sourcePath,
      });
      if (disposed) return;
      templateState.data = {
        ...templateState.data,
        allTemplates: allTemplates().filter(
          item => templateIdentity(item) !== templateIdentity(template),
        ),
      };
      templateState.drafts.delete(templateIdentity(template));
      selectDraft(templateState.drafts.keys().next().value);
      templateState.message = 'Deleted.';
    } catch (error) {
      if (!disposed) templateState.failure = errorText(error);
    } finally {
      templateState.busy = false;
      templateState.operation = '';
      if (!disposed) {
        renderTemplates();
        restoreTemplateFocus();
      }
    }
  }

  listen(newButton, 'click', () => void openCreate());
  if (menuNewButton) listen(menuNewButton, 'click', () => void openCreate());
  listen($('new-agent-close'), 'click', () => {
    if (!createState.busy) closeDialog(newDialog);
  });
  listen($('new-agent-cancel'), 'click', () => {
    if (!createState.busy) closeDialog(newDialog);
  });
  listen(newDialog, 'cancel', event => {
    if (createState.busy) event.preventDefault();
  });
  listen(newDialog, 'close', () => {
    if (!newDialog.open) resetCreate();
  });
  listen(
    $('new-agent-choose-folder'),
    'click',
    () => void chooseCreateFolder(),
  );
  listen($('new-agent-recent'), 'change', event => {
    const cwd = event.target.value;
    if (createState.recentFolders.includes(cwd))
      void selectCreateWorkspace(cwd);
  });
  listen($('new-agent-form'), 'submit', submitCreate);

  listen(templatesButton, 'click', () => void openTemplates());
  const closeTemplates = () => void confirmCloseConfigurations();
  const cancelConfirmation = () => finishConfirmation(false);
  listen($('agent-templates-close'), 'click', closeTemplates);
  for (const [dialog, cancel] of [
    [templatesDialog, closeTemplates],
    [confirmationDialog, cancelConfirmation],
  ]) {
    listen(dialog, 'cancel', event => {
      event.preventDefault();
      cancel();
    });
  }
  listen(document, 'keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented)
      return;
    if (!templatesDialog.open) return;
    const dialog = confirmationDialog.open
      ? confirmationDialog
      : templatesDialog;
    const focusedDialog = event.target.closest?.('dialog:modal');
    // Disabling a focused control during a write can send Escape to the page.
    if (
      focusedDialog
        ? focusedDialog !== dialog
        : document.querySelector(
            'dialog:modal:not(#tool-settings-dialog, #agent-templates-dialog, #agent-template-confirmation)',
          )
    )
      return;
    event.preventDefault();
    if (event.repeat) return;
    if (confirmationDialog.open) cancelConfirmation();
    else closeTemplates();
  });
  listen($('agent-template-confirmation-cancel'), 'click', cancelConfirmation);
  listen($('agent-template-confirmation-accept'), 'click', () =>
    finishConfirmation(true),
  );
  listen(
    $('agent-templates-choose-folder'),
    'click',
    () => void chooseTemplatesFolder(),
  );
  listen($('agent-template-new'), 'click', createTemplate);
  if ($('agent-template-picker')) {
    listen($('agent-template-picker'), 'change', event => {
      const key = event.target.value;
      if (key) openDraft(key);
    });
  }
  listen($('agent-template-form'), 'submit', saveTemplates);
  for (const id of Object.keys(DRAFT_FIELDS)) {
    listen($(id), 'input', readDraft);
    if ($(id).tagName === 'SELECT') listen($(id), 'change', readDraft);
  }
  listen($('agent-template-delete'), 'click', askDeleteTemplate);
  listen($('agent-template-delete-cancel'), 'click', cancelDeleteTemplate);
  listen(
    $('agent-template-delete-confirm'),
    'click',
    () => void deleteTemplate(),
  );

  renderAvailability();
  resetCreate();
  resetTemplates();
  return {
    render: renderAvailability,
    confirmCloseConfigurations,
    dispose() {
      disposed = true;
      createState.request++;
      createState.recentRequest++;
      templateState.request++;
      finishConfirmation(false);
      clearDrafts();
      for (const remove of listeners) remove();
      closeDialog(newDialog);
      closeDialog(templatesDialog);
    },
  };
}
