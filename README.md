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

### [usage-timeline](./plugins/usage-timeline)

Live web dashboard of your Claude Code token usage: the current 5-hour window prompt by prompt, plus a 30-day trend by model and project. Built from Claude Code's own transcripts, so it works in the terminal and in the desktop app.

- **Current 5h window** — percent of the 5-hour limit, a projection to when your rate crosses it, prompt markers sized by the share each one ate
- **Per-prompt cost** — what each prompt took out of the 5h and weekly limits, plus input, cache writes (5m vs 1h), cache reads, output, thinking, per model
- **Subagent tokens** folded into the prompt that spawned them
- **30-day daily trend** stacked by model or grouped by project
- **Official quota percentages** (5h, weekly, per-model, credits) when snapshotted, with the sample's age shown
- **Local-only** — loopback server, no settings changes, no data leaves your machine

```
/plugin install usage-timeline@blaze-claude-plugins
```

→ Full docs: [`plugins/usage-timeline/README.md`](./plugins/usage-timeline/README.md)

## Contributing / feedback

Bug reports, ideas, and PRs welcome at [github.com/BlazeMV/blaze-claude-plugins/issues](https://github.com/BlazeMV/blaze-claude-plugins/issues).

## License

MIT — see [LICENSE](./LICENSE).
