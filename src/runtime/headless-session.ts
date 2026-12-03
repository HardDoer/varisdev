import './settings-entry.mjs';
import {join} from 'node:path';
import {
  CONFIG_DIR_NAME,
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
  getAgentDir,
} from '@earendil-works/pi-coding-agent';
import {installOpenAIRegistrationReuse} from '../openai-registration.ts';
import {createAppResourceFilter} from '../dashboard/resources.ts';
import {workspaceConfigPaths} from '../dashboard/workspace-config.ts';
import {includeBuiltinSkills, loadBuiltinSkills} from '../builtin-skills.ts';
import {
  includeClaudeInstructions,
  uniqueInstructionSources,
} from '../context-instructions.ts';
import {piModuleURL} from './pi-paths.ts';

// This entry runs only in the command's child process. The bundled app extension
// supplies its current tools; keep older app registrations out of the loader
// while preserving all settings and other installed plugins on disk.
const createSettings = SettingsManager.create;
const builtinSkills = new WeakMap<
  SettingsManager,
  Awaited<ReturnType<typeof loadBuiltinSkills>>
>();
SettingsManager.create = (cwd, agentDir = getAgentDir(), options) => {
  const settings = createSettings(cwd, agentDir, options);
  const paths = workspaceConfigPaths(cwd, agentDir);
  const root = createSettings(paths.projectDir, agentDir, options);
  const workspace = createSettings(paths.projectDir, paths.workspaceDir, {
    projectTrusted: false,
  });
  const filtered = createAppResourceFilter(settings, cwd, agentDir);
  const view = new Proxy(filtered.settingsManager, {
    get(target, key) {
      if (key === 'reload')
        return async () => {
          root.setProjectTrusted(settings.isProjectTrusted());
          await Promise.all([
            settings.reload(),
            root.reload(),
            workspace.reload(),
          ]);
          builtinSkills.set(
            view,
            await loadBuiltinSkills([
              {
                baseDir: agentDir,
                entries: settings.getGlobalSettings().skills ?? [],
              },
              {
                baseDir: paths.repositoryConfigDir,
                entries: root.getProjectSettings().skills ?? [],
              },
              {
                baseDir: join(cwd, CONFIG_DIR_NAME),
                entries: settings.getProjectSettings().skills ?? [],
              },
              {
                baseDir: paths.workspaceDir,
                entries: workspace.getGlobalSettings().skills ?? [],
              },
            ]),
          );
        };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return view;
};
// Pi's CLI constructs its resource loader internally.
type LoaderOptions = ConstructorParameters<typeof DefaultResourceLoader>[0];
type HostedLoader = Pick<
  LoaderOptions,
  'noSkills' | 'skillsOverride' | 'agentsFilesOverride'
> & {settingsManager: SettingsManager};
const adapted = new WeakSet<DefaultResourceLoader>();
const reload = DefaultResourceLoader.prototype.reload;
DefaultResourceLoader.prototype.reload = function (options) {
  if (!adapted.has(this)) {
    adapted.add(this);
    const host = this as unknown as HostedLoader;
    const {skillsOverride, agentsFilesOverride} = host;
    host.skillsOverride = base => {
      const builtin = host.noSkills
        ? undefined
        : builtinSkills.get(host.settingsManager);
      const selected = builtin ? includeBuiltinSkills(base, builtin) : base;
      return skillsOverride?.(selected) ?? selected;
    };
    host.agentsFilesOverride = base => {
      const selected = {
        agentsFiles: uniqueInstructionSources(
          includeClaudeInstructions(base.agentsFiles),
        ),
      };
      return agentsFilesOverride?.(selected) ?? selected;
    };
  }
  return reload.call(this, options);
};

const createModelRuntime = ModelRuntime.create;
ModelRuntime.create = async (options = {}) => {
  const runtime = await createModelRuntime.call(ModelRuntime, options);
  installOpenAIRegistrationReuse(runtime, {
    ...options,
    authPath: options.authPath ?? join(getAgentDir(), 'auth.json'),
  });
  return runtime;
};

await import(piModuleURL('cli.js').href);
