"""Indexer rules: what flows in and out, Codex statuses and fork offsets.

Run: python3 -m unittest scripts/test_index_history.py
"""
import json
import os
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import index_history as ih  # noqa: E402


class FlowTest(unittest.TestCase):
    def test_queued_message_is_input_and_a_prompt(self):
        info = {'prompts': [], 'io': []}
        raw = json.dumps({'type': 'attachment', 'attachment': {
            'type': 'queued_command', 'prompt': 'also do the docs', 'origin': {'kind': 'human'},
            'timestamp': '2026-11-20T21:05:24.000Z'}}).encode()
        ih.queued_message(raw, 'main', info)
        self.assertEqual(len(info['prompts']), 1)
        self.assertEqual(info['io'][0][1:], (ih.IN, 'queued', 'also do the docs'))
        # A subagent's transcript never carries the person's queue.
        other = {'prompts': [], 'io': []}
        ih.queued_message(raw, 'a1', other)
        self.assertEqual(other['io'], [])

    def test_peer_message_is_a_chat_not_a_prompt(self):
        info = {'prompts': [], 'io': []}
        text = '<cross-session-message from="uds:/x" from-name="Release coordinator">hi'
        ih.user_turn_io(5, False, 'peer', text, False, info)
        self.assertEqual(info['prompts'], [])
        self.assertEqual(info['io'], [(5, ih.IN, 'chat', 'Release coordinator')])

    def test_tool_io(self):
        self.assertEqual(ih.tool_io('Read', {'file_path': '/a/notes.md'}), (ih.IN, 'doc', 'notes.md'))
        self.assertEqual(ih.tool_io('Write', {'file_path': '/a/x.py'}), (ih.OUT, 'file', 'x.py'))
        self.assertEqual(ih.tool_io('mcp__ccd_session__start_session', {'title': 'Fix', 'initiation': 'offer'}),
                         (ih.OUT, 'proposal', 'Fix'))
        self.assertIsNone(ih.tool_io('SendMessage', {'to': 'researcher'}))

    def test_finish_io_counts_repeat_files(self):
        rows = ih.finish_io([(10, 1, 'file', 'a.ts'), (20, 1, 'file', 'a.ts'), (15, 0, 'prompt', 'go')], 10)
        self.assertEqual(rows, [[0, 1, 'file', 'a.ts', 2], [5, 0, 'prompt', 'go', 1]])


class CodexTest(unittest.TestCase):
    def test_agent_name_prefers_path_tail(self):
        self.assertEqual(ih.agent_name({'agent_path': '/root/check_logs', 'agent_nickname': 'Kant'}, {}), 'check_logs')
        self.assertEqual(ih.agent_name({'agent_nickname': 'Kant'}, {}), 'Kant')

    def test_own_offset_skips_copied_turns(self):
        turns = {'offsets': [(1000, 500), (2000, 9000), (2005, 12000)]}
        self.assertEqual(ih.own_offset(turns, 2_000_000), 9000)
        self.assertEqual(ih.own_offset(None, 2_000_000), 0)

    def test_turns_status_and_queue(self):
        with tempfile.TemporaryDirectory() as root:
            db = sqlite3.connect(os.path.join(root, 'thread_history_1.sqlite'))
            db.execute('CREATE TABLE thread_turns (thread_id, turn_id, rollout_ordinal, status, started_at, '
                       'rollout_byte_offset)')
            db.executemany('INSERT INTO thread_turns VALUES (?,?,?,?,?,?)', [
                ('t1', 'a', 1, 'completed', 10, 100), ('t1', 'b', 2, 'interrupted', 20, 400)])
            db.commit()
            db.close()
            q = sqlite3.connect(os.path.join(root, 'queue_1.sqlite'))
            q.execute('CREATE TABLE queued_items (id, thread_id, payload_json, queue_order, created_at_ms)')
            q.execute('INSERT INTO queued_items VALUES (?,?,?,?,?)', (
                'q1', 't1', json.dumps({'UserInput': {'content': [{'type': 'text', 'text': 'next one'}]}}), 0, 99))
            q.commit()
            q.close()
            turns = ih.load_codex_turns(root)
            self.assertEqual(turns['t1']['status'], 'interrupted')
            self.assertEqual(ih.load_codex_queue(root), {'t1': [(99, 'next one')]})



class SourcesTest(unittest.TestCase):
    def test_plain_rollout_wins_over_compressed(self):
        tid = '11111111-2222-7333-8444-555555555555'
        with tempfile.TemporaryDirectory() as d:
            for name in ('rollout-2026-09-07T17-45-38-%s.jsonl.zst' % tid, 'rollout-2026-09-07T17-45-38-%s.jsonl' % tid):
                open(os.path.join(d, name), 'wb').close()
            self.assertTrue(ih.rollout_files([d])[tid].endswith('.jsonl'))
            os.remove(os.path.join(d, 'rollout-2026-09-07T17-45-38-%s.jsonl' % tid))
            self.assertTrue(ih.rollout_files([d])[tid].endswith('.jsonl.zst'))

    @unittest.skipUnless(ih.ZSTD, 'zstd tool not installed')
    def test_compressed_rollout_reads_from_offset(self):
        import subprocess
        with tempfile.TemporaryDirectory() as d:
            plain = os.path.join(d, 'r.jsonl')
            with open(plain, 'wb') as fh:
                fh.write(b'{"a":1}\n{"b":2}\n{"c":3}\n')
            subprocess.check_call([ih.ZSTD, '-q', plain, '-o', plain + '.zst'])
            with ih.open_from(plain + '.zst', 3) as fh:   # mid-line: starts at the next line
                self.assertEqual(list(fh), [b'{"b":2}\n', b'{"c":3}\n'])

    def test_history_items_become_rollout_items(self):
        cmd = ih.db_item({'type': 'commandExecution', 'command': 'cat a.py', 'cwd': '/x',
                          'commandActions': [{'type': 'read', 'name': 'a.py', 'path': '/x/a.py'},
                                             {'type': 'listFiles', 'path': '/x'}]})
        self.assertEqual(cmd['type'], 'CommandExecution')
        self.assertEqual([p['type'] for p in cmd['parsed_cmd']], ['read', 'list_files'])
        change = ih.db_item({'type': 'fileChange', 'changes': [{'path': '/x/b.ts', 'kind': {'type': 'add'}}]})
        self.assertEqual(change, {'type': 'FileChange', 'changes': {'/x/b.ts': {}}})
        self.assertIsNone(ih.db_item({'type': 'reasoning'}))
        self.assertEqual(ih.codex_event(change)[0], 'apply_patch')

    def test_history_database_thread_is_rebuilt(self):
        with tempfile.TemporaryDirectory() as d:
            db = os.path.join(d, 'thread_history_1.sqlite')
            conn = sqlite3.connect(db)
            conn.execute('CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER,'
                         ' created_at_ms INTEGER, item_json TEXT, item_type TEXT, updated_at_ordinal INTEGER,'
                         ' started_at_ms INTEGER)')
            items = [{'type': 'userMessage', 'content': [{'type': 'text', 'text': 'Fix the map'}]},
                     {'type': 'reasoning'},
                     {'type': 'mcpToolCall', 'server': 'github', 'tool': 'search', 'arguments': {'query': 'x'}}]
            for i, item in enumerate(items):
                conn.execute('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?,?,?)',
                             ('t1', 'u', str(i), i, 1788831564000 + i * 1000, json.dumps(item), item['type'], i, None))
            conn.commit()
            conn.close()
            self.assertEqual(ih.load_codex_items(d), {'t1': [3, 2]})
            agent, events, info = ih.Agent('t1'), [], {'prompts': [], 'sends': [], 'io': []}
            ih.scan_rollout(ih.DB_MARK + db + '|t1', 't1', agent, events, info, True)
            self.assertEqual(agent.first_prompt, 'Fix the map')
            self.assertEqual([e[2] for e in events], ['mcp__github__search'])
            self.assertEqual(agent.start, 1788831564000)

    def test_foreign_tools_use_the_maps_names(self):
        self.assertEqual(ih.foreign_call('view_file', {'AbsolutePath': '/r/src/a.ts'}), ('Read', 'a.ts', '/r/src'))
        self.assertEqual(ih.foreign_call('run_command', {'CommandLine': 'npm test', 'Cwd': '/r'}), ('Bash', 'npm', '/r'))
        self.assertEqual(ih.foreign_call('StrReplace', {'path': '/r/b.py'})[0], 'Edit')
        self.assertEqual(ih.foreign_call('CallDynamicTool', {'namespace': 'slack', 'toolName': 'send'})[0],
                         'mcp__slack__send')

    def test_protobuf_path(self):
        # field 20 { field 7 { 1: "id", 2: "run_command" } }
        call = b'\x0a\x02id\x12\x0brun_command'
        inner = b'\x3a' + bytes([len(call)]) + call
        msg = b'\xa2\x01' + bytes([len(inner)]) + inner
        self.assertEqual(ih.pb_text(msg, [20, 7, 2]), 'run_command')
        stamp = b'\x0a\x05' + b'\x08\x80\xb4\xf4\x06'   # 5 { 1 { 1: secs } }
        self.assertEqual(ih.agy_step_ms(b'\x2a' + bytes([len(stamp)]) + stamp), 14490112 * 1000)

    def test_windows_cursor_folder_starts_at_its_drive(self):
        import ntpath
        from unittest import mock
        real = {'C:\\Users', 'C:\\Users\\Demo', 'C:\\Users\\Demo\\sample', 'C:\\Users\\Demo\\sample-exec-wt-18-01'}
        with mock.patch.object(ih.os.path, 'isdir', lambda p: p in real), mock.patch.object(ih.os.path, 'join', ntpath.join):
            self.assertEqual(ih.cursor_folder_path('c-Users-Demo-sample', windows=True), 'C:\\Users\\Demo\\sample')
            self.assertEqual(ih.cursor_folder_path('C-Users-Demo-sample-exec-wt-18-01', windows=True),
                             'C:\\Users\\Demo\\sample-exec-wt-18-01')
        self.assertEqual(ih.project_of('C:\\Users\\Demo\\sample', 'C:\\Users\\Demo'), 'sample')
        self.assertEqual(ih.project_of('C:\\Users\\Demo\\sample-exec\\wt\\11-03', ''), 'sample-exec')

    def test_dated_run_folders_take_their_routines_name(self):
        self.assertEqual(ih.project_of('/Users/a/B/artifacts/routines/standup/runs/20261106T175156', ''), 'standup')
        self.assertEqual(ih.project_of('/Users/a/Example', ''), 'Example')
        for root in ('/', 'C:\\', 'C:/'):
            self.assertEqual(ih.project_of(root, ''), 'No folder')

    def test_a_chat_is_filed_where_it_worked_not_where_it_began(self):
        scratch = 'C:\\Users\\R\\AppData\\Roaming\\Claude\\scratch-workspaces\\a\\b\\scratch-1'
        seen = {scratch: 4, 'C:\\Users\\R\\Projects\\site': 3, '/c/Users/R/Projects/site/web': 9, 'C:\\Users\\R': 2}
        self.assertEqual(ih.settled_cwd(scratch, seen), 'C:\\Users\\R\\Projects\\site')
        # The same from a home folder, where a terminal starts.
        self.assertEqual(ih.settled_cwd('/Users/a', {'/Users/a': 9, '/Users/a/Example': 2}), '/Users/a/Example')
        # A chat that began in a project stays there, wherever it wandered.
        self.assertEqual(ih.settled_cwd('/Users/a/Example', {'/Users/a/Example': 1, '/Users/a/other': 50}),
                         '/Users/a/Example')
        # With nowhere better to go it stays where it began.
        self.assertEqual(ih.settled_cwd(scratch, {scratch: 4, 'C:\\Users\\R': 2}), scratch)

    def test_one_project_under_several_folder_names(self):
        for cwd in ('C:\\Users\\R\\Projects\\ExampleApp\\exampleapp-web', '/Users/a/ExampleApp/exampleapp'):
            self.assertEqual(ih.project_of(cwd, ''), 'ExampleApp')
        # A home is no project to be named for.
        self.assertEqual(ih.project_of('/Users/demo/demo-site', ''), 'demo-site')
        self.assertEqual(ih.project_of('C:\\Users\\R\\.claude\\projects\\x\\memory', ''), '.claude')
        self.assertEqual(ih.project_of('/c/Users/R', ''), 'Home (R)')
        rows = [{'project': 'ExampleApp'}, {'project': 'ExampleApp'}, {'project': 'exampleapp'}, {'project': 'api'}]
        ih.one_spelling(rows)
        self.assertEqual([r['project'] for r in rows], ['ExampleApp', 'ExampleApp', 'ExampleApp', 'api'])

    def test_a_chat_without_a_project_takes_the_one_it_belongs_to(self):
        scratch = 'c:/users/r/appdata/roaming/claude/scratch-workspaces/a/b/scratch-1'
        rows = [
            {'id': 'desk', 'project': 'site', 'began': scratch},
            {'id': 'codex', 'project': 'No folder'},                    # ran in desk's scratch folder
            {'id': 'kid', 'project': 'Home (R)', 'parent': 'codex'},    # started by that run
            {'id': 'lone', 'project': 'No folder'},
            {'id': 'own', 'project': 'api', 'parent': 'desk'},          # has its own: kept
        ]
        cwds = {'codex': '\\\\?\\C:\\Users\\R\\AppData\\Roaming\\Claude\\scratch-workspaces\\a\\b\\scratch-1\\out',
                'kid': 'C:\\Users\\R',
                'lone': 'C:\\Users\\R\\AppData\\Roaming\\Claude\\scratch-workspaces\\a\\b\\scratch-2'}
        ih.adopt_projects(rows, cwds)
        self.assertEqual([r['project'] for r in rows], ['site', 'site', 'site', 'No folder', 'api'])


A = '11111111-1111-4111-8111-111111111111'
B = '22222222-2222-4222-8222-222222222222'
C = '33333333-3333-4333-8333-333333333333'
D = '44444444-4444-4444-8444-444444444444'


class WorkTest(unittest.TestCase):
    def setUp(self):
        ih.LOCAL.clear()
        ih.DESKTOP.clear()

    def test_refs_come_from_the_first_prompts_only(self):
        info = {}
        ih.note_refs('pick up ~/.claude/handoffs/%s.md and local_%s' % (A, B), info)
        ih.note_refs('again %s' % A.upper(), info)
        ih.note_refs('nothing', info)
        ih.note_refs('too late %s' % C, info)
        self.assertEqual(info['refs'], [A, 'local_' + B])
        # Part of a longer hex run is no id.
        other = {}
        ih.note_refs('x' + A + 'ff', other)
        ih.note_refs('ab' + A, other)
        self.assertEqual(other.get('refs', []), [])

    def test_sidebar_sections_and_pins_per_account(self):
        config = {'preferences': {'epitaxyPrefs': {
            'starred-local-code-sessions': ['local_s'],
            'dframe-local-slice': {'pinnedOrder': ['cowork:local_x', 'code:local_p']},
            'dframe-group-scopes': {
                'acct1/org1': {'groups': [{'id': 'cg-1', 'name': 'Web tools'}],
                               'assignments': {'code:local_a': 'cg-1', 'code:local_gone': 'cg-9'}},
                'acct2/org2': {'groups': [{'id': 'cg-2', 'name': ' Web tools '}],
                               'assignments': {'code:local_b': 'cg-2'}},
            }}}}
        sections, pinned = ih.sidebar_of(config)
        self.assertEqual(sections, {'local_a': 'Web tools', 'local_b': 'Web tools'})
        self.assertEqual(pinned, {'local_s', 'local_p'})
        self.assertEqual(ih.sidebar_of({}), ({}, set()))

    def test_account_labels(self):
        self.assertEqual(ih.account_label('abcd1234-xx', {}), 'acct-abcd')
        self.assertEqual(ih.account_label('abcd1234-xx', {'abcd': 'Personal'}), 'Personal')

    def test_nesting_continuation_and_accounts(self):
        ih.LOCAL['local_' + B] = B
        ih.DESKTOP[D] = {'handoff': True}
        rows = [
            {'id': A, 'start': 10, 'end': 50, 'account': 'acct-aaaa', 'tool': 'claude'},
            {'id': B, 'start': 20, 'end': 30, 'parent': A, 'account': 'acct-aaaa', 'tool': 'claude'},
            {'id': C, 'start': 40, 'end': 60, 'parent': B, 'account': 'acct-bbbb', 'tool': 'claude',
             'refs': ['local_' + B, A, 'ffffffff-ffff-4fff-8fff-ffffffffffff']},
            {'id': D, 'start': 70, 'end': 80, 'parent': C, 'account': 'acct-bbbb', 'tool': 'claude',
             'refs': [A]},
        ]
        ih.link_work(rows)
        by = {r['id']: r for r in rows}
        self.assertEqual([by[x].get('depth') for x in (A, B, C, D)], [None, 1, 2, 3])
        self.assertEqual(by[D]['root'], A)
        # Of the chats C names, A ended last before C began.
        self.assertEqual(by[C]['cont'], A)
        self.assertEqual(by[C]['contAccount'], 'claude:acct-aaaa')
        # A hand-off continues the chat that started it, whatever it names.
        self.assertEqual(by[D]['cont'], C)
        self.assertNotIn('contAccount', by[D])
        self.assertNotIn('cont', by[A])
        self.assertTrue(all('refs' not in r for r in rows))

    def test_a_remote_run_keeps_refs_and_a_cycle_stops(self):
        rows = [{'id': A, 'start': 1, 'end': 2, 'parent': B, 'refs': [B]},
                {'id': B, 'start': 0, 'end': 1, 'parent': A}]
        ih.link_work(rows, keep_refs=True)
        self.assertEqual(rows[0]['refs'], [B])
        self.assertEqual(rows[0]['cont'], B)
        self.assertEqual(rows[0]['depth'], 1)
class CacheTest(unittest.TestCase):
    """What a run read is remembered, so the next run reads only what changed."""

    def test_desktop_records_are_read_once(self):
        from unittest import mock
        with tempfile.TemporaryDirectory() as root:
            folder = os.path.join(root, 'acct', 'org')
            os.makedirs(folder)
            path = os.path.join(folder, 'local_1.json')
            with open(path, 'w') as fh:
                json.dump({'sessionId': 'local_1', 'cliSessionId': 's1', 'title': 'Fix it',
                           'spawnedFrom': {'sessionId': 'local_0'}}, fh)
            with open(os.path.join(folder, 'local_2.json'), 'w') as fh:
                json.dump({'nothing': 'here'}, fh)
            with mock.patch.object(ih, 'desktop_roots', return_value=[root]):
                ih.LOCAL.clear()
                ih.DESKTOP.clear()
                used = ih.load_desktop('/nowhere')
                self.assertEqual(ih.LOCAL, {'local_1': 's1'})
                self.assertEqual(ih.DESKTOP['s1'], {'title': 'Fix it', 'parent': 'local_0', 'fork': None,
                                                    'handoff': False, 'account': 'acct-acct'})
                self.assertEqual(sorted(bool(v) for v in used.values()), [False, True])
                # Round-tripped through cache.json, nothing unchanged is read again.
                known = json.loads(json.dumps(used))
                ih.LOCAL.clear()
                ih.DESKTOP.clear()
                # The app's config (sections, pins) is read every run; the records are not.
                real_read = ih.read_json

                def no_records(p, *rest):
                    if os.path.basename(p).startswith('local_'):
                        raise AssertionError('read again')
                    return real_read(p, *rest)
                with mock.patch.object(ih, 'read_json', side_effect=no_records):
                    again = ih.load_desktop('/nowhere', known)
                self.assertEqual(again, known)
                self.assertEqual(ih.DESKTOP['s1']['title'], 'Fix it')
                # A rewritten record is read again.
                with open(path, 'w') as fh:
                    json.dump({'sessionId': 'local_1', 'cliSessionId': 's1', 'title': 'Fixed it, renamed'}, fh)
                ih.load_desktop('/nowhere', known)
                self.assertEqual(ih.DESKTOP['s1']['title'], 'Fixed it, renamed')
            ih.LOCAL.clear()
            ih.DESKTOP.clear()

    def test_cached_desktop_record_keeps_state_section_and_account(self):
        # Merged lines: the Mac cache of records must carry what the PC line reads
        # from them (hand-off, state, side chat), and account names, sections and
        # pins still come from the path and the config on a cached run.
        from unittest import mock
        with tempfile.TemporaryDirectory() as base:
            root = os.path.join(base, 'claude-code-sessions')
            folder = os.path.join(root, 'abcd1234', 'org')
            os.makedirs(folder)
            path = os.path.join(folder, 'local_9.json')
            with open(path, 'w') as fh:
                json.dump({'sessionId': 'local_9', 'cliSessionId': 's9', 'title': 'Continue: auth',
                           'spawnedFrom': {'sessionId': 'local_8', 'sideSession': True},
                           'postTurnSummary': {'status_category': 'blocked', 'needs_action': 'approve'}}, fh)
            with open(os.path.join(base, 'claude_desktop_config.json'), 'w') as fh:
                json.dump({'preferences': {'epitaxyPrefs': {
                    'starred-local-code-sessions': ['local_9'],
                    'dframe-group-scopes': {'a/o': {'groups': [{'id': 'g', 'name': 'Auth'}],
                                                    'assignments': {'code:local_9': 'g'}}}}}}, fh)
            want = {'title': 'Continue: auth', 'parent': 'local_8', 'fork': None, 'handoff': True,
                    'state': 'blocked', 'needs': 'approve', 'side': True, 'account': 'Personal',
                    'section': 'Auth', 'pinned': True}
            with mock.patch.object(ih, 'desktop_roots', return_value=[root]):
                ih.LOCAL.clear()
                ih.DESKTOP.clear()
                used = ih.load_desktop('/nowhere', None, {'abcd': 'Personal'})
                self.assertEqual(ih.DESKTOP['s9'], want)
                known = json.loads(json.dumps(used))
                ih.DESKTOP.clear()
                ih.load_desktop('/nowhere', known, {'abcd': 'Personal'})
                self.assertEqual(ih.DESKTOP['s9'], want)
                # A record cached in an older shape (a list) is read again, not dropped.
                ih.LOCAL.clear()
                ih.DESKTOP.clear()
                old = {k: ['local_9', 's9', 'x', None, None] for k in known}
                ih.load_desktop('/nowhere', old, {'abcd': 'Personal'})
                self.assertEqual(ih.DESKTOP['s9'], want)
            ih.LOCAL.clear()
            ih.DESKTOP.clear()

    def test_plain_rollout_header_is_remembered(self):
        from unittest import mock
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, 'rollout-1.jsonl')
            with open(path, 'w') as fh:
                fh.write(json.dumps({'type': 'session_meta', 'payload': {'id': 't1', 'cwd': '/w', 'junk': 'x' * 50}}) + '\n')
            cx = {}
            self.assertEqual(ih.packed_meta(path, cx), {'id': 't1', 'cwd': '/w'})
            later = {'metaCache': json.loads(json.dumps(cx['metaUsed']))}
            with mock.patch.object(ih, 'rollout_meta', side_effect=AssertionError('read again')):
                self.assertEqual(ih.packed_meta(path, later), {'id': 't1', 'cwd': '/w'})
            # Codex appends to a live rollout: its size changes, so it is read again.
            with open(path, 'a') as fh:
                fh.write('{}\n')
            third = {'metaCache': later['metaCache']}
            with mock.patch.object(ih, 'rollout_meta', wraps=ih.rollout_meta) as read:
                self.assertEqual(ih.packed_meta(path, third)['id'], 't1')
            read.assert_called_once()
            self.assertEqual(len(third['metaUsed']), 1)

    def test_replay_folder_is_read_once_per_version(self):
        with tempfile.TemporaryDirectory() as root:
            path = os.path.join(root, 'r1.json')
            with open(path, 'w') as fh:
                json.dump({'v': 13, 'id': 'r1', 'cwd': '/work/app'}, fh, separators=(',', ':'))
            used = {}
            self.assertEqual(ih.replay_cwd(path, 'r1', {}, used), '/work/app')
            known = json.loads(json.dumps(used))
            # Same size and mtime: taken from the cache, not the (now changed) file.
            st = os.stat(path)
            with open(path, 'w') as fh:
                json.dump({'v': 13, 'id': 'r1', 'cwd': '/work/xyz'}, fh, separators=(',', ':'))
            os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns))
            self.assertEqual(ih.replay_cwd(path, 'r1', known, {}), '/work/app')
            # Rewritten: read again.
            os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
            self.assertEqual(ih.replay_cwd(path, 'r1', known, {}), '/work/xyz')
            self.assertEqual(ih.replay_cwd(os.path.join(root, 'gone.json'), 'gone', known, {}), '')


class RemoteBackoffTest(unittest.TestCase):
    def test_wait_doubles_and_is_capped(self):
        now = 1_800_000_000.0
        at = int(now * 1000)
        self.assertEqual(ih.remote_wait({}, now), 0)
        self.assertEqual(ih.remote_wait({'fails': 0, 'at': at}, now), 0)
        self.assertEqual(ih.remote_wait({'fails': 1, 'at': at}, now), ih.BACKOFF_FIRST)
        self.assertEqual(ih.remote_wait({'fails': 2, 'at': at}, now), 2 * ih.BACKOFF_FIRST)
        self.assertEqual(ih.remote_wait({'fails': 40, 'at': at}, now), ih.BACKOFF_MOST)
        self.assertEqual(ih.remote_wait({'fails': 1, 'at': at - int(ih.BACKOFF_FIRST * 1000) - 1}, now), 0)

    def test_a_failing_remote_is_left_alone_on_the_next_run(self):
        from unittest import mock
        with tempfile.TemporaryDirectory() as home:
            out = os.path.join(home, 'out')
            # Stands for an ssh run that fails at once.
            fail = [sys.executable, '-c', 'import sys; sys.stderr.write("no route\\n"); sys.exit(3)']
            with mock.patch.dict(os.environ, {'HOME': home, 'USERPROFILE': home}), \
                    mock.patch.object(ih, 'SSH', fail), mock.patch('sys.stdout'):
                ih.main(['--out', out, '--remote', 'pc'])
                health = ih.read_json(os.path.join(out, 'remote', 'pc', 'health.json'))
                self.assertEqual(health['fails'], 1)
                self.assertIn('no route', health['error'])
                # The next run does not try: no ssh, and the pane is told when it will.
                with mock.patch.object(ih.subprocess, 'Popen', side_effect=AssertionError('pulled')):
                    ih.main(['--out', out, '--remote', 'pc'])
                hosts = ih.read_json(os.path.join(out, 'sessions.json'))['hosts']
                self.assertIn('next try in 5 min', hosts[1]['error'])
                self.assertFalse(hosts[1]['ok'])
                self.assertEqual(ih.read_json(os.path.join(out, 'remote', 'pc', 'health.json'))['fails'], 1)
                # Its rest over, it is tried again, and a good pull clears the count.
                pull = ih.Remote('pc', out, __file__, 10)
                pull.health['at'] -= int(ih.BACKOFF_FIRST * 1000) + 1000
                with mock.patch.object(pull.thread, 'start') as started:
                    pull.start()
                started.assert_called_once()
                pull.error = None
                pull.note_health()
                self.assertEqual(ih.read_json(os.path.join(out, 'remote', 'pc', 'health.json'))['fails'], 0)



class EffortTest(unittest.TestCase):
    """Each agent's reasoning effort: the one its requests carried, else its spawn's."""

    @staticmethod
    def line(**rec):
        return json.dumps(rec, separators=(',', ':')) + '\n'

    def request(self, effort):
        # Written as the CLI writes them; read without parsing the line.
        return ('{"type":"api-request","sessionId":"s","params":{"model":"m","output_config":{"effort":%s}}}\n'
                % json.dumps(effort))

    def test_effort_is_recorded_per_agent(self):
        with tempfile.TemporaryDirectory() as project:
            sid = '11111111-2222-3333-4444-555555555555'
            ts = lambda s: '2026-11-23T10:00:%02d.000Z' % s
            with open(os.path.join(project, sid + '.jsonl'), 'w') as fh:
                fh.write(self.line(type='user', timestamp=ts(0), cwd='/w', message={'role': 'user', 'content': 'go'}))
                fh.write(self.request('medium'))
                fh.write(self.request('high'))
                fh.write(self.line(type='assistant', timestamp=ts(5), message={
                    'role': 'assistant', 'model': 'claude-opus-5-5', 'id': 'm1',
                    'content': [{'type': 'tool_use', 'id': 'tu1', 'name': 'Agent',
                                 'input': {'subagent_type': 'researcher', 'description': 'look'}}]}))
            side = os.path.join(project, sid, 'subagents')
            os.makedirs(side)
            for name, sent, meta in (('agent-a1', 'max', 'medium'), ('agent-a2', None, 'low'), ('agent-a3', None, None)):
                with open(os.path.join(side, name + '.jsonl'), 'w') as fh:
                    fh.write(self.line(type='user', timestamp=ts(6), message={'role': 'user', 'content': 'look'}))
                    if sent:
                        fh.write(self.request(sent))
                    fh.write(self.line(type='assistant', timestamp=ts(9), message={
                        'role': 'assistant', 'model': 'claude-haiku-5-5', 'id': name, 'content': []}))
                with open(os.path.join(side, name + '.meta.json'), 'w') as fh:
                    json.dump({'agentType': 'researcher', 'toolUseId': 'tu1',
                               **({'effort': meta} if meta else {})}, fh)
            replay, _summary = ih.index_session(project, 'folder', sid)
        effort = {a['id']: a.get('effort') for a in replay['agents']}
        self.assertEqual(effort, {'main': 'high', 'a1': 'max', 'a2': 'low', 'a3': None})
        self.assertNotIn('effort', next(a for a in replay['agents'] if a['id'] == 'a3'))

    def test_numeric_and_missing_effort(self):
        a = ih.Agent('x')
        ih.sent_effort(self.request(42).encode(), a)
        self.assertEqual(a.effort, 42)
        ih.sent_effort(b'{"type":"api-request","params":{"model":"m"}}', a)
        self.assertEqual(a.effort, 42)
        ih.sent_effort(self.request('low').encode(), None)


if __name__ == '__main__':
    unittest.main()
