# Changelog

## 0.5.2 (2026-12-31)

What the pane says about how agents ended.

- A replay says how each Claude agent ended: Done, Failed or Stopped, read from
  what the chat that started it was told, its workflow's journal, or its own
  last row. An answer handed over through a call counts once the call came back
  without an error. With no word of it the replay says Unknown, never Done. Older
  transcripts give no reason with an answer: there, a last row that is an
  answer counts as Done. A crowd's
  groups count failed and stopped agents apart from those done.
- Paused before an agent ends, a replay no longer colours it by how it will end.
- The live pane, its summary, its minimised form and the picture's description
  share one count: running, waiting, idle, failed, stopped, done, ended
  (another chat, whose outcome is not known), unknown.
  Failed agents come first under Finished, and in the picture an idle agent no
  longer looks finished.
- Rows too tight for a status line carry a status mark. A reviewer's mark is an
  eye: the old tick read as a pass.
- A workflow agent that ends on an API error or a refusal shows as Failed.
- A finished agent's run time no longer jumps back to its last tool call.
- Notices that a task ended no longer count as prompts in older transcripts.
- A run that is stopped goes on from where it was, instead of starting again.
- A value of an unexpected kind in a transcript, a desktop record, a pulled
  index, the cache or `config.json` costs that value or row, not the whole run.
  A chat that can no longer be read stays in the list as it was. Chats says
  what could not be read.
- Losing `cache.json` no longer makes a folder that is not read this time pass
  for a deleted one.
- A chat made with `/branch` counts only its own work and is tied to the chat it
  came from. (One made with `--fork-session` carries no mark of it, and still
  counts what it copied.)
- A workflow's agents start when they began, not when the request was typed.
- `CLAUDE_CONFIG_DIR` is read, and its folder remembered.
- A run for another machine, or with `--local-only`, keeps the chats this one
  pulled from others. A pull has size limits, takes only the files it asked for,
  goes on where the last one stopped, and Chats says how many are to come and
  which are too big to. A machine lists only its own chats, and cannot stand in
  for one that is here.
- A pasted page in a Cursor message no longer holds up the run.
- Pictures stay within what the app can draw, however many agents, folders or
  years they hold, and a picture that would not no longer takes the pane's
  buttons with it. The calendar covers the newest five years.
- History opens faster with many folders: placing them does a small part of the
  work it did, for the same map. The live map is quicker with large workflows.
- Colour codes and other control characters in a title no longer blank Chats.
  Names are cut by the room they take, between whole characters.
- Folder names beside a disc no longer run across it. In the light theme,
  coloured words are dark enough to read. With Reduce Motion on, the history map
  holds its final framing.
- With the ControlCenter option on, a session reports itself when a person
  prompts, presses a tab or opens a replay in it, not when its pane is redrawn.
- The repository is its own plugin marketplace: the README has the commands to
  install, update and remove it, what it needs, and all it reads.
- Claude Code 2.1.332 or later is required. From 2.1.323 on it checks this when
  it installs, updates or loads the plugin; an older one, or a local folder, may
  still draw a blank pane.
- After `/clear`, the old chat's agents no longer appear in the new one. An agent
  with several calls running shows the one still going, not Thinking.
- A prompt with a pasted picture is on the timeline and titles its chat.
- The indexer runs with `python` or `py -3` where there is no `python3`, and a
  run that dies without a word says so. A reload during one no longer leaves
  "Updating the index…" standing.
- Replay and Open buttons are named for their chat.
- Index VERSION 17: every machine reindexes once, as after 0.5.1. Going from
  0.5.0 straight to this version costs one reindex, not two.

## 0.5.1 (2026-12-31)

Privacy fixes for the history index.

- The index is private to your account on macOS and Linux: folders are created
  0700 and files 0600, copies pulled from remotes included. Each run tightens
  what an earlier version left readable.
- URLs are kept without their user info, query and fragment, in the index and
  in the pane. The program name kept for a Codex, Cursor or Antigravity command
  skips leading KEY=value words, and is left out when it cannot be told apart.
- Replays of deleted chats are removed after a full run that read everything,
  and so are their copies from remotes and the copy of a machine no longer
  pulled from. Nothing is removed when a source could not be read, a chat
  failed to index, a remote pull fell short, or only one chat was indexed, nor
  for a day after every chat of a tool or account goes at once; Chats says what
  was kept and why. Tools that delete old chats themselves, as Claude Code does
  after 30 days by default, now take their replays with them.
- Codex chats are found when only `archived_sessions` is left, and through a
  linked folder, so that neither is taken for deleted.
- Chat ids are checked in full before they name a file or open a database.
- Index VERSION 16: every machine, remotes included, reindexes once, so replays
  written by an earlier version are replaced. The first refresh takes as long
  as a first index. A replay that is kept without being indexed again, such as
  a copy from a machine that cannot be reached, keeps its old text until then.
- Replaying one chat no longer replaces the full list or marks it as updated,
  which an index version change would have caused. A full refresh follows when
  one is due.
- README: what the index keeps, for how long, and how to delete it.

## 0.5.0 (2026-11-29)

Merged the Mac 0.3.0 line with the PC 0.4.0 line. Both lines grew from 0.2.0
on two machines, with some features copied across by hand; where the two held
copies of one feature they are now one.

### From the PC 0.4.0 line
- Live map: workflow runs drawn as stages, each run a row named by its script,
  its stages under it with done counts; finished runs and stages fold into a
  strip of status dots; rows ordered by start time, finished agents short and
  quiet; past 40 rows the biggest stages fold, then finished agents gather.
  The map scales with the swarm and the pane's width.
- Accounts, sidebar sections, pins, the desktop app's chat state (archived,
  blocked and what it needs, ready for review), side chats, nesting depth and
  continued work, in the index and in the list, replays and history; Every
  account / Every section filters.
- CLI account folders named from config.json "accounts"; remote rows take this
  machine's account names.
- History map: discs grouped by sidebar section on request, section discs
  boldly rimmed; cross-account ties kept under filters, and the legend counts
  links that leave the view; continuations drawn as green dashed ties.
- Windows: the history index keeps refreshing when the pane holds a replay
  open (per-process temp file, retried replace, a locked replay skipped).
- Pulling Mac and Linux remotes from a Windows host (python3 then python,
  POSIX-quoted tar paths).
- An auto-open refused for want of a surface asks again on the next attach.

### From the Mac 0.3.0 line
- Everything listed under 0.3.0 below: history for every tool and machine,
  the size-budgeted map, the Activity look, agent colours by role or model,
  effort beside the model, pane-fitted lists and tiles, packed replay
  timelines, faster one-chat replays, remote back-off, the indexer caches,
  and the UI audit fixes.

### Merge notes
- Index VERSION 15 (both lines had shipped different VERSION 14 indexes), so
  every machine reindexes once.
- The desktop-record cache now keeps everything the PC line reads from a
  record (hand-off, state, side chat); account names, sections and pins are
  still read fresh each run.
- The live tree uses the role-or-model colours for workflow agents.
- History legend: the Mac line's short form, with sections and continued
  work added. Folder names: the Mac rule (at most 14, biggest first, clear of
  other discs) with a section's longer name room.
- Chat rows: day headings and the agent count beside Replay (Mac), with
  pinned, account, section, state, nesting and continued work (PC).

## 0.3.0 (2026-11-29)

### History
- An **Activity** look beside the folder map: chats per week for the six busiest
  folders as a streamgraph (every other folder in one grey band), and chats per
  day as a calendar underneath, shaded by quartile, the playhead's day outlined.
  It plays with the map's controls and keeps one picture while it plays.
- The map and the activity picture are drawn from the stored playhead, not the
  clock, so a playing picture no longer flashes or restarts its animation on a
  redraw.
- The map covers every tool (Claude, Codex, Antigravity, Cursor) on every
  machine, with tool shapes (Codex square, Antigravity diamond, Cursor
  triangle) and a tool filter.
- It fits the pane's picture limit: detail drops first, then a crowded
  folder's oldest chats fold into a shaded core, and ties fill the room left
  (forks first, then started and messaged in turn; several ties between two
  folders become one thicker arc).
- Message ties are no longer crowded out by started ties; a fork that also
  names its starter draws as a fork; cross-tool messages count once a pair.
- At most 14 folder names, biggest first and never over another folder's disc,
  and a ranked "Busiest folders so far" list.

### Replays
- Timelines pack agents in start order with as many rows as agents run at once
  (21 to 60, lanes thinning to keep the plot's height), so merged families and
  big crowds no longer pile bars onto shared rows. Only sub-pixel bars inside
  another bar are dropped. On a 949-agent chat, overlapping lanes went from
  592 to 24.
- A crowd's picture spends half its room on tool-call streaks instead of
  not-yet-started agents: at 10% into a 1,054-agent chat, streaks went from 8
  to 215, and pictures that used to drop to the lowest detail now fit in full.
- The timeline dates its labels when a chat crosses midnight.
- A group with nothing started shows its size, not "0 done".

### Live pane and chats
- Agents coloured by role or model: generic types (workflow, default, agent,
  general-purpose) take the role their description names, else their model
  family, on fixed hues. One-colour chats dropped from 342 to 149 of 839.
- Each agent's reasoning effort shows beside its model, live and in replays.
- Place tiles, recent tool calls and chat pages size to the pane's rows and
  columns and scroll past them, instead of fixed counts.
- Chats are grouped under day headings; this machine goes unnamed; the agent
  count sits beside Replay. Replay and history controls fit one row.
- A finished subagent the engine drops from its list stays on the pane, done.

### Indexer (index version 14)
- Records each agent's reasoning effort: the last one its requests carried,
  else the one its definition set.
- Remembers what it read: desktop session records (4.4 s to 0.02 s a run),
  plain Codex rollout headers (0.6 s to 0.04 s) and each replay's folder
  (0.3 s to 0.03 s).
- A remote whose pull failed is left alone for 5 minutes, doubling per failure
  up to 30, instead of costing every full run the 240 s budget. A one-chat run
  ("Replay this chat") never waits on a remote.
- Covers Codex compressed and archived chats, Antigravity and Cursor, Mac and
  PC; Windows Cursor folders resolve from their drive.

## 0.2.0 (2026-11-20)
- Moved out of its authoring session's mods folder into its own repository.
