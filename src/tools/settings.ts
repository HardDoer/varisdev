import {getAgentDir} from '@earendil-works/pi-coding-agent';
import * as store from './settings-store.ts';
import type {ToolSettings} from './settings-store.ts';

export {
  defaultAgentHistoryRetentionDays,
  parseToolSettingsUpdate,
  type ToolSettings,
} from './settings-store.ts';

export async function readToolSettings(
  agentDir = getAgentDir(),
): Promise<ToolSettings> {
  return store.readToolSettings(agentDir);
}

export function subscribeToolSettings(
  listener: (settings: ToolSettings) => void,
): () => void {
  return store.subscribeToolSettings(getAgentDir(), listener);
}

export async function saveToolSettings(
  section: unknown,
  value: unknown,
): Promise<void> {
  return store.saveToolSettings(getAgentDir(), section, value);
}

export async function assertAgentModelAllowed(
  model: string,
  settings?: ToolSettings,
  pinnedModel?: string,
): Promise<void> {
  store.modelId(model);
  if (pinnedModel) {
    if (model !== pinnedModel)
      throw new Error(
        `This agent configuration requires model ${pinnedModel}.`,
      );
    return;
  }
  const {allowedModels} = (settings ?? (await readToolSettings())).agents;
  if (allowedModels?.length === 0)
    throw new Error(
      'No agent models selected. Choose a model in Menu → Agent settings.',
    );
  if (allowedModels !== null && !allowedModels.includes(model))
    throw new Error(
      `Agent model ${model} is not allowed. Choose an allowed model explicitly or change Menu → Agent settings. Allowed models: ${allowedModels.join(', ')}.`,
    );
}
