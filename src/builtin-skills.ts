import {
  DefaultPackageManager,
  loadSkillsFromDir,
  SettingsManager,
  type LoadSkillsResult,
} from '@earendil-works/pi-coding-agent';
import {builtinSkillsDirectory} from './builtin-assets.ts';

export interface BuiltinSkillScope {
  baseDir: string;
  entries: readonly string[];
}

/** Resolve original settings before the installed-app registration filter runs. */
export async function loadBuiltinSkills(
  scopes: readonly BuiltinSkillScope[],
): Promise<LoadSkillsResult> {
  const builtin = loadSkillsFromDir({
    dir: builtinSkillsDirectory,
    source: 'builtin',
  });
  const disabled = new Set<string>();
  for (const {baseDir, entries} of scopes) {
    // Only modifiers apply to the fallback. Pi supplies path expansion, skill
    // directory matching, glob matching and force-include/exclude precedence.
    const overrides = entries.filter(entry => /^[!+-]/.test(entry));
    if (!overrides.length) continue;
    const resolveSkills = async (patterns: string[]) => {
      const packages = new DefaultPackageManager({
        cwd: baseDir,
        agentDir: baseDir,
        settingsManager: SettingsManager.inMemory(
          {skills: [builtinSkillsDirectory, ...patterns]},
          {projectTrusted: false},
        ),
      });
      return (await packages.resolve()).skills;
    };
    for (const skill of await resolveSkills(overrides))
      if (!skill.enabled) disabled.add(skill.path);
    // A more specific scope only restores an excluded fallback when its +path
    // actually matches. Let Pi resolve that against a disabled default as well.
    if (disabled.size && overrides.some(entry => entry.startsWith('+')))
      for (const skill of await resolveSkills(['!**', ...overrides]))
        if (skill.enabled) disabled.delete(skill.path);
  }
  return {
    skills: builtin.skills
      .filter(skill => !disabled.has(skill.filePath))
      .map(skill => ({
        ...skill,
        sourceInfo: {...skill.sourceInfo, scope: 'user'},
      })),
    diagnostics: builtin.diagnostics,
  };
}

/** User resources, including explicit CLI paths, take precedence by name. */
export function includeBuiltinSkills(
  base: LoadSkillsResult,
  builtin: LoadSkillsResult,
): LoadSkillsResult {
  const names = new Set(base.skills.map(skill => skill.name));
  return {
    skills: [
      ...builtin.skills.filter(skill => !names.has(skill.name)),
      ...base.skills,
    ],
    diagnostics: [...builtin.diagnostics, ...base.diagnostics],
  };
}
