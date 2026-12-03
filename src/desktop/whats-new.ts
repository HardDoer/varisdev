import {DesktopPreferences} from './preferences.ts';

export interface DesktopWhatsNewState {
  release: {version: string; changes: string[]} | undefined;
  seen: boolean;
}

const releases = new Map<string, readonly string[]>([
  [
    '3.2.0',
    [
      'Load CLAUDE.md and AGENTS.md as conversation context, together or on their own.',
    ],
  ],
  [
    '3.1.0',
    [
      'Paste one or more images into the conversation prompt.',
      'See progress while opening, resuming, or resetting a conversation.',
      'Removed the duplicate Open folder action from the Workspaces menu.',
      'Edit several agent configurations, then review the list before saving or discarding your changes.',
    ],
  ],
  ['3.0.5', ['Clearer instructions for agents waiting on delegated work.']],
  ['3.0.4', ['Clearer instructions for agents waiting on delegated work.']],
  [
    '3.0.3',
    [
      'Updated Pi to 1.6.0.',
      'New prompts appear in the Main conversation while Pi prepares to send them.',
      'Fixed conversation scrolling and composer controls in compact layouts.',
      'Terminal tabs restore output correctly after a window resize and reload.',
    ],
  ],
  [
    '3.0.2',
    [
      'Doctor checks setup, extensions, instructions, permissions, and session usage, with approval before repairs.',
      'Doctor’s prompt-audit mode focuses on repository instructions, skills, and working conventions.',
    ],
  ],
  [
    '3.0.1',
    [
      'Fixed conversation header text alignment in the Year1998 theme.',
      'Doctor now audits repository instructions and working conventions by default.',
    ],
  ],
  [
    '3.0.0',
    [
      'Every workspace has one permanent Main agent. Agent configurations apply to additional agents.',
      'Agent-models is now Agent settings, combining concurrency, model choices, history retention, and Agent configurations.',
      'Agent results and errors return automatically while callers and workers continue in parallel, without manual polling.',
      'Finished agent history is permanently deleted after seven inactive days by default (1–365); active work, the Main transcript, and the last Primary agent’s history are retained.',
    ],
  ],
  [
    '2.0.2',
    [
      'Faster startup, with less repeated environment setup and deferred workspace loading.',
    ],
  ],
  [
    '2.0.1',
    [
      'Reduced work when submitting prompts and steering, including redundant credential checks before model turns.',
    ],
  ],
  [
    '2.0.0',
    [
      'Removed the built-in image generation tool and its image model settings.',
      'Renamed Tool models to Agent-models.',
      'Added the doctor skill to check installation, configuration, plugins, and context usage and propose fixes.',
    ],
  ],
  [
    '1.14.2',
    [
      'Agent cards show their existing activity beneath the name, without a redundant Ready or Running badge.',
    ],
  ],
  [
    '1.14.1',
    [
      'Effort appears beside the model in the conversation header.',
      'Removed the duplicate status and activity from the conversation header. Activity remains at the bottom of the conversation.',
    ],
  ],
  [
    '1.14.0',
    [
      'The selected agent’s model appears in the conversation header.',
      'Agent status uses Running instead of Working, with one status indicator in the selected agent header.',
      'Added GPT Image 2.6 Sunburst and Flare, image complexity, edits with markup, SVG output, and animated GIF output.',
    ],
  ],
  ['1.13.4', ['Removed the 64-agent limit per workspace.']],
  ['1.13.3', ['Removed agent execution timeouts.']],
  [
    '1.13.2',
    [
      'The selected agent’s effort level appears in the conversation header, including when the visualization is hidden.',
    ],
  ],
  [
    '1.13.1',
    [
      'Context usage and Markdown files are available in the selected agent header, including when the visualization is hidden.',
    ],
  ],
  [
    '1.13.0',
    [
      'Agents use configuration names and primary or subagent labels.',
      'The large robot follows the conversation starter, then the second most recent remaining primary.',
      'Close primary agents individually. Closing the last primary asks for confirmation and closes the workspace.',
    ],
  ],
  [
    '1.12.0',
    [
      'Open multiple terminal tabs in each workspace and choose from installed shells.',
      'Save custom shell locations and choose a default terminal profile.',
      'Windows terminals use PowerShell 7 when installed and load your user profile and environment settings.',
    ],
  ],
  [
    '1.11.0',
    [
      'Release notes appear after installing a new version.',
      'Reopen release notes from Menu → What’s new.',
    ],
  ],
]);

export class DesktopWhatsNew {
  private readonly preferences: DesktopPreferences;
  private readonly version: string;

  constructor(preferences: DesktopPreferences, version: string) {
    this.preferences = preferences;
    this.version = version;
  }

  get(): DesktopWhatsNewState {
    const changes = releases.get(this.version);
    return {
      release: changes
        ? {version: this.version, changes: [...changes]}
        : undefined,
      seen: !!changes && this.preferences.whatsNewSeen(this.version),
    };
  }

  markSeen(version: unknown): DesktopWhatsNewState {
    if (
      typeof version !== 'string' ||
      version !== this.version ||
      !releases.has(version)
    )
      throw new Error('Choose release notes for the running version.');
    this.preferences.markWhatsNewSeen(version);
    return this.get();
  }
}
