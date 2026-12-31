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


def pb(field, value):
    """One protobuf field: an int as a varint, text or bytes with their length."""
    def varint(n):
        out = b''
        while True:
            n, low = n >> 7, n & 0x7f
            out += bytes([low | (0x80 if n else 0)])
            if not n:
                return out
    if isinstance(value, int):
        return varint(field << 3) + varint(value)
    value = value.encode() if isinstance(value, str) else value
    return varint(field << 3 | 2) + varint(len(value)) + value


# Stands for ssh: runs what it is given on this machine, in another home.
FAKE_SSH = r'''
import os, subprocess, sys
base = os.path.dirname(os.path.abspath(__file__))
mode = open(os.path.join(base, 'mode')).read()
env = dict(os.environ, HOME=os.path.join(base, 'far'), USERPROFILE=os.path.join(base, 'far'))
env.pop('XDG_CONFIG_HOME', None)
args = sys.argv[2:]
if mode == 'dead':
    sys.stderr.write('no route to host\n')
    sys.exit(255)
if args[0].startswith('python'):
    sys.exit(subprocess.call([sys.executable] + args[1:], env=env))
if mode == 'short':   # one replay does not come
    args = [a for a in args if not a.startswith('replay')]
sys.exit(subprocess.call(' '.join(args), shell=True, env=env))
'''

E = '55555555-5555-4555-8555-555555555555'
URL = 'https://u:FAKEPW@h.io/docs?token=FAKETOK#FAKEFRAG'


class HomeCase(unittest.TestCase):
    """A made-up home folder with chats of every tool in it, indexed whole."""

    def setUp(self):
        from unittest import mock
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = os.path.join(self.tmp.name, 'home')
        os.mkdir(self.home)
        self.out = os.path.join(self.home, '.claude', 'swarm-visualizer')
        env = {k: v for k, v in os.environ.items() if k not in ('APPDATA', 'XDG_CONFIG_HOME')}
        env.update(HOME=self.home, USERPROFILE=self.home)
        for patch in (mock.patch.dict(os.environ, env, clear=True), mock.patch.object(ih, 'say'),
                      mock.patch.dict(ih.LOCAL, clear=True), mock.patch.dict(ih.DESKTOP, clear=True)):
            patch.start()
            self.addCleanup(patch.stop)

    def write(self, path, *records):
        path = os.path.join(self.home, *path.split('/'))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w') as fh:
            fh.writelines(json.dumps(r, separators=(',', ':')) + '\n' for r in records)
        return path

    def claude(self, sid, prompt='Fix the map', name='WebFetch', inp=None, home='.claude'):
        return self.write('%s/projects/p/%s.jsonl' % (home, sid), {
            'type': 'user', 'timestamp': '2026-12-01T10:00:00.000Z', 'cwd': '/w/app',
            'message': {'role': 'user', 'content': prompt}}, {
            'type': 'assistant', 'timestamp': '2026-12-01T10:00:05.000Z', 'message': {
                'role': 'assistant', 'model': 'm', 'id': 'm1', 'content': [
                    {'type': 'tool_use', 'id': 't1', 'name': name, 'input': inp or {'url': URL}}]}})

    def codex(self, tid, *items):
        return self.write('.codex/sessions/2026/12/01/rollout-2026-12-01T10-00-00-%s.jsonl' % tid, {
            'timestamp': '2026-12-01T10:00:00.000Z', 'type': 'session_meta', 'payload': {'id': tid, 'cwd': '/w/app'}},
            *[{'timestamp': '2026-12-01T10:00:0%d.000Z' % (i + 1), 'type': 'event_msg',
               'payload': {'type': 'item_completed', 'item': item}} for i, item in enumerate(items)])

    def cursor(self, cid, *calls):
        return self.write('.cursor/projects/p/agent-transcripts/%s/%s.jsonl' % (cid, cid), {
            'role': 'user', 'message': {'content': [{'type': 'text', 'text': '<user_query>Fix it</user_query>'}]}}, {
            'role': 'assistant', 'message': {'content': [
                {'type': 'tool_use', 'name': n, 'input': i} for n, i in calls]}})

    def antigravity(self, cid, *calls, db_name=None):
        folder = os.path.join(self.home, '.gemini', 'antigravity')
        os.makedirs(os.path.join(folder, 'conversations'), exist_ok=True)
        path = os.path.join(folder, 'conversation_summaries.db')
        db = sqlite3.connect(path)
        db.execute('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id, title, last_modified_time)')
        db.execute('INSERT INTO conversation_summaries VALUES (?,?,?)', (cid, 'Fix it', '2026-12-01 10:00:09'))
        db.commit()
        db.close()
        db = sqlite3.connect(os.path.join(folder, 'conversations', (db_name or cid) + '.db'))
        db.execute('CREATE TABLE steps (idx, step_type, step_payload)')
        for i, (name, args) in enumerate(calls):
            call = pb(2, name) + pb(3, json.dumps(args))
            db.execute('INSERT INTO steps VALUES (?,?,?)', (
                i, 15, pb(5, pb(1, pb(1, 1796119200 + i))) + pb(20, pb(7, call))))
        db.commit()
        db.close()
        return path

    def run_main(self, *args):
        """The run's last line of output, read."""
        import contextlib
        import io
        said = io.StringIO()
        with contextlib.redirect_stdout(said):
            ih.main(list(args))
        return json.loads(said.getvalue().strip().splitlines()[-1])

    def age(self):
        """As if the last run was a while ago: a run leaves alone what is newer than itself."""
        for root, _dirs, names in os.walk(self.out):
            for name in names:
                path = os.path.join(root, name)
                st = os.stat(path)
                os.utime(path, (st.st_atime - 600, st.st_mtime - 600))

    def replays(self, *parts):
        folder = os.path.join(self.out, *parts, 'replay')
        return sorted(n[:-5] for n in os.listdir(folder)) if os.path.isdir(folder) else None

    def listed(self):
        return sorted(r['id'] for r in ih.read_json(os.path.join(self.out, 'sessions.json'))['sessions'])

    def everything(self):
        """All the text the run left on disk."""
        text = ''
        for root, _dirs, names in os.walk(self.out):
            for name in names:
                with open(os.path.join(root, name), encoding='utf-8') as fh:
                    text += fh.read()
        return text

    def use_remote(self, *configured):
        """'far' becomes a machine whose home is self.far."""
        from unittest import mock
        base = os.path.join(self.tmp.name, 'ssh')
        os.makedirs(os.path.join(base, 'far'))
        with open(os.path.join(base, 'ssh.py'), 'w') as fh:
            fh.write(FAKE_SSH)
        self.ssh_mode('up')
        patch = mock.patch.object(ih, 'SSH', [sys.executable, os.path.join(base, 'ssh.py')])
        patch.start()
        self.addCleanup(patch.stop)
        self.configure(*(configured or ('far',)))
        return os.path.join(base, 'far')

    def ssh_mode(self, mode):
        with open(os.path.join(self.tmp.name, 'ssh', 'mode'), 'w') as fh:
            fh.write(mode)

    def configure(self, *remotes):
        os.makedirs(self.out, exist_ok=True)
        with open(os.path.join(self.out, 'config.json'), 'w') as fh:
            json.dump({'remotes': list(remotes)}, fh)

    def far_chat(self, far, sid):
        here, self.home = self.home, far
        try:
            return self.claude(sid)
        finally:
            self.home = here


needs_modes = unittest.skipIf(os.name == 'nt', 'Windows keeps no such modes')
needs_refusal = unittest.skipIf(os.name == 'nt' or getattr(os, 'geteuid', lambda: 1)() == 0,
                                'nothing refuses this account')


class PrivateFilesTest(HomeCase):
    def modes(self, top):
        found = {}
        for root, dirs, names in os.walk(top):
            for path in [root] + [os.path.join(root, n) for n in names]:
                found[os.path.relpath(path, top)] = os.stat(path).st_mode & 0o777
        return found

    def assert_private(self, but=()):
        for path, mode in self.modes(self.out).items():
            if path not in but:
                self.assertEqual(mode, 0o700 if os.path.isdir(os.path.join(self.out, path)) else 0o600, path)

    @needs_modes
    def test_all_is_private_under_the_usual_umask(self):
        self.addCleanup(os.umask, os.umask(0o022))
        self.codex(A, {'type': 'CommandExecution', 'command': 'ls'})   # no ~/.claude yet
        self.run_main()
        self.assertEqual(os.stat(os.path.join(self.home, '.claude')).st_mode & 0o777, 0o700)
        self.assert_private()

    @needs_modes
    def test_pulled_copies_and_status_files_are_private(self):
        self.addCleanup(os.umask, os.umask(0o022))
        far = self.use_remote()
        self.far_chat(far, B)
        self.run_main()
        found = self.modes(self.out)
        for name in ('health.json', 'state.json', 'sessions.json', 'replay', os.path.join('replay', B + '.json')):
            self.assertIn(os.path.join('remote', 'far', name), found)
        self.assertIn(os.path.join('replay', B + '.json'), found)
        self.assert_private(but=['config.json'])
        # The machine it was pulled from keeps its own just as private.
        self.out = os.path.join(far, '.claude', 'swarm-visualizer')
        self.assert_private()

    @needs_modes
    def test_what_an_older_version_left_open_is_closed(self):
        self.addCleanup(os.umask, os.umask(0o022))
        far = self.use_remote()
        self.far_chat(far, B)
        self.claude(A)
        self.run_main()
        for root, _dirs, names in os.walk(self.out):
            os.chmod(root, 0o755)
            for name in names:
                os.chmod(os.path.join(root, name), 0o644)
        claude = os.path.join(self.home, '.claude')
        os.chmod(claude, 0o755)
        # A link out of the folder is not followed.
        outside = self.write('elsewhere.json', {})
        os.chmod(outside, 0o644)
        os.symlink(outside, os.path.join(self.out, 'replay', 'link.json'))
        self.run_main('--session', A)
        os.remove(os.path.join(self.out, 'replay', 'link.json'))
        self.assert_private(but=['config.json'])
        self.assertEqual(os.stat(claude).st_mode & 0o777, 0o755)   # Claude's own, left as it was
        self.assertEqual(os.stat(outside).st_mode & 0o777, 0o644)

    @needs_modes
    def test_a_file_is_private_before_anything_is_in_it(self):
        self.addCleanup(os.umask, os.umask(0o022))
        path = os.path.join(self.home, 'x.json')
        # Left open by a run that died, under the name this one will use.
        with open('%s.%d.tmp' % (path, os.getpid()), 'w'):
            pass
        tmp, handle = ih.private_tmp(path)
        with handle:
            self.assertEqual(os.stat(tmp).st_mode & 0o777, 0o600)

    def test_a_failed_write_leaves_no_temp_file(self):
        with self.assertRaises(TypeError):
            ih.write_json(os.path.join(self.home, 'x.json'), {'secret': object()})
        self.assertEqual(os.listdir(self.home), [])

    def test_windows_folders_are_made_without_a_mode(self):
        from unittest import mock
        with mock.patch.object(ih, 'IS_WINDOWS', True), mock.patch.object(ih.os, 'mkdir') as made, \
                mock.patch.object(ih.os, 'chmod', side_effect=AssertionError('changed a mode')):
            ih.private_dir(os.path.join(self.home, 'new'))
            ih.tighten(self.home, self.home)
        made.assert_called_once_with(os.path.join(self.home, 'new'))


# The pane's half of the same rule is tested on the same list: tests/stages.test.ts.
URLS = [
    ('https://u:pw@h.io/a/b?token=x#y', 'https://h.io/a/b'),
    ('https://tok@h.io', 'https://h.io'),
    ('see https://h.io/a?k=1, then http://b.io:8080/c#d now', 'see https://h.io/a then http://b.io:8080/c now'),
    ('postgres://u:p@db:5432/app', 'postgres://db:5432/app'),
    ('https://h.io?next=https://b.io/y&token=z', 'https://h.io'),
    ('https://h.io?next=https://u:p@b.io/y&token=z', 'https://\u2026'),
    ('https://a.io/r/https://u:p@b.io/y?t=z', 'https://a.io/r/https://b.io/y'),
    ('https://u:p/w@h.io/x', 'https://\u2026'),
    ('https://u:1#w@h.io/x', 'https://\u2026'),
    ('https://a.io,https://u:p@b.io', 'https://\u2026'),
    ('https://h.io/@scope/x@2', 'https://h.io/@scope/x@2'),
    ('http://localhost:3000/x', 'http://localhost:3000/x'),
    ('https://u:12/FAKE@h.io/x', 'https://\u2026'),
    ('https://u:/FAKE@h.io/x', 'https://\u2026'),
    ('https://u:p@h.io:8080/x', 'https://h.io:8080/x'),
    ('http://[::1]:80/x?y', 'http://[::1]:80/x'),
    ('(https://h.io)', '(https://h.io)'),
    ('a?b#c @d', 'a?b#c @d'),
]


class CredentialsTest(HomeCase):
    def test_urls_lose_what_carries_a_credential(self):
        for text, want in URLS:
            self.assertEqual(ih.strip_urls(text), want, text)
            self.assertEqual(ih.strip_urls(want), want)   # settled: a second pass changes nothing
        for text, want in (('u:pw@h.io/x?t=1', 'h.io/x'), ('h.io/x?t=1', 'h.io/x'), ('/x?t=1', '/x'),
                           ('data:text/html;base64,FAKE', '\u2026')):
            self.assertEqual(ih.clean_url(text), want)
        # A list written without spaces is one long word, however many are in it.
        self.assertIn('h.io', ih.strip_urls('[' + '"https://h.io/a",' * 5000))
        self.assertNotIn('FAKE', ih.strip_urls('https://h.io/a,' * 5000 + 'https://u:FAKE@h.io/x'))
        # Stripped before it is cut: a cut inside the user info would hide the '@'.
        self.assertEqual(ih.clip('https://' + 'k' * 60 + '@h.io/x', 48), 'https://h.io/x')
        self.assertEqual(ih.clean_title('open https://FAKETOK@h.io/x'), 'open https://h.io/x')
        self.assertEqual(ih.base_name('https://h.io/x.md?token=a/FAKETOK'), 'x.md')
        self.assertEqual(ih.place_of(ih.dir_of('Grep', {'path': 'https://u:FAKEPW@h.io/src'}), '/w'), 'https:/h.io')

    def test_a_program_is_named_without_the_values_before_it(self):
        for command, want in (
                ('npm test', 'npm'), ('/usr/bin/env python3', 'env'), ('"C:\\Program Files\\x\\git.exe" log', 'git.exe'),
                ('KEY=FAKE npm test', 'npm'), ('A=FAKE B=FAKE ./run.sh x', 'run.sh'), ('KEY="FAKE and FAKE" npm', 'npm'),
                ("KEY='FAKE it' npm", 'npm'), ('KEY=FAKE\\ it npm', 'npm'), ('(KEY=FAKE npm)', 'npm'),
                ('KEY=FAKE; npm i', 'npm'), ('KEY=FAKE;npm i', 'npm'), ('KEY=FAKE&&npm i', 'npm'),
                ('KEY=FAKE \\\n npm', 'npm'), ('PATH=${HOME}/bin:$PATH npm', 'npm'), ('K[0]=FAKE npm', 'npm'),
                ('$env:KEY="FAKE"; npm test', 'npm'), ('env KEY=FAKE npm', 'env'), ('export KEY=FAKE', 'export'),
                # Not told apart for certain: no name at all.
                ('KEY=$(cat FAKE it) npm', ''), ('KEY="$(echo "a FAKE b")" npm', ''), ('KEY=`cat FAKE` npm', ''),
                ('KEY=${X:-a FAKE b} npm', ''), ('KEY="open FAKE', ''), ('$env:KEY = "FAKE"', ''), ('KEY=(a FAKE)', ''),
                ('"KEY=FAKE" npm', ''), ('a/b=c/FAKE npm', ''), ('KEY= FAKE', ''), ('KEY=a&FAKE', ''),
                ('KEY=a|FAKE', ''), ('KEY=FAKE', ''), ('$env:P="C:\\"; $env:T="a FAKE b"; npm', ''),
                ('', ''), (None, ''), ([], ''),
                (['zsh', '-lc', 'KEY=FAKE npm test'], 'npm'), (['powershell.exe', '-NoProfile', '-Command', 'npm i'], 'npm'),
                (['curl', '-H', 'FAKE'], 'curl'), (['login', 'https://u:FAKE@h.io/?FAKE'], 'login')):
            self.assertEqual(ih.program_of(command), want, command)

    def test_no_credential_reaches_the_index_from_any_tool(self):
        command = 'API_KEY=FAKEKEY SECRET="FAKE KEY TWO" npm test'
        self.claude(A, 'Read %s please' % URL)
        self.claude(E, 'Look', 'Read', {'file_path': URL})
        self.codex(B, {'type': 'UserMessage', 'content': [{'type': 'text', 'text': 'Open ' + URL}]},
                   {'type': 'CommandExecution', 'command': ['/bin/zsh', '-lc', command]},
                   {'type': 'McpToolCall', 'server': 'web', 'tool': 'get', 'arguments': {'url': URL}},
                   {'type': 'CommandExecution', 'command': 'rg x', 'parsed_cmd': [{'type': 'search', 'query': URL}]})
        self.cursor(C, ('Shell', {'command': command}), ('WebFetch', {'url': URL}))
        self.antigravity(D, ('run_command', {'CommandLine': command, 'Cwd': '/w'}), ('read_url_content', {'Url': URL}))
        self.assertEqual(self.run_main()['sessions'], 5)
        text = self.everything()
        self.assertNotIn('FAKE', text)
        self.assertEqual(self.replays(), sorted([A, B, C, D, E]))
        for sid in (B, C, D):   # still says what ran and what was read
            details = [e[3] for e in ih.read_json(os.path.join(self.out, 'replay', sid + '.json'))['events']]
            self.assertEqual(details[:2], ['npm', 'https://h.io/docs'])

    def test_a_replay_from_an_older_version_is_rewritten(self):
        self.claude(A)
        self.run_main()
        path = os.path.join(self.out, 'replay', A + '.json')
        cache = ih.read_json(os.path.join(self.out, 'cache.json'))
        ih.write_json(path, {'v': 15, 'id': A, 'cwd': '/w/app', 'events': [[0, 0, 'WebFetch', URL, '.']]})
        self.assertEqual(self.run_main()['indexed'], 0)   # its chat has not changed: this version trusts it
        ih.write_json(os.path.join(self.out, 'cache.json'), {**cache, 'v': 15})
        self.assertEqual(self.run_main()['indexed'], 1)
        self.assertNotIn('FAKE', self.everything())


class DeletionTest(HomeCase):
    """A replay goes when its chat has, and only when the run is sure of it."""

    def seed(self):
        """Two Claude chats and one of each other tool, indexed; then one of the two is deleted."""
        gone = self.claude(A)
        self.claude(B)
        self.codex(C, {'type': 'CommandExecution', 'command': 'ls'})
        self.antigravity(D, ('run_command', {'CommandLine': 'ls'}))
        self.cursor(E, ('Shell', {'command': 'ls'}))
        self.assertEqual(self.run_main()['removed'], 0)
        self.age()
        os.remove(gone)

    def assert_kept(self, *args, why=None, times=2):
        for _ in range(times):   # what one run could not read, the next must not take for gone
            ran = self.run_main(*args)
            self.assertEqual(ran['removed'], 0)
            self.assertIn(A, self.replays())
            if why:
                self.assertIn(why, ran['notes'][0])
        return ran

    def test_a_deleted_chat_takes_its_replay_with_it(self):
        self.seed()
        ran = self.run_main()
        self.assertEqual(ran['removed'], 1)
        self.assertEqual(self.replays(), [B, C, D, E])
        self.assertNotIn(A, self.everything())
        self.assertEqual(self.run_main()['removed'], 0)

    def test_each_tools_chats_go_the_same_way(self):
        self.seed()
        import shutil
        for name in ('.codex', '.cursor', '.gemini'):
            shutil.rmtree(os.path.join(self.home, name))
        # A whole tool gone at once may be a disk that is away: it gets a day.
        for args in ((), ('--session', B), ()):
            self.assertEqual(self.run_main(*args)['removed'], 0)
            self.assertEqual(self.replays(), [A, B, C, D, E])
        self.assertIn('went at once', ih.read_json(os.path.join(self.out, 'sessions.json'))['kept'])
        self.day_passes()
        self.assertEqual(self.run_main('--local-only')['removed'], 4)
        self.assertEqual(self.replays(), [B])
        self.assertNotIn('kept', ih.read_json(os.path.join(self.out, 'sessions.json')))

    def day_passes(self):
        path = os.path.join(self.out, 'cache.json')
        cache = ih.read_json(path)
        ih.write_json(path, {**cache, 'away': {k: v - ih.AWAY_MS for k, v in cache['away'].items()}})

    def test_a_tool_gone_since_before_an_update_gets_its_day_too(self):
        import shutil
        self.seed()
        path = os.path.join(self.out, 'cache.json')
        ih.write_json(path, {**ih.read_json(path), 'v': 15})
        shutil.rmtree(os.path.join(self.home, '.codex'))
        self.run_main('--session', B)   # leaves a cache of this version, of one chat
        self.assert_kept(why='went at once')
        self.assertIn(C, self.replays())

    def test_a_one_chat_run_removes_nothing(self):
        self.seed()
        self.assert_kept('--session', B)

    def test_a_run_over_one_projects_folder_removes_nothing(self):
        self.seed()
        self.assert_kept('--projects', os.path.join(self.home, '.claude', 'projects'), why='one projects folder')

    @needs_refusal
    def test_an_unreadable_source_removes_nothing(self):
        self.seed()
        self.claude(A[:-1] + '9', home='.claude-team')
        self.run_main('--session', B)
        self.age()
        for path in ('.claude/projects', '.claude/projects/p', '.claude-team', '.claude-team/projects', '.codex',
                     '.codex/sessions', '.codex/sessions/2026/12', '.cursor/projects', '.cursor/projects/p',
                     '.cursor/projects/p/agent-transcripts', '.gemini/antigravity', '.gemini/antigravity/conversation_summaries.db'):
            full = os.path.join(self.home, *path.split('/'))
            os.chmod(full, 0)
            try:
                with self.subTest(path):
                    self.assert_kept(why='could not read')
                    self.assertEqual(len(self.replays()), 5 + (A[:-1] + '9' in self.replays()))
            finally:
                os.chmod(full, 0o700)
            self.age()

    @unittest.skipIf(os.name == 'nt', 'links need a privilege there')
    def test_a_source_on_a_missing_disk_removes_nothing(self):
        self.seed()
        for name in ('.claude/projects', '.claude/projects/p', '.codex', '.codex/sessions', '.cursor', '.gemini'):
            path = os.path.join(self.home, *name.split('/'))
            os.rename(path, path + '-away')
            os.symlink(os.path.join(self.home, 'not-mounted'), path)
            with self.subTest(name):
                self.assert_kept(why='could not read')
                self.assertEqual(self.replays(), [A, B, C, D, E])
            os.remove(path)
            os.rename(path + '-away', path)

    def test_a_damaged_database_removes_nothing(self):
        self.seed()
        for path in ('.codex/state_5.sqlite', '.codex/thread_history_1.sqlite',
                     '.gemini/antigravity/conversation_summaries.db'):
            path = os.path.join(self.home, *path.split('/'))
            old = None
            if os.path.exists(path):
                with open(path, 'rb') as fh:
                    old = fh.read()
            with open(path, 'wb') as fh:
                fh.write(b'not a database' * 99)
            with self.subTest(path):
                self.assert_kept(why='could not read')
                self.assertIn(D, self.replays())
            os.remove(path)
            if old:
                with open(path, 'wb') as fh:
                    fh.write(old)

    def codex_dbs(self, tid):
        """A chat whose rollout is gone, known to Codex's databases alone."""
        root = os.path.join(self.home, '.codex')
        db = sqlite3.connect(os.path.join(root, 'state_5.sqlite'))
        db.execute('CREATE TABLE threads (id, title, created_at_ms)')
        db.execute('INSERT INTO threads VALUES (?,?,?)', (tid, 'x', 1788831564000))
        db.commit()
        db.close()
        db = sqlite3.connect(os.path.join(root, 'thread_history_1.sqlite'))
        db.execute('CREATE TABLE thread_items (thread_id, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json)')
        db.execute('INSERT INTO thread_items VALUES (?,?,?,?)', (
            tid, 1, 1788831564000, json.dumps({'type': 'commandExecution', 'command': 'ls'})))
        db.commit()
        db.close()
        return root

    def test_a_chat_known_to_the_databases_alone_outlives_their_troubles(self):
        from unittest import mock
        self.seed()
        lone = A[:-1] + '9'
        root = self.codex_dbs(lone)
        self.run_main('--session', lone)
        self.age()
        self.assertIn(lone, self.replays())
        state, history = (os.path.join(root, n) for n in ('state_5.sqlite', 'thread_history_1.sqlite'))

        def still_there(why):
            self.assert_kept(why=why)
            self.assertIn(lone, self.replays())
        for old, new in ((state, state + '-away'), (history, os.path.join(root, 'thread_history_2.sqlite'))):
            os.rename(old, new)
            with self.subTest(old):
                still_there('could not read')
            os.rename(new, old)
        db = sqlite3.connect(history)
        db.execute('ALTER TABLE thread_items RENAME TO items_2')
        db.commit()
        with self.subTest('renamed table'):
            still_there('could not read')
        db.execute('ALTER TABLE items_2 RENAME TO thread_items')
        db.execute("UPDATE thread_items SET created_at_ms = created_at_ms + 1, rollout_ordinal = 2")
        db.commit()
        db.close()
        # The list of its items reads, the items do not, once: the run after
        # must read them again, not remember a chat with nothing in it.
        real = ih.open_ro

        def busy(path):
            if path == history and sys._getframe(1).f_code.co_name == 'db_lines':
                raise sqlite3.OperationalError('database is locked')
            return real(path)
        with mock.patch.object(ih, 'open_ro', busy):
            still_there('could not read')
        self.assertEqual(self.run_main()['removed'], 1)
        self.assertIn(lone, self.listed())

    def test_a_missing_history_database_is_given_a_day(self):
        self.seed()
        lone = A[:-1] + '9'
        root = self.codex_dbs(lone)
        self.run_main()
        self.claude(A)
        self.run_main()
        self.age()
        os.remove(self.claude(A))
        history = os.path.join(root, 'thread_history_1.sqlite')
        os.rename(history, history + '-away')
        self.assert_kept(why='codex-history')
        self.assertIn(lone, self.replays())
        # Dropped from the list of chats, but still in the history: still there.
        os.rename(history + '-away', history)
        db = sqlite3.connect(os.path.join(root, 'state_5.sqlite'))
        db.execute('DELETE FROM threads')
        db.commit()
        db.close()
        self.assertEqual(self.run_main()['removed'], 1)
        self.assertIn(lone, self.replays())

    def test_the_day_counts_from_a_run_that_looked(self):
        import shutil
        team = A[:-1] + '9'
        self.claude(team, home='.claude-team')
        self.seed()
        path = os.path.join(self.out, 'cache.json')
        # Neither a run over one folder nor one that could not read starts it.
        self.run_main('--projects', os.path.join(self.home, '.claude', 'projects'))
        self.assertEqual(ih.read_json(path)['away'], {})
        shutil.rmtree(os.path.join(self.home, '.claude-team'))
        self.assert_kept(why='went at once', times=1)
        self.assertEqual(len(ih.read_json(path)['away']), 1)
        self.day_passes()
        # Back, and seen by a one-chat run alone: the next time starts afresh.
        self.claude(team, home='.claude-team')
        self.run_main('--session', team)
        self.assertEqual(ih.read_json(path)['away'], {})
        shutil.rmtree(os.path.join(self.home, '.claude-team'))
        self.assert_kept(why='went at once')
        # A clock that was ahead does not hold them for ever.
        cache = ih.read_json(path)
        ih.write_json(path, {**cache, 'away': {k: v + 9 * ih.AWAY_MS for k, v in cache['away'].items()}})
        self.assert_kept(why='went at once', times=1)
        self.age()
        self.day_passes()
        self.assertEqual(self.run_main()['removed'], 2)

    def test_a_malformed_cache_or_index_stops_nothing(self):
        self.seed()
        good = ih.read_json(os.path.join(self.out, 'cache.json'))
        for bad in ([], 7, {**good, 'away': {'x': 'y'}}, {**good, 'away': []}, {**good, 'had': 7},
                    {**good, 'had': [['x'], 1, None]}, {**good, 'sessions': []}, {**good, 'sessions': {'k': 1}},
                    {**good, 'desktop': 1, 'cwds': None, 'codexMeta': 'x'}):
            with self.subTest(str(bad)[-60:]):
                ih.write_json(os.path.join(self.out, 'cache.json'), bad)
                self.assertEqual(self.run_main('--session', B)['failed'], 0)
                ih.write_json(os.path.join(self.out, 'cache.json'), bad)
                self.assertEqual(self.run_main()['failed'], 0)
        for bad in ([], {'sessions': 7, 'hosts': 7}, {'sessions': [1, {'id': A, 'start': 'x'}], 'hosts': [1]}):
            ih.write_json(os.path.join(self.out, 'sessions.json'), bad)
            self.assertEqual(self.run_main('--session', B)['failed'], 0)

    def test_homes_that_share_one_folder_keep_the_other(self):
        self.seed()
        lone = A[:-1] + '9'
        other = self.write('.codex-two/archived_sessions/rollout-2026-12-01T10-00-00-%s.jsonl' % lone, {
            'timestamp': '2026-12-01T10:00:00.000Z', 'type': 'session_meta', 'payload': {'id': lone, 'cwd': '/w'}})
        self.assertTrue(os.path.exists(other))
        if os.name == 'nt':
            self.skipTest('links need a privilege there')
        os.symlink(os.path.join(self.home, '.codex', 'sessions'), os.path.join(self.home, '.codex-two', 'sessions'))
        self.run_main()
        self.assertEqual(self.listed(), sorted([B, C, D, E, lone]))

    def test_archived_rollouts_alone_still_count(self):
        self.seed()
        root = os.path.join(self.home, '.codex')
        os.rename(os.path.join(root, 'sessions'), os.path.join(root, 'archived_sessions'))
        self.run_main()
        self.assertIn(C, self.listed())
        self.assertIn(C, self.replays())

    @unittest.skipIf(os.name == 'nt', 'links need a privilege there')
    def test_a_linked_year_of_rollouts_is_read(self):
        self.seed()
        year, moved = os.path.join(self.home, '.codex', 'sessions', '2026'), os.path.join(self.home, 'moved')
        os.rename(year, moved)
        os.symlink(moved, year)
        os.symlink(os.path.join(self.home, '.codex', 'sessions'), os.path.join(moved, 'round'))
        self.run_main()
        self.assertIn(C, self.listed())
        os.remove(year)
        os.symlink(os.path.join(self.home, 'not-mounted'), year)
        self.claude(A)
        self.run_main('--session', A)
        os.remove(self.claude(A))
        self.age()
        self.assert_kept(why='could not read')
        self.assertIn(C, self.replays())

    def test_conversations_without_their_list_remove_nothing(self):
        self.seed()
        path = os.path.join(self.home, '.gemini', 'antigravity', 'conversation_summaries.db')
        os.rename(path, path + '-away')
        self.assert_kept(why='could not read')
        open(path, 'wb').close()
        self.assert_kept(why='could not read')
        self.assertIn(D, self.replays())

    def test_a_chat_that_reads_as_empty_keeps_its_replay(self):
        self.seed()
        open(self.claude(B), 'w').close()
        for _ in range(2):
            self.run_main()
            self.assertEqual(self.replays(), [B, C, D, E])   # and the deleted one still goes

    def test_a_packed_rollout_without_the_tool_removes_nothing(self):
        from unittest import mock
        self.seed()
        self.write('.codex/sessions/rollout-2026-12-01T10-00-00-%s.jsonl.zst' % (A[:-1] + '9'))
        with mock.patch.object(ih, 'ZSTD', None):
            self.assert_kept(why='could not read')

    @unittest.skipUnless(ih.ZSTD, 'zstd tool not installed')
    def test_a_damaged_packed_rollout_removes_nothing(self):
        self.seed()
        path = self.write('.codex/sessions/rollout-2026-12-01T10-00-00-%s.jsonl.zst' % (A[:-1] + '9'))
        with open(path, 'wb') as fh:
            fh.write(b'not packed')
        self.assert_kept(why='failed')

    @needs_refusal
    def test_a_chat_that_fails_or_cannot_be_opened_removes_nothing(self):
        from unittest import mock
        self.seed()

        def fails(project_dir, folder, sid, account='default'):
            raise ValueError('bad chat')
        self.claude(B, 'Changed')
        with mock.patch.object(ih, 'index_session', fails):
            self.assert_kept(why='failed')
        # Each changed since it was last read, so it has to be opened.
        for write in (lambda: self.claude(B, 'Changed'),
                      lambda: self.codex(C, {'type': 'CommandExecution', 'command': 'pwd'})):
            path = write()
            os.chmod(path, 0)
            try:
                with self.subTest(path):
                    self.assert_kept(why='failed')
                    self.assertIn(B, self.replays())
                    self.assertIn(C, self.replays())
            finally:
                os.chmod(path, 0o600)
        self.assertEqual(self.run_main()['removed'], 1)

    def test_a_replay_that_cannot_be_written_removes_nothing(self):
        from unittest import mock
        self.seed()
        self.claude(B, 'Changed')
        real = ih.write_json

        def locked(path, data):
            if path.endswith(B + '.json'):
                raise PermissionError('in use')
            real(path, data)
        with mock.patch.object(ih, 'write_json', locked):
            self.assert_kept(why='could not be written')

    def test_an_unusable_config_removes_nothing(self):
        self.seed()
        for text in ('{"remotes": ["far"', '["far"]', '{"remotes": ["far; ls"]}', '{"remotes": [".."]}'):
            with open(os.path.join(self.out, 'config.json'), 'w') as fh:
                fh.write(text)
            with self.subTest(text):
                self.assert_kept(why='config.json')

    def test_only_its_own_old_replays_are_removed(self):
        self.seed()
        folder = os.path.join(self.out, 'replay')
        mine = {'v': 15, 'id': 'old name', 'cwd': ''}
        ih.write_json(os.path.join(folder, 'old name.json'), mine)
        ih.write_json(os.path.join(folder, 'notes.json'), {'mine': 1})
        ih.write_json(os.path.join(folder, 'other.json'), {'v': 15, 'id': 'not-other'})
        for name, text in (('notes.txt', 'x'), ('draft.json.tmp', 'x'), (B + '.json.77.tmp', '{"v":15,"id":"%s","ti' % B)):
            with open(os.path.join(folder, name), 'w') as fh:
                fh.write(text)
        os.mkdir(os.path.join(folder, 'sub.json'))
        with open(os.path.join(self.out, 'AGENTS.md'), 'w') as fh:
            fh.write('x')
        for name, text in (('state.json.tmp', '{}'), ('cache.json.12.tmp', '{"theirs":1}'),
                           ('sessions.json.12.tmp', '{"v":15,"generatedAt":1,"sess')):
            with open(os.path.join(self.out, name), 'w') as fh:
                fh.write(text)
        self.age()
        for _ in range(6):
            self.age()   # past the hour a temp file is given
        # Written while this run was under way, by another.
        ih.write_json(os.path.join(folder, 'fresh.json'), {'v': 16, 'id': 'fresh'})
        self.assertEqual(self.run_main()['removed'], 2)   # A, and the old one
        self.assertEqual(sorted(os.listdir(folder)), sorted(
            [x + '.json' for x in (B, C, D, E)] + ['notes.json', 'other.json', 'notes.txt', 'draft.json.tmp',
                                                     'sub.json', 'fresh.json']))
        self.assertEqual(sorted(n for n in os.listdir(self.out) if n not in ('sessions.json', 'cache.json', 'replay')),
                         ['AGENTS.md', 'cache.json.12.tmp', 'state.json.tmp'])

    @unittest.skipIf(os.name == 'nt', 'links need a privilege there')
    def test_nothing_is_removed_through_a_link(self):
        self.seed()
        folder = os.path.join(self.out, 'replay')
        os.rename(folder, os.path.join(self.home, 'elsewhere'))
        os.symlink(os.path.join(self.home, 'elsewhere'), folder)
        self.assertEqual(self.run_main()['removed'], 0)
        self.assertIn(A, self.replays())

    # ---- copies from other machines

    def seed_remote(self):
        """A local chat and two pulled ones, indexed; then one of those is deleted over there."""
        far = self.use_remote()
        self.claude(C)
        gone = self.far_chat(far, A)
        self.far_chat(far, B)
        self.assertEqual(self.run_main()['sessions'], 3)
        self.assertEqual(self.replays('remote', 'far'), [A, B])
        self.age()
        os.remove(gone)
        return far

    def test_a_chat_deleted_on_a_remote_goes_here_too(self):
        self.seed_remote()
        self.assertEqual(self.run_main()['removed'], 2)   # the copy, and the replay made from it
        self.assertEqual(self.replays(), [B, C])
        self.assertEqual(self.replays('remote', 'far'), [B])

    def test_a_failed_pull_removes_nothing(self):
        self.seed_remote()
        os.remove(self.claude(C))
        self.ssh_mode('dead')
        self.assert_kept(why='far was not pulled')   # failed, then resting
        self.assertEqual(self.replays(), [A, B, C])
        self.assertEqual(self.replays('remote', 'far'), [A, B])

    def test_a_short_pull_removes_nothing_and_is_asked_for_again(self):
        far = self.seed_remote()
        self.far_chat(far, D)
        self.ssh_mode('short')
        self.assert_kept(why='far was not pulled')
        self.assertNotIn(D, ih.read_json(os.path.join(self.out, 'remote', 'far', 'state.json'))['manifest'])
        self.ssh_mode('up')
        self.assertEqual(self.run_main()['removed'], 2)
        self.assertEqual(self.replays(), [B, C, D])

    @needs_refusal
    def test_a_remote_that_could_not_read_its_own_removes_nothing(self):
        far = self.seed_remote()
        projects = os.path.join(far, '.claude', 'projects')
        os.chmod(projects, 0)
        self.addCleanup(os.chmod, projects, 0o700)
        self.assert_kept(why='far could not read all')
        self.assertEqual(self.replays('remote', 'far'), [A, B])

    def test_a_local_run_leaves_the_copies_alone(self):
        self.seed_remote()
        self.claude(D)
        os.remove(self.claude(C))
        self.assertEqual(self.run_main('--local-only')['removed'], 1)
        self.assertEqual(self.replays(), [A, B, D])
        self.assertEqual(self.replays('remote', 'far'), [A, B])

    def test_a_machine_no_longer_pulled_from_goes_whole(self):
        self.seed_remote()
        self.configure()
        # A folder of somebody else's beside it, as --out may have.
        other = os.path.join(self.out, 'remote', 'app')
        os.mkdir(other)
        ih.write_json(os.path.join(other, 'state.json'), {'theirs': 1})
        self.age()
        self.assertEqual(self.run_main()['removed'], 4)
        self.assertEqual(self.replays(), [C])
        self.assertEqual(os.listdir(os.path.join(self.out, 'remote')), ['app'])
        self.assertEqual(os.listdir(other), ['state.json'])

    def test_a_machine_no_longer_pulled_from_waits_for_a_file_in_use(self):
        from unittest import mock
        self.seed_remote()
        self.configure()
        real = ih.drop
        with mock.patch.object(ih, 'drop', lambda path: 'replay' not in path and real(path)):
            self.run_main()
        self.assertEqual(self.replays('remote', 'far'), [A, B])
        self.run_main()
        self.assertFalse(os.path.exists(os.path.join(self.out, 'remote', 'far')))

    def test_a_remote_that_turns_up_empty_is_given_a_day(self):
        import shutil
        far = self.seed_remote()
        shutil.rmtree(os.path.join(far, '.claude'))   # its index with it
        self.assert_kept(why='went at once')
        self.assertEqual(self.replays(), [A, B, C])
        self.assertEqual(self.replays('remote', 'far'), [A, B])
        self.day_passes()
        self.assertEqual(self.run_main()['removed'], 4)

    def test_a_held_local_run_counts_no_live_remote_chat(self):
        from unittest import mock
        self.seed_remote()
        self.claude(C, 'Changed')
        with mock.patch.object(ih, 'index_session', side_effect=ValueError('bad chat')):
            self.run_main('--local-only')
        self.assertNotIn('kept', ih.read_json(os.path.join(self.out, 'sessions.json')))

    def test_a_remote_spelt_another_way_is_the_same_folder(self):
        self.seed_remote()
        self.configure('FAR')
        self.run_main()
        self.assertIn(B, self.replays())


class SafeIdTest(HomeCase):
    BAD = ('../../settings', '..', '/etc/x', 'a/b', 'a\\b', 'ok\n', '', 'a.b', None, 7)

    def test_an_id_is_matched_whole(self):
        for rid in self.BAD:
            self.assertFalse(ih.safe_id(rid), rid)
        for rid in (A, 'agent-' + A, 'x_1'):
            self.assertTrue(ih.safe_id(rid))

    def assert_untouched(self, settings):
        self.assertEqual(open(settings).read(), '{"permissions":1}\n')
        self.assertEqual(self.listed(), [A])
        self.assertEqual(self.replays(), [A])

    def test_an_antigravity_id_cannot_leave_the_folder(self):
        self.claude(A)
        settings = self.write('.claude/settings.json', {'permissions': 1})
        # A database where the id points, to show it is not opened either.
        from unittest import mock
        self.antigravity('../../settings', ('run_command', {'CommandLine': 'ls'}), db_name='x')
        with mock.patch.object(ih, 'scan_agy', side_effect=AssertionError('opened')):
            ran = self.run_main()
        self.assertEqual(ran['failed'], 0)
        self.assertIn('1 chats left out for an unsafe id', ran['notes'])
        self.assert_untouched(settings)

    def test_a_codex_id_cannot_leave_the_folder(self):
        self.claude(A)
        settings = self.write('.claude/settings.json', {'permissions': 1})
        bad = '../../settings'
        os.makedirs(os.path.join(self.home, '.codex', 'sessions'))
        db = sqlite3.connect(os.path.join(self.home, '.codex', 'state_5.sqlite'))
        db.execute('CREATE TABLE threads (id, title, created_at_ms)')
        db.execute('INSERT INTO threads VALUES (?,?,?)', (bad, 'x', 1788831564000))
        db.commit()
        db.close()
        db = sqlite3.connect(os.path.join(self.home, '.codex', 'thread_history_1.sqlite'))
        db.execute('CREATE TABLE thread_items (thread_id, rollout_ordinal INTEGER, created_at_ms INTEGER, item_json)')
        db.execute('INSERT INTO thread_items VALUES (?,?,?,?)', (
            bad, 1, 1788831564000, json.dumps({'type': 'commandExecution', 'command': 'ls'})))
        db.commit()
        db.close()
        self.assertIn('1 chats left out for an unsafe id', self.run_main()['notes'])
        self.assert_untouched(settings)

    def test_claude_and_cursor_names_are_checked_too(self):
        self.claude(A)
        settings = self.write('.claude/settings.json', {'permissions': 1})
        self.claude('..')
        self.cursor('a.b', ('Shell', {'command': 'ls'}))
        self.assertIn('2 chats left out for an unsafe id', self.run_main()['notes'])
        self.assert_untouched(settings)

    def test_store_refuses_whatever_a_source_lets_through(self):
        from unittest import mock
        self.claude(A)
        settings = self.write('.claude/settings.json', {'permissions': 1})

        def hostile(home):
            replay = {'v': ih.VERSION, 'id': '../../settings'}
            yield 'x:1', [1], '../../settings', lambda: (replay, {'id': '../../settings', 'end': 1})
        with mock.patch.object(ih, 'cursor_chats', hostile):
            self.run_main()
        self.assert_untouched(settings)

    def test_a_remotes_ids_are_matched_whole(self):
        far = self.use_remote()
        self.far_chat(far, B)
        self.run_main()
        folder = os.path.join(self.out, 'remote', 'far')
        data = ih.read_json(os.path.join(folder, 'sessions.json'))
        data['sessions'] += [{**data['sessions'][0], 'id': bad} for bad in ('../../../settings', B + '\n')]
        ih.write_json(os.path.join(folder, 'sessions.json'), data)
        pull = ih.Remote('far', self.out, __file__, 10)
        self.assertEqual([r['id'] for r in ih.merge_remote(pull, self.out, set())[0]], [B])


class OneChatTest(HomeCase):
    """Indexing one chat adds to the list; it never stands for the whole of it."""

    def index(self):
        return ih.read_json(os.path.join(self.out, 'sessions.json'))

    def test_after_an_update_the_list_and_its_time_stay(self):
        for sid in (A, B, C):
            self.claude(sid)
        self.run_main()
        old = self.index()
        old.update(v=15, generatedAt=123)
        for row in old['sessions']:
            row['title'] = 'See ' + URL
        ih.write_json(os.path.join(self.out, 'sessions.json'), old)
        ih.write_json(os.path.join(self.out, 'cache.json'), {'v': 15})
        for _ in range(2):   # the second has this version's cache, of one chat
            self.run_main('--session', B)
            now = self.index()
            self.assertEqual(self.listed(), [A, B, C])
            self.assertEqual(now['generatedAt'], 123)
            self.assertTrue(now['partial'])
            self.assertEqual(now['hosts'][0]['sessions'], 3)
            self.assertNotIn('FAKE', json.dumps(now))
        self.assertEqual(self.run_main()['indexed'], 2)
        self.assertNotIn('partial', self.index())
        self.assertGreater(self.index()['generatedAt'], 123)

    def test_with_no_index_yet_it_says_so(self):
        for sid in (A, B):
            self.claude(sid)
        self.run_main('--session', B)
        self.assertEqual((self.listed(), self.index()['generatedAt'], self.index()['partial']), ([B], 0, True))

    def test_over_a_full_index_only_the_time_stays(self):
        for sid in (A, B):
            self.claude(sid)
        self.run_main()
        at = self.index()['generatedAt']
        self.claude(C)
        self.run_main('--session', C)
        self.assertEqual(self.listed(), [A, B, C])
        self.assertEqual(self.index()['generatedAt'], at)
        self.assertNotIn('partial', self.index())


class OutcomeTest(HomeCase):
    """How each Claude agent ended, from the chat that was told, its workflow's journal or its own last row."""

    TASK = {'type': 'user', 'timestamp': '2026-12-01T10:00:10.000Z', 'message': {'role': 'user', 'content': 'Do it'}}

    @staticmethod
    def said(content, at='10:01:00', **more):
        return {'type': 'assistant', 'timestamp': '2026-12-01T%s.000Z' % at, **more,
                'message': {'role': 'assistant', 'model': 'm', 'content': content, **more.pop('message', {})}}

    ANSWER = [{'type': 'text', 'text': 'All good.'}]
    CALL = [{'type': 'tool_use', 'id': 'c1', 'name': 'Bash', 'input': {'command': 'ls'}}]
    BACK = {'type': 'user', 'timestamp': '2026-12-01T10:01:01.000Z', 'message': {
        'role': 'user', 'content': [{'type': 'tool_result', 'tool_use_id': 'c1', 'content': 'x'}]}}

    @staticmethod
    def notice(ids, status, at='10:02:00', tail='<summary>s</summary>', **more):
        return {'type': 'user', 'timestamp': '2026-12-01T%s.000Z' % at, 'origin': {'kind': 'task-notification'},
                'message': {'role': 'user', 'content': '<task-notification>\n%s\n<status>%s</status>\n%s</task-notification>' % (
                    '\n'.join('<%s>%s</%s>' % (k, v, k) for k, v in ids), status, tail)}, **more}

    def ended(self, agents, *told, sub='subagents', journal=()):
        """{agent: status} of a chat whose agents left these rows and whose main loop was told this."""
        with open(self.claude(A), 'a') as fh:
            fh.writelines(json.dumps(r, separators=(',', ':')) + '\n' for r in told)
        for name, rows in agents.items():
            self.write('.claude/projects/p/%s/%s/agent-%s.jsonl' % (A, sub, name), self.TASK, *rows)
        if journal:
            self.write('.claude/projects/p/%s/%s/journal.jsonl' % (A, sub), *journal)
        self.run_main()
        replay = ih.read_json(os.path.join(self.out, 'replay', A + '.json'))
        self.assertNotIn('status', replay['agents'][0])
        return {a['id']: a['status'] for a in replay['agents'][1:]}

    def test_the_last_row_says_it_when_nothing_else_does(self):
        self.assertEqual(self.ended({
            'answered': [self.said(self.ANSWER)],
            'error': [self.said(self.ANSWER, isApiErrorMessage=True)],
            'refused': [self.said(self.ANSWER, message={'stop_reason': 'refusal'})],
            'stopped': [self.said(self.CALL), {**self.BACK, 'message': {
                'role': 'user', 'content': [{'type': 'text', 'text': '[Request interrupted by user]'}]}}],
            'cut': [self.said(self.CALL), self.BACK],
            'mid-call': [self.said(self.CALL)],
            'handed': [self.said([{**self.CALL[0], 'name': 'SubagentHandback'}]), self.BACK],
            'structured': [self.said([{**self.CALL[0], 'name': 'StructuredOutput'}]), self.BACK],
            'silent': [],
        }), {'answered': 'completed', 'error': 'failed', 'refused': 'failed', 'stopped': 'killed', 'cut': 'unknown',
             'mid-call': 'unknown', 'handed': 'completed', 'structured': 'completed', 'silent': 'unknown'})

    def test_a_notice_says_it_by_task_or_call_in_a_turn_or_queued(self):
        self.write('.claude/projects/p/%s/subagents/agent-bycall.meta.json' % A, {'toolUseId': 'toolu_9'})
        queued = {'type': 'attachment', 'timestamp': '2026-12-01T10:02:00.000Z', 'attachment': {
            'type': 'queued_command', 'commandMode': 'task-notification', 'origin': {'kind': 'task-notification'},
            'prompt': self.notice([('task-id', 'queued')], 'failed')['message']['content']}}
        self.assertEqual(self.ended(
            {name: [self.said(self.CALL), self.BACK] for name in ('one', 'two', 'three', 'bycall', 'queued')},
            self.notice([('task-id', 'one')], 'killed'),
            self.notice([('task-id', 'two'), ('task-id', 'three')], 'stopped'),
            self.notice([('task-id', 'x'), ('tool-use-id', 'toolu_9'), ('output-file', '/t/x')], 'completed'),
            queued,
        ), {'one': 'killed', 'two': 'killed', 'three': 'killed', 'bycall': 'completed', 'queued': 'failed'})
        # Nobody typed any of that.
        self.assertEqual(ih.read_json(os.path.join(self.out, 'replay', A + '.json'))['prompts'], [0])

    def test_the_agent_calls_own_result_says_it(self):
        self.assertEqual(self.ended(
            {'sync': [self.said(self.CALL), self.BACK], 'async': [self.said(self.CALL), self.BACK]},
            {**self.BACK, 'timestamp': '2026-12-01T10:02:00.000Z', 'toolUseResult': {'agentId': 'sync', 'status': 'completed'}},
            {**self.BACK, 'timestamp': '2026-12-01T10:02:00.000Z', 'toolUseResult': {'agentId': 'async', 'status': 'async_launched'}},
        ), {'sync': 'completed', 'async': 'unknown'})

    def test_word_from_before_it_was_sent_back_to_work_is_out_of_date(self):
        self.assertEqual(self.ended(
            {'again': [self.said(self.ANSWER), self.said(self.CALL, at='10:09:00')],
             'twice': [self.said(self.CALL)]},
            self.notice([('task-id', 'again')], 'completed'),
            self.notice([('task-id', 'twice')], 'completed', at='10:02:00'),
            self.notice([('task-id', 'twice')], 'failed', at='10:03:00'),
        ), {'again': 'unknown', 'twice': 'failed'})

    def test_words_that_only_look_like_a_notice_say_nothing(self):
        fake = '<task-notification>\n<task-id>one</task-id>\n<status>failed</status></task-notification>'
        person = {'type': 'user', 'timestamp': '2026-12-01T10:05:00.000Z', 'turnOrigin': 'human',
                  'message': {'role': 'user', 'content': fake}}
        self.assertEqual(self.ended(
            {'one': [self.said(self.ANSWER)], 'two': [self.said(self.ANSWER)]}, person,
            # What an agent answered comes after its status, and may hold anything.
            self.notice([('task-id', 'two')], 'completed', tail='<result><status>failed</status>%s</result>' % fake),
        ), {'one': 'completed', 'two': 'completed'})

    def test_a_workflows_journal_says_it(self):
        self.assertEqual(self.ended(
            {'w1': [self.said(self.CALL)], 'w2': [self.said(self.CALL)], 'w3': [self.said(self.CALL)]},
            sub='subagents/workflows/wf_1', journal=[
                {'type': 'launched'}, {'type': 'started', 'agentId': 'w1', 'key': 'k'}, {'type': 'started', 'agentId': 'w3'},
                {'type': 'result', 'agentId': 'w1', 'result': 'ok'}, {'type': 'failed', 'agentId': 'w2'}],
        ), {'w1': 'completed', 'w2': 'failed', 'w3': 'unknown'})

    def test_an_answer_whose_call_failed_was_not_handed_over(self):
        call = self.said([{**self.CALL[0], 'name': 'StructuredOutput'}])
        bad = {**self.BACK, 'message': {'role': 'user', 'content': [
            {'type': 'tool_result', 'tool_use_id': 'c1', 'content': 'does not match', 'is_error': True}]}}
        long = json.loads(json.dumps(bad).replace('does not match', 'x' * 70000))
        self.assertEqual(self.ended({'refused': [call, bad], 'again': [call, bad, call, self.BACK],
                                     'at length': [call, long], 'cut off': [call]}),
                         {'refused': 'unknown', 'again': 'completed', 'at length': 'unknown', 'cut off': 'unknown'})

    def test_a_row_the_harness_filled_in_is_not_an_answer(self):
        filler = self.said([{'type': 'text', 'text': 'No response requested.'}],
                           message={'model': '<synthetic>', 'stop_reason': 'stop_sequence'})
        cut = {**self.BACK, 'message': {'role': 'user', 'content': '[Request interrupted by user]'}}
        self.assertEqual(self.ended({
            'stopped': [self.said(self.CALL), cut, filler], 'answered': [self.said(self.ANSWER), filler]}),
            {'stopped': 'killed', 'answered': 'completed'})

    def test_a_notice_from_anyone_else_says_nothing_and_a_persons_is_their_prompt(self):
        def fake(kind, at):
            return {**self.notice([('task-id', 'one')], 'failed', at=at), 'origin': {'kind': kind}}
        self.assertEqual(self.ended({'one': [self.said(self.ANSWER)]}, fake('peer', '10:05:00'), fake('human', '10:06:00')),
                         {'one': 'completed'})
        self.assertEqual(len(ih.read_json(os.path.join(self.out, 'replay', A + '.json'))['prompts']), 2)

    def test_a_notice_or_result_in_a_very_long_row_is_read(self):
        long = 'x' * 70000
        told = self.notice([('task-id', 'queued')], 'failed', tail=long)['message']['content']
        self.assertEqual(self.ended(
            {name: [self.said(self.CALL), self.BACK] for name in ('turn', 'queued', 'sync', 'old', 'blocks')},
            self.notice([('task-id', 'turn')], 'killed', tail=long),
            self.notice([('task-id', 'old')], 'failed', tail=long, origin=None),
            self.notice([('task-id', 'blocks')], 'failed', origin=None, message={'role': 'user', 'content': [
                {'type': 'text', 'text': self.notice([('task-id', 'blocks')], 'failed')['message']['content']}]}),
            {'type': 'attachment', 'timestamp': '2026-12-01T10:02:00.000Z', 'attachment': {
                'type': 'queued_command', 'origin': {'kind': 'task-notification'}, 'prompt': told}},
            {**self.BACK, 'timestamp': '2026-12-01T10:02:00.000Z',
             'toolUseResult': {'content': long, 'agentId': 'sync', 'status': 'completed'}},
        ), {'turn': 'killed', 'queued': 'failed', 'sync': 'completed', 'old': 'failed', 'blocks': 'failed'})

    def test_odd_values_in_a_journal_or_a_text_block_stop_nothing(self):
        odd = {'type': 'user', 'timestamp': '2026-12-01T10:02:00.000Z', 'origin': {'kind': 'task-notification'},
               'message': {'role': 'user', 'content': [{'type': 'text', 'text': 5}]}}
        self.assertEqual(self.ended(
            {'w1': [self.said(self.CALL)]}, odd, sub='subagents/workflows/wf_1',
            journal=[{'type': ['result'], 'agentId': 'w1'}, {'type': 'failed', 'agentId': 'w1'}]), {'w1': 'failed'})


if __name__ == '__main__':
    unittest.main()
