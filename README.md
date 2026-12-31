# Claude Swarm Visualizer

Watch Claude Code agents work in a side pane. See which agents are running, how a workflow splits into stages, and which folders and tools each agent touches. Replay a session with the chats it started, or explore activity across projects on a map and calendar.

This is an unofficial project. It is not made or endorsed by Anthropic, OpenAI, Google, or Cursor.

## What you need

- Claude Code 2.1.332 or later. From 2.1.323 on, Claude Code checks this when it installs, updates or loads the plugin. An older one, or one that loads the plugin from a local folder, may show a blank pane instead.
- The Claude desktop app for History and replays, which are pictures. In a terminal the pane shows the live agents and the chat list as text.
- Python 3 for Chats, History, and replays (`python3`, `python`, or `py -3` on your path). Install `zstd` as well to read compressed Codex rollouts.

## Install

```sh
claude plugin marketplace add rossxo-m/claude-swarm-visualizer
claude plugin install swarm-visualizer@claude-swarm-visualizer
```

A plugin installed this way also loads in the desktop app’s local sessions. To update, run these and restart Claude Code.

```sh
claude plugin marketplace update claude-swarm-visualizer
claude plugin update swarm-visualizer@claude-swarm-visualizer
```

To remove it, run these. The index stays until you [delete it](#how-long-it-is-kept-and-how-to-delete-it).

```sh
claude plugin uninstall swarm-visualizer@claude-swarm-visualizer
claude plugin marketplace remove claude-swarm-visualizer
```

## Try it in one session

No npm install or build step is needed.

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

While the pane has focus in a replay or History, `p` plays or pauses, and `j` and `l` step back and forward.

The `open` setting defaults to `always`. Choose `agents` to wait for the first agent or `command` to open the pane manually.

## History and privacy

Live view works without an index. **Opening Chats or History automatically queues an index if it is missing or over 20 minutes old.** Replay also runs the indexer.

The indexer reads local records across accounts and projects, including Claude Code transcripts and desktop session records, Codex sessions and local databases, Cursor agent transcripts, and Antigravity conversations. It also reads the desktop app’s `claude_desktop_config.json` for the names of sidebar sections and pinned chats, and Cursor’s `cli-config.json` for the model name. It changes none of these, though SQLite may leave its own `-shm` and `-wal` files beside a database it opens. Transcripts in a folder set by `CLAUDE_CONFIG_DIR` are read too, and the folder is remembered. To build or refresh the local index manually, run this from the clone.

```sh
python3 -I scripts/index_history.py --local-only
```

### What the index keeps

The index lives in `~/.claude/swarm-visualizer/`. It holds chat titles, the start of prompts and agent tasks, call descriptions, search text, URLs, file and folder names, session IDs, account labels, the desktop app’s account and organization IDs, hostnames, and the names and times of tool calls. For Codex, Cursor, and Antigravity it also holds the name of the program each shell command ran. File contents, tool results, and whole commands are not kept. Filtering the view does not limit collection.

- **Credentials.** A URL is stored without its user name, password, query, and fragment. A command’s leading `KEY=value` words are skipped. This is not a secret scanner: a secret in a prompt, a title, a description, search text, or the path of a URL is kept if it falls in the part that is stored. So is part of a password that contains an unescaped `/`.
- **Access.** On macOS and Linux the folder is readable only by your account (folders `0700`, files `0600`), and each run tightens anything an older version left open. On Windows it takes the permissions of your user folder. Keep it out of shared folders and public backups.

### How long it is kept, and how to delete it

A replay is kept as long as its chat. To remove one, delete the chat in the tool that made it and select **Refresh** in Chats. A full refresh removes the replays of chats that are gone, along with their copies from other machines. If every chat of a tool or account, here or on another machine, disappears at once, their replays are kept for a day in case the folder is only out of reach. If you take a machine out of `remotes`, or pulled it once with `--remote`, the next full refresh removes its copy.

Some tools delete old chats by themselves. Claude Code removes transcripts after `cleanupPeriodDays`, 30 days unless you change it, and their replays go with them.

A refresh keeps every old replay when it cannot be sure a chat is gone: a folder or database could not be read, a chat failed to index, compressed Codex rollouts were found without `zstd`, or a remote did not answer in full. Chats then says how many it kept and why. Replaying one chat never deletes anything.

To delete the whole index at once, close the pane and run this. It keeps `config.json`.

```sh
cd ~/.claude/swarm-visualizer && rm -rf replay remote sessions.json cache.json export.json
```

The next refresh rebuilds the index from the chats that still exist. A machine you pull from has an index of its own in the same place, so delete it there too.

Two optional integrations are disabled by default.

- **SSH history** runs the indexer on a trusted host, which writes an index there, and copies that machine's own rows and changed replay files back. A large first copy may take several refreshes; Chats says how many chats are to come. Use `--remote HOST` instead of `--local-only` for a single pull. A `remotes` list in the index directory’s `config.json` enables pulls on future full refreshes.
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
