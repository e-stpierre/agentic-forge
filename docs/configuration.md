# Configuration

Agentic Forge uses a 3-layer configuration system. Values merge in order: **built-in defaults -> global config -> local config**. Local values always win.

## Config Files

| Scope  | Location                                    |
| ------ | ------------------------------------------- |
| Global | `<global-dir>/config.json` (see `af paths`) |
| Local  | `<project>/agentic/config.json`             |

Use `af configure` to view the current merged configuration.

## Managing Configuration

```bash
# View the full merged config
af configure

# Get a specific value (dot notation)
af config get defaults.model

# Set a value globally
af config set defaults.model opus --global

# Set a value locally (project-specific)
af config set outputDirectory local --local
```

## All Configuration Options

### outputDirectory

Where workflow outputs are stored.

| Value      | Description                                           |
| ---------- | ----------------------------------------------------- |
| `"global"` | Store in global directory under a project-slug folder |
| `"local"`  | Store in `<project>/agentic/outputs/`                 |

**Default**: `"global"`

### logging

Controls workflow execution logging.

| Key               | Type    | Default   | Description                                 |
| ----------------- | ------- | --------- | ------------------------------------------- |
| `logging.enabled` | boolean | `true`    | Enable or disable logging                   |
| `logging.level`   | string  | `"Error"` | Verbosity: `Error`, `Warn`, `Info`, `Debug` |

### worktree

Default worktree settings applied when a workflow enables worktree isolation. Individual workflows can override these via `settings.worktree`.

| Key                  | Type   | Default        | Description                                                                        |
| -------------------- | ------ | -------------- | ---------------------------------------------------------------------------------- |
| `worktree.location`  | string | `"sibling"`    | Where to create worktrees: `"sibling"`, `"nested"`, or `"absolute"`                |
| `worktree.directory` | string | `null`         | Base directory for `"absolute"` location mode (required when location is absolute) |
| `worktree.cleanup`   | string | `"on-success"` | When to remove worktrees: `"on-success"`, `"on-complete"`, or `"manual"`           |

**Location modes:**

| Value        | Worktree path                                 | Notes                      |
| ------------ | --------------------------------------------- | -------------------------- |
| `"sibling"`  | `../.worktrees/{repo}-{workflow}-{step}-{id}` | Default; avoids long paths |
| `"nested"`   | `.worktrees/agentic-{workflow}-{step}-{id}`   | Inside the repository      |
| `"absolute"` | `{directory}/{repo}-{workflow}-{step}-{id}`   | `directory` must be set    |

**Cleanup policies:**

| Value           | Behavior                                            |
| --------------- | --------------------------------------------------- |
| `"on-success"`  | Remove worktree on success; preserve on failure     |
| `"on-complete"` | Always remove worktree after workflow finishes      |
| `"manual"`      | Never remove automatically; log path for inspection |

### defaults

Default values for workflow execution.

| Key                       | Type    | Default    | Description                                  |
| ------------------------- | ------- | ---------- | -------------------------------------------- |
| `defaults.runtime`        | string  | `"claude"` | Default runtime: `"claude"` or `"codex"`     |
| `defaults.maxRetry`       | number  | `3`        | Maximum retries for failed steps             |
| `defaults.trackProgress`  | boolean | `true`     | Track workflow progress                      |
| `defaults.terminalOutput` | string  | `"base"`   | Terminal output granularity: `base` or `all` |

> **Removed:** `defaults.timeoutMinutes` is ignored. It was never enforced, yet older releases wrote `"timeoutMinutes": 60` into every global `config.json`; you can delete that key. Timeouts are now opt-in and set in the workflow with `timeout-minutes` (see [Timeouts](workflows.md#timeouts)).

### claude

Claude runtime configuration.

| Key            | Type   | Default    | Description          |
| -------------- | ------ | ---------- | -------------------- |
| `claude.model` | string | `"sonnet"` | Default Claude model |

Prefer the version-agnostic aliases (`haiku`, `sonnet`, `opus`, `fable`) so the value tracks the latest model in that family. Pinned IDs such as `claude-opus-5` also work but must be updated by hand.

### codex

Codex runtime configuration. Only applies when using the `codex` runtime.

| Key             | Type   | Default             | Description                                                              |
| --------------- | ------ | ------------------- | ------------------------------------------------------------------------ |
| `codex.model`   | string | _unset_             | Default Codex model. Unset means no `--model` flag is passed             |
| `codex.sandbox` | string | `"workspace-write"` | Sandbox mode: `"read-only"`, `"workspace-write"`, `"danger-full-access"` |

Codex CLI has no version-agnostic aliases, so Agentic Forge pins no default model. When `codex.model` is unset, the `--model` flag is omitted and Codex CLI uses its own configured default. Set it only when you need a specific model ID (for example `gpt-5.3-codex`); see [Coding Agents](coding-agents.md#codex).

On native Windows, Codex also applies its Windows OS sandbox. When `codex.sandbox` is `"workspace-write"`, Agentic Forge passes workflow output directories through both `--add-dir` and `sandbox_workspace_write.writable_roots` so Codex can write global outputs without leaving `workspace-write`. If your Windows sandbox still denies those writes, set `outputDirectory` to `"local"` to keep outputs inside the workspace, or explicitly set `bypass-permissions: true` only for workflows where you accept Codex's `danger-full-access` mode.

> **Backward compatibility:** `defaults.model` is still honored as a fallback for the `claude` runtime only, since it predates per-runtime keys and always held a Claude alias. Other runtimes ignore it and fall back to their own key (`codex.model`). Per-runtime keys always take priority.
>
> **Upgrading:** if an earlier release wrote `codex.model` into your `config.json`, that value still applies and overrides the new CLI-selected default. Delete the `codex.model` key from your global or local `config.json` to let Codex CLI choose its own model.

### execution

Controls parallel execution behavior.

| Key                                | Type   | Default | Description                                  |
| ---------------------------------- | ------ | ------- | -------------------------------------------- |
| `execution.maxWorkers`             | number | `4`     | Maximum parallel workers                     |
| `execution.pollingIntervalSeconds` | number | `5`     | Polling interval for status checks (seconds) |

### usageLimit

What to do when the coding agent reports a usage limit, such as the Claude 5-hour or weekly limit, or the Codex usage limit.

| Key                              | Type             | Default | Description                                                                                               |
| -------------------------------- | ---------------- | ------- | --------------------------------------------------------------------------------------------------------- |
| `usageLimit.wait`                | boolean          | `true`  | Wait for the limit to reset, then run the same call again                                                 |
| `usageLimit.maxWaitMinutes`      | number or `null` | `360`   | Longest wait; a later reset stops the workflow instead. `null`: wait for any reset, a weekly one included |
| `usageLimit.bufferMinutes`       | number           | `5`     | Minutes added after the reset time, so the call starts after the reset                                    |
| `usageLimit.fallbackWaitMinutes` | number           | `30`    | Wait used when the reset time cannot be read from the agent's message                                     |

How it works:

- af reads the limit and its reset time from the agent's output (the `resetsAt` timestamp, or messages such as `resets 2:30am (America/Toronto)` or `try again in 2 hours`)
- It logs and prints the resume time, sleeps until the reset plus `bufferMinutes`, then runs the same call again. The wait does not count as a retry or a ralph iteration
- The call that runs again starts in a fresh session, with a note before its prompt: when the earlier run stopped, when this one started, and that the time between was idle. The agent continues from the working tree instead of starting over, and a tool it resumes can leave the idle gap out of its own time budget
- When the reset is further away than `maxWaitMinutes` (typically a weekly limit), past the workflow timeout, or when `wait` is `false`, the workflow stops with the reset time in its error. Run `af resume <workflow-id>` after the reset to continue: a ralph loop resumes at the iteration the limit stopped, with the same interruption note before its prompt. To wait out a weekly limit unattended instead, set `maxWaitMinutes` to `null` (`af config set usageLimit.maxWaitMinutes null`)
- After three waits in a row that do not clear the limit, the workflow stops
- Interrupting a wait with Ctrl+C is safe: `af resume <workflow-id>` continues from the same step

## Example: Local Opus Configuration

A project-local configuration that uses Opus as the default model, increases parallelism, stores outputs locally, enables verbose logging, and waits up to 8 hours for a usage limit to reset:

```json
{
  "outputDirectory": "local",
  "logging": {
    "enabled": true,
    "level": "Info"
  },
  "claude": {
    "model": "opus"
  },
  "defaults": {
    "maxRetry": 5,
    "terminalOutput": "all"
  },
  "execution": {
    "maxWorkers": 6
  },
  "usageLimit": {
    "maxWaitMinutes": 480
  }
}
```

Apply these settings one at a time with the CLI:

```bash
af config set outputDirectory local --local
af config set logging.level Info --local
af config set claude.model opus --local
af config set defaults.maxRetry 5 --local
af config set defaults.terminalOutput all --local
af config set execution.maxWorkers 6 --local
af config set usageLimit.maxWaitMinutes 480 --local
```

## Example: Codex as Default Runtime

Use Codex CLI as the default runtime for all workflows in a project:

```json
{
  "defaults": {
    "runtime": "codex"
  },
  "codex": {
    "sandbox": "workspace-write"
  }
}
```

```bash
af config set defaults.runtime codex --local
af config set codex.sandbox workspace-write --local
```

To override for a single run without changing config:

```bash
af run my-workflow --runtime codex
```

## Config Layering

Configuration merges recursively. You only need to specify the keys you want to override. For example, a local config with just:

```json
{
  "defaults": {
    "model": "opus"
  }
}
```

inherits all other values from the global config and built-in defaults. Only `defaults.model` is overridden.
