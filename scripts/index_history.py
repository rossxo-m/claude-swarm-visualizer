#!/usr/bin/env python3
"""Condense local agent transcripts into small swarm-replay files.

Reads, on this machine:

  ~/.claude*/projects/<project>/<session>.jsonl
                          Claude Code transcripts in every account folder
                          (~/.claude, ~/.claude-<account>), each with its
                          subagent transcripts. Folders that point at the
                          same place are read once. A folder CLAUDE_CONFIG_DIR
                          names is read too, and remembered for later runs.
  claude-code-sessions    the Claude desktop app's record of each chat (its
                          title, and the chat that started or forked it), and
                          claude_desktop_config.json beside it, for the
                          sidebar's sections and pins:
                          ~/Library/Application Support/Claude*/ on macOS,
                          %APPDATA%/Claude*/ on Windows.
  ~/.codex*/sessions, archived_sessions
                          Codex rollouts. A chat is a root thread; the
                          threads it spawned (sub-agents, recursively) are
                          agents in its replay; an auto-review thread is one
                          'auto_review' event on the thread it reviewed.
                          state_5.sqlite gives titles and the spawn tree; it
                          is opened read-only, and when it is missing or
                          locked the rollout headers are used instead.
  ~/.gemini/antigravity, ~/.gemini/antigravity-cli
                          Antigravity summaries and conversation databases
  ~/.cursor/projects      Cursor agent transcripts and subagent files, and
                          ~/.cursor/cli-config.json for the model's name

and, with --remote <ssh-host> (repeatable) or "remotes" in the output
folder's config.json, runs this same script on each of those machines over
ssh in --local-only mode, pulls what changed of its index into
remote/<host>/ and merges it. A remote that fails keeps its last copy, and what
one pull does not bring (it has a time and a size limit) comes with the next.
The run leaves an index on that machine as well, of its own chats and those it
had pulled from others itself.

Writes under the output folder (~/.claude/swarm-visualizer):

  sessions.json           one summary row per chat, newest first, plus the
                          machines it covers ("hosts") and the folders and
                          tools its chats came from ("sources")
  replay/<chat>.json      that chat's agents and tool calls on a timeline
  cache.json              what was read last time, so unchanged chats are
                          skipped and unchanged desktop records, rollout
                          headers and replay folders are not read again. Saved
                          every few seconds, so a run that is stopped goes on
                          from there the next time
  export.json             this machine's own rows, for one that pulls from it
  remote/<host>/          the last copy pulled from each remote, and
                          health.json: its failed pulls in a row

What it keeps in words, each cut short: titles, the start of prompts and
agents' tasks, call descriptions, search text, file and folder names, the name
of the program a Codex, Cursor or Antigravity command ran, and URLs. A URL
loses its user info, query and fragment, and a command its leading KEY=value
words; a secret typed anywhere else in that text is kept as it stands. File
contents, tool results and whole commands are not kept. The cache also holds the
paths of what was read, the desktop app's chat ids, titles and starters, and in
those paths its account and organization ids.

On macOS and Linux every folder it makes is 0700 and every file 0600, and each
run closes any an older version left open. On Windows they take the rules of
the folder they are in.

A replay lasts as long as its chat. A full run that read everything removes the
replays, and the copies pulled from remotes, of chats that are gone, and the
copy of a machine it no longer pulls from. It removes nothing when a folder or
database could not be read, a chat failed to index, a remote did not answer in
full, or it was asked for one chat (--session) or one folder (--projects), nor
for a day after every chat of a tool or account goes at once. With --local-only
the copies from remotes are left alone. Only files this script wrote, inside
the output folder and not through a link, are ever removed.

Standard library only, and runs on macOS, Linux and Windows. No source is
changed; SQLite may leave its own -shm and -wal files beside a database it
opens to read. Nothing is sent anywhere except the ssh runs named above.
"""
import calendar
import datetime
import glob
import io
import json
import math
import os
import re
import shlex
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time

try:
    from urllib.request import pathname2url
except ImportError:  # pragma: no cover
    pathname2url = None

VERSION = 17
MAX_EVENTS = 6000
TS_RE = re.compile(rb'"timestamp":"([0-9T:\.\-]+)Z"')
SKIP_PREFIXES = (b'{"type":"api-request', b'{"type":"queue-operation', b'{"type":"file-history',
                 b'{"type":"atis-latch', b'{"type":"bridge-session', b'{"type":"tools-used')
IS_WINDOWS = os.name == 'nt'
HOST = (socket.gethostname() or 'localhost').split('.')[0]
UUID_RE = re.compile(r'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$')
SAFE_ID = re.compile(r'[A-Za-z0-9_-]+')
REMOTE_BUDGET = 240.0
# After a failed pull a remote is left alone for a while, doubling with each
# failure in a row: a dead machine cost every full run the whole budget.
BACKOFF_FIRST = 5 * 60.0
BACKOFF_MOST = 30 * 60.0
# The most one pull takes from a remote, whatever it sends: one replay (they
# stay far below it), its index, and all of it. The rest comes next time.
MAX_PULL_REPLAY = 64 << 20
MAX_PULL_INDEX = 256 << 20
MAX_PULL = 2 << 30
# And of what its run prints: a line of JSON with every chat's id and size.
MAX_SAID = 64 << 20
# How often a run saves what it has read so far, in seconds.
SAVE_EVERY = 5.0
# A big index takes a moment to write: at most one part in this many of the run.
SAVE_SHARE = 20
# What this run could not read, and the ids it refused. Filled as it goes.
# Anything in UNREAD keeps every old replay: a chat that was not seen may
# still be there.
UNREAD = []
REFUSED = []


def safe_id(rid):
    """Whether a chat id may name a file: the whole of it, not only its start."""
    return isinstance(rid, str) and SAFE_ID.fullmatch(rid) is not None


def refuse_id(rid, where):
    """A chat id that could name a file somewhere else: left out, and said so."""
    REFUSED.append(where)
    say('skip %s chat: unsafe id %s' % (where, clip(ascii(rid), 60)))


def time_or_none(ms):
    """Epoch milliseconds between 1970 and the last year a calendar has, or None."""
    return ms if isinstance(ms, (int, float)) and not isinstance(ms, bool) and 0 < ms < 253e12 else None


def ts_ms(text):
    """ISO-8601 UTC text to epoch milliseconds, or None."""
    try:
        if text.endswith('Z'):
            text = text[:-1]
        head, _, frac = text.partition('.')
        frac = (frac + '000')[:3]
        return time_or_none(calendar.timegm(time.strptime(head, '%Y-%m-%dT%H:%M:%S')) * 1000 + int(frac))
    except Exception:
        return None


MENTION_RE = re.compile(r'@"[^"]*"|@\S+|\[Image[^\]]*\]|<[^>]{1,80}>')


def clean_title(text):
    """A first prompt as a title: file mentions and markup dropped."""
    # URLs first: dropping '@host' would leave the user info before it.
    text = ' '.join(MENTION_RE.sub(' ', strip_urls(tidy(text or ''))).split())
    return text if len(text) >= 3 else ''


def local_day(ms):
    """Days since 1970-01-01 of the local calendar date that holds `ms`."""
    return datetime.date.fromtimestamp(ms / 1000).toordinal() - 719163


# What may follow '://' as a machine's name. Anything else there means the URL
# was not understood, and none of it is kept.
URL_HOST_RE = re.compile(r'(?:\[[0-9A-Fa-f:.]*\]|[\w.-]*)(?::[0-9]*)?')
# To the next space, by one list of spaces for Python and JavaScript.
URL_REST_RE = re.compile(r'://[^\s\x1c-\x1f\x85\ufeff]*')
URL_END_RE = re.compile(r'[?#]')


def url_rest(rest):
    """What follows a URL's '://', without its user info, query and fragment. A
    URL may sit in another's path, and a list without spaces reads as one."""
    whole = rest.replace('\\', '/')
    end = URL_END_RE.search(whole)
    cut, last_at = end.start() if end else len(whole), whole.rfind('@')
    out, pos = [], 0
    while True:
        slash = whole.find('/', pos, cut)
        stop = cut if slash < 0 else slash
        where = whole[pos:stop]
        host = where.rpartition('@')[2]
        name = host if host.startswith('[') else host.rstrip('.,;:!)>]}\'"`\u2026')
        # An '@' further on, after what reads as 'user:123' or with no '/'
        # before it: a password held the '/', '?' or '#' that seemed to end
        # the name.
        if not URL_HOST_RE.fullmatch(name) or last_at >= stop and (
                slash < 0 or ':' in where and '@' not in where):
            out.append('\u2026')
            break
        inner = whole.find('://', slash + 1, cut) if slash >= 0 else -1
        if inner < 0:
            out.append(host + whole[stop:cut])
            break
        out.append(host + whole[stop:inner + 3])
        pos = inner + 3
    return ''.join(out)


def strip_urls(text):
    """Text with the user info, query and fragment taken off every URL in it:
    the parts that carry passwords and tokens. The pane's `stripUrls`
    (hooks/format.ts) is the same rule."""
    if '://' not in text:
        return text
    return URL_REST_RE.sub(lambda m: '://' + url_rest(m.group()[3:]), text)


def clean_url(url):
    """A value known to be a URL; one written without its scheme is cleaned too."""
    url = tidy(url)
    return strip_urls(url) if '://' in url else url_rest(url.strip())


# A terminal's colour codes and window titles, whole; then what no text may
# hold for the pane to draw it: control characters, halves of a character, and
# the two that are none.
ESCAPE_RE = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?')
CONTROL_RE = re.compile(r'[\x00-\x08\x0e-\x1b\x7f-\x84\x86-\x9f\ufffe\uffff\ud800-\udfff]')


def tidy(text):
    """Text the pane can draw. Its own `tidy` (hooks/format.ts) is the same rule;
    the control characters that break a line are left for `split`."""
    return CONTROL_RE.sub('', ESCAPE_RE.sub('', text))


def clip(text, n):
    """Text cut to fit, on one line, tidied and its URLs stripped. Every title,
    prompt and label the index keeps passes through here; both before any cut."""
    text = ' '.join(strip_urls(tidy(str(text))).split())
    return text if len(text) <= n else text[: n - 1] + '\u2026'


def base_name(path):
    path = strip_urls(tidy(str(path))).replace('\\', '/').rstrip('/')
    if path.startswith('file://'):
        path = path[7:]
    return path.rsplit('/', 1)[-1] or path


def detail_of(name, inp):
    """A few words on what a tool call was about: its description, a file or
    folder name, search text, or a URL without its credentials and query."""
    if not isinstance(inp, dict):
        return ''
    for key in ('description', 'file_path', 'path', 'pattern', 'query', 'url', 'skill', 'subject'):
        val = inp.get(key)
        if isinstance(val, str) and val:
            if key in ('file_path', 'path'):
                val = base_name(val) or val
            elif key == 'url':
                val = clean_url(val)
            return clip(val, 48)
    return ''


# One word of a shell command, quotes and all.
SHELL_WORD_RE = re.compile(r'''(?:[^\s"'`\\;&|()<>]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+''')
SHELL_GAP_RE = re.compile(r'(?:[\s;&|(){}!]|\\\r?\n)*')
SHELL_SET_RE = re.compile(r'[$\w:.-]+(?:\[[^\]]*\])?\+?=')
PROGRAM_RE = re.compile(r'[\w.+-]+')
SHELL_RUN_RE = re.compile(r'-[a-z]*c|-command|/c', re.I)


def program_of(command):
    """The program a shell command runs, by name: its first word past any
    KEY=value ones, whose values are often secrets. '' whenever the words
    cannot be told apart for certain."""
    if isinstance(command, list):
        # ['zsh', '-lc', '<script>'] runs the script; any other list is a
        # program and its arguments.
        words = [w for w in command if isinstance(w, str)]
        if len(words) > 2 and SHELL_RUN_RE.fullmatch(words[-2]):
            command = words[-1]
        else:
            return program_name(words[0]) if words else ''
    if not isinstance(command, str):
        return ''
    command, pos = command[:4000], 0
    while True:
        pos = SHELL_GAP_RE.match(command, pos).end()
        word = SHELL_WORD_RE.match(command, pos)
        if not word:
            return ''
        pos, word = word.end(), word.group()
        # A quote left open, a substitution, a redirection: not one plain word.
        if pos < len(command) and command[pos] not in ' \t\r\n;&|)':
            return ''
        if not SHELL_SET_RE.match(word):
            return program_name(word)
        if word.endswith('=') or re.match(r'&(?!&)|\|(?!\|)', command[pos:pos + 2]):
            return ''   # its value may be the next word
        plain = re.sub(r'\$\{\w+\}', '', word)
        if '$(' in plain or '${' in plain or '`' in plain or (word.startswith('$') and '\\' in word):
            return ''   # its value may hold spaces of its own


def program_name(word):
    if '=' in word:
        return ''
    name = base_name(word.replace('"', '').replace("'", ''))
    return clip(name, 48) if PROGRAM_RE.fullmatch(name) else ''


def dir_of(name, inp):
    """The folder a tool call names, as written; '' when it names none."""
    if not isinstance(inp, dict):
        return ''
    for key in ('file_path', 'notebook_path', 'path'):
        val = inp.get(key)
        if isinstance(val, str) and val:
            val = val.replace('\\', '/').rstrip('/')
            last = val.rsplit('/', 1)[-1]
            # A search may name a folder or a file; a dot marks a file.
            if key == 'path' and '.' not in last.lstrip('.'):
                return val
            return val.rsplit('/', 1)[0] if '/' in val else ''
    return ''


AGENT_CLIS = {'codex': 'Codex CLI', 'claude': 'Claude CLI', 'gemini': 'Gemini CLI', 'aider': 'Aider',
              'opencode': 'OpenCode', 'cursor-agent': 'Cursor agent'}
# An agent's CLI in command position: first on the line or after a separator,
# past any VAR=value and a runner such as npx. Housekeeping subcommands (a
# version check, plugin or MCP setup) start no agent and are left out.
CLI_RE = re.compile(
    r'(?:^|[;&|(\n]\s*)(?:\w+=\S+\s+)*(?:(?:npx|bunx|exec|time|nohup|timeout\s+\S+)\s+(?:-\S+\s+)*)?'
    r'(?:[\w~./\\:-]*[/\\])?(codex|claude|gemini|aider|opencode|cursor-agent)(?:\.cmd|\.exe)?\s+'
    r'(?!(?:-v|-V|-h|--version|--help|plugin|plugins|mcp|config|doctor|update|upgrade|login|logout|completion|'
    r'install|marketplace|features|auth|setup-token)\b)', re.I)


def cli_of(name, command):
    """'@<agent>' when a tool call hands work to another agent, else ''."""
    low = str(name).lower()
    if low.startswith('mcp__'):
        server = low.split('__')[1] if low.count('__') >= 2 else ''
        # Codex's own connectors (codex_apps) are no other agent.
        if re.match(r'^codex(?:[-_](?:cli|mcp))?$', server):
            return '@Codex'
        if 'agentbus' in server:
            return '@Agent bus'
        return ''
    if not isinstance(command, str) or not command:
        return ''
    if 'codex-companion' in command:
        return '@Codex CLI'
    m = CLI_RE.search(command[:4000])
    return '@' + AGENT_CLIS[m.group(1).lower()] if m else ''


HOME_RE = re.compile(r'^(?:/Users/[^/]+|/home/[^/]+|[A-Za-z]:/Users/[^/]+)(/.*)?$')
TREE_TAIL_RE = re.compile(r'/(?:\.claude/)?_?worktrees/[^/]+(/.*)?$')


def place_of(raw, cwd):
    """A short name for the folder a tool call worked in, seen from the chat's own folder."""
    if not raw:
        return ''
    if raw.startswith('@'):
        return clip(raw, 28)

    def norm(path):
        path = strip_urls(str(path)).replace('\\', '/').rstrip('/')
        if path.startswith('file://'):
            path = path[7:]
        return path[4:] if path.startswith('//?/') else path

    def lead(rest):
        parts = [part for part in rest.split('/') if part and part != '.']
        return clip('/'.join(parts[:2]), 28)

    path, root = norm(raw), norm(cwd or '')
    low = path.lower()
    # A worktree stands for the project it was cut from.
    tree = TREE_TAIL_RE.search(path)
    if tree:
        return lead(tree.group(1) or '') or '.'
    if root and low == root.lower():
        return '.'
    if root and low.startswith(root.lower() + '/'):
        return lead(path[len(root) + 1:]) or '.'
    if '/scratch-workspaces/' in path or CODEX_SCRATCH_RE.search(path) or TEMP_RE.search(path):
        return 'Scratch'
    if not path.startswith('/') and not re.match(r'^[A-Za-z]:/', path):
        rel = lead(path) or '.'
        # '@' is kept for another agent's name: a scoped package's folder gets './'.
        return './' + rel if rel.startswith('@') else rel
    home = HOME_RE.match(path)
    if home:
        rest = lead(home.group(1) or '')
        return clip('~/' + rest, 28) if rest else '~'
    return clip('/'.join(path.split('/')[-2:]), 28)


CODEX_SCRATCH_RE = re.compile(r'/Documents/Codex/\d{4}-\d{2}-\d{2}(/|$)')
WORKTREE_RE = re.compile(r'/([^/]+)/(?:\.claude/)?(?:worktrees|wt)/[^/]+')
TEMP_RE = re.compile(r'^/(private/)?(var/folders|tmp)/|/AppData/Local/Temp(/|$)')
HOME_ONLY_RE = re.compile(r'^(?:/Users|/home|[A-Za-z]:/Users)/([^/]+)$')
CWD_RE = re.compile(rb'"cwd":"((?:[^"\\]|\\.)*)"')


DATE_DIR_RE = re.compile(r'^\d{4}-?\d\d-?\d\d(?:T\d{4,6})?$')
HOME_CLAUDE_RE = re.compile(r'^(?:/Users|/home|[A-Za-z]:/Users)/[^/]+/\.claude(?:-[^/]+)?(?:/|$)')
GITBASH_RE = re.compile(r'^/([A-Za-z])(/Users/.*)$')


def norm_dir(path):
    """A folder path with forward slashes, no trailing one, and its drive
    letter back where Git Bash wrote '/c/Users/...'."""
    path = str(path or '').replace('\\', '/')
    if path.startswith('//?/'):
        path = path[4:]
    bash = GITBASH_RE.match(path)
    if bash:
        path = bash.group(1).upper() + ':' + bash.group(2)
    return path.rstrip('/') or path[:1]


def no_project(cwd):
    """A folder that is nobody's project: a drive root, a scratch folder, a home."""
    return bool(re.match(r'^(?:[A-Za-z]:)?/*$', cwd) or '/scratch-workspaces/' in cwd
                or CODEX_SCRATCH_RE.search(cwd) or TEMP_RE.search(cwd) or HOME_ONLY_RE.match(cwd))


def settled_cwd(first, seen):
    """The folder a chat belongs to. Where it began, unless that is nobody's
    project (the apps start a chat in a scratch folder, a terminal in the home)
    and it moved on: then the folder most of its records were written in, taken
    at the first folder it reached on the way there, so a `cd` into a
    subfolder does not rename the project. `seen` is {cwd: records}, in the
    order the folders were first seen."""
    if not first or not no_project(norm_dir(first)):
        return first
    totals, spelt = {}, {}
    for raw, n in seen.items():
        cwd = norm_dir(raw)
        if no_project(cwd):
            continue
        totals[cwd] = totals.get(cwd, 0) + n
        spelt.setdefault(cwd, raw)
    if not totals:
        return first
    most = max(totals, key=totals.get)
    for cwd in totals:
        if most == cwd or most.lower().startswith(cwd.lower() + '/'):
            return spelt[cwd]
    return spelt[most]


def one_spelling(rows):
    """One folder spelt two ways (ExampleApp, exampleapp) is one project:
    every row takes the spelling most rows use, capitals winning a tie."""
    counts = {}
    for row in rows:
        name = row.get('project') or ''
        by = counts.setdefault(name.lower(), {})
        by[name] = by.get(name, 0) + 1
    for row in rows:
        by = counts[(row.get('project') or '').lower()]
        if len(by) > 1:
            row['project'] = max(by, key=lambda name: (by[name], name != name.lower(), name))


def homeless(project):
    return project == 'No folder' or project.startswith('Home (')


def adopt_projects(rows, cwds):
    """A chat with no project of its own takes the project of the chat it
    belongs to: the one that started it, or the one whose scratch folder it ran
    in (a Codex run launched from a desktop chat that later moved to a project).
    `cwds` is {row id: its replay's folder}."""
    owner = {}
    for row in rows:
        if row.get('began') and not homeless(row.get('project') or ''):
            owner[row['began'].lower()] = row['project']
    by_id = {row['id']: row for row in rows}
    for _ in range(4):   # a chat started by a chat started by a chat
        moved = False
        for row in rows:
            if not homeless(row.get('project') or ''):
                continue
            parent = by_id.get(row.get('parent') or '')
            got = parent.get('project') if parent else None
            if not got or homeless(got):
                got, path = None, norm_dir(cwds.get(row['id']) or '').lower()
                while owner and '/scratch-workspaces/' in path + '/' and not got:
                    got = owner.get(path)
                    path = path.rpartition('/')[0]
            if got and not homeless(got):
                row['project'] = got
                moved = True
        if not moved:
            break


def project_of(cwd, folder):
    if cwd:
        cwd = norm_dir(cwd)
        # The filesystem root itself ('/', 'C:/') is no project.
        if re.match(r'^(?:[A-Za-z]:)?/*$', cwd):
            return 'No folder'
        # Both apps give a chat started without a project a scratch folder.
        if '/scratch-workspaces/' in cwd or CODEX_SCRATCH_RE.search(cwd) or TEMP_RE.search(cwd):
            return 'No folder'
        # A chat started in a home folder itself is the home, named so it never
        # reads as a project (or as "No folder") on the history map.
        home = HOME_ONLY_RE.match(cwd.rstrip('/'))
        if home:
            return 'Home (%s)' % clip(home.group(1), 30)
        # A worktree belongs to the repository it was cut from.
        tree = WORKTREE_RE.search(cwd)
        if tree:
            return clip(tree.group(1), 40)
        # Claude's own folder under a home is one place, whichever part of it.
        if HOME_CLAUDE_RE.match(cwd):
            return '.claude'
        # A run folder named by its date (routines/<name>/runs/20261106T090005)
        # belongs to what ran in it.
        parts = [p for p in cwd.rstrip('/').split('/') if p]
        while len(parts) > 1 and (DATE_DIR_RE.match(parts[-1]) or parts[-1] in ('runs', 'run')):
            parts.pop()
        base = parts[-1] if parts else ''
        # A folder named for the one it sits in (ExampleApp/exampleapp,
        # ExampleApp/exampleapp-web) is that project, not one of its own.
        # A home is no project to be named for.
        above = ('/' if cwd.startswith('/') else '') + '/'.join(parts[:-1])
        if len(parts) > 1 and not HOME_ONLY_RE.match(above):
            up = parts[-2]
            if base.lower() == up.lower() or base.lower().startswith(up.lower() + '-'):
                base = up
        if '/_worktrees/' in cwd or '/worktrees/' in cwd:
            return clip(base, 40)
        return clip(base or cwd, 40)
    return clip(folder.lstrip('-').split('-')[-1] or folder, 40)


def read_json(path, default=None):
    try:
        with open(path, encoding='utf-8') as fh:
            # NaN and Infinity are not JSON: the pane cannot read them back.
            return json.load(fh, parse_constant=lambda name: None)
    except Exception:
        return default


def read_dict(path):
    """read_json where only an object will do: {} for anything else."""
    data = read_json(path)
    return data if isinstance(data, dict) else {}


def private_dir(path):
    """Make a folder, and any missing above it, open to this account alone.
    One that is already there is left as it is."""
    path = os.path.abspath(path)
    if os.path.isdir(path):
        return
    if os.path.dirname(path) != path:
        private_dir(os.path.dirname(path))
    try:
        if IS_WINDOWS:
            # The profile folder's own rules already keep other accounts out. A
            # mode here would write new ones that lock out this same account
            # when it is not elevated, as an ssh run there is.
            os.mkdir(path)
        else:
            os.mkdir(path, 0o700)
    except FileExistsError:
        if not os.path.isdir(path):
            raise


def private_tmp(path, mode='xb', **kw):
    """(name, handle) of a new file beside `path` that only this account can
    read from the moment it exists. Named per process: two runs at once (the
    pane and a timer) must not share one."""
    tmp = '%s.%d.tmp' % (path, os.getpid())
    drop(tmp)   # left by a run that died
    return tmp, open(tmp, mode, opener=lambda name, flags: os.open(name, flags, 0o600), **kw)


def drop(path):
    """Remove a file; False when it is still there."""
    try:
        os.remove(path)
    except FileNotFoundError:
        pass
    except OSError:
        return False
    return True


def write_json(path, data):
    tmp, handle = private_tmp(path, 'x', encoding='utf-8')
    try:
        with handle as fh:
            json.dump(data, fh, separators=(',', ':'), allow_nan=False)
        put_in_place(tmp, path)
    except BaseException:
        drop(tmp)
        raise


def copy_in(src, path):
    """An open file's bytes, as a private file at `path`."""
    tmp, handle = private_tmp(path)
    try:
        with handle as fh:
            shutil.copyfileobj(src, fh)
        put_in_place(tmp, path)
    except BaseException:
        drop(tmp)
        raise


def put_in_place(tmp, path):
    # Windows refuses to replace a file another process holds open (the pane
    # reading a replay, a virus scan): wait it out briefly before giving up.
    for attempt in range(8):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt == 7:
                raise
            time.sleep(0.05 * (attempt + 1))


def say(text):
    """A note on stderr that cannot fail on a narrow console encoding."""
    try:
        sys.stderr.write(text.encode('ascii', 'replace').decode('ascii') + '\n')
    except Exception:
        pass


# ---- Rows this run did not make itself ---------------------------------------

def is_num(val):
    return isinstance(val, (int, float)) and not isinstance(val, bool) and abs(val) < 1e15   # NaN is not


def is_text(val):
    return isinstance(val, str)


def is_flag(val):
    return isinstance(val, bool)


def is_texts(val):
    return isinstance(val, list) and all(isinstance(x, str) for x in val)


def is_tally(val):
    return isinstance(val, dict) and all(map(is_num, val.values()))


def is_days(val):
    return isinstance(val, list) and all(isinstance(x, list) and len(x) == 3 and all(map(is_num, x)) for x in val)


def is_counts(val):
    return isinstance(val, list) and all(
        isinstance(x, (list, tuple)) and len(x) == 2 and isinstance(x[0], str) and is_num(x[1]) for x in val)


# Everything a summary row may hold. The first eight are always there.
ROW_KINDS = {
    'title': is_text, 'project': is_text, 'agents': is_num, 'tools': is_num, 'out': is_num,
    'kinds': is_tally, 'models': is_texts, 'act': is_days,
    'id': safe_id, 'start': is_num, 'end': is_num,
    'tool': is_text, 'account': is_text, 'host': is_text, 'waiting': is_num, 'began': is_text,
    'refs': is_texts, 'sends': is_tally, 'createdBy': is_text, 'forkedFrom': is_text,
    'parent': is_text, 'fork': is_text, 'msgs': is_counts, 'section': is_text, 'state': is_text, 'needs': is_text,
    'side': is_flag, 'pinned': is_flag, 'depth': is_num, 'root': is_text, 'cont': is_text, 'contAccount': is_text,
}
ROW_BLANKS = (('title', ''), ('project', ''), ('agents', 0), ('tools', 0), ('out', 0))


def checked_row(row):
    """A summary row read from a file, without the values that are not what
    they should be; None when it has no usable id or time."""
    if not isinstance(row, dict) or not all(ROW_KINDS[k](row.get(k)) for k in ('id', 'start', 'end')):
        return None
    good = {k: tidy(v) if isinstance(v, str) else v for k, v in row.items() if k in ROW_KINDS and ROW_KINDS[k](v)}
    for key, blank in ROW_BLANKS:
        good.setdefault(key, blank)
    good.setdefault('kinds', {})
    good.setdefault('models', [])
    good.setdefault('act', [])
    return good


# ---- What could be read, and the tool's own folder ---------------------------

def unread(path, err=None):
    UNREAD.append(str(path))
    say('cannot read %s%s' % (path, ': %s' % err if err else ''))


def not_there(path):
    """A missing path is gone, unless a link on the way to it leads nowhere:
    then its disk is not mounted, say, and that is noted in UNREAD."""
    while not os.path.lexists(path) and os.path.dirname(path) != path:
        path = os.path.dirname(path)
    if not os.path.exists(path):
        unread(path, 'its target is missing')


def read_rows(rows, fold, path):
    """Fold a transcript row by row. One in a shape this version does not know
    costs itself, not its chat, and the chat is noted as not read in full."""
    odd = 0
    for raw in rows:
        try:
            fold(raw)
        except (TypeError, ValueError, LookupError, AttributeError, ArithmeticError, RecursionError):
            odd += 1
    if odd:
        unread(path, '%d rows are in an unknown shape' % odd)


def is_folder(path):
    """os.path.isdir, but a folder that is there and refuses is noted in UNREAD."""
    try:
        return stat.S_ISDIR(os.stat(path).st_mode)
    except (FileNotFoundError, NotADirectoryError):
        not_there(path)
    except OSError as err:
        unread(path, err)
    return False


def is_there(path):
    """os.path.exists, but a file that is there and refuses is noted in UNREAD."""
    try:
        os.stat(path)
        return True
    except (FileNotFoundError, NotADirectoryError):
        not_there(path)
    except OSError as err:
        unread(path, err)
    return False


def has_data(path):
    """is_there, and not an empty file: a database holds something from its first table on."""
    return is_there(path) and os.path.getsize(path) > 0


def names_in(path):
    """A folder's names, sorted; [] when it is not there, or refuses (noted in UNREAD)."""
    try:
        return sorted(os.listdir(path))
    except (FileNotFoundError, NotADirectoryError):
        not_there(path)
    except OSError as err:
        unread(path, err)
    return []


def own_folder(out, *parts):
    """A folder inside the output folder, or None when it is missing or a link
    leads it somewhere else. Nothing outside is ever changed or removed."""
    path = os.path.join(out, *parts)
    want = os.path.join(os.path.realpath(out), *parts)
    if os.path.isdir(path) and os.path.normcase(os.path.realpath(path)) == os.path.normcase(want):
        return path
    return None


def own_files(folder):
    """The plain files directly in one of the tool's folders: (name, path, stat)."""
    try:
        with os.scandir(folder) as entries:
            for entry in entries:
                try:
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if stat.S_ISREG(st.st_mode):
                    yield entry.name, entry.path, st
    except OSError as err:
        say('cannot list %s: %s' % (folder, err))


def remote_copies(out):
    """The names of the machines a copy is kept of."""
    folder = own_folder(out, 'remote')
    return [name for name in (names_in(folder) if folder else []) if own_folder(out, 'remote', name)]


INDEX_FILE_RE = re.compile(r'(?:sessions|cache|export|health|state)\.json(?:(?:\.\d+)?\.tmp)?')
INDEX_TMP_RE = re.compile(r'(?:sessions|cache|export)\.json\.\d+\.tmp')
INDEX_HEAD_RE = re.compile(rb'\{"v":\d+,"(?:generatedAt|sessions)":')
TMP_RE = re.compile(r'(.+)\.json(?:\.\d+)?\.tmp')
# A tool whose chats all went at once may be on a disk that is away, or not
# shared with where this runs: its replays wait this long before they go.
AWAY_MS = 24 * 3600 * 1000
REPLAY_HEAD_RE = re.compile(rb'^\{"v":\d+,"id":("(?:[^"\\]|\\.)*")')


def tighten(out, home):
    """Close what an earlier version left open to other accounts: the output
    folder first, which shuts them out at once, then what is in it."""
    if IS_WINDOWS:
        return   # its modes say nothing about other accounts

    def close(path, mode, want):
        if stat.S_IMODE(mode) != want:
            try:
                os.chmod(path, want)
            except OSError as err:
                say('cannot make %s private: %s' % (path, err))

    real = os.path.realpath(out)
    theirs = [os.path.realpath(p) for p in (home, os.path.join(home, '.claude'))]
    # --out may name a folder that is not only this tool's.
    if not any(p == real or p.startswith(real.rstrip(os.sep) + os.sep) for p in theirs):
        close(real, os.stat(real).st_mode, 0o700)
    for name, path, st in own_files(out):
        if INDEX_FILE_RE.fullmatch(name):
            close(path, st.st_mode, 0o600)
    copies = [name for name in remote_copies(out) if is_copy(os.path.join(out, 'remote', name))]
    for parts in [('replay',), ('remote',)] + [('remote', name) + rest for name in copies for rest in ((), ('replay',))]:
        folder = own_folder(out, *parts)
        if folder:
            close(folder, os.stat(folder).st_mode, 0o700)
            for name, path, st in own_files(folder):
                if stat.S_IMODE(st.st_mode) != 0o600 and (
                        INDEX_FILE_RE.fullmatch(name) if len(parts) == 2 else is_replay(path, replay_name(name))):
                    close(path, st.st_mode, 0o600)


def replay_name(name):
    """The chat id a replay, or a temp file of one, is named for."""
    tmp = TMP_RE.fullmatch(name)
    return tmp.group(1) if tmp else name[:-5] if name.endswith('.json') else ''


def is_replay(path, rid):
    """Whether a file is a replay this tool wrote for that chat."""
    try:
        with open(path, 'rb') as fh:
            head = REPLAY_HEAD_RE.match(fh.read(1024))
        return bool(head) and json.loads(head.group(1)) == rid
    except (OSError, ValueError):
        return False


def source_of(key):
    """Where a cached chat was read from: a Claude or Codex folder, or a tool."""
    tool = key.partition(':')[0]
    return key.partition('|')[0] if tool in ('claude', 'codex') else tool


def drop_replays(folder, keep, began, count_only=False):
    """Remove the replays in one of the tool's folders whose chats are not in
    `keep` (ids in lower case, as some disks ignore case). One written since
    this run began belongs to another run, and stays. Returns how many went,
    or would."""
    gone = 0
    for name, path, st in list(own_files(folder)):
        tmp = TMP_RE.fullmatch(name)
        if tmp:
            # Left by a run that died; an hour is past any that still runs.
            if not count_only and st.st_mtime < began - 3600 and is_replay(path, tmp.group(1)):
                drop(path)
        elif name.endswith('.json') and name[:-5].lower() not in keep and st.st_mtime < began - 2 \
                and is_replay(path, name[:-5]):
            if count_only or drop(path):
                gone += 1
            else:
                say('cannot remove %s' % path)
    return gone


def is_copy(folder):
    """Whether a folder under remote/ is this tool's copy of a machine."""
    state = read_json(os.path.join(folder, 'state.json'))
    health = read_json(os.path.join(folder, 'health.json'))
    return isinstance(state, dict) and 'manifest' in state or isinstance(health, dict) and 'fails' in health


def prune(out, keep, pulls, local_only, began):
    """Remove the replays of chats that are gone: those not in `keep` (ids in
    lower case). Only after a run that read everything: see `main`. Returns how
    many went."""
    gone = 0
    pulled = {}
    for pull in pulls:
        pulled.setdefault(pull.alias.lower(), set()).update(pull.ids)
    for name in [] if local_only else remote_copies(out):
        folder = own_folder(out, 'remote', name, 'replay')
        if name.lower() in pulled:
            if folder:
                gone += drop_replays(folder, pulled[name.lower()], began)
        else:
            # A machine no longer pulled from.
            home = own_folder(out, 'remote', name)
            if not is_copy(home):
                continue
            if folder:
                gone += drop_replays(folder, set(), began)
                if any(is_replay(path, replay_name(n)) for n, path, _st in own_files(folder)):
                    continue   # one is in use: the rest goes with it, next time
            for n, path, st in list(own_files(home)):
                if INDEX_FILE_RE.fullmatch(n) and st.st_mtime < began - 2:
                    drop(path)
            for path in (os.path.join(home, 'replay'), home):
                try:
                    os.rmdir(path)   # only ever an empty one
                except OSError:
                    pass
    for name, path, st in list(own_files(out)):
        if INDEX_TMP_RE.fullmatch(name) and st.st_mtime < began - 3600:
            try:
                with open(path, 'rb') as fh:
                    mine = INDEX_HEAD_RE.match(fh.read(64))
            except OSError:
                continue
            if mine:
                drop(path)
    folder = own_folder(out, 'replay')
    return gone + (drop_replays(folder, keep, began) if folder else 0)


def account_of(name, prefix):
    """'.claude' -> 'default', '.claude-team' -> 'team'."""
    return name[len(prefix) + 1:] if name.startswith(prefix + '-') else 'default'


# ---- What flows into and out of a chat ---------------------------------------
#
# Each is (ms, direction, kind, label): direction 0 came in, 1 went out.
# Kinds: 'prompt' a person's message; 'queued' one typed while the chat was
# busy; 'chat' a message from or to another chat, or a chat it started;
# 'proposal' a chat it proposed that waits for the person to start it; 'doc'
# a document (prose, a page, a picture); 'file' any other file.

IN, OUT = 0, 1
DOC_EXT = ('.md', '.markdown', '.mdx', '.txt', '.rtf', '.pdf', '.doc', '.docx', '.odt', '.pages', '.html', '.htm',
           '.csv', '.tsv', '.xls', '.xlsx', '.numbers', '.ppt', '.pptx', '.key', '.png', '.jpg', '.jpeg', '.gif',
           '.webp', '.heic', '.svg', '.mp4', '.mov', '.mp3', '.wav', '.ipynb')
READ_TOOLS = ('Read', 'NotebookRead')
WRITE_TOOLS = ('Write', 'Edit', 'MultiEdit', 'NotebookEdit')
START_TOOLS = ('mcp__ccd_session__start_session',)
PEER_RE = re.compile(r'<cross-session-message[^>]*?from-name="([^"]{1,80})"')
IO_PEOPLE_CAP = 400   # prompts, queued messages, chats
IO_FILES_CAP = 300    # distinct files and documents, each direction


def file_kind(path):
    return 'doc' if str(path).lower().endswith(DOC_EXT) else 'file'


def chat_label(to):
    """Another chat as the desktop app titles it, from a message's address."""
    if to == '@parent':
        return 'The chat that started this one'
    sid = LOCAL.get(to) or (to if UUID_RE.match(str(to)) else '')
    return clip((DESKTOP.get(sid) or {}).get('title') or 'Another chat', 60)


def tool_io(name, inp):
    """(direction, kind, label) for a Claude tool call that moves a chat or a file, else None."""
    if not isinstance(inp, dict):
        return None
    if name in READ_TOOLS or name in WRITE_TOOLS:
        path = inp.get('file_path') or inp.get('notebook_path')
        if isinstance(path, str) and path:
            return (IN if name in READ_TOOLS else OUT), file_kind(path), clip(base_name(path), 60)
        return None
    if name == 'Artifact' and inp.get('action') in (None, 'publish') and isinstance(inp.get('file_path'), str):
        return OUT, 'doc', clip(base_name(inp['file_path']), 60)
    if name in START_TOOLS:
        waits = inp.get('initiation') in ('offer', 'own_initiative')
        return OUT, ('proposal' if waits else 'chat'), clip(inp.get('title') or 'New chat', 60)
    if name in SEND_TOOLS:
        to = inp.get('to') or inp.get('session_id') or inp.get('sessionId')
        if isinstance(to, str) and (to.startswith('local_') or to == '@parent' or UUID_RE.match(to)):
            return OUT, 'chat', chat_label(to)
    return None


def finish_io(items, start):
    """The replay's flow: people and chats as they came, each file once with a count."""
    people, files, order = [], {}, []
    for t, way, kind, label in sorted(items, key=lambda x: x[0]):
        if t is None or not label:
            continue
        if kind in ('doc', 'file'):
            key = (way, kind, label)
            if key in files:
                files[key][4] += 1
            elif sum(1 for k in order if k[0] == way) < IO_FILES_CAP:
                files[key] = [t - start, way, kind, label, 1]
                order.append(key)
        elif len(people) < IO_PEOPLE_CAP:
            people.append([t - start, way, kind, label, 1])
    return sorted(people + [files[k] for k in order], key=lambda x: x[0])


def parents_first(main, rest, agents):
    """Main, then each agent after the one that started it, by start time."""
    rest = sorted(rest, key=lambda a: a.start)
    order, placed = [main], {main.id}
    while rest:
        later = []
        for a in rest:
            if a.parent in placed or a.parent not in agents or agents[a.parent].start is None:
                order.append(a)
                placed.add(a.id)
            else:
                later.append(a)
        if len(later) == len(rest):
            order.extend(later)
            break
        rest = later
    return order


class Agent:
    __slots__ = ('id', 'type', 'desc', 'model', 'start', 'end', 'tools', 'out', 'ctx',
                 'tool_use_id', 'parent', 'seen_msgs', 'first_prompt', 'status', 'effort', 'last')

    def __init__(self, aid):
        self.id = aid
        self.type = ''
        self.desc = ''
        self.model = ''
        # Reasoning effort: what its requests last carried, else what it was set to.
        self.effort = None
        self.start = None
        self.end = None
        self.tools = 0
        self.out = 0
        self.ctx = 0
        self.tool_use_id = None
        self.parent = None
        self.seen_msgs = set()
        self.first_prompt = ''
        # How it ended: completed, failed, killed, interrupted, closed, or
        # unknown when nothing says. '' for a tool that never says.
        self.status = ''
        # What a Claude agent's last row reads as: see `row_says`.
        self.last = ''


# ---- Claude Code ------------------------------------------------------------

# The desktop app's own record of each chat: its id there, the transcript it
# wrote, and the chat that started or forked it. Filled once per run.
LOCAL = {}       # desktop id (local_...) -> transcript id
DESKTOP = {}     # transcript id -> {'title', 'parent', 'fork'} with desktop ids
SEND_TOOLS = ('SendMessage', 'mcp__ccd_session_mgmt__send_message', 'mcp__claude-code-remote__send_message')


def desktop_roots(home):
    if IS_WINDOWS:
        base = os.environ.get('APPDATA') or os.path.join(home, 'AppData', 'Roaming')
    elif sys.platform == 'darwin':
        base = os.path.join(home, 'Library', 'Application Support')
    else:
        base = os.environ.get('XDG_CONFIG_HOME') or os.path.join(home, '.config')
    return sorted(glob.glob(os.path.join(base, 'Claude*', 'claude-code-sessions')))


CONT_TITLE_RE = re.compile(r'^\s*(?:continue|continued|continuing|resume|resumed|hand ?off|pick up)\b', re.I)


def account_label(account, names):
    """A desktop account folder's name: config.json "accounts" (whole id or a
    prefix) first, else 'acct-' and its first four characters."""
    for key, name in names.items():
        if isinstance(key, str) and isinstance(name, str) and key and account.startswith(key):
            return clip(name, 40)
    return 'acct-' + account[:4]


def text_or_none(val):
    return val if isinstance(val, str) and val else None


def sidebar_of(config):
    """Local chat id -> its sidebar section's name, from the desktop app's
    preferences, and the chats pinned there. Each account and organization
    has its own sections; the same name in two accounts is the same section
    to the pane."""
    prefs = ((config or {}).get('preferences') or {}).get('epitaxyPrefs') or {}
    pinned = {x for x in prefs.get('starred-local-code-sessions') or [] if isinstance(x, str)}
    pinned.update(x.split(':', 1)[1] for x in ((prefs.get('dframe-local-slice') or {}).get('pinnedOrder') or [])
                  if isinstance(x, str) and x.startswith('code:'))
    scopes = prefs.get('dframe-group-scopes')
    out = {}
    if not isinstance(scopes, dict):
        return out, pinned
    for scope in scopes.values():
        if not isinstance(scope, dict):
            continue
        names = {g.get('id'): g.get('name') for g in scope.get('groups') or []
                 if isinstance(g, dict) and isinstance(g.get('name'), str)}
        for key, gid in (scope.get('assignments') or {}).items():
            if isinstance(key, str) and ':' in key and names.get(gid):
                out[key.split(':', 1)[1]] = clip(names[gid].strip(), 60)
    return out, pinned


def desktop_record(meta):
    """What one desktop record says of its chat, or 0: its desktop and
    transcript ids, title, starter and fork, whether it picks up its starter's
    work, and the app's last word on it. Cached as is in cache.json."""
    if not isinstance(meta, dict):
        return 0
    local_id, sid = meta.get('sessionId'), meta.get('cliSessionId')
    if not (isinstance(local_id, str) and isinstance(sid, str)):
        return 0
    spawned = meta.get('spawnedFrom')
    spawned = spawned if isinstance(spawned, dict) else {}
    title = strip_urls(tidy(meta['title'])) if isinstance(meta.get('title'), str) else ''
    rec = {
        'local': local_id,
        'sid': sid,
        'title': title,
        'parent': text_or_none(spawned.get('sessionId')),
        'fork': text_or_none(meta.get('forkedFromSessionId')),
        # Picks up the work of the chat that started it: a hand-off,
        # or a chat started to continue another.
        'handoff': bool(spawned.get('handOff')) or bool(spawned.get('sessionId') and (
            CONT_TITLE_RE.match(title) or CONT_TITLE_RE.match(text_or_none(spawned.get('title')) or ''))),
    }
    rec.update(desktop_state(meta))
    if spawned.get('sideSession'):
        rec['side'] = True
    return rec


def desktop_state(meta):
    """The desktop app's last word on a chat: archived, or its status and what it needs."""
    if meta.get('isArchived'):
        return {'state': 'archived'}
    summary = meta.get('postTurnSummary') if isinstance(meta.get('postTurnSummary'), dict) else {}
    if not isinstance(summary.get('status_category'), str):
        return {}
    state = {'state': clip(summary['status_category'], 32)}
    if summary.get('needs_action'):
        state['needs'] = clip(str(summary['needs_action']), 120)
    return state


DESKTOP_KEEP = ('title', 'parent', 'fork', 'handoff', 'state', 'needs', 'side')


def load_desktop(home, known=None, accounts=None):
    """Fill LOCAL and DESKTOP; returns what was read, by path|size|mtime. The
    records come to hundreds of MB and only the busy chats' change, so one
    unchanged since `known` was made is taken from it unread. Account names,
    sidebar sections and pins are not cached: they come from the path and the
    app's config, read every run."""
    accounts = accounts if isinstance(accounts, dict) else {}
    known = known if isinstance(known, dict) else {}
    used = {}
    for root in desktop_roots(home):
        try:
            sections, pinned = sidebar_of(read_json(os.path.join(os.path.dirname(root), 'claude_desktop_config.json')))
        except Exception as err:   # the app's own file, in a shape it did not have before
            sections, pinned = {}, set()
            say('sidebar sections not read: %s' % err)
        for path in glob.glob(os.path.join(root, '*', '*', 'local_*.json')):
            try:
                st = os.stat(path)
            except OSError:
                continue
            key = '%s|%d|%d' % (path, st.st_size, st.st_mtime_ns)
            rec = known.get(key)
            # A record cached in another shape (an older index) is read again.
            if rec != 0 and not (isinstance(rec, dict) and is_text(rec.get('local')) and is_text(rec.get('sid'))
                                 and all(rec.get(k) is None or is_text(rec[k]) for k in ('title', 'parent', 'fork'))):
                rec = desktop_record(read_json(path))
            used[key] = rec
            if not isinstance(rec, dict):
                continue
            local_id, sid = rec['local'], rec['sid']
            LOCAL[local_id] = sid
            account = os.path.basename(os.path.dirname(os.path.dirname(path)))
            entry = {k: rec[k] for k in DESKTOP_KEEP if k in rec}
            entry['account'] = account_label(account, accounts)
            if sections.get(local_id):
                entry['section'] = sections[local_id]
            if local_id in pinned:
                entry['pinned'] = True
            DESKTOP[sid] = entry
    return used


def resolve_target(sid, to):
    """The chat a message was sent to, from the sender's view, or None."""
    if not isinstance(to, str):
        return None
    if to in LOCAL:
        return LOCAL[to]
    if to == '@parent':
        return LOCAL.get((DESKTOP.get(sid) or {}).get('parent') or '')
    if UUID_RE.match(to):
        return to
    return None


EFFORT_RE = re.compile(rb'"output_config":\{[^}]{0,200}?"effort":(?:"([a-z]{1,16})"|(\d{1,3}))')


def sent_effort(raw, agent):
    """The effort one request was sent with, kept on its agent; read from the
    line's head with a regex, as there are hundreds of these lines a chat."""
    if agent is None:
        return
    found = EFFORT_RE.search(raw, 0, 8192)
    if found:
        agent.effort = found.group(1).decode() if found.group(1) else int(found.group(2))


# ---- How a Claude agent ended ------------------------------------------------
# The agent's own transcript never says it in so many words. The chat that
# started it is told (a task notification, or the Agent call's result), a
# workflow's journal says it of each of its agents, and failing both, the last
# row shows an answer, an API error, an interruption, or work cut off.

END_WORDS = {'completed': 'completed', 'failed': 'failed', 'error': 'failed', 'killed': 'killed', 'stopped': 'killed'}
# The calls an agent hands its answer over with, when it must not just say it.
ANSWER_TOOLS = ('SubagentHandback', 'StructuredOutput')
# The head of a notice alone: what follows its status is the agent's own words.
NOTICE_RE = re.compile(r'<task-notification>((?:\s*<(task-id|tool-use-id|output-file|task-type)>[^<]*</\2>)+)'
                       r'\s*<status>([a-z_]+)</status>')
NOTICE_ID_RE = re.compile(r'<(?:task-id|tool-use-id)>\s*([^<\s]+)\s*</')
# A word on an agent from before this long ahead of its last row is about an
# earlier turn: it was sent back to work since.
END_SLACK_MS = 5000


def note_end(info, rid, t, word):
    """Keep the newest word on how a task ended, by its id or its call's."""
    status = END_WORDS.get(word) if isinstance(word, str) else None
    ends = info.setdefault('ends', {})
    if status and isinstance(rid, str) and t is not None and (rid not in ends or t >= ends[rid][0]):
        ends[rid] = (t, status)


def note_notice(info, text, t):
    # Only the row's first notice: a later one is a quote inside an answer.
    m = NOTICE_RE.match(text, max(0, text.find('<task-notification>')))
    for rid in NOTICE_ID_RE.findall(m.group(1)) if m else ():
        note_end(info, rid, t, m.group(3))


def row_says(agent, is_assistant, rec, content):
    """Read one row as if it were its agent's last."""
    blocks = [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []
    texts = [b.get('text') for b in blocks if b.get('type') == 'text'] if blocks else [content]
    if is_assistant:
        used = [b.get('name') for b in blocks if b.get('type') == 'tool_use']
        stop = rec['message'].get('stop_reason')
        if rec['message'].get('model') == '<synthetic>' and not rec.get('isApiErrorMessage'):
            return   # the harness filling a turn, not the agent answering
        if rec.get('isApiErrorMessage') or stop == 'refusal':
            agent.last = 'failed'
        elif used:
            agent.last = 'handing' if any(name in ANSWER_TOOLS for name in used) else 'open'
        else:
            # Older transcripts carry no reason with an answer.
            agent.last = 'completed' if stop in (None, 'end_turn', 'stop_sequence') and any(texts) else 'open'
    elif any(isinstance(x, str) and x.startswith('[Request interrupted by user') for x in texts):
        agent.last = 'killed'
    else:
        back = [b for b in blocks if b.get('type') == 'tool_result']
        call_back(agent, bool(back) and not any(b.get('is_error') for b in back))


def call_back(agent, is_fine):
    """A call came back: an answer handed over stands once its own did, without an error."""
    agent.last = 'answered' if is_fine and agent.last in ('handing', 'answered') else 'open'


def journal_ends(path):
    """agent id -> how it ended, by its workflow's journal."""
    ends = {}
    try:
        with open(path, 'rb') as fh:
            for raw in fh:
                # Its results can be long; the row's kind and agent are all that count.
                try:
                    row = json.loads(raw)
                except Exception:
                    continue
                if isinstance(row, dict) and isinstance(row.get('agentId'), str):
                    kind = row.get('type')
                    word = {'result': 'completed', 'failed': 'failed', 'started': ''}.get(kind if isinstance(kind, str) else None)
                    if word is not None:
                        ends[row['agentId']] = word
    except OSError:
        pass
    return ends


def end_of(agent, info, journal):
    """How a Claude agent ended, or 'unknown'."""
    ends = info.get('ends') or {}
    told = [ends[rid] for rid in (agent.id, agent.tool_use_id) if isinstance(rid, str) and rid in ends]
    if told:
        t, status = max(told)
        if agent.end is None or t >= agent.end - END_SLACK_MS:
            return status
    said = journal.get(agent.id) or agent.last
    return {'answered': 'completed', 'handing': '', 'open': ''}.get(said, said) or 'unknown'


def first_text(content):
    if isinstance(content, str):
        return content
    for block in content if isinstance(content, list) else ():
        if isinstance(block, dict) and block.get('type') == 'text' and isinstance(block.get('text'), str):
            return block['text']
    return ''


def tells_end(raw, default_agent):
    """Whether a big row may say how an agent ended: a notice, or an agent call's
    own result, which names that agent (an agent's own rows each name itself)."""
    return (b'"kind":"task-notification"' in raw or b'"content":"<task-notification>' in raw
            or b'"text":"<task-notification>' in raw
            or raw.count(b'"agentId":"') > (0 if default_agent == 'main' else 1))


# A row `/branch` copied from the chat it left names that chat.
COPIED_MARK = b'"forkedFrom":{'
# A workflow hands each agent the person's request first, stamped with the time
# it was typed, however long after that the agent began.
RELAYED_RE = re.compile(r'\[Workflow harness\b[^\]\n]{0,20}\buser request\]')
HARNESS_RE = re.compile(r'\[Workflow harness\b[^\]\n]{0,40}\]\s*')


def copied_row(rec, t, agent, info):
    """A row that belongs to the chat this one was forked from: its work is
    counted there. It still says where this one stands and what it is about."""
    source = rec['forkedFrom'].get('sessionId')
    if isinstance(source, str):
        info.setdefault('forkedFrom', source)
    if t is not None:
        info['copiedTo'] = max(info.get('copiedTo') or t, t)
    msg = rec.get('message') if isinstance(rec.get('message'), dict) else {}
    for block in msg.get('content') if isinstance(msg.get('content'), list) else ():
        if isinstance(block, dict) and block.get('type') == 'tool_use' and is_text(block.get('id')):
            info.setdefault('copiedCalls', set()).add(block['id'])
    if is_text(rec.get('cwd')) and not info.get('cwd'):
        info['cwd'] = rec['cwd']
    if rec.get('type') == 'user' and not agent.first_prompt and isinstance(rec.get('message'), dict):
        text = first_text(rec['message'].get('content'))
        if text and not text.startswith('<'):
            agent.first_prompt = clip(text, 160)


def scan_file(path, default_agent, agents, events, owners, spawns, info):
    """Fold one transcript file into the session's agents and events."""
    try:
        handle = open(path, 'rb')
    except OSError:
        if default_agent == 'main':
            raise   # a chat that cannot be read is not an empty one
        return

    def fold(raw):
        if raw.startswith(SKIP_PREFIXES):
            if raw.startswith(b'{"type":"api-request"'):
                sent_effort(raw, agents.get(default_agent))
            return
        if COPIED_MARK in raw and (len(raw) > 60000 or b'"type":"attachment"' in raw[:400]):
            return
        if b'"type":"queued_command"' in raw[:400]:
            # A message typed while the chat was busy, delivered into its running turn.
            queued_message(raw, default_agent, info)
            return
        is_assistant = b'"type":"assistant"' in raw
        is_user = (not is_assistant) and b'"type":"user"' in raw
        if is_assistant and len(raw) > BIG_LINE:
            big_assistant_line(raw, default_agent, agents, events)
            return
        if not (is_assistant or is_user):
            if b'"customTitle"' in raw and len(raw) < 4000:
                try:
                    info['title'] = text_or_none(json.loads(raw).get('customTitle')) or info.get('title')
                except Exception:
                    pass
            return
        if (is_user and len(raw) > 60000 and not tells_end(raw, default_agent)
                and (b'"tool_use_id"' in raw or len(raw) > BIG_PROMPT)):
            # A big tool result: only its time matters. A person's own message is
            # as big once it holds a picture, and is read.
            m = TS_RE.search(raw[-4000:]) or TS_RE.search(raw[:4000])
            aid = default_agent
            am = re.search(rb'"agentId":"([A-Za-z0-9_\-]+)"', raw[:600])
            if am and b'"isSidechain":true' in raw[:600]:
                aid = am.group(1).decode()
            if m:
                t = ts_ms(m.group(1).decode())
                ag = agents.get(aid)
                if ag is not None and t is not None:
                    ag.end = max(ag.end or t, t)
                    call_back(ag, b'"is_error":true' not in raw)
            return
        try:
            rec = json.loads(raw)
        except Exception:
            return
        t = ts_ms(rec.get('timestamp') or '')
        aid = default_agent
        if rec.get('isSidechain') and is_text(rec.get('agentId')) and rec['agentId']:
            aid = rec['agentId']
        ag = agents.get(aid)
        if ag is None:
            ag = agents[aid] = Agent(aid)
        if isinstance(rec.get('forkedFrom'), dict):
            copied_row(rec, t, ag, info)
            return
        relayed = is_user and aid != 'main' and isinstance(rec.get('message'), dict) and RELAYED_RE.match(
            first_text(rec['message'].get('content')))
        if relayed:
            if t is not None:
                info.setdefault('relayed', {}).setdefault(aid, t)
            return
        if t is not None:
            ag.start = t if ag.start is None else min(ag.start, t)
            ag.end = t if ag.end is None else max(ag.end, t)
        if is_text(rec.get('cwd')) and rec['cwd']:
            if not info.get('cwd'):
                info['cwd'] = rec['cwd']
            # Every folder the chat itself stood in, for settled_cwd.
            if default_agent == 'main' and not rec.get('isSidechain'):
                seen = info.setdefault('cwds', {})
                seen[rec['cwd']] = seen.get(rec['cwd'], 0) + 1
        msg = rec.get('message')
        if not isinstance(msg, dict):
            return
        content = msg.get('content')
        row_says(ag, is_assistant, rec, content)
        if is_user:
            origin = rec.get('turnOrigin')
            # A transcript from before origins were stamped: a plain string
            # turn of the main loop is a person's. A peer's message is not.
            # Nor is word that a task ended.
            sender = origin_kind(rec)
            noticed = sender == 'task-notification' or (
                not rec.get('origin') and first_text(content).startswith('<task-notification>'))
            human = origin == 'human' or (
                origin is None and sender in (None, 'human') and aid == 'main'
                and isinstance(content, str) and not rec.get('isMeta') and not noticed)
            text = ''
            has_image = False
            if isinstance(content, str):
                text = content
            elif isinstance(content, list):
                for block in content:
                    if not isinstance(block, dict):
                        continue
                    if block.get('type') == 'image':
                        has_image = True
                    elif block.get('type') == 'text' and not text and isinstance(block.get('text'), str):
                        text = block['text']
            if not human and noticed:
                note_notice(info, text, t)
            back = rec.get('toolUseResult')
            if isinstance(back, dict):
                note_end(info, back.get('agentId'), t, back.get('status'))
            if text and not ag.first_prompt and not text.startswith('<'):
                ag.first_prompt = clip(HARNESS_RE.sub('', text, count=1), 160)
            if aid == 'main' and human and text:
                note_refs(text, info)
            if aid == 'main' and t is not None:
                user_turn_io(t, human, origin, text, has_image, info)
            return
        model = msg.get('model')
        if is_text(model) and model and model != '<synthetic>':
            ag.model = model
        mid = msg.get('id')
        usage = msg.get('usage')
        if isinstance(usage, dict) and mid not in ag.seen_msgs:
            ag.seen_msgs.add(mid)
            ag.out += int(usage.get('output_tokens') or 0)
            ctx = (int(usage.get('input_tokens') or 0) + int(usage.get('cache_read_input_tokens') or 0)
                   + int(usage.get('cache_creation_input_tokens') or 0))
            ag.ctx = max(ag.ctx, ctx)
        if isinstance(content, list):
            for block in content:
                if not isinstance(block, dict) or block.get('type') != 'tool_use':
                    continue
                name = block.get('name') or '?'
                tid = block.get('id')
                # A forked agent's transcript opens with the call that started it.
                if name == 'SubagentHandback' or tid and tid == ag.tool_use_id:
                    continue
                ag.tools += 1
                inp = block.get('input')
                if tid:
                    owners[tid] = aid
                    if name in ('Agent', 'Task') and isinstance(inp, dict):
                        spawns[tid] = (text_or_none(inp.get('subagent_type')) or '', text_or_none(inp.get('description')) or '')
                if t is not None:
                    events.append((t, aid, name, detail_of(name, inp),
                                   cli_of(name, inp.get('command') if isinstance(inp, dict) else None)
                                   or dir_of(name, inp) or text_or_none(rec.get('cwd')) or ''))
                    flow = tool_io(name, inp)
                    if flow:
                        info['io'].append((t,) + flow)
                    if name in SEND_TOOLS and isinstance(inp, dict):
                        to = inp.get('to') or inp.get('session_id') or inp.get('sessionId')
                        if isinstance(to, str) and (to.startswith('local_') or to == '@parent'
                                                    or UUID_RE.match(to)):
                            info['sends'].append((t, aid, to))

    with handle:
        read_rows(handle, fold, path)


# Chat ids a person's first few prompts name: a chat picking up another's work
# (a handoff file, a "Continue:" kickoff, a pasted session id) names the chat
# it continues. Matched to known chats once every machine is merged.
REF_RE = re.compile(r'(?<![0-9a-fA-F-])(local_)?([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-'
                    r'[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?![0-9a-fA-F-])')
REF_TURNS = 3
REF_CAP = 12


def note_refs(text, info):
    turns = info.get('refTurns', 0)
    if turns >= REF_TURNS:
        return
    info['refTurns'] = turns + 1
    refs = info.setdefault('refs', [])
    for m in REF_RE.finditer(text[:40000]):
        ref = (m.group(1) or '') + m.group(2).lower()
        if ref not in refs and len(refs) < REF_CAP:
            refs.append(ref)


def origin_kind(rec):
    """What sent a row or a queued message: human, peer, task-notification..."""
    return rec['origin'].get('kind') if isinstance(rec.get('origin'), dict) else None


def queued_message(raw, default_agent, info):
    """A queued_command attachment: the person's message, waiting its turn, or
    word that a task ended."""
    try:
        rec = json.loads(raw)
        att = rec.get('attachment') or {}
    except Exception:
        return
    if att.get('type') != 'queued_command':
        return
    t = ts_ms(att.get('timestamp') or '')
    text = att.get('prompt')
    kind = origin_kind(att)
    if kind == 'task-notification' and isinstance(text, str):
        note_notice(info, text, t if t is not None else ts_ms(rec.get('timestamp') or ''))
        return
    if default_agent != 'main':
        return
    if t is None or not isinstance(text, str) or not text.strip():
        return
    if kind in (None, 'human'):
        info['prompts'].append(t)
        info['io'].append((t, IN, 'queued', clip(text, 70)))
    elif kind == 'peer':
        m = PEER_RE.search(text[:800])
        info['io'].append((t, IN, 'chat', clip(m.group(1), 60) if m else 'Another chat'))


def user_turn_io(t, human, origin, text, has_image, info):
    """A main-loop user row: a person's prompt, or a message from another chat."""
    if human:
        info['prompts'].append(t)
        if text and not text.startswith('<'):
            info['io'].append((t, IN, 'prompt', clip(text, 70)))
        if has_image:
            info['io'].append((t, IN, 'doc', 'Pasted image'))
    elif origin == 'peer' and text:
        m = PEER_RE.search(text[:800])
        if m:
            info['io'].append((t, IN, 'chat', clip(m.group(1), 60)))


TOOL_NAME_RE = re.compile(rb'"type":"tool_use","id":"[^"]{1,80}","name":"([^"]{1,80})"')


def big_assistant_line(raw, default_agent, agents, events):
    """A response too big to parse (a huge file written): its time and its tools' names."""
    m = TS_RE.search(raw[-4000:]) or TS_RE.search(raw[:4000])
    t = ts_ms(m.group(1).decode()) if m else None
    aid = default_agent
    am = re.search(rb'"agentId":"([A-Za-z0-9_\-]+)"', raw[:600])
    if am and b'"isSidechain":true' in raw[:600]:
        aid = am.group(1).decode()
    ag = agents.get(aid)
    if ag is None:
        ag = agents[aid] = Agent(aid)
    if t is None:
        return
    ag.start = t if ag.start is None else min(ag.start, t)
    ag.end = t if ag.end is None else max(ag.end, t)
    ag.last = 'open'
    for nm in TOOL_NAME_RE.findall(raw):
        name = nm.decode('utf-8', 'replace')
        if name in ANSWER_TOOLS:
            ag.last = 'handing'
        if name != 'SubagentHandback':
            ag.tools += 1
            events.append((t, aid, name, ''))


def finish_replay(sid, title, cwd, folder, order, index, events, prompts, sends, tool, account, io=()):
    """The replay and summary row shared by both tools.

    `order` is the agents, main first and each child after its parent;
    `index` maps an agent key to its place there; `events` hold
    (ms, agent key, name, detail); `sends` hold (ms, agent key, chat id).
    """
    main = order[0]
    start = min(a.start for a in order)
    end = max(a.end for a in order)
    events = [e for e in events if e[1] in index]
    events.sort(key=lambda e: e[0])
    total_events = len(events)
    per_day = {}
    for e in events:
        d = local_day(e[0])
        per_day.setdefault(d, [0, 0])[0] += 1
    for a in order[1:]:
        d = local_day(a.start)
        per_day.setdefault(d, [0, 0])[1] += 1
    for p in prompts:
        per_day.setdefault(local_day(p), [0, 0])
    per_day.setdefault(local_day(start), [0, 0])
    if total_events > MAX_EVENTS:
        step = total_events / MAX_EVENTS
        events = [events[int(i * step)] for i in range(MAX_EVENTS)]
    replay = {
        'v': VERSION,
        'id': sid,
        'title': clip(title, 90),
        'project': project_of(cwd, folder),
        'cwd': cwd,
        'start': start,
        'end': end,
        'agents': [{
            'id': a.id,
            'parent': index.get(a.parent, 0) if a is not main else -1,
            'type': clip(a.type or ('main' if a is main else 'agent'), 32),
            'desc': clip(a.desc or ('Main conversation' if a is main else ''), 70),
            'model': clip(a.model, 80) if a.model else a.model,
            **({'effort': a.effort} if a.effort not in (None, '') else {}),
            'start': a.start - start,
            'end': a.end - start,
            'tools': a.tools,
            'out': a.out,
            'ctx': a.ctx,
            **({'status': a.status} if a.status else {}),
        } for a in order],
        # Each tool call: [ms, agent, tool, a few words, the folder it worked in].
        'events': [[e[0] - start, index[e[1]], clip(e[2], 60), e[3], place_of(e[4] if len(e) > 4 else '', cwd)]
                   for e in events],
        'prompts': sorted({p - start for p in prompts})[:400],
        'totalEvents': total_events,
        # Messages this chat sent to other chats: [ms, agent, the other chat].
        'links': [[t - start, index[aid], to] for t, aid, to in sorted(sends)
                  if aid in index and to != sid][:800],
        'tool': tool,
        'host': HOST,
        'account': account,
        # What flowed in and out: [ms, 0 in / 1 out, kind, label, times].
        'io': finish_io(io, start),
    }
    kinds = {}
    for a in order[1:]:
        kinds[clip(a.type, 32)] = kinds.get(clip(a.type, 32), 0) + 1
    summary = {
        'id': sid,
        'title': replay['title'],
        'project': replay['project'],
        'start': start,
        'end': end,
        'agents': len(order) - 1,
        'tools': sum(a.tools for a in order),
        'out': sum(a.out for a in order),
        'kinds': kinds,
        'models': sorted({clip(a.model, 80) for a in order if a.model})[:6],
        'act': [[d, v[0], v[1]] for d, v in sorted(per_day.items())],
        'tool': tool,
        'account': account,
    }
    waiting = sum(1 for x in replay['io'] if x[2] in ('queued', 'proposal'))
    if waiting:
        summary['waiting'] = waiting
    return replay, summary


def index_session(project_dir, folder, sid, account='default'):
    main_path = os.path.join(project_dir, sid + '.jsonl')
    side_dir = os.path.join(project_dir, sid)
    agents = {'main': Agent('main')}
    events, owners, spawns = [], {}, {}
    info = {'prompts': [], 'sends': [], 'io': []}
    scan_file(main_path, 'main', agents, events, owners, spawns, info)
    # flows: where each agent's own part of info['io'] is.
    journal, flows = {}, {}

    if os.path.isdir(side_dir):
        for root, _dirs, files in os.walk(side_dir):
            if os.path.basename(root) == 'tool-results':
                continue
            for name in sorted(files):
                if not name.endswith('.jsonl'):
                    continue
                if name == 'journal.jsonl':
                    journal.update(journal_ends(os.path.join(root, name)))
                    continue
                aid = name[:-6]
                if aid.startswith('agent-'):
                    aid = aid[6:]
                meta = read_dict(os.path.join(root, name[:-6] + '.meta.json'))
                if aid not in agents:
                    agents[aid] = Agent(aid)
                ag = agents[aid]
                ag.tool_use_id = text_or_none(meta.get('toolUseId'))
                first = len(info['io'])
                scan_file(os.path.join(root, name), aid, agents, events, owners, spawns, info)
                flows.setdefault(aid, []).extend(range(first, len(info['io'])))
                ag.type = text_or_none(meta.get('agentType')) or ag.type
                # What it was set to, when none of its requests said what was sent.
                if ag.effort is None and isinstance(meta.get('effort'), (str, int)) and meta['effort'] != '':
                    ag.effort = clip(meta['effort'], 16) if isinstance(meta['effort'], str) else meta['effort']
                ag.desc = text_or_none(meta.get('description')) or ag.desc
                rel = root.replace('\\', '/')
                if os.path.basename(root) == 'workflows' or '/workflows/' in rel:
                    ag.type = ag.type or 'workflow'

    main = agents['main']
    copied_to = info.get('copiedTo')
    if copied_to is not None:
        if main.start is None:   # forked, and nothing said since
            main.start = main.end = copied_to
        # An agent that ended before the fork was copied along with it, and so
        # was one that a copied call had started, and whatever that one started.
        calls = info.get('copiedCalls') or set()
        old = {a.id for a in agents.values() if a is not main and (
            a.end is not None and a.end <= copied_to or a.tool_use_id in calls)}
        grown = True
        while grown:
            more = {a.id for a in agents.values() if a is not main and a.id not in old and owners.get(a.tool_use_id) in old}
            old |= more
            grown = bool(more)
        for aid in old:
            del agents[aid]
        if old:
            theirs = {i for aid in old for i in flows.get(aid, ())}
            info['io'] = [x for i, x in enumerate(info['io']) if i not in theirs and x[0] is not None and x[0] > copied_to]
            info['sends'] = [x for x in info['sends'] if x[1] not in old]
    if main.start is None:
        return None
    for aid, t in (info.get('relayed') or {}).items():
        if aid in agents and agents[aid].start is None:   # it was asked, and never began
            agents[aid].start = agents[aid].end = t
    for ag in agents.values():
        if ag.id == 'main':
            continue
        ag.parent = owners.get(ag.tool_use_id) if ag.tool_use_id else None
        if ag.parent is None or ag.parent == ag.id or ag.parent not in agents:
            ag.parent = 'main'
        if ag.tool_use_id in spawns:
            kind, desc = spawns[ag.tool_use_id]
            ag.type = ag.type or kind
            ag.desc = ag.desc or desc
        ag.type = ag.type or 'agent'
        ag.desc = ag.desc or ag.first_prompt or ag.type
        ag.status = end_of(ag, info, journal)
    live = [a for a in agents.values() if a.start is not None]
    # Children after parents: a child never comes before the agent that started it.
    order = parents_first(main, [a for a in live if a.id != 'main'], agents)
    index = {a.id: i for i, a in enumerate(order)}
    title = ((DESKTOP.get(sid) or {}).get('title') or info.get('title')
             or clean_title(main.first_prompt) or 'Untitled chat')
    links = []
    for t, aid, to in info['sends']:
        other = resolve_target(sid, to)
        if other and other != sid:
            links.append((t, aid, other))
    began = info.get('cwd') or ''
    cwd = settled_cwd(began, info.get('cwds') or {})
    replay, summary = finish_replay(sid, title, cwd, folder, order, index, events,
                                    info['prompts'], links, 'claude', account, info['io'])
    if cwd != began:
        # The scratch folder it left: what else ran there is its work too.
        summary['began'] = norm_dir(began)
    sends = {}
    for _t, _aid, to in info['sends']:
        sends[to] = sends.get(to, 0) + 1
    if sends:
        summary['sends'] = sends
    if info.get('refs'):
        summary['refs'] = info['refs']
    if info.get('forkedFrom') and info['forkedFrom'] != sid:
        summary['forkedFrom'] = info['forkedFrom']
    return replay, summary


def signature(project_dir, sid):
    """Newest change time and total size of a chat's transcript files."""
    newest, size = 0.0, 0
    paths = [os.path.join(project_dir, sid + '.jsonl')]
    side = os.path.join(project_dir, sid)
    if os.path.isdir(side):
        for root, _dirs, files in os.walk(side):
            if os.path.basename(root) == 'tool-results':
                continue
            paths.extend(os.path.join(root, f) for f in files if f.endswith(('.jsonl', '.meta.json')))
    for path in paths:
        try:
            st = os.stat(path)
        except OSError:
            continue
        newest = max(newest, st.st_mtime)
        size += st.st_size
    return [round(newest, 3), size]


def claude_homes(home, projects=None, others=()):
    """(projects folder, account) for every Claude account folder, each once:
    those in the home folder, and `others`, set by CLAUDE_CONFIG_DIR."""
    if projects:
        name = os.path.basename(os.path.dirname(os.path.abspath(projects)))
        return [(projects, account_of(name, '.claude'))]
    found, seen = [], set()
    names = names_in(home)
    names.sort(key=lambda n: (n != '.claude', n))
    names = [n for n in names if n == '.claude' or n.startswith('.claude-')]
    for name, path in [(n, os.path.join(home, n, 'projects')) for n in names] + [
            (os.path.basename(os.path.normpath(p)), os.path.join(p, 'projects')) for p in others]:
        if not is_folder(path):
            continue
        real = os.path.normcase(os.path.realpath(path))
        if real in seen:
            continue
        seen.add(real)
        found.append((path, account_of(name, '.claude')))
    return found


# ---- Codex ------------------------------------------------------------------

ITEM_RE = re.compile(rb'"item":\{"type":"([A-Za-z]+)"')
MCP_RE = re.compile(rb'"server":"([^"]*)","tool":"([^"]*)"')
NAME_RE = re.compile(rb'"name":"([^"]{1,80})"')
MODEL_RE = re.compile(rb'"model":"([^"]{1,80})"')
LINE_TS_RE = re.compile(rb'^\{"timestamp":"([0-9T:\.\-]+)Z"')
SOURCE_ID_RE = re.compile(r'<source_thread_id>\s*([0-9a-fA-F-]{36})\s*</source_thread_id>')
QUIET_ITEMS = (b'AgentMessage', b'Reasoning', b'ContextCompaction', b'SubAgentActivity', b'UserMessage',
               b'FunctionCallOutput')
CALL_TYPES = (b'"type":"function_call"', b'"type":"custom_tool_call"', b'"type":"local_shell_call"',
              b'"type":"web_search_call"', b'"type":"tool_search_call"')
BIG_LINE = 2000000
BIG_PROMPT = 32 << 20


def codex_homes(home):
    """(home folder, account, sessions folders) for every Codex home, each once."""
    found, seen = [], set()
    names = names_in(home)
    names.sort(key=lambda n: (n != '.codex', n))
    for name in names:
        if name != '.codex' and not name.startswith('.codex-'):
            continue
        root = os.path.join(home, name)
        sessions = os.path.join(root, 'sessions')
        archived = os.path.join(root, 'archived_sessions')
        here = [d for d in (sessions, archived) if is_folder(d)]
        dirs = []
        for folder in here:   # homes may share one of the two by a link
            real = os.path.normcase(os.path.realpath(folder))
            if real not in seen:
                seen.add(real)
                dirs.append(folder)
        if not dirs and (here or not is_there(os.path.join(root, 'thread_history_1.sqlite'))):
            continue
        real = os.path.normcase(os.path.realpath(dirs[0] if dirs else sessions))
        found.append((root, account_of(name, '.codex'), dirs, real))
    return found


def sqlite_uri(path, mode='mode=ro'):
    url = pathname2url(os.path.abspath(path)) if pathname2url else os.path.abspath(path)
    if not url.startswith('/'):
        url = '/' + url
    return 'file:' + url + '?' + mode


def open_ro(path):
    """A read-only connection. A WAL index whose folder refuses its shared-memory
    file cannot open read-only; then it opens immutable, as a snapshot."""
    last = None
    for mode in ('mode=ro', 'immutable=1'):
        try:
            conn = sqlite3.connect(sqlite_uri(path, mode), uri=True, timeout=0.3)
            conn.execute('SELECT 1 FROM sqlite_master LIMIT 1')
            if mode != 'mode=ro' and os.path.exists(path + '-wal') and os.path.getsize(path + '-wal'):
                unread(path, 'its latest changes are out of reach')
            return conn
        except Exception as err:
            last = err
    raise last


def load_codex_db(root):
    """Thread facts from state_5.sqlite, read-only; {} when it cannot be read."""
    path = os.path.join(root, 'state_5.sqlite')
    threads, edges = {}, {}
    if not has_data(path):
        # Chats known to the databases alone need this one to be found.
        if any(re.fullmatch(r'(?:state|thread_history)_\d+\.sqlite', name) and name != os.path.basename(path)
               for name in names_in(root)):
            unread(path, 'it is missing beside its companions')
        return threads, edges, 'missing'
    try:
        conn = open_ro(path)
    except Exception as err:
        return threads, edges, str(err)
    try:
        cols = {r[1] for r in conn.execute("SELECT * FROM pragma_table_info('threads')")}
        if 'id' not in cols:
            return threads, edges, 'no threads table'
        want = ['id', 'title', 'name', 'cwd', 'thread_source', 'source', 'agent_nickname', 'agent_role',
                'agent_path', 'model', 'created_at_ms', 'created_at']
        sel = ', '.join(c if c in cols else 'NULL' for c in want)
        for row in conn.execute('SELECT %s FROM threads' % sel):
            rec = dict(zip(want, row))
            spawn = {}
            src = rec.get('source')
            if isinstance(src, str) and src.startswith('{'):
                try:
                    spawn = ((json.loads(src).get('subagent') or {}).get('thread_spawn')) or {}
                except Exception:
                    spawn = {}
                if not isinstance(spawn, dict):
                    spawn = {}
            rec['spawn_parent'] = spawn.get('parent_thread_id')
            rec['agent_nickname'] = rec.get('agent_nickname') or spawn.get('agent_nickname')
            rec['agent_role'] = rec.get('agent_role') or spawn.get('agent_role')
            rec['agent_path'] = rec.get('agent_path') or spawn.get('agent_path')
            threads[rec['id']] = rec
        ecols = {r[1] for r in conn.execute("SELECT * FROM pragma_table_info('thread_spawn_edges')")}
        if {'parent_thread_id', 'child_thread_id'} <= ecols:
            status = 'status' if 'status' in ecols else 'NULL'
            for child, parent, state in conn.execute(
                    'SELECT child_thread_id, parent_thread_id, %s FROM thread_spawn_edges' % status):
                edges[child] = parent
                # A closed spawn edge: the coordinator closed that agent.
                if state == 'closed' and child in threads:
                    threads[child]['closed'] = True
        return threads, edges, None
    except Exception as err:
        return {}, {}, str(err)
    finally:
        conn.close()


TURN_STATUS = {'completed': 'completed', 'failed': 'failed', 'interrupted': 'interrupted',
               'inProgress': 'running'}


def load_codex_turns(root):
    """thread id -> {'status': its latest turn's, 'offsets': [(started s, byte offset)]}, from
    thread_history_1.sqlite, read-only; {} when it cannot be read."""
    path = os.path.join(root, 'thread_history_1.sqlite')
    turns = {}
    if not os.path.exists(path):
        return turns
    try:
        conn = open_ro(path)
    except Exception:
        return turns
    try:
        cols = {r[1] for r in conn.execute("SELECT * FROM pragma_table_info('thread_turns')")}
        if not {'thread_id', 'status', 'rollout_ordinal'} <= cols:
            return turns
        pick = ', '.join(c if c in cols else 'NULL' for c in ('started_at', 'rollout_byte_offset'))
        rows = conn.execute('SELECT thread_id, status, rollout_ordinal, %s FROM thread_turns' % pick)
        for tid, status, ordinal, started, offset in rows:
            one = turns.setdefault(tid, {'status': '', 'ord': -1, 'offsets': []})
            if isinstance(ordinal, int) and ordinal > one['ord']:
                one['ord'], one['status'] = ordinal, TURN_STATUS.get(status, '')
            if isinstance(offset, int) and offset >= 0:
                one['offsets'].append((started, offset))
    except Exception:
        return {}
    finally:
        conn.close()
    return turns


def load_codex_queue(root):
    """thread id -> [(ms, text)] of messages queued behind its running turn."""
    path = os.path.join(root, 'queue_1.sqlite')
    queued = {}
    if not os.path.exists(path):
        return queued
    try:
        conn = open_ro(path)
    except Exception:
        return queued
    try:
        rows = conn.execute('SELECT thread_id, payload_json, created_at_ms FROM queued_items ORDER BY queue_order')
        for tid, payload, at in rows:
            text = ''
            try:
                for block in (json.loads(payload).get('UserInput') or {}).get('content') or []:
                    if isinstance(block, dict) and isinstance(block.get('text'), str):
                        text = block['text']
                        break
            except Exception:
                pass
            if isinstance(at, int) and time_or_none(at):
                queued.setdefault(tid, []).append((at, clip(text, 70) if text.strip() else 'Queued message'))
    except Exception:
        return {}
    finally:
        conn.close()
    return queued


def own_offset(turns, created_ms):
    """Where a thread's own turns start in its rollout: a fork's file begins with
    the history it copied. 0 when unknown."""
    if not turns or not created_ms:
        return 0
    own = [off for started, off in turns.get('offsets') or ()
           if isinstance(started, (int, float)) and started * 1000 >= created_ms - 1000]
    return min(own) if own else 0


ZSTD = shutil.which('zstd') or next(
    (p for p in ('/opt/homebrew/bin/zstd', '/usr/local/bin/zstd', '/usr/bin/zstd') if os.path.exists(p)), None)
DB_MARK = 'codexdb:'


def rollout_files(dirs):
    """thread id -> rollout path, for every rollout under these folders. Codex
    compresses older rollouts to .jsonl.zst; a plain copy wins over one."""
    files, walked = {}, set()
    for top in dirs:
        # A year moved to another disk and linked back is still read; each
        # place once, so a link up the tree does not go round.
        for root, below, names in os.walk(top, onerror=lambda err: unread(err.filename, err), followlinks=True):
            real = os.path.normcase(os.path.realpath(root))
            if real in walked:
                below[:] = []
                continue
            walked.add(real)
            for name in names:
                if not name.startswith('rollout-'):
                    if os.path.islink(os.path.join(root, name)):
                        is_there(os.path.join(root, name))   # a folder whose disk is away reads as a file
                    continue
                packed = name.endswith('.jsonl.zst')
                stem = name[:-4] if packed else name
                if not stem.endswith('.jsonl') or len(stem) <= 42:
                    continue
                tid = stem[-42:-6]
                if not UUID_RE.match(tid):
                    continue
                path = os.path.join(root, name)
                if not packed or tid not in files:
                    files[tid] = path
    return files


class Unzstd:
    """A compressed rollout read line by line through the zstd tool."""

    def __init__(self, path):
        self.proc = subprocess.Popen([ZSTD, '-dcq', path], stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, bufsize=1 << 20)
        self.out = self.proc.stdout

    def __iter__(self):
        return iter(self.out)

    def failed(self):
        """Once read to its end: whether the tool could not unpack all of it."""
        return self.proc.wait() != 0

    def readline(self, limit=-1):
        return self.out.readline(limit)

    def read(self, n=-1):
        return self.out.read(n)

    def skip(self, n):
        while n > 0:
            chunk = self.out.read(min(n, 1 << 20))
            if not chunk:
                return
            n -= len(chunk)

    def close(self):
        try:
            self.out.close()
        finally:
            if self.proc.poll() is None:
                self.proc.kill()
            self.proc.wait()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


def is_zst(path):
    return isinstance(path, str) and path.endswith('.zst')


def readable(path):
    """Whether this machine can read the rollout: a .zst needs the zstd tool."""
    return not is_zst(path) or ZSTD is not None


# ---- Codex chats whose rollout is gone: thread_history_1.sqlite --------------
# Codex deletes the rollouts of archived chats but keeps their items in its
# history database. Those items are turned back into the rollout lines
# scan_rollout reads (camelCase items -> the rollout's PascalCase ones).

DB_TYPES = {'commandExecution': 'CommandExecution', 'mcpToolCall': 'McpToolCall', 'fileChange': 'FileChange',
            'imageView': 'ImageView', 'collabAgentToolCall': 'CollabAgentToolCall', 'webSearch': 'WebSearch',
            'userMessage': 'UserMessage', 'functionCallOutput': 'FunctionCallOutput',
            'imageGeneration': 'ImageGeneration'}
DB_ACTIONS = {'read': 'read', 'listFiles': 'list_files', 'search': 'search'}


def load_codex_items(root):
    """thread id -> [item count, newest ordinal] in thread_history_1.sqlite; {} when unread."""
    path = os.path.join(root, 'thread_history_1.sqlite')
    found = {}
    if not has_data(path):
        if any(re.fullmatch(r'thread_history_\d+\.sqlite', name) and name != os.path.basename(path)
               for name in names_in(root)):
            unread(path, 'only another version of it is here')
        return found
    try:
        conn = open_ro(path)
    except Exception as err:
        unread(path, err)
        return found
    try:
        cols = {r[1] for r in conn.execute("SELECT * FROM pragma_table_info('thread_items')")}
        if not {'thread_id', 'item_json', 'rollout_ordinal'} <= cols:
            unread(path, 'its tables have changed')
            return found
        newest = 'MAX(updated_at_ordinal)' if 'updated_at_ordinal' in cols else 'MAX(rollout_ordinal)'
        for tid, count, top in conn.execute(
                'SELECT thread_id, COUNT(*), %s FROM thread_items GROUP BY thread_id' % newest):
            found[tid] = [count, top or 0]
    except Exception as err:
        unread(path, err)
        return {}
    finally:
        conn.close()
    return found


def db_item(item):
    """A history-database item as the rollout's item_completed item, or None."""
    kind = DB_TYPES.get(item.get('type'))
    if kind is None:
        return None
    out = {'type': kind}
    if kind == 'CommandExecution':
        out['command'] = item.get('command')
        out['cwd'] = text_or_none(item.get('cwd'))
        parsed = []
        for act in item.get('commandActions') or ():
            if isinstance(act, dict) and act.get('type') in DB_ACTIONS:
                parsed.append({'type': DB_ACTIONS[act['type']], 'name': act.get('name'), 'path': act.get('path'),
                               'query': act.get('query')})
        out['parsed_cmd'] = parsed
    elif kind == 'McpToolCall':
        out.update(server=item.get('server'), tool=item.get('tool'), arguments=item.get('arguments'))
    elif kind == 'FileChange':
        changes = item.get('changes')
        if isinstance(changes, list):
            out['changes'] = {c['path']: {} for c in changes if isinstance(c, dict) and isinstance(c.get('path'), str)}
        elif isinstance(changes, dict):
            out['changes'] = {k: {} for k in changes}
    elif kind == 'ImageView':
        out['path'] = item.get('path')
    elif kind == 'CollabAgentToolCall':
        out['tool'] = item.get('tool')
    elif kind == 'UserMessage':
        out['content'] = [b for b in item.get('content') or () if isinstance(b, dict) and b.get('type') == 'text'][:1]
    elif kind == 'FunctionCallOutput':
        out['name'] = item.get('name')
        out['output'] = str(item.get('output') or '')[:2000]
    return out


def iso_ms(ms):
    stamp = datetime.datetime.fromtimestamp(ms / 1000.0, datetime.timezone.utc)
    return stamp.strftime('%Y-%m-%dT%H:%M:%S.') + '%03dZ' % (ms % 1000)


def db_lines(path, tid):
    """The thread's items from the history database, as rollout lines."""
    lines = []
    try:
        conn = open_ro(path)
    except Exception as err:
        unread(path, err)
        return lines
    try:
        cols = {r[1] for r in conn.execute("SELECT * FROM pragma_table_info('thread_items')")}
        started = 'started_at_ms' if 'started_at_ms' in cols else 'NULL'
        rows = conn.execute('SELECT item_json, created_at_ms, %s FROM thread_items WHERE thread_id = ? '
                            'ORDER BY rollout_ordinal' % started, (tid,))
        for raw, created, began in rows:
            try:
                item = db_item(json.loads(raw))
            except Exception:
                continue
            at = time_or_none(began) or time_or_none(created)
            if item is None or at is None:
                continue
            line = {'timestamp': iso_ms(at)[:-1] + 'Z', 'type': 'event_msg',
                    'payload': {'type': 'item_completed', 'item': item, 'started_at_ms': at}}
            lines.append(json.dumps(line, separators=(',', ':')).encode() + b'\n')
    except Exception as err:
        unread(path, err)
    finally:
        conn.close()
    return lines


def db_meta(rec):
    """A rollout header made from the thread's state_5 row, for a thread with no rollout."""
    src = rec.get('source')
    if isinstance(src, str) and src.startswith('{'):
        try:
            src = json.loads(src)
        except Exception:
            pass
    born = created_ms(rec, {})
    meta = {'source': src, 'cwd': text_or_none(rec.get('cwd')) or '', 'thread_source': rec.get('thread_source')}
    if born:
        meta['timestamp'] = iso_ms(born)
    return meta


def rollout_meta(path):
    """The rollout's session_meta payload, or {}."""
    try:
        handle = open_from(path, 0)
        if handle is None:
            return {}
        with handle as fh:
            first = fh.readline(4000000)
        rec = json.loads(first)
        if rec.get('type') == 'session_meta' and isinstance(rec.get('payload'), dict):
            return rec['payload']
    except Exception:
        pass
    return {}


def shell_detail(item):
    parsed = item.get('parsed_cmd')
    if isinstance(parsed, list) and parsed and isinstance(parsed[0], dict):
        p = parsed[0]
        if p.get('type') in ('read', 'list_files', 'search'):
            for key in ('name', 'path', 'query'):
                if isinstance(p.get(key), str) and p.get(key):
                    return clip(base_name(p[key]) if key != 'query' else p[key], 48)
    return program_of(item.get('command'))


def codex_event(item):
    """(tool name, detail, folder) for one completed Codex item, or None."""
    kind = item.get('type')
    if kind == 'CommandExecution':
        cwd = text_or_none(item.get('cwd'))
        cmd = item.get('command')
        text = cmd[-1] if isinstance(cmd, list) and cmd else cmd
        return 'shell', shell_detail(item), cli_of('shell', text) or (cwd if isinstance(cwd, str) else '')
    if kind == 'McpToolCall':
        server, tool = item.get('server') or '?', item.get('tool') or '?'
        args = item.get('arguments')
        detail = detail_of(tool, args)
        if not detail and isinstance(args, dict) and isinstance(args.get('title'), str):
            detail = clip(args['title'], 48)
        return 'mcp__%s__%s' % (server, tool), detail, cli_of('mcp__%s__%s' % (server, tool), None)
    if kind == 'FileChange':
        changes = item.get('changes')
        names = list(changes) if isinstance(changes, dict) else []
        detail = base_name(names[0]) if names else ''
        if len(names) > 1:
            detail += ' +%d' % (len(names) - 1)
        return 'apply_patch', clip(detail, 48), dir_of('', {'file_path': names[0]}) if names else ''
    if kind == 'Extension':
        return item.get('kind') or 'extension', detail_of('', item)
    if kind == 'ImageView':
        return 'view_image', clip(base_name(item.get('path') or ''), 48), dir_of('', {'file_path': item.get('path') or ''})
    if kind == 'CollabAgentToolCall':
        return item.get('tool') or 'collab', ''
    return kind or '?', ''


def open_from(path, offset):
    """The rollout, opened at `offset` on a line's start; None when unreadable.
    A .zst rollout streams through zstd; a history-database thread is rebuilt."""
    if path.startswith(DB_MARK):
        db, _, tid = path[len(DB_MARK):].rpartition('|')
        return io.BytesIO(b''.join(db_lines(db, tid)))
    if is_zst(path):
        if ZSTD is None:
            return None
        try:
            handle = Unzstd(path)
        except OSError:
            return None
        if offset > 0:
            handle.skip(offset - 1)
            if handle.read(1) != b'\n':
                handle.readline()
        return handle
    try:
        handle = open(path, 'rb')
    except OSError:
        return None
    if offset > 0:
        try:
            if offset < os.fstat(handle.fileno()).st_size:
                handle.seek(offset - 1)
                if handle.read(1) != b'\n':
                    handle.readline()   # landed mid-line: start at the next one
        except OSError:
            handle.seek(0)
    return handle


def item_io(item, at, is_root, info):
    """What one completed Codex item moved in or out of the chat."""
    kind = item.get('type')
    if kind == 'FileChange':
        changes = item.get('changes')
        for name in (list(changes) if isinstance(changes, dict) else [])[:8]:
            info['io'].append((at, OUT, file_kind(name), clip(base_name(name), 60)))
    elif kind == 'CommandExecution':
        parsed = item.get('parsed_cmd')
        for p in (parsed if isinstance(parsed, list) else [])[:4]:
            if isinstance(p, dict) and p.get('type') == 'read':
                name = p.get('path') or p.get('name')
                if isinstance(name, str) and name:
                    info['io'].append((at, IN, file_kind(name), clip(base_name(name), 60)))
    elif kind == 'ImageView' and isinstance(item.get('path'), str):
        info['io'].append((at, IN, 'doc', clip(base_name(item['path']), 60)))


def scan_rollout(path, aid, agent, events, info, is_root, since=0, offset=0):
    """Fold one Codex rollout into its agent and the chat's events.

    A thread forked from another, or spawned with its history, begins with
    lines it copied: `offset` skips them when the turn index knows where its
    own turns start, and lines dated before `since` (ms) are left out."""
    calls = []          # response_item calls, used only when no item events exist
    own_events = 0
    out_total = 0
    handle = open_from(path, offset)
    if handle is None:
        if is_root:
            raise OSError('cannot open %s' % path)   # not an empty chat
        return

    def fold(raw):
        nonlocal own_events, out_total
        head = raw[:700]
        m = LINE_TS_RE.match(head)
        t = ts_ms(m.group(1).decode()) if m else None
        if since and t is not None and t < since:
            return
        if t is not None:
            agent.start = t if agent.start is None else min(agent.start, t)
            agent.end = t if agent.end is None else max(agent.end, t)
        if b'"type":"event_msg"' in head:
            if b'"type":"item_completed"' in head:
                im = ITEM_RE.search(head)
                kind = im.group(1) if im else b''
                if kind in QUIET_ITEMS and kind not in (b'UserMessage', b'FunctionCallOutput'):
                    return
                if len(raw) > BIG_LINE:
                    if kind in QUIET_ITEMS:
                        return
                    name = 'shell' if kind == b'CommandExecution' else kind.decode() or '?'
                    mm = MCP_RE.search(head) if kind == b'McpToolCall' else None
                    if mm:
                        name = 'mcp__%s__%s' % (mm.group(1).decode('utf-8', 'replace'),
                                                mm.group(2).decode('utf-8', 'replace'))
                    if t is not None:
                        agent.tools += 1
                        own_events += 1
                        events.append((t, aid, name, ''))
                    return
                try:
                    payload = json.loads(raw).get('payload') or {}
                except Exception:
                    return
                item = payload.get('item') if isinstance(payload, dict) else None
                if not isinstance(item, dict):
                    return
                at = payload.get('started_at_ms')
                at = time_or_none(at) or t
                if kind == b'UserMessage':
                    text = ''
                    for block in item.get('content') or []:
                        if isinstance(block, dict) and isinstance(block.get('text'), str):
                            text = block['text']
                            break
                    if text and not agent.first_prompt and not text.lstrip().startswith('<'):
                        agent.first_prompt = clip(text, 160)
                    if is_root and at is not None:
                        info['prompts'].append(at)
                        if text and not text.lstrip().startswith('<'):
                            info['io'].append((at, IN, 'prompt', clip(text, 70)))
                    return
                if kind == b'FunctionCallOutput':
                    if is_root and item.get('name') == 'create_thread' and not info.get('created_by'):
                        sm = SOURCE_ID_RE.search(str(item.get('output') or '')[:2000])
                        if sm:
                            info['created_by'] = sm.group(1)
                    return
                ev = codex_event(item)
                if ev is None or at is None:
                    return
                agent.tools += 1
                own_events += 1
                events.append((at, aid, ev[0], ev[1], ev[2] if len(ev) > 2 else ''))
                item_io(item, at, is_root, info)
                if item.get('type') == 'McpToolCall':
                    args = item.get('arguments') if isinstance(item.get('arguments'), dict) else {}
                    tool = item.get('tool') or ''
                    to = None
                    if tool == 'send_message_to_thread':
                        to = args.get('threadId') or args.get('thread_id')
                    elif tool == 'send_message':
                        to = args.get('session_id') or args.get('sessionId') or args.get('to')
                    if isinstance(to, str) and to:
                        info['sends'].append((at, aid, to))
                        info['io'].append((at, OUT, 'chat', chat_label(to)))
            elif b'"type":"token_count"' in head and len(raw) < 200000:
                try:
                    tinfo = (json.loads(raw).get('payload') or {}).get('info') or {}
                except Exception:
                    return
                total = tinfo.get('total_token_usage') or {}
                last = tinfo.get('last_token_usage') or {}
                out_total = max(out_total, int(total.get('output_tokens') or 0))
                agent.ctx = max(agent.ctx, int(last.get('input_tokens') or 0))
            elif b'"type":"user_message"' in head and len(raw) < 200000:
                # Older rollouts: the user's turn as an event.
                try:
                    text = (json.loads(raw).get('payload') or {}).get('message') or ''
                except Exception:
                    text = ''
                if isinstance(text, str) and text and not agent.first_prompt and not text.startswith('<'):
                    agent.first_prompt = clip(text, 160)
                if is_root and t is not None:
                    info['prompts'].append(t)
                    if isinstance(text, str) and text and not text.startswith('<'):
                        info['io'].append((t, IN, 'prompt', clip(text, 70)))
        elif b'"type":"turn_context"' in head:
            mm = MODEL_RE.search(raw[:20000])
            if mm and not agent.model:
                agent.model = mm.group(1).decode('utf-8', 'replace')
        elif b'"type":"response_item"' in head and any(c in head for c in CALL_TYPES):
            nm = NAME_RE.search(head)
            if t is not None:
                calls.append((t, nm.group(1).decode('utf-8', 'replace') if nm else 'tool'))

    with handle:
        read_rows(handle, fold, path)
        if is_root and isinstance(handle, Unzstd) and handle.failed():
            raise OSError('cannot unpack %s' % path)
    agent.out = out_total
    if own_events == 0 and calls:
        for t, name in calls:
            agent.tools += 1
            events.append((t, aid, name, ''))


def codex_sig(paths, items=None):
    newest, size = 0.0, 0
    for path in paths:
        if path.startswith(DB_MARK):
            count, top = (items or {}).get(path.rpartition('|')[2]) or (0, 0)
            size += count
            newest = max(newest, float(top))
            continue
        try:
            st = os.stat(path)
        except OSError:
            continue
        newest = max(newest, st.st_mtime)
        size += st.st_size
    return [round(newest, 3), size, len(paths)]


META_KEEP = ('source', 'session_id', 'parent_thread_id', 'thread_source', 'timestamp', 'cwd', 'agent_path',
             'agent_nickname', 'agent_role', 'forked_from_id', 'forked_from_thread_id', 'forkedFromId', 'id')


def packed_meta(path, root):
    """rollout_meta, remembered across runs by path|size|mtime: a compressed
    rollout's header costs a zstd process, and opening every plain one, near
    two thousand, costs about a second."""
    known = root.setdefault('metaCache', {})
    try:
        st = os.stat(path)
        key = '%s|%d|%d' % (path, st.st_size, int(st.st_mtime))
    except OSError:
        return {}
    meta = known.get(key)
    if not isinstance(meta, dict):
        meta = {k: v for k, v in rollout_meta(path).items() if k in META_KEEP}
        known[key] = meta
    root.setdefault('metaUsed', {})[key] = meta
    return meta


def plan_codex(root):
    """Group one Codex home's rollouts into chats: {root id: [thread ids]}."""
    threads, edges, db_error = load_codex_db(root['home'])
    root['turns'] = load_codex_turns(root['home'])
    root['queued'] = load_codex_queue(root['home'])
    root['items'] = load_codex_items(root['home'])
    files = root['files']
    # A thread whose rollout is gone (Codex deletes archived chats' rollouts), or
    # cannot be read here, is rebuilt from the history database when it is there.
    history = os.path.join(root['home'], 'thread_history_1.sqlite')
    for tid in threads:
        if tid in root['items'] and (tid not in files or not readable(files[tid])):
            if not safe_id(tid):
                refuse_id(tid, 'codex')
                continue
            files[tid] = DB_MARK + history + '|' + tid
    packed = [t for t, path in files.items() if not readable(path)]
    if packed:
        unread('%d compressed chats in %s, which need the zstd tool' % (len(packed), root['home']))
    root['packed'] = packed
    for tid in packed:
        del files[tid]
    metas = {tid: (db_meta(threads.get(tid) or {}) if path.startswith(DB_MARK) else packed_meta(path, root))
             for tid, path in files.items()}

    def parent_of(tid):
        named = parent_named(tid)
        return named if isinstance(named, str) else None

    def parent_named(tid):
        if tid in edges:
            return edges[tid]
        rec = threads.get(tid) or {}
        if rec.get('spawn_parent'):
            return rec['spawn_parent']
        meta = metas.get(tid) or {}
        src = meta.get('source')
        if isinstance(src, dict) and isinstance(src.get('subagent'), dict):
            spawn = src['subagent'].get('thread_spawn')
            if isinstance(spawn, dict) and spawn.get('parent_thread_id'):
                return spawn['parent_thread_id']
            return meta.get('parent_thread_id') or (meta.get('session_id') if meta.get('session_id') != tid else None)
        if (rec.get('thread_source') or meta.get('thread_source')) in ('subagent', 'guardian_review'):
            return meta.get('parent_thread_id')
        return None

    parents = {}
    for tid in files:
        seen, cur, found = {tid}, tid, None
        while True:
            p = parent_of(cur)
            if not p or p in seen:
                break
            if p in files:
                found = p
                break
            seen.add(p)
            cur = p
        if found is None:
            sess = (metas.get(tid) or {}).get('session_id')
            if parent_of(tid) and isinstance(sess, str) and sess != tid and sess in files:
                found = sess
        parents[tid] = found

    def root_of(tid):
        seen = {tid}
        while parents.get(tid) and parents[tid] not in seen:
            tid = parents[tid]
            seen.add(tid)
        return tid

    # Auto-review threads are not agents of their own: each becomes one
    # 'auto_review' event on the thread whose action it reviewed.
    reviews, skip = {}, set()
    for tid in files:
        rec, meta = threads.get(tid) or {}, metas.get(tid) or {}
        src = meta.get('source')
        guardian = (rec.get('thread_source') or meta.get('thread_source')) == 'guardian_review' or (
            isinstance(src, dict) and isinstance(src.get('subagent'), dict)
            and src['subagent'].get('other') == 'guardian')
        if guardian:
            skip.add(tid)
            at = ts_ms(str(meta.get('timestamp') or ''))
            if parents.get(tid) and at is not None:
                reviews.setdefault(parents[tid], []).append(at)
    chats = {}
    for tid in files:
        if tid in skip:
            continue
        chats.setdefault(root_of(tid), []).append(tid)
    return chats, parents, threads, metas, db_error, reviews


def created_ms(rec, meta):
    at = rec.get('created_at_ms')
    if isinstance(at, int) and time_or_none(at):
        return at
    if isinstance(rec.get('created_at'), int) and time_or_none(rec['created_at'] * 1000):
        return rec['created_at'] * 1000
    return ts_ms(str(meta.get('timestamp') or '')) or 0


def copied_prefix(tid, root_id, rec, meta, turns):
    """(since ms, byte offset) past the history a thread copied, or (0, 0)."""
    src = meta.get('source')
    is_sub = tid != root_id or isinstance(src, dict) and isinstance(src.get('subagent'), dict)
    forked = any(isinstance(meta.get(k), str) for k in ('forked_from_id', 'forked_from_thread_id', 'forkedFromId'))
    if not (is_sub or forked):
        return 0, 0
    born = created_ms(rec, meta)
    return (born - 1000 if born else 0), own_offset(turns.get(tid), born)


def agent_name(rec, meta):
    """The last part of its agent path, else its nickname: the Swarm Companion's rule."""
    path = rec.get('agent_path') or meta.get('agent_path')
    if isinstance(path, str) and path.strip('/'):
        return path.rstrip('/').rsplit('/', 1)[-1]
    return rec.get('agent_nickname') or meta.get('agent_nickname') or ''


def index_codex_chat(root_id, members, home, parents, threads, metas, reviews):
    files = home['files']
    turns = home.get('turns') or {}
    agents, events = {}, []
    info = {'prompts': [], 'sends': [], 'io': []}
    for tid in members:
        ag = agents[tid] = Agent(tid)
        since, offset = copied_prefix(tid, root_id, threads.get(tid) or {}, metas.get(tid) or {}, turns)
        scan_rollout(files[tid], tid, ag, events, info, tid == root_id, since, offset)
        for at in reviews.get(tid) or ():
            events.append((at, tid, 'auto_review', ''))
    main = agents[root_id]
    if main.start is None:
        return None
    for tid, ag in agents.items():
        rec = threads.get(tid) or {}
        meta = metas.get(tid) or {}
        ag.model = rec.get('model') or ag.model
        # Its latest turn's status; a closed spawn edge closes it.
        ag.status = 'closed' if rec.get('closed') else (turns.get(tid) or {}).get('status', '')
        if tid == root_id:
            ag.type = 'main'
            continue
        ag.parent = parents.get(tid) if parents.get(tid) in agents else root_id
        ag.type = rec.get('agent_role') or meta.get('agent_role') or 'agent'
        ag.desc = agent_name(rec, meta) or ag.first_prompt or ag.type
    # Messages queued behind the chat's running turn, still waiting.
    for at, text in (home.get('queued') or {}).get(root_id) or ():
        info['io'].append((at, IN, 'queued', text))
        main.end = max(main.end, at)
    live = [a for a in agents.values() if a.start is not None]
    # Children after parents: a child never starts before the thread that spawned it.
    order = parents_first(main, [a for a in live if a.id != root_id], agents)
    index = {a.id: i for i, a in enumerate(order)}
    rec = threads.get(root_id) or {}
    meta = metas.get(root_id) or {}
    db_title = ' '.join(str(rec.get('name') or '').split()) or ' '.join(str(rec.get('title') or '').split())
    title = db_title or clean_title(main.first_prompt) or 'Untitled chat'
    cwd = text_or_none(rec.get('cwd')) or text_or_none(meta.get('cwd')) or ''
    links = []
    for t, aid, to in info['sends']:
        other = resolve_target(root_id, to)
        if other and other != root_id:
            links.append((t, aid, other))
    replay, summary = finish_replay(root_id, title, cwd, 'codex', order, index, events, info['prompts'],
                                    links, 'codex', home['account'], info['io'])
    sends = {}
    for _t, _aid, to in info['sends']:
        sends[to] = sends.get(to, 0) + 1
    if sends:
        summary['sends'] = sends
    created_by = info.get('created_by')
    if created_by and created_by != root_id:
        summary['createdBy'] = created_by
    for key in ('forked_from_id', 'forked_from_thread_id', 'forkedFromId'):
        val = meta.get(key)
        if isinstance(val, str) and UUID_RE.match(val) and val != root_id:
            summary['forkedFrom'] = val
            break
    return replay, summary


# ---- Antigravity and Cursor -------------------------------------------------
# Their tool names and argument keys are mapped onto the ones the map already
# reads (Read, Edit, Bash, file_path, path, command...), so a call is coloured
# and placed the same way whichever tool made it.

FOREIGN_TOOLS = {
    'view_file': 'Read', 'read_file': 'Read', 'view_file_outline': 'Read', 'view_code_item': 'Read',
    'list_dir': 'list_dir', 'grep_search': 'Grep', 'find_by_name': 'Glob', 'codebase_search': 'search',
    'write_to_file': 'Write', 'write_file': 'Write', 'edit_file': 'Edit', 'replace_file_content': 'Edit',
    'multi_replace_file_content': 'MultiEdit', 'run_command': 'Bash', 'command_status': 'Bash',
    'send_command_input': 'Bash', 'read_url_content': 'WebFetch', 'search_web': 'WebSearch',
    'webview_browser': 'WebFetch', 'invoke_subagent': 'Agent', 'browser_subagent': 'Agent',
    # Cursor
    'StrReplace': 'Edit', 'Delete': 'Edit', 'Shell': 'Bash', 'AwaitShell': 'Bash', 'LS': 'list_dir',
    'ReadLints': 'Read', 'Task': 'Agent',
}
FOREIGN_KEYS = {'file_path': ('file_path', 'AbsolutePath', 'TargetFile', 'target_file', 'filePath'),
                'path': ('path', 'Path', 'SearchPath', 'DirectoryPath', 'SearchDirectory', 'target_directory'),
                'command': ('command', 'CommandLine', 'commandLine'),
                'cwd': ('Cwd', 'cwd', 'working_directory', 'workdir'),
                'query': ('query', 'Query', 'search_term', 'Pattern', 'pattern', 'glob_pattern'),
                'url': ('url', 'Url', 'URL'),
                'description': ('description', 'toolSummary', 'Description')}


def foreign_call(name, args):
    """(tool name, detail, folder) for an Antigravity or Cursor call, in the map's own terms."""
    inp = {}
    if isinstance(args, dict):
        for want, keys in FOREIGN_KEYS.items():
            for k in keys:
                if isinstance(args.get(k), str) and args[k]:
                    inp[want] = args[k]
                    break
        urls = args.get('urls')
        if 'url' not in inp and isinstance(urls, list) and urls and isinstance(urls[0], str):
            inp['url'] = urls[0]
    if name == 'CallDynamicTool' and isinstance(args, dict):
        details = args.get('mcpDetails') if isinstance(args.get('mcpDetails'), dict) else {}
        server = details.get('serverName') or args.get('namespace') or 'tool'
        name = 'mcp__%s__%s' % (server, args.get('toolName') or 'call')
        inner = args.get('arguments')
        return name, detail_of(name, inner if isinstance(inner, dict) else {}), ''
    tool = FOREIGN_TOOLS.get(name, name)
    for key in ('file_path', 'path'):
        if key in inp:
            inp[key] = inp[key][7:] if inp[key].startswith('file://') else inp[key]
    if tool == 'Bash':
        cmd = inp.get('command') or ''
        return tool, program_of(cmd), cli_of('Bash', cmd) or inp.get('cwd', '')
    detail = detail_of(tool, {k: v for k, v in inp.items() if k != 'description'}) or detail_of(tool, inp)
    return tool, detail, dir_of(tool, inp)


def pb_varint(buf, pos):
    val = shift = 0
    while pos < len(buf):
        b = buf[pos]
        pos += 1
        val |= (b & 0x7f) << shift
        shift += 7
        if b < 0x80:
            return val, pos
        if shift > 63:
            break
    return None, len(buf) + 1


def pb_fields(buf):
    """(field, value) at one protobuf level: ints for varints, bytes otherwise."""
    pos = 0
    while buf and pos < len(buf):
        tag, pos = pb_varint(buf, pos)
        if tag is None:
            return
        wire, field = tag & 7, tag >> 3
        if wire == 0:
            val, pos = pb_varint(buf, pos)
        elif wire == 1:
            val, pos = buf[pos:pos + 8], pos + 8
        elif wire == 5:
            val, pos = buf[pos:pos + 4], pos + 4
        elif wire == 2:
            n, pos = pb_varint(buf, pos)
            if n is None or pos + n > len(buf):
                return
            val, pos = buf[pos:pos + n], pos + n
        else:
            return
        yield field, val


def pb_get(buf, path):
    """The first value along a field path, or None."""
    for want in path:
        if not isinstance(buf, (bytes, bytearray, memoryview)):
            return None
        buf = next((v for f, v in pb_fields(buf) if f == want), None)
    return buf


def pb_text(buf, path):
    val = pb_get(buf, path)
    if isinstance(val, (bytes, bytearray, memoryview)):
        try:
            return bytes(val).decode('utf-8')
        except UnicodeDecodeError:
            return ''
    return ''


def agy_step_ms(payload):
    stamp = pb_get(payload, [5, 1])
    secs = pb_get(stamp, [1]) if stamp is not None else None
    if not isinstance(secs, int) or secs <= 0:
        return None
    nanos = pb_get(stamp, [2])
    return time_or_none(secs * 1000 + (nanos // 1000000 if isinstance(nanos, int) else 0))


def agy_ms(text):
    """'2026-10-11 06:42:23.526766+00:00' -> ms; None for the zero date or junk."""
    m = re.match(r'^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(\.\d+)?', str(text or ''))
    if not m or m.group(1) < '2000':
        return None
    return ts_ms(m.group(1) + 'T' + m.group(2) + (m.group(3) or '')[:4])


def agy_workspace(uris):
    try:
        first = (json.loads(uris or '[]') or [''])[0]
    except Exception:
        return ''
    if not isinstance(first, str) or not first.startswith('file://'):
        return ''
    from urllib.parse import unquote
    return unquote(first[7:])


def agy_summaries(folder):
    path = os.path.join(folder, 'conversation_summaries.db')
    if not has_data(path):
        if any(name.endswith('.db') for name in names_in(os.path.join(folder, 'conversations'))):
            unread(path, 'there are conversations, but no list of them')
        return []
    try:
        conn = open_ro(path)
    except Exception as err:
        unread(path, err)
        return []
    try:
        cols = {r[1] for r in conn.execute("SELECT * FROM pragma_table_info('conversation_summaries')")}
        if 'conversation_id' not in cols:
            unread(path, 'its tables have changed')
            return []
        want = ['conversation_id', 'title', 'preview', 'last_modified_time', 'workspace_uris',
                'parent_conversation_id', 'agent_name', 'last_user_input_time']
        sel = ', '.join(c if c in cols else 'NULL' for c in want)
        return [dict(zip(want, r)) for r in conn.execute('SELECT %s FROM conversation_summaries' % sel)]
    except Exception as err:
        unread(path, err)
        return []
    finally:
        conn.close()


def agy_sig(db):
    out = []
    for path in (db, db + '-wal'):
        try:
            st = os.stat(path)
            out += [int(st.st_mtime), st.st_size]
        except OSError:
            out += [0, 0]
    return out


def scan_agy(db, aid, agent, events, info, is_root):
    """Fold one Antigravity conversation database into its agent and the chat's events."""
    if not os.path.exists(db):
        return
    conn = open_ro(db)
    try:
        for kind, payload in conn.execute(
                'SELECT step_type, step_payload FROM steps WHERE step_type IN (14, 15) ORDER BY idx'):
            if not isinstance(payload, (bytes, bytearray)):
                continue
            at = agy_step_ms(payload)
            if at is None:
                continue
            agent.start = at if agent.start is None else min(agent.start, at)
            agent.end = at if agent.end is None else max(agent.end, at)
            if kind == 14:
                text = pb_text(payload, [19, 2]).strip()
                if text and not agent.first_prompt:
                    agent.first_prompt = clip(text, 160)
                if is_root:
                    info['prompts'].append(at)
                    if text:
                        info['io'].append((at, IN, 'prompt', clip(text, 70)))
                continue
            turn = pb_get(payload, [20])
            for field, call in pb_fields(turn if isinstance(turn, (bytes, bytearray)) else b''):
                if field != 7:
                    continue
                name = pb_text(call, [2])
                if not name:
                    continue
                try:
                    args = json.loads(pb_text(call, [3]) or '{}')
                except Exception:
                    args = {}
                tool, detail, where = foreign_call(name, args)
                agent.tools += 1
                events.append((at, aid, tool, detail, where))
                target = (args.get('TargetFile') or args.get('AbsolutePath') or args.get('Path')) if isinstance(args, dict) else None
                if isinstance(target, str) and target:
                    kind_io = OUT if tool in ('Write', 'Edit', 'MultiEdit') else IN
                    info['io'].append((at, kind_io, file_kind(target), clip(base_name(target), 60)))
        try:
            row = conn.execute('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 1').fetchone()
        except Exception:
            row = None
        if row and isinstance(row[0], (bytes, bytearray)):
            agent.model = pb_text(row[0], [1, 21]) or pb_text(row[0], [1, 19]) or agent.model
    finally:
        conn.close()


def antigravity_chats(home):
    """(cache key, signature, chat id, compute) for every Antigravity chat; a
    conversation with a parent is an agent in its root's replay. The app and
    the CLI list mostly the same conversations, each keeping some databases:
    one list, and each conversation's database from whichever folder has it."""
    rows, dbs = {}, {}
    for name in ('antigravity', 'antigravity-cli'):
        folder = os.path.join(home, '.gemini', name)
        for r in agy_summaries(folder):
            cid = r.get('conversation_id')
            if not cid:
                continue
            if not safe_id(cid):   # it names a database to open, and a replay
                refuse_id(cid, 'antigravity')
                continue
            old = rows.get(cid)
            if old is None or str(r.get('last_modified_time') or '') > str(old.get('last_modified_time') or ''):
                merged = dict(old or {})
                merged.update({k: v for k, v in r.items() if v not in (None, '')})
                rows[cid] = merged
            else:
                for k, v in r.items():
                    if old.get(k) in (None, '') and v not in (None, ''):
                        old[k] = v
            db = os.path.join(folder, 'conversations', cid + '.db')
            if has_data(db) and (cid not in dbs or os.path.getsize(db) > os.path.getsize(dbs[cid])):
                dbs[cid] = db
    if not rows:
        return

    def root_of(cid):
        seen = {cid}
        while (rows.get(cid) or {}).get('parent_conversation_id') in rows and rows[cid]['parent_conversation_id'] not in seen:
            cid = rows[cid]['parent_conversation_id']
            seen.add(cid)
        return cid

    chats = {}
    for cid in rows:
        chats.setdefault(root_of(cid), []).append(cid)
    for root_id, members in chats.items():
        members.sort(key=lambda c: (c != root_id, c))
        sig = [agy_sig(dbs.get(c, '')) + [str(rows[c].get('last_modified_time'))] for c in members]
        yield ('antigravity:' + root_id, sig, root_id,
               lambda r=root_id, m=members: index_agy_chat(r, m, rows, dbs))


def index_agy_chat(root_id, members, rows, dbs, account='default'):
    agents, events = {}, []
    info = {'prompts': [], 'sends': [], 'io': []}
    for cid in members:
        rec = rows[cid]
        ag = agents[cid] = Agent(cid)
        if cid in dbs:
            scan_agy(dbs[cid], cid, ag, events, info, cid == root_id)
        last = agy_ms(rec.get('last_modified_time'))
        first = agy_ms(rec.get('last_user_input_time'))
        for t in (first, last):
            if t:
                ag.start = t if ag.start is None else min(ag.start, t)
                ag.end = t if ag.end is None else max(ag.end, t)
        if cid != root_id:
            parent = rec.get('parent_conversation_id')
            ag.parent = parent if parent in rows else root_id
            ag.type = rec.get('agent_name') or 'subagent'
            ag.desc = clip(' '.join(str(rec.get('title') or '').split()) or ag.first_prompt or ag.type, 70)
    main = agents[root_id]
    if main.start is None:
        return None
    main.type = 'main'
    for ag in agents.values():
        if ag.start is None:
            ag.start = ag.end = main.start
    live = list(agents.values())
    order = parents_first(main, [a for a in live if a.id != root_id], agents)
    index = {a.id: i for i, a in enumerate(order)}
    rec = rows[root_id]
    title = ' '.join(str(rec.get('title') or '').split()) or clean_title(main.first_prompt) or \
        clip(rec.get('preview') or '', 80) or 'Untitled chat'
    cwd = agy_workspace(rec.get('workspace_uris'))
    return finish_replay(root_id, title, cwd, 'No folder', order, index, events, info['prompts'], [],
                         'antigravity', account, info['io'])


def cursor_folder_path(name, root='/', windows=os.name == 'nt'):
    """A real path from a Cursor project folder name ('Users-demo-Example',
    or on Windows 'c-Users-Demo-sample', drive letter first): the longest
    existing folder wins at each step; '' for an empty window."""
    if not name or name == 'empty-window':
        return ''
    tokens = name.split('-')
    cur, i = root, 0
    if windows and len(tokens) > 1 and len(tokens[0]) == 1 and tokens[0].isalpha():
        cur, i = tokens[0].upper() + ':\\', 1
    while i < len(tokens):
        found, j = '', len(tokens)
        while j > i:
            for seg in ('-'.join(tokens[i:j]), ' '.join(tokens[i:j]), '.'.join(tokens[i:j]), '_'.join(tokens[i:j])):
                if seg and os.path.isdir(os.path.join(cur, seg)):
                    found = seg
                    break
            if not found and not tokens[i] and j > i + 1 and os.path.isdir(
                    os.path.join(cur, '.' + '-'.join(tokens[i + 1:j]))):
                found = '.' + '-'.join(tokens[i + 1:j])
            if found:
                break
            j -= 1
        if not found:
            return os.path.join(cur, '-'.join(t for t in tokens[i:] if t))
        cur, i = os.path.join(cur, found), j
    return cur


TAG_RE = re.compile(r'<([a-z_]+)>')


def cursor_text(text):
    """What the person typed in a Cursor message: its <user_query>, or all that
    is outside its other blocks. Searched in one pass each: a pasted page
    holds thousands of tags that never close."""
    text = text[:200000] if isinstance(text, str) else ''
    begin = text.find('<user_query>')
    end = text.find('</user_query>', begin) if begin >= 0 else -1
    if end >= 0:
        raw = text[begin + 12:end]
    else:
        kept, pos, open_ended = [], 0, set()
        for m in TAG_RE.finditer(text):
            name = m.group(1)
            if m.start() < pos or name in open_ended:
                continue
            end = text.find('</%s>' % name, m.end())
            if end < 0:
                open_ended.add(name)
                continue
            kept.append(text[pos:m.start()])
            pos = end + len(name) + 3
        raw = ' '.join(kept + [text[pos:]])
    return ' '.join(re.sub(r'</?[A-Za-z_][^<>]*>', ' ', raw).split())


def file_times(path):
    """(born ms, last written ms) of a file; its lines carry no time of their own."""
    st = os.stat(path)
    end = int(st.st_mtime * 1000)
    born = getattr(st, 'st_birthtime', None)
    start = int(born * 1000) if born else end
    return min(start, end), end


def scan_cursor(path, aid, agent, events, info, is_root):
    """Fold one Cursor transcript in. Cursor writes no times: calls are spread
    evenly between the file's birth and its last write, in order."""
    start, end = file_times(path)
    agent.start, agent.end = start, end
    calls, prompts, n = [], [], -1

    def fold(raw):
        nonlocal n
        n += 1
        if b'"tool_use"' not in raw and b'"role":"user"' not in raw:
            return
        try:
            rec = json.loads(raw)
        except Exception:
            return
        content = (rec.get('message') or {}).get('content') or []
        if rec.get('role') == 'user':
            text = next((c.get('text') for c in content if isinstance(c, dict) and c.get('type') == 'text'), '')
            text = cursor_text(text)
            if text:
                prompts.append((n, text))
            return
        for c in content:
            if isinstance(c, dict) and c.get('type') == 'tool_use':
                calls.append((n, text_or_none(c.get('name')) or 'tool', c.get('input')))

    with open(path, 'rb') as fh:
        read_rows(fh, fold, path)
    lines = max([n for n, _ in prompts] + [n for n, _, _ in calls] + [0]) + 1
    at = lambda n: start + int((end - start) * n / lines)
    for n, text in prompts:
        if not agent.first_prompt:
            agent.first_prompt = clip(text, 160)
        if is_root:
            info['prompts'].append(at(n))
            info['io'].append((at(n), IN, 'prompt', clip(text, 70)))
    for n, name, args in calls:
        tool, detail, where = foreign_call(name, args)
        agent.tools += 1
        events.append((at(n), aid, tool, detail, where))
        if isinstance(args, dict) and tool in ('Write', 'Edit') and isinstance(args.get('path') or args.get('file_path'), str):
            target = args.get('path') or args.get('file_path')
            info['io'].append((at(n), OUT, file_kind(target), clip(base_name(target), 60)))


def cursor_model(home):
    cfg = read_json(os.path.join(home, '.cursor', 'cli-config.json'), {}) or {}
    model = (cfg.get('model') or {}) if isinstance(cfg, dict) else {}
    return text_or_none(model.get('modelId')) or '' if isinstance(model, dict) else ''


def cursor_chats(home):
    base = os.path.join(home, '.cursor', 'projects')
    model = cursor_model(home)
    for folder in names_in(base):
        tdir = os.path.join(base, folder, 'agent-transcripts')
        for cid in names_in(tdir):
            main = os.path.join(tdir, cid, cid + '.jsonl')
            if not is_there(main):
                continue
            if not safe_id(cid):
                refuse_id(cid, 'cursor')
                continue
            subs = sorted(glob.glob(os.path.join(tdir, cid, 'subagents', '*.jsonl')))
            # 'win-drive': Windows folder names resolved from their drive (11-21); re-reads old rows once.
            sig = codex_sig([main] + subs) + [model, 'win-drive']
            yield ('cursor:%s|%s' % (folder, cid), sig, cid,
                   lambda c=cid, m=main, s=subs, f=folder: index_cursor_chat(c, m, s, f, model))


def index_cursor_chat(cid, main_path, subs, folder, model):
    agents, events = {}, []
    info = {'prompts': [], 'sends': [], 'io': []}
    main = agents[cid] = Agent(cid)
    scan_cursor(main_path, cid, main, events, info, True)
    main.type = 'main'
    main.model = model
    for path in subs:
        sid = os.path.basename(path)[:-6]
        ag = agents[sid] = Agent(sid)
        scan_cursor(path, sid, ag, events, info, False)
        ag.parent, ag.type, ag.model = cid, 'subagent', model
        ag.desc = ag.first_prompt or 'Subagent'
    order = parents_first(main, [a for a in agents.values() if a.id != cid], agents)
    index = {a.id: i for i, a in enumerate(order)}
    title = clean_title(main.first_prompt) or 'Untitled chat'
    cwd = cursor_folder_path(folder)
    return finish_replay(cid, title, cwd, 'No folder', order, index, events, info['prompts'], [], 'cursor',
                         'default', info['io'])


# ---- Remotes ----------------------------------------------------------------

SSH = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8']


def remote_wait(health, now):
    """Seconds a remote is still left alone after its failed pulls, or 0."""
    fails = health.get('fails') if isinstance(health, dict) else 0
    if not isinstance(fails, int) or fails <= 0:
        return 0.0
    at = health.get('at')
    if not isinstance(at, (int, float)):
        return 0.0
    wait = min(BACKOFF_MOST, BACKOFF_FIRST * 2 ** min(fails - 1, 16))
    return max(0.0, wait - (now - at / 1000.0))


class Remote:
    """One ssh pull: run the indexer there, then fetch what changed."""

    def __init__(self, alias, out, script, budget):
        self.alias = alias
        self.dir = os.path.join(out, 'remote', alias)
        self.script = script
        self.budget = budget
        self.began = time.time()
        self.error = None
        self.health = read_dict(os.path.join(self.dir, 'health.json'))
        # Not pulled this run: its last pull failed too recently.
        self.resting = False
        self.manifest = None
        self.host = None
        self.out_dir = None
        self.summary = None
        # Whether that machine read all of its own chats, whether all that was
        # asked for came, and the chats it has: what `prune` goes by.
        self.complete = False
        self.partial = False
        self.ids = set()
        self.held = []
        # How many files are still to come, for the pane to say so, and the
        # replays too big to: {id: what its manifest said of it}.
        self.late = 0
        self.big = {}
        # The tools and accounts it had chats of, by its last copy and by this one.
        self.had = self.tools_of(read_json(os.path.join(self.dir, 'sessions.json')))
        self.has = set()
        self.thread = threading.Thread(target=self.run_remote)
        self.thread.daemon = True

    def tools_of(self, data):
        rows = data.get('sessions') if isinstance(data, dict) else None
        return {'remote:%s|%s:%s' % (self.alias, r.get('tool') or 'claude', r.get('account') or 'default')
                for r in (rows if isinstance(rows, list) else []) if isinstance(r, dict)}

    def left(self):
        return self.budget - (time.time() - self.began)

    def start(self):
        """Begin the pull, unless the last ones failed too recently to try again."""
        wait = remote_wait(self.health, time.time())
        if wait > 0:
            self.resting = True
            self.error = clip('%s; next try in %d min' % (
                self.health.get('error') or 'last pull failed', max(1, int(math.ceil(wait / 60)))), 160)
            return
        self.thread.start()

    def note_health(self):
        """Count this pull's failure, or clear the count once one succeeds."""
        if self.error:
            fails = self.health.get('fails')
            health = {'fails': (fails if isinstance(fails, int) else 0) + 1, 'at': int(time.time() * 1000),
                      'error': self.error}
        else:
            health = {'fails': 0, 'at': int(time.time() * 1000)}
        try:
            private_dir(self.dir)
            write_json(os.path.join(self.dir, 'health.json'), health)
        except OSError:
            pass
        self.health = health

    def run_remote(self):
        try:
            # macOS ships python3 only; Windows often has python only.
            for python in ('python3', 'python'):
                with open(self.script, 'rb') as code:
                    proc = subprocess.Popen(SSH + [self.alias, python, '-', '--local-only', '--emit-manifest'],
                                            stdin=code, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                words = last_words(proc.stderr)
                late = threading.Event()
                timer = threading.Timer(max(5.0, self.left()), lambda: (late.set(), proc.kill()))
                timer.start()
                try:
                    out = bytearray()
                    for part in iter(lambda: proc.stdout.read1(65536), b''):
                        out += part
                        if len(out) > MAX_SAID:
                            self.error = 'its list of chats is too long'
                            return
                    proc.wait()
                finally:
                    timer.cancel()
                    proc.kill()
                    proc.wait()
                    err = words()
                    proc.stdout.close()
                if late.is_set():
                    self.error = 'timed out after %ds' % int(self.budget)
                    return
                missing = proc.returncode in (9009, 127) or re.search(
                    rb'not found|not recognized|was not found', err or b'') and not out
                if not missing:
                    break
            if proc.returncode != 0:
                tail = (err or out or b'').decode('utf-8', 'replace').strip().splitlines()
                self.error = clip(tail[-1] if tail else 'exit %d' % proc.returncode, 160)
                return
            lines = out.decode('utf-8', 'replace').strip().splitlines()
            for line in lines[-3:]:
                try:
                    data = json.loads(line)
                except Exception:
                    continue
                if isinstance(data, dict) and isinstance(data.get('manifest'), dict):
                    self.manifest = data['manifest']
                    self.host = clip(data['host'], 60) if is_text(data.get('host')) else None
                    if self.host and self.host.lower() == HOST.lower():
                        self.host = None   # two machines of one name: its alias tells them apart
                    self.out_dir = text_or_none(data.get('out'))
                    self.complete = data.get('complete') is True
                    self.held = data.get('held') if isinstance(data.get('held'), list) else []
                elif isinstance(data, dict) and 'sessions' in data:
                    self.summary = data
            if self.manifest is None or not self.out_dir:
                self.error = 'no manifest from the remote run'
        except Exception as err:
            self.error = clip(str(err), 160)

    def fetch(self):
        """Pull its index and the replay files that changed. What does not come
        is asked for again next time: until then its copy is the old one."""
        private_dir(os.path.join(self.dir, 'replay'))
        state = read_dict(os.path.join(self.dir, 'state.json'))
        have = state.get('manifest') if isinstance(state.get('manifest'), dict) else {}
        big = state.get('big') if isinstance(state.get('big'), dict) else {}
        want = ['export.json']
        for rid, sig in sorted(self.manifest.items()):
            if not safe_id(rid):
                continue
            if big.get(rid) == sig:
                self.big[rid] = sig
            elif have.get(rid) != sig or not os.path.exists(os.path.join(self.dir, 'replay', rid + '.json')):
                want.append('replay/' + rid + '.json')
        if self.left() < 5:
            raise RuntimeError('no time left to fetch')
        # Names go on the command line (Windows cmd.exe allows ~8000 chars);
        # a longer list fetches the whole folder, which is quick anyway. When
        # that did not finish last time it goes on by name, not from the start.
        if len(want) <= 120:
            batches = [want]
        elif not state.get('late'):
            batches = [['export.json', 'replay']]
        else:
            batches = [want[n:n + 120] for n in range(0, len(want), 120)]
        came, room, stopped = set(), MAX_PULL, ''
        for n, names in enumerate(batches):
            if n and self.left() < 5:
                stopped = 'out of time'
                break
            room, stopped = self.untar(names, set(want), came, room)
            if stopped:
                break
        if not came:
            raise RuntimeError(clip(stopped or 'nothing came', 160))
        late = {name[7:-5] for name in want[1:] if name not in came} - set(self.big)
        self.late = len(late)
        if stopped or late:
            say('remote %s: %d of %d files did not arrive%s' % (
                self.alias, len(want) - len(came), len(want), ': ' + stopped if stopped else ''))
        self.partial = bool(stopped) or 'export.json' not in came or bool(late)
        write_json(os.path.join(self.dir, 'state.json'), {
            'manifest': {k: v for k, v in self.manifest.items() if k not in late}, 'host': self.host,
            'at': int(time.time() * 1000) if 'export.json' in came else state.get('at'),
            'fetched': len(came), 'late': len(late), 'big': self.big})
        return len(came)

    def untar(self, names, want, came, room):
        """One tar over ssh. Adds the wanted files it brought to `came`; returns
        the bytes still allowed and what stopped it, if anything did."""
        # A POSIX remote's shell takes single quotes; Windows' escaping of a
        # double quote (\") reaches zsh as an unmatched one. cmd.exe wants double.
        where = shlex.quote(self.out_dir) if self.out_dir.startswith('/') else '"%s"' % self.out_dir
        proc = subprocess.Popen(SSH + [self.alias, 'tar', '-cf', '-', '-C', where] + names,
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        words = last_words(proc.stderr)
        timer = threading.Timer(max(5.0, self.left()), proc.kill)
        timer.start()
        stopped = ''
        try:
            raw = Capped(proc.stdout)
            with tarfile.open(fileobj=raw, mode='r|') as tar:
                for member in tar:
                    # The data that follows, which is not what it says for a folder.
                    raw.expect(tar.offset - member.offset_data)
                    del tar.members[:]   # it would keep every one
                    name = member.name.replace('\\', '/')
                    while name.startswith('./'):
                        name = name[2:]
                    # A sparse file is a few bytes that say they are many.
                    if name not in want or not member.isfile() or member.issparse():
                        continue
                    index = name == 'export.json'
                    if member.size > (MAX_PULL_INDEX if index else MAX_PULL_REPLAY):
                        say('remote %s: %s is too big to pull' % (self.alias, name))
                        if not index:
                            self.big[name[7:-5]] = self.manifest.get(name[7:-5])
                        continue
                    if member.size > room:
                        stopped = 'it sent more than %d MB' % (MAX_PULL >> 20)
                        break
                    src = tar.extractfile(member)
                    if src is None:
                        continue
                    path = os.path.join(self.dir, name.replace('/', os.sep))
                    copy_in(src, path)
                    if index:
                        # Not over the last good copy unless it is one.
                        if not isinstance(read_dict(path).get('sessions'), list):
                            say('remote %s: its index is in an unknown shape' % self.alias)
                            os.remove(path)
                            continue
                        os.replace(path, os.path.join(self.dir, 'sessions.json'))
                    room -= member.size
                    came.add(name)
            if not stopped:
                proc.wait()
        except (tarfile.TarError, EOFError, OSError, ValueError) as err:
            stopped = str(err) or 'the connection ended'
        finally:
            timer.cancel()
            try:
                proc.kill()
            except Exception:
                pass
            proc.wait()
            proc.stdout.close()
        err = words().decode('utf-8', 'replace').strip()
        if proc.returncode and not stopped and not came:
            stopped = err.splitlines()[-1] if err else 'tar exit %s' % proc.returncode
        elif stopped and err and not came:
            stopped = err.splitlines()[-1]
        return room, stopped


class Capped:
    """A remote's bytes, counted. `allow` more may come before the reader says
    again how much it expects: a header is read into memory whole, however long
    it claims to be."""

    SLACK = 1 << 20

    def __init__(self, stream):
        self.stream, self.taken = stream, 0
        self.expect(0)

    def expect(self, size):
        self.allowed = self.taken + max(0, size) + self.SLACK

    def read(self, size=-1):
        data = self.stream.read(size)
        self.taken += len(data)
        if self.taken > self.allowed:
            raise OSError('it sent more than it said')
        return data


def last_words(stream):
    """Read a stream to its end in the background, keeping its last 4 KB."""
    kept = [b'']

    def read():
        try:
            for part in iter(lambda: stream.read1(65536), b''):
                kept[0] = (kept[0] + part)[-4000:]
        except (OSError, ValueError):
            pass

    thread = threading.Thread(target=read)
    thread.daemon = True
    thread.start()

    def words():
        thread.join(2)
        if not thread.is_alive():
            stream.close()
        return kept[0]
    return words


NEST_MAX = 16


def link_work(rows, keep_refs=False):
    """Each chat's place in the work: how deep it sits under the chats that
    started or forked it, the chat at the top, and the chat it continues.

    A chat continues another when the desktop app started it to pick that
    chat's work up, or when a person's first prompts name an earlier chat (a
    hand-off file, a pasted id). Of several named, the one that ended last
    before it began. It may sit on another account or another machine: rows
    from every machine are here."""
    by_id = {r['id']: r for r in rows}
    for r in rows:
        # A machine indexed for another keeps its refs: the merge, which sees
        # every machine's chats, matches them.
        refs = (r.get('refs') if keep_refs else r.pop('refs', None)) or []
        desk = DESKTOP.get(r['id']) or {}
        if r.get('cont') and not desk:
            continue
        cont = None
        if desk.get('handoff') and r.get('parent') in by_id:
            cont = r['parent']
        else:
            best = None
            for ref in refs:
                other = by_id.get(LOCAL.get(ref, ref))
                if other is None or other is r or (other.get('start') or 0) >= (r.get('start') or 0):
                    continue
                if best is None or (other.get('end') or 0) > (best.get('end') or 0):
                    best = other
            cont = best['id'] if best else None
        if cont:
            r['cont'] = cont
            other = by_id[cont]
            if other.get('account', 'default') != r.get('account', 'default') or other.get('tool') != r.get('tool'):
                r['contAccount'] = '%s:%s' % (other.get('tool') or 'claude', other.get('account') or 'default')
    for r in rows:
        r.pop('depth', None)
        r.pop('root', None)
        seen, cur, depth = {r['id']}, r, 0
        while depth < NEST_MAX:
            up = cur.get('parent') or cur.get('fork')
            if up not in by_id or up in seen:
                break
            seen.add(up)
            cur, depth = by_id[up], depth + 1
        if depth:
            r['depth'] = depth
            r['root'] = cur['id']


def name_remote_account(row, names):
    """A remote labels accounts from its own config.json, which may name none:
    'acct-abcd' (a desktop account) or 'team' (a CLI folder). Name them as
    this machine does, so one account reads the same from every machine."""
    account = row.get('account')
    if not isinstance(account, str) or not names:
        return
    if account.startswith('acct-'):
        named = account_label(account[5:], names)
        if not named.startswith('acct-'):
            row['account'] = named
    # 'default' is whatever ~/.claude signs in as on that machine: no guess.
    elif account != 'default' and row.get('tool', 'claude') == 'claude' and isinstance(names.get(account), str):
        row['account'] = clip(names[account], 40)


def replay_cwd(path, rid, known, used):
    """A replay's working folder; remembered by the file's size and mtime, so
    an unchanged replay, here or pulled from a remote, is not opened again."""
    try:
        st = os.stat(path)
    except OSError:
        return ''
    old = known.get(rid)
    if isinstance(old, list) and len(old) == 3 and old[:2] == [st.st_size, st.st_mtime_ns] and is_text(old[2]):
        used[rid] = old
        return old[2]
    try:
        with open(path, 'rb') as fh:
            found = CWD_RE.search(fh.read(4096))
        cwd = json.loads('"' + found.group(1).decode('utf-8', 'replace') + '"') if found else ''
    except Exception:
        cwd = ''
    used[rid] = [st.st_size, st.st_mtime_ns, cwd]
    return cwd


def merge_remote(remote, out, local_ids, names=None):
    """Rows of the last good copy of this remote, with their replays in place."""
    state = read_dict(os.path.join(remote.dir, 'state.json'))
    data = read_dict(os.path.join(remote.dir, 'sessions.json'))
    raw = data.get('sessions') if isinstance(data.get('sessions'), list) else []
    remote.has = remote.tools_of(data)
    remote.big = state.get('big') if isinstance(state.get('big'), dict) else {}
    remote.ids = {str(x).lower() for x in [r.get('id') for r in raw if isinstance(r, dict)]
                  + list(remote.manifest or ()) + remote.held}
    kept, taken = [], {str(x).lower() for x in local_ids}
    for row in map(checked_row, raw):
        if row is None:
            remote.partial = True   # a chat it has, that cannot be listed
            continue
        # Whatever its case: most Mac and Windows disks hold one file for both.
        if row['id'].lower() in taken:
            continue
        taken.add(row['id'].lower())
        src = os.path.join(remote.dir, 'replay', row['id'] + '.json')
        dest = os.path.join(out, 'replay', row['id'] + '.json')
        try:
            st = os.stat(src)
        except OSError:
            continue
        try:
            dt = os.stat(dest)
            same = dt.st_size == st.st_size and int(dt.st_mtime) == int(st.st_mtime)
        except OSError:
            same = False
        if not same:
            try:
                with open(src, 'rb') as fh:
                    copy_in(fh, dest)
                os.utime(dest, ns=(st.st_atime_ns, st.st_mtime_ns))
            except OSError as err:
                # One replay in use must not cost the machine's other chats.
                remote.partial = True
                say('replay %s not written: %s' % (row['id'], err))
                if not os.path.exists(dest):
                    continue
        row['host'] = state.get('host') or remote.alias   # it speaks for itself alone
        row.setdefault('tool', 'claude')
        row.setdefault('account', 'default')
        name_remote_account(row, names)
        # A machine out of reach keeps rows an older version wrote.
        row['title'] = clip(row.get('title') or '', 90)
        kept.append(row)
    return kept, state


# ---- Main -------------------------------------------------------------------

def main(argv):
    home = os.path.expanduser('~')
    projects = None
    out = os.path.join(home, '.claude', 'swarm-visualizer')
    only = None
    local_only = False
    emit_manifest = False
    remotes = []
    budget = REMOTE_BUDGET
    args = list(argv)
    while args:
        arg = args.pop(0)
        if arg == '--projects':
            projects = args.pop(0)
        elif arg == '--out':
            out = args.pop(0)
        elif arg == '--session':
            only = args.pop(0)
        elif arg == '--local-only':
            local_only = True
        elif arg == '--emit-manifest':
            emit_manifest = True
        elif arg == '--remote':
            remotes.append(args.pop(0))
        elif arg == '--remote-timeout':
            budget = float(args.pop(0))
    began = time.time()
    del UNREAD[:], REFUSED[:]
    private_dir(os.path.join(out, 'replay'))
    tighten(out, home)

    # Remotes run while this machine is indexed.
    pulls = []
    config_path = os.path.join(out, 'config.json')
    config = read_json(config_path)
    # A config that cannot be read must not pass for one that names no machine.
    config_ok = isinstance(config, dict) or not os.path.lexists(config_path)
    config = config if isinstance(config, dict) else {}
    listed = config.get('remotes') or []
    if not isinstance(listed, list):   # "far" is not the machines f, a and r
        config_ok, listed = False, []
    if not local_only:
        for alias in list(remotes) + listed:
            # One that starts with '-' would be an option to ssh.
            if not (isinstance(alias, str) and re.fullmatch(r'[A-Za-z0-9_.@][A-Za-z0-9_.@-]*', alias) and alias.strip('.')):
                config_ok = False
            elif alias not in [p.alias for p in pulls]:
                pulls.append(Remote(alias, out, os.path.abspath(__file__), budget))
        # A one-chat run ("Replay this chat") pulls nothing: waiting on a remote
        # held the replay up to the whole remote budget. Its rows still come
        # from the last pull below, so the index keeps them.
        for pull in pulls:
            if not only:
                pull.start()

    account_names = config.get('accounts') if isinstance(config.get('accounts'), dict) else {}
    cache_path = os.path.join(out, 'cache.json')
    cache = read_dict(cache_path)
    # Where chats came from is kept in the index too: without it, a lost cache
    # would make a folder that is not read this time pass for a deleted one.
    past = cache
    if not isinstance(cache.get('sessions'), dict):
        past = read_dict(os.path.join(out, 'sessions.json')).get('sources')
    forgot = not isinstance(past, dict) and any(own_files(os.path.join(out, 'replay')))
    past = past if isinstance(past, dict) else {}
    cache.update({part: past.get(part) for part in ('had', 'away', 'homes')})
    for part in ('sessions', 'codexMeta', 'desktop', 'cwds', 'away'):
        if not isinstance(cache.get(part), dict):
            cache[part] = {}
    cache['sessions'] = {k: v for k, v in cache['sessions'].items() if isinstance(v, dict)}
    # Where chats came from last time, whichever version looked, and since when
    # each such place has had none.
    had = {source_of(key) for key, old in cache['sessions'].items() if old.get('summary')}
    if isinstance(cache.get('had'), list):
        had.update(name for name in cache['had'] if isinstance(name, str))
    if forgot:   # what that was gets its day too, from the first run that can look
        had.add('earlier runs')
    away = {name: at for name, at in cache['away'].items() if isinstance(at, (int, float))}
    there = set()
    # A folder CLAUDE_CONFIG_DIR once named is read from then on: a run started
    # without the setting (a timer, a remote pull) must not lose its chats.
    homes = [p for p in cache['homes'] if is_text(p) and p] if isinstance(cache.get('homes'), list) else []
    here = os.environ.get('CLAUDE_CONFIG_DIR')
    if here and os.path.isdir(os.path.join(here, 'projects')) and os.path.abspath(here) not in homes:
        homes.append(os.path.abspath(here))
    if cache.get('v') != VERSION:
        cache = {}
    cache['codexMeta'] = {k: v for k, v in (cache.get('codexMeta') or {}).items() if isinstance(v, dict)}
    desktop_used = load_desktop(home, cache.get('desktop'), account_names)
    seen = {k: v for k, v in cache.get('sessions', {}).items()
            if v.get('summary') is None or checked_row(v['summary']) == v['summary']}
    fresh, done, skipped, failed, unwritten = {}, 0, 0, 0, 0
    notes = []
    # Every chat whose source is there, whatever was made of it: one that reads
    # as empty today (cut short, written in a new way) keeps its old replay.
    present = set()
    codex_meta = {}
    next_save, noted = time.time() + SAVE_EVERY, set()

    def save_progress():
        """Remember what was read so far, so that a run that is stopped is not
        lost. It says nothing of what is gone: only a run that ends does."""
        nonlocal next_save, noted
        now = time.time()
        # At once for a place not saved yet: its replays must not be found
        # later with no word of where they came from.
        if only or now < next_save and there <= noted:
            return
        try:
            write_json(cache_path, {'v': VERSION, 'sessions': {**seen, **fresh},
                                    'codexMeta': {**cache['codexMeta'], **codex_meta},
                                    'desktop': desktop_used, 'cwds': cache.get('cwds') or {},
                                    'away': away, 'had': sorted(had | there), 'homes': homes})
        except (OSError, ValueError) as err:
            say('progress not saved: %s' % err)
        noted = set(there)
        next_save = time.time() + max(SAVE_EVERY, SAVE_SHARE * (time.time() - now))

    def store(key, sig, result):
        nonlocal unwritten
        replay, summary = result
        rid = summary['id']
        if not safe_id(rid):
            refuse_id(rid, key.partition(':')[0])
            return
        path = os.path.join(out, 'replay', rid + '.json')
        try:
            write_json(path, replay)
        except (OSError, ValueError) as err:
            # One locked replay must not cost the whole index; left out of
            # the cache, it is written again on the next run.
            unwritten += 1
            say('replay %s not written: %s' % (rid, err))
            fresh[key] = {'sig': None, 'summary': summary}
            return
        fresh[key] = {'sig': sig, 'summary': summary}

    def take(key, sig, compute):
        """Index one chat; one bad chat must not stop the run."""
        nonlocal done, failed
        before = len(UNREAD)
        try:
            result = compute()
        except Exception as err:
            failed += 1
            say('skip %s: %s' % (key, err))
            # As it was last read, rather than not at all; read again next time.
            old = (seen.get(key) or {}).get('summary')
            if old and os.path.exists(os.path.join(out, 'replay', old['id'] + '.json')):
                fresh[key] = {'sig': None, 'summary': old}
            return
        if len(UNREAD) > before:
            sig = None   # read in part: not remembered, so read again next time
        if result is None:
            fresh[key] = {'sig': sig, 'summary': None}
            return
        store(key, sig, result)
        done += 1
        save_progress()

    short, unseen = [], set()

    def read_all(tag, read):
        """What `read` finds. When something there could not be read, the chats
        it had stay in the list as they were last read: see `keep_last`."""
        before = len(UNREAD)
        found = list(read())
        if len(UNREAD) > before:
            short.append(tag)
        return found

    def keep_last():
        for key, old in seen.items():
            if key not in fresh and old.get('summary') and key.startswith(tuple(short)) and os.path.exists(
                    os.path.join(out, 'replay', old['summary']['id'] + '.json')):
                fresh[key] = {'sig': None, 'summary': old['summary']}
                unseen.add(old['summary']['id'].lower())

    def reuse(key, sig, rid):
        old = seen.get(key)
        return bool(old and old.get('sig') == sig and (old.get('summary') is None or os.path.exists(
            os.path.join(out, 'replay', rid + '.json'))))

    for projects_dir, account in read_all('claude:', lambda: claude_homes(home, projects, homes)):
        tag = 'claude:' + os.path.normcase(os.path.realpath(projects_dir)) + '|'
        for folder in read_all(tag, lambda: names_in(projects_dir)):
            project_dir = os.path.join(projects_dir, folder)
            for name in read_all(tag + folder + '/', lambda: names_in(project_dir) if is_folder(project_dir) else ()):
                if not name.endswith('.jsonl'):
                    continue
                sid = name[:-6]
                if not safe_id(sid):
                    refuse_id(sid, 'claude')
                    continue
                present.add(sid.lower())
                key = tag + folder + '/' + sid
                there.add(source_of(key))
                if only and sid != only:
                    if key in seen:
                        fresh[key] = seen[key]
                    continue
                sig = signature(project_dir, sid)
                if reuse(key, sig, sid):
                    fresh[key] = seen[key]
                    skipped += 1
                    continue
                take(key, sig, lambda: index_session(project_dir, folder, sid, account))

    codex_chats = 0
    for root, account, dirs, real in read_all('codex:', lambda: codex_homes(home)):
        before = len(UNREAD)
        cx = {'home': root, 'account': account, 'files': rollout_files(dirs),
              'metaCache': (cache.get('codexMeta') or {}).get(real) or {}}
        try:
            chats, parents, threads, metas, db_error, reviews = plan_codex(cx)
        except Exception as err:
            failed += 1
            say('skip codex home %s: %s' % (root, err))
            short.append('codex:' + real + '|')
            continue
        if db_error:
            if db_error != 'missing':
                UNREAD.append(root)   # chats known only there were not seen
            notes.append('%s: thread index unread (%s); used rollout headers' % (os.path.basename(root), db_error))
        tag = 'codex:' + real + '|'
        packed = cx.get('packed') or []
        if len(UNREAD) - before > bool(packed):
            short.append(tag)
        short.extend(tag + tid for tid in packed)
        if cx['items']:
            # Codex may drop a chat from its list and keep what was said in it.
            present.update(str(tid).lower() for tid in cx['items'])
            there.add('codex-history:' + real)
        for root_id, members in chats.items():
            present.add(root_id.lower())
            key = tag + root_id
            there.add(source_of(key))
            if only and root_id != only:
                if key in seen:
                    fresh[key] = seen[key]
                continue
            members.sort()
            sig = codex_sig([cx['files'][m] for m in members], cx.get('items'))
            sig.append(sum(len(reviews.get(m) or ()) for m in members))
            sig.append(''.join(((cx['turns'].get(m) or {}).get('status') or '-')[:1] for m in members))
            sig.append(len(cx['queued'].get(root_id) or ()))
            if reuse(key, sig, root_id):
                fresh[key] = seen[key]
                skipped += 1
                continue
            take(key, sig, lambda: index_codex_chat(root_id, members, cx, parents, threads, metas, reviews))
        codex_chats += len(chats)
        codex_meta[real] = cx.get('metaUsed') or {}

    other_chats = 0
    for source in (antigravity_chats, cursor_chats):
        tag = 'antigravity:' if source is antigravity_chats else 'cursor:'
        try:
            found = read_all(tag, lambda: source(home))
        except Exception as err:
            failed += 1
            say('skip %s: %s' % (source.__name__, err))
            short.append(tag)
            continue
        for key, sig, rid, compute in found:
            other_chats += 1
            present.add(str(rid).lower())
            there.add(source_of(key))
            if only and rid != only:
                if key in seen:
                    fresh[key] = seen[key]
                continue
            if reuse(key, sig, rid):
                fresh[key] = seen[key]
                skipped += 1
                continue
            take(key, sig, compute)

    keep_last()

    # Links between chats are read from the desktop's records on every run:
    # a chat's transcript may be unchanged while the chats around it are new.
    best = {}
    for v in fresh.values():
        s = v.get('summary')
        if s and safe_id(s['id']) and (s['id'] not in best or s['end'] > best[s['id']]['end']):
            best[s['id']] = s
    known = set(best)
    rows = []
    for summary in best.values():
        row = dict(summary)
        sends = row.pop('sends', None) or {}
        created_by = row.pop('createdBy', None)
        forked_from = row.pop('forkedFrom', None)
        row['host'] = HOST
        row.setdefault('tool', 'claude')
        row.setdefault('account', 'default')
        desk = DESKTOP.get(row['id']) or {}
        if desk.get('title'):
            row['title'] = clip(desk['title'], 90)
        # The desktop app knows the account a chat ran under; the folder it
        # was read from does not (every desktop account writes ~/.claude).
        if desk.get('account'):
            row['account'] = desk['account']
        elif row['tool'] == 'claude' and isinstance(account_names.get(row['account']), str):
            # A CLI account folder (~/.claude-<name>) named in config.json
            # "accounts" shares the name of the desktop account it signs in as.
            row['account'] = clip(account_names[row['account']], 40)
        for key in ('section', 'state', 'needs', 'side', 'pinned'):
            if desk.get(key):
                row[key] = desk[key]
        for key in ('parent', 'fork'):
            other = LOCAL.get(desk.get(key) or '')
            if other and other in known and other != row['id']:
                row[key] = other
        if created_by in known and created_by != row['id']:
            row.setdefault('parent', created_by)
        if forked_from in known and forked_from != row['id']:
            row.setdefault('fork', forked_from)
        msgs = {}
        for to, n in sends.items():
            other = resolve_target(row['id'], to)
            if other and other in known and other != row['id']:
                msgs[other] = msgs.get(other, 0) + n
        if msgs:
            row['msgs'] = sorted(msgs.items(), key=lambda kv: -kv[1])[:24]
        rows.append(row)
    # A row lists only the messages its own chat sent; the pane shows a tie on
    # both chats. (Copying it onto the receiver as well counted it twice.)
    by_id = {r['id']: r for r in rows}
    now = int(time.time() * 1000)
    hosts = [{'name': HOST, 'ok': True, 'at': now, 'sessions': len(rows)}]
    # A one-chat run adds to the last index and is no newer than it. One over
    # this machine alone leaves the other machines' chats in it.
    last = read_dict(os.path.join(out, 'sessions.json')) if only or local_only else {}
    last['sessions'] = [r for r in map(checked_row, last['sessions']) if r] if isinstance(last.get('sessions'), list) else []
    last['hosts'] = [h for h in last['hosts'] if isinstance(h, dict)] if isinstance(last.get('hosts'), list) else []
    mine = [row['id'] for row in rows]

    remote_notes = []
    if pulls:
        local_ids = set(by_id) | present
        # Not pulled this run: each remote keeps the status its last pull left.
        before = {}
        if only:
            before = {h.get('via'): h for h in (last.get('hosts') or []) if isinstance(h, dict)}
        for pull in pulls:
            if only and (before.get(pull.alias) or {}).get('error'):
                pull.error = before[pull.alias]['error']
            pulled = not only and not pull.resting
            if pulled:
                pull.thread.join(max(0.0, pull.left()) + 1)
                if pull.thread.is_alive() and not pull.error:
                    pull.error = 'timed out after %ds' % int(pull.budget)
            if pulled and not pull.error:
                try:
                    pull.fetch()
                except Exception as err:
                    pull.error = clip(str(err), 160)
            if pulled:
                pull.note_health()
            try:
                got, state = merge_remote(pull, out, local_ids, account_names)
            except Exception as err:
                got, state = [], {}
                pull.error = pull.error or clip(str(err), 160)
            local_ids.update(r['id'] for r in got)
            rows.extend(got)
            entry = {'name': state.get('host') or pull.host or pull.alias, 'via': pull.alias,
                     'ok': not pull.error, 'at': state.get('at'), 'sessions': len(got)}
            late = pull.late if pulled else state.get('late')
            if isinstance(late, int) and late > 0:
                entry['late'] = late
            if pull.error:
                entry['error'] = pull.error
                say('remote %s: %s (kept %d rows from the last pull)' % (pull.alias, pull.error, len(got)))
            hosts.append(entry)
            remote_notes.append({'name': pull.alias, 'ok': not pull.error, 'sessions': len(got),
                                 'seconds': round(time.time() - pull.began, 1),
                                 'indexed': (pull.summary or {}).get('indexed'),
                                 **({'error': pull.error} if pull.error else {})})

    if only:
        # The rest of the list as it was: after an update, or with no cache,
        # this run knows only its own chat.
        have = {r['id'] for r in rows}
        for old in last['sessions']:
            if old['id'] not in have:
                rows.append({**old, 'title': clip(old['title'], 90)})
        hosts[0]['sessions'] = sum(1 for r in rows if r.get('host', HOST) == HOST)
        named = {pull.alias for pull in pulls}
        hosts += [h for h in last['hosts'] if h.get('via') and h['via'] not in named]
    copied = set()
    if local_only:
        # Nothing was asked of the other machines: their chats stay.
        copies = os.path.join(out, 'remote')
        before = len(UNREAD)
        copied = {n[:-5].lower() for name in names_in(copies) for n in names_in(os.path.join(copies, name, 'replay'))}
        copies_read = len(UNREAD) == before
        if not only:
            have = {r['id'] for r in rows}
            theirs = [r for r in last['sessions'] if r['id'].lower() in copied and r['id'] not in have]
            rows += [{**r, 'title': clip(r['title'], 90)} for r in theirs]
            hosts += [h for h in last['hosts'] if h.get('via')]

    # A row keeps the folder name it was indexed with, here or on another
    # machine; naming it again from its replay's working folder lets a change
    # to project_of reach every row without indexing anything again.
    cwds = {}
    known_cwds = cache.get('cwds') or {}
    cwd_used = {}
    for row in rows:
        cwd = replay_cwd(os.path.join(out, 'replay', row['id'] + '.json'), row['id'], known_cwds, cwd_used)
        if cwd:
            row['project'] = project_of(cwd, '')
            cwds[row['id']] = cwd
    adopt_projects(rows, cwds)
    one_spelling(rows)
    link_work(rows, keep_refs=local_only)

    rows.sort(key=lambda r: r.get('start') or 0, reverse=True)

    # Replays of chats that are gone go too, but only after a run that saw
    # everything: whatever it missed would look deleted.
    why = []
    if projects:
        why.append('only one projects folder was read')
    if not config_ok:
        why.append('config.json is not usable')
    if forgot:
        why.append('the record of earlier runs is gone')
    missed = []
    if UNREAD:
        missed.append('could not read %s' % ', '.join(sorted(set(UNREAD))[:3]))
    if failed:
        missed.append('%d chats or folders failed' % failed)
    why += missed
    for pull in pulls:
        if pull.big:
            missed.append('%d chats on %s are too big to pull' % (len(pull.big), pull.alias))
    if REFUSED:
        missed.append('%d chats left out for an unsafe id' % len(REFUSED))
    if unwritten:
        why.append('%d replays could not be written' % unwritten)
    for pull in pulls:
        had |= pull.had
        there |= pull.has
        if pull.error or pull.partial:
            why.append('%s was not pulled in full' % pull.alias)
        elif not pull.complete:
            why.append('%s could not read all of its own chats' % pull.alias)
    keep = {row['id'].lower() for row in rows} - unseen | present
    for pull in pulls:
        keep |= pull.ids
    if local_only:
        keep |= copied
        if not copies_read:
            why.append('could not read the copies from other machines')
    elif not only:
        asked = tuple('remote:%s|' % pull.alias for pull in pulls)
        had = {name for name in had | set(away) if not name.startswith('remote:') or name.startswith(asked)}
    # A place that had chats and has none is given a day, counted from the
    # first run that could read everything else.
    looked = had if not local_only else {name for name in had if not name.startswith('remote:')}
    since = {name: away[name] for name in away if name not in there and away[name] <= now}
    if not only and not why:
        since = {name: since.get(name, now) for name in looked - there}
    why += ['all chats of %s went at once' % name for name in sorted(looked & set(since))
            if now - since[name] < AWAY_MS]
    folder = own_folder(out, 'replay')
    kept = drop_replays(folder, keep, began, count_only=True) if folder and why and not only else 0
    kept = '%d replays of chats no longer found were kept: %s' % (kept, '; '.join(why)) if kept else ''
    if kept:
        notes.insert(0, kept)

    # No newer than the last run that asked every machine this one lists.
    older = only or local_only and len(hosts) > 1
    index = {
        'v': VERSION,
        'generatedAt': now if not older else last.get('generatedAt') or 0,
        'sessions': rows,
        'hosts': hosts,
        'sources': {'had': sorted(had | there), 'away': since, 'homes': homes},
    }
    if only and (last.get('v') != VERSION or last.get('partial')):
        # No full run of this version is behind it: the pane queues one.
        index['partial'] = True
    if kept or only and last.get('kept'):
        index['kept'] = clip(kept or last['kept'], 200)   # the pane says so
    if missed or only and last.get('missed'):
        index['missed'] = clip('; '.join(missed) or last['missed'], 200)   # and so with this
    write_json(os.path.join(out, 'sessions.json'), index)
    write_json(cache_path, {'v': VERSION, 'sessions': fresh, 'codexMeta': codex_meta,
                            'desktop': desktop_used, 'cwds': cwd_used,
                            'away': since, 'had': sorted(had | there), 'homes': homes})
    removed = 0 if only or why else prune(out, keep, pulls, local_only, began)
    if missed:
        notes.append('; '.join(missed))

    if emit_manifest:
        # For the machine that asked: this one's own chats, in a file of their own.
        mine = set(mine)
        own = [dict(row) for row in rows if row['id'] in mine]
        for row in own:
            if row.get('cont') and row['cont'] not in mine:
                del row['cont']   # its refs still say it, to whoever has both
                row.pop('contAccount', None)
        write_json(os.path.join(out, 'export.json'), {'v': VERSION, 'generatedAt': now, 'sessions': own, 'hosts': hosts[:1]})
        manifest = {}
        for row in own:
            try:
                st = os.stat(os.path.join(out, 'replay', row['id'] + '.json'))
            except OSError:
                continue
            manifest[row['id']] = [int(st.st_mtime), st.st_size]
        print(json.dumps({'manifest': manifest, 'host': HOST, 'out': os.path.abspath(out),
                          'complete': not only and not why,
                          'held': sorted(present - {row['id'].lower() for row in own})},
                         separators=(',', ':')))

    def count(field):
        tally = {}
        for r in rows:
            k = r.get(field) if field != 'account' else '%s:%s' % (r.get('tool'), r.get('account'))
            tally[k] = tally.get(k, 0) + 1
        return tally

    summary = {'sessions': len(rows), 'indexed': done, 'unchanged': skipped,
               'started': sum(1 for r in rows if r.get('parent')),
               'forked': sum(1 for r in rows if r.get('fork')),
               'messaging': sum(1 for r in rows if r.get('msgs')),
               'nested': sum(1 for r in rows if (r.get('depth') or 0) > 1),
               'continued': sum(1 for r in rows if r.get('cont')),
               'acrossAccounts': sum(1 for r in rows if r.get('contAccount')),
               'inSections': sum(1 for r in rows if r.get('section')),
               'failed': failed, 'removed': removed, 'seconds': round(time.time() - began, 1),
               'byTool': count('tool'), 'byHost': count('host'), 'byAccount': count('account'),
               'codexChats': codex_chats}
    if remote_notes:
        summary['remotes'] = remote_notes
    if notes:
        summary['notes'] = notes[:6]
    print(json.dumps(summary))


if __name__ == '__main__':
    main(sys.argv[1:])
