import {readFileSync, realpathSync, statSync} from 'node:fs';
import {basename, dirname, join, resolve} from 'node:path';
import type {ResourceLoader} from '@earendil-works/pi-coding-agent';

type InstructionFiles = ReturnType<
  ResourceLoader['getAgentsFiles']
>['agentsFiles'];

export function uniqueInstructionSources<T extends {path: string}>(
  files: T[],
): T[] {
  const unique = new Map<string, T>();
  for (const file of files) {
    let key: string;
    try {
      key = realpathSync(file.path);
    } catch {
      key = resolve(file.path);
    }
    unique.delete(key);
    unique.set(key, file);
  }
  return [...unique.values()];
}

/** Keep Pi's scope and AGENTS selection, adding CLAUDE before AGENTS in that scope. */
export function includeClaudeInstructions(
  files: InstructionFiles,
): InstructionFiles {
  return files.flatMap(file => {
    if (
      !['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD'].includes(
        basename(file.path),
      )
    )
      return [file];
    for (const name of ['CLAUDE.md', 'CLAUDE.MD']) {
      const path = join(dirname(file.path), name);
      try {
        if (statSync(path, {throwIfNoEntry: false})?.isFile()) {
          const content = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
          return [{path, content}, file];
        }
      } catch (error) {
        console.error(`Warning: Could not read ${path}: ${error}`);
      }
    }
    return [file];
  });
}
