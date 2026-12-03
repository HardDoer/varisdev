# VarisDev configuration

[Back to VarisDev](../README.md)

Commands, accounts, models, settings, skills, prompts, and packages work as in Pi. See [Pi's documentation](https://github.com/earendil-works/pi/tree/main/packages/coding-agent), including [MCP servers](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md), [codemode](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/codemode.md), and [virtual models](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/virtual-models.md). This page covers only VarisDev-specific configuration and desktop controls.

## Slash commands

Type `/` in the conversation composer or open **Commands**. Scroll or use the arrow keys to browse the matches; typing filters the list. Invoke a skill with `/skill:name [arguments]`. Installed extensions add their own commands with their usual arguments.

| Commands                                        | Desktop behavior                                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `/thinking [level]`, `/model [model or search]` | Open Pi's selector, or apply an exact match to this session.                                                  |
| `/fast`, `/ultrafast`                           | Toggle a supported speed mode for the current model.                                                          |
| `/settings`                                     | Open session settings with current values and selectors.                                                      |
| `/scoped-models`                                | Configure the session's model selection scope, not the background-agent model allowlist.                      |
| `/login [provider]`, `/logout`                  | Open Pi's sign-in or sign-out selector.                                                                       |
| `/new`                                          | Open the desktop conversation creation workflow.                                                              |
| `/resume`                                       | Open Pi's native session selector, including search, rename, and delete controls.                             |
| `/name [name]`, `/session`                      | Rename the session or show its information in a dialog.                                                       |
| `/tree`, `/fork`, `/clone`, `/import [path]`    | Navigate conversation branches, fork or duplicate a conversation, or import a saved JSONL session.            |
| `/compact [instructions]`, `/reload`            | Compact context or reload resources.                                                                          |
| `/copy`, `/export [path]`                       | Copy the last assistant message or export HTML/JSONL.                                                         |
| `/share`, `/bug [description]`                  | Run Pi's native sharing or bug-report flow. `/share` publishes the session using Pi's configured destination. |
| `/trust`                                        | Save project trust for future sessions.                                                                       |
| `/approvals`                                    | Review and revoke remembered approvals for this agent.                                                        |
| `/hotkeys`, `/changelog`, `/quit`               | Show desktop shortcuts, read the bundled Pi changelog, or confirm application exit.                           |

`/bug` saves its ZIP export in the app's startup directory and shows the full path.

Model and thinking changes take effect on the next model request. `/reload` requires an idle session. Branch changes stop active work when applied. Terminal appearance settings are not desktop themes; VarisDev's appearance is controlled through **Menu → Appearance → Theme**. **Year1998** uses a teal desktop, beveled silver controls, navy title bars, classic system fonts, and an isometric pixel office for the live agent scene.

## Settings directory

VarisDev specific configurations live in `.varisdev`. The folder structure will be familiar to you if you have used Pi.

Set `VARISDEV_SETTINGS_DIR` to use another global configuration directory. No extra `agent/` is appended to a custom path. Pi's directory overrides do not redirect VarisDev.

**Menu → Open workspace configuration** opens the machine-local configuration directory associated with the canonical repository or worktree path. It is stored under `<agentDir>/workspaces/<project-hash>/`; symlink aliases share a hash, while separate Git worktrees and moved repositories have separate configuration. All project subdirectories use the same workspace directory.

By default, when a project has repository settings or resources and no saved trust decision, VarisDev shows Pi's project trust prompt before opening the conversation. Choosing **Trust** loads its skills, prompts, extensions, and settings immediately. Cancelling opens the conversation without repository resources and leaves the decision unsaved. `/trust` changes the saved decision for future sessions.

Workspace configuration can contain `settings.json`, `skills/`, `prompts/`, `extensions/`, `themes/`, package registrations, `mcp.json`, and Pi context files such as `AGENTS.md`, `AGENTS.MD`, `AGENTS.override.md`, `CLAUDE.md`, `CLAUDE.MD`, `SYSTEM.md`, and `APPEND_SYSTEM.md`. Workspace preferences and resources override trusted repository configuration, which overrides global configuration; existing repository and global resources remain available.

VarisDev loads both `CLAUDE.md` and `AGENTS.md` automatically when they share a directory. Either file can be used on its own. Within each directory, `CLAUDE.md` comes first. `AGENTS.override.md` takes the place of `AGENTS.md` when present. Desktop context accumulates from global settings through the project to the current folder, with personal workspace instructions last. `/reload` rereads these files.

Interactive Pi settings commands keep their existing global or repository save behavior; workspace `settings.json` is an overlay edited as a file. Every workspace session starts with a fixed Main agent that does not use a Markdown configuration. The [Agent configurations](agents.md) apply to additional Primary agents and Subagents. Shared `permissions` in settings apply before profile rules. `models.json` and `auth.json` remain global. MCP entries in the workspace file must contain complete server definitions rather than partial `{enabled}` overrides.

## Workspaces

Open **Actions** beside the conversation title, or right-click a workspace, agent, history entry, or the conversation title. Right-clicking selects that item. With an item focused, **Shift+F10** or the menu key opens its actions; use the arrow keys to navigate and **Esc** to close. **Actions** remains available when the visualization is hidden.

- **New conversation** starts one Main agent. Choose a folder and optionally enter a conversation name and first message. The dialog has no agent configuration picker; configurations apply to additional agents. See [agent configurations](agents.md).
- **Actions → Reset conversation**, **Menu → Reset conversation**, and `/new` replace the selected workspace with a fresh conversation in the same folder, stopping all of its agents. The workspace stays visible during reset; if the new conversation cannot start, the current one stays open.
- **Menu → Resume session** reopens a saved conversation as a workspace, replacing other open workspaces in the same folder. Other projects stay open. Use **Choose folder** to browse another folder's history.
- The start screen's **Recent projects** remembers up to twelve folders across app restarts.
- **Actions → Close agent** closes an additional agent. Main cannot be closed separately. **Close workspace** ends the session and stops its agents without deleting retained history. A workspace connected from a terminal is dismissed from the app.
- **Actions → Cancel agent** stops the selected additional agent; **Cancel all agents** is available from its workspace's actions.
- **Actions → Remove agent** clears a stopped or finished additional agent from the dashboard. It reappears if it resumes.

## Terminal

Open **Terminal** beside the prompt to start a shell in the workspace's project folder. Use **New terminal** to add tabs, select a tab to switch between shells, and close a tab to stop that shell. Each workspace keeps its own terminals.

Open **Terminal profiles** beside **New terminal** to launch an installed shell or choose **Select Default Profile…**. Windows starts with PowerShell 7 when installed, with Windows PowerShell as the fallback. macOS and Linux start with your configured shell. Each shell loads its normal user startup files. Changing the default applies to new terminals.

To add a shell, open **Menu → Terminal settings**, enter a name, choose its executable file with **Browse…**, and save the profile. Saved profiles are available in **Terminal profiles** and can be set as the default.

## Panel layout and sizes

**Menu → Appearance → Panel layout** controls the visualization, workspace list, and agents and history panels. Hide all three for a full-width conversation; **Info** and **Actions** beside the conversation title keep session details and actions accessible.

Drag the inspector tabs to reorder them, or drag a tab into the workspace to open it as a separate panel. The same panels are available in **Panel layout**. Drag panel headings to arrange them or return them to the tab bar. Right-click a panel and choose **Minify** to return its tab; for Visualization, Workspaces, and Agents, Minify hides the panel until you restore it from **Panel layout**.

Tab order, panel arrangement, visibility, and sizes are remembered across app restarts. **Menu → Appearance → Reset panel layout** restores the default tabs, panels, splits, and composer sizes.

**Menu → Appearance → Weapons** contains the Cane, Gun, and Flamethrower when the visualization is shown.

Drag the dividers to resize the conversation and live view, the workspace list, or the active agents and history panels. Drag the divider above the composer to adjust the space used by the conversation and the prompt or terminal. Sizes are remembered across app restarts.

Focus a divider with **Tab** and use the arrow keys to resize it; hold **Shift** for larger steps. **Home** and **End** select its smallest and largest sizes. Double-click a divider or press **Enter** to reset it. **Esc** cancels a drag.

Panel sizes adjust to fit the window and zoom level. Hiding panels lets the remaining panels fill the available space; showing them again restores your preferred sizes. In short windows, **Agents & history** opens the agent panels in a drawer. At compact sizes, labeled buttons above the inspector tabs open detached panels in a drawer.

## Models

Use **Menu → Accounts** to connect providers. For server setup, see Pi's [custom models](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md) and [llama.cpp](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/llama-cpp.md) documentation.

**Menu → Model & thinking** opens Pi's selectors in **Model** and **Thinking** tabs. **Apply to session** changes the current session; **Make as default** also saves the choice for new sessions. `/model` and `/thinking` open the corresponding tab.

For sessions attached from a terminal, open picker dialogs in that terminal. Exact `/model provider/model` and `/thinking level` commands also work from the desktop.

### Speed modes

`/fast` and `/ultrafast` toggle the named mode for the agent receiving the prompt. Selecting the other mode switches to it; repeating the active command returns to regular speed. Both also accept `on` or `off`.

The **Speed** tab beside **Conversation** and **Live feed** changes the selected agent's mode directly, including subagents. Unsupported modes are disabled; a model that supports only regular speed disables the switch. Each agent has its own setting, and newly spawned agents start at regular speed.

A lightning icon beside **Effort** indicates Fast; two indicate Ultrafast. Regular speed has no icon. The selection is saved per model in the conversation and applies to the next model request without changing thinking effort. A request already in progress keeps its current mode.

| Provider                    | Fast                                                                                                               | Ultrafast                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| Anthropic API               | Claude Opus 5.5, Opus 5, and Opus 4.8                                                                              | Unavailable                                   |
| OpenAI API                  | Models listed in OpenAI's [Fast pricing table](https://developers.openai.com/api/docs/pricing?latest-pricing=fast) | GPT-6 Astra and GPT-6.1 Sol                   |
| OpenAI with ChatGPT sign-in | GPT-6 Astra, GPT-6.1 Sol, GPT-6 Sol, GPT-6 Luna, and GPT-5.6 models                                                | GPT-6 Astra and GPT-6.1 Sol on eligible plans |

These modes use higher provider rates. Cost estimates in **Tokens** use configured model prices and may omit Fast or Ultrafast premiums. Anthropic's Opus 5 and 4.8 Fast mode requires preview access; ChatGPT Ultrafast requires an eligible subscription and workspace access. Unsupported model or provider combinations report an error and keep the current mode. Custom gateways are not included.

Provider details: [Anthropic Fast mode](https://platform.claude.com/docs/en/build-with-claude/fast-mode), [OpenAI Fast mode](https://developers.openai.com/api/docs/guides/fast-mode), [OpenAI Ultrafast mode](https://developers.openai.com/api/docs/guides/ultrafast-mode), and [ChatGPT speed and plan requirements](https://learn.chatgpt.com/docs/agent-configuration/speed).

### Agent settings

**Menu → Agent settings** combines concurrency, allowed models, history retention, and the nested **Agent configurations** editor.

**Maximum concurrent agents** sets the workspace's agent limit. The default is **6**, including Main and leaving five slots for additional agents. A limit of **1** prevents additional launches and resumptions. Additional work queues when all slots are occupied. Lowering the limit lets running agents finish; the new limit applies to subsequent launches and resumptions.

The model list controls which models additional agents may use when their configuration has no explicit model. Fresh settings start with none selected. It uses the selected workspace's Pi scoped models, or the saved global scope when no workspace is selected. An empty scope shows the full model catalog. Saved choices outside the current scope remain visible as unavailable.

Agents inherit the current agent's model and reasoning level unless explicitly configured. The inherited or launch-selected model must be allowed. An explicit model in an agent configuration pins that agent type to the model, overriding this list and launch arguments. Both restrictions and pins apply across projects, including queued and resumed agents. Changes apply to subsequent agent launches and resumptions. Running agents keep their current model.

**Keep finished agents (days)** sets the inactivity period for completed, failed, and cancelled agents. The default is **7 days**, with a range of **1–365 days**. Viewing an agent's conversation, reading its result, continuing it, or using its controls resets the timer. Cleanup runs at startup, hourly, and when this setting changes. Expired transcripts, result files, and saved agent history are permanently deleted rather than archived. Active agents, including running and queued work, the Main session transcript, and the last Primary agent's history are kept. Results already delivered to Main remain in its transcript.

**Agent configurations** opens the [configuration editor](agents.md#storage-and-scopes) inside Agent settings.

For virtual models, the router's extension must also be loaded from the worker's project or global configuration.

## Environment

Open **Menu → Environment** to view or edit environment settings. Values are hidden until you choose **Show**. Values read from the machine environment appear muted and are labeled; viewing them does not save them.

Saving a value writes that variable to `environment.json`. Saved values take precedence over the machine environment. **Use environment value** deletes the saved entry and restores the environment value.

For both desktop and terminal launches, startup reads exported variables from your shell's startup files, including `.zshrc` for Zsh and login and interactive startup files for Bash. Windows loads user and system environment variables and PowerShell profile settings, preserving inherited launch values and adding missing system and user `Path` entries. Changes to tool credentials apply to subsequent requests; changes to shell startup files or the machine environment require restarting the app.

The settings file is stored at:

- macOS: `~/Library/Application Support/VarisDev/environment.json`
- Windows: `%LOCALAPPDATA%/VarisDev/environment.json`
- Linux: `$XDG_CONFIG_HOME/varisdev/environment.json`, or `~/.config/varisdev/environment.json`

## Desktop storage

| Platform | Default directory                                         |
| -------- | --------------------------------------------------------- |
| macOS    | `~/Library/Application Support/VarisDev/`                 |
| Windows  | `%LOCALAPPDATA%/VarisDev/`                                |
| Linux    | `$XDG_DATA_HOME/varisdev/`, or `~/.local/share/varisdev/` |

`VARISDEV_DATA_DIR` overrides this directory. It holds desktop preferences, logs, and downloaded application updates.

## macOS launcher

Use `varisdev app install` to reinstall the launcher in `~/Applications`.

Finder launches load exported variables from `.zshrc` at startup. Saved [environment settings](#environment) take precedence.

## CLI

`varisdev --help` lists VarisDev commands. `varisdev run` accepts Pi's [terminal automation options](https://github.com/earendil-works/pi/tree/main/packages/coding-agent#cli-reference). For application updates, see [Updates](installation.md#updates).

On Linux, including WSLg, use `varisdev --ozone-platform=x11` or `varisdev --ozone-platform=wayland` to select the display backend for that launch. Both accept a project folder or `--overview`; omitting the option uses Electron's default. Fully quit the app before switching backends.
