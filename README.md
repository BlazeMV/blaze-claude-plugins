# blaze-claude-plugins

A [Claude Code](https://www.anthropic.com/claude-code) plugin marketplace by [BlazeMV](https://github.com/BlazeMV).

## Install the marketplace

In Claude Code:

```
/plugin marketplace add BlazeMV/blaze-claude-plugins
```

Then install any plugin from the list below:

```
/plugin install <plugin-name>@blaze-claude-plugins
```

Restart Claude Code (or `/reload-plugins`) after installing.

## Plugins

### [claude-timeline](./plugins/claude-timeline)

Live web dashboard of your Claude Code token usage: the current 5-hour window prompt by prompt, plus a 30-day trend by model and project. Built from Claude Code's own transcripts, so it works in the terminal and in the desktop app.

- **Current 5h window** — cumulative tokens, prompt markers sized by spend, agent share
- **Per-prompt breakdown** — input, cache writes (5m vs 1h), cache reads, output, thinking, per model
- **Subagent tokens** folded into the prompt that spawned them
- **30-day daily trend** stacked by model or grouped by project
- **Official quota percentages** (5h, weekly, per-model, credits) when snapshotted, with the sample's age shown
- **Local-only** — loopback server, no settings changes, no data leaves your machine

```
/plugin install claude-timeline@blaze-claude-plugins
```

→ Full docs: [`plugins/claude-timeline/README.md`](./plugins/claude-timeline/README.md)

## Contributing / feedback

Bug reports, ideas, and PRs welcome at [github.com/BlazeMV/blaze-claude-plugins/issues](https://github.com/BlazeMV/blaze-claude-plugins/issues).

## License

MIT — see [LICENSE](./LICENSE).
