# Claude Swarm Visualizer

Watch Claude Code agents work in a side pane. See which agents are running, how a workflow splits into stages, and which folders and tools each agent touches. Replay a session with the chats it started, or explore activity across projects on a map and calendar.

## Try it in one session

Use a Claude Code build that supports mods and UI panes. The mod tests run on Claude Code 2.1.351. No npm install or build step is needed.

```sh
git clone https://github.com/rossxo-m/claude-swarm-visualizer.git
cd claude-swarm-visualizer
claude --plugin-dir .
```

To work in another project, launch Claude from that project with the absolute path to the cloned directory after `--plugin-dir`. This loads the plugin for that session only.

| Command | What opens |
| --- | --- |
| `/swarm` | The live agent map |
| `/swarm replay` | A replay of the current chat |
| `/swarm chats` | Searchable sessions filtered by tool, machine, or account |
| `/swarm history` | A project map and activity calendar |

The `open` setting defaults to `always`. Choose `agents` to wait for the first agent or `command` to open the pane manually.

## History and privacy

Live view works without an index. **Opening Chats or History automatically queues an index if it is missing or over 20 minutes old.** Replay also runs the indexer. The pane needs `python3` on your path for these features. Install `zstd` to read compressed Codex rollouts.

The indexer reads local records across accounts and projects, including Claude Code transcripts and desktop session records, Codex sessions and local databases, Cursor agent transcripts, and Antigravity conversations. It leaves the source records in place. To build or refresh the local index manually, run this from the clone.

```sh
python3 -I scripts/index_history.py --local-only
```

Keep `~/.claude/swarm-visualizer/` private. Its JSON index, replay files, and cache can contain prompt excerpts, session IDs, account labels, hostnames, paths, and tool activity. Filtering the view does not limit collection.

Two optional integrations are disabled by default.

- **SSH history** runs the indexer on a trusted host and copies its index and changed replay files back. Use `--remote HOST` instead of `--local-only` for a single pull. A `remotes` list in the index directory’s `config.json` enables pulls on future full refreshes.
- **ControlCenter** stays off unless you set `controlCenter` to a loopback HTTP(S) origin. This adds a dashboard link containing the session ID. If `~/.controlcenter` exists, the plugin also writes the selected session ID and timestamp to `~/.controlcenter/swarm/selection.json`.

## Development

Run these from the repository root. The tests use fixtures and require no personal transcripts or remote hosts.

```sh
claude plugin validate .
claude plugin test .
python3 -m unittest scripts/test_index_history.py
```

The pane lives in [hooks/](hooks/), the indexer in [scripts/](scripts/), and the plugin’s state declarations in [types/index.d.ts](types/index.d.ts). Claude’s generated host types are excluded.

[MIT license](LICENSE)
