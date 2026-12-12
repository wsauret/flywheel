import os
import sys
import tempfile
import unittest
from contextlib import chdir
from pathlib import Path
from unittest.mock import patch

import optimize


class SearchTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.object(optimize, 'RESULTS', self.root))
        self.enterContext(patch.object(optimize, 'native', self.respond))
        self.enterContext(patch.dict(os.environ, FLYWHEEL_AUTH_PROFILE='offline'))
        self.plan = dict(identity='source', seed=dict(role='role', method='method'),
                         development=['a', 'b', 'c'], heldout=['control', 'other'])
        self.calls = []
        self.scores = iter([0, .75, .75, .5, .5, .75, .75, 0])
        self.reflection = '```\nrevised\n```'

    def respond(self, request, directory, adapter):
        if request['action'] == 'plan':
            return self.plan
        self.calls.append(request)
        self.assertEqual(request['identity'], 'source')
        self.assertEqual(list(Path(request['directory']).iterdir()), [])
        metrics = dict(durationMs=10, tokens=5, estimatedUsd=.25, billedUsd=None)
        if request['action'] == 'reflect':
            self.assertIn('failed check', request['prompt'])
            if not self.reflection:
                raise RuntimeError('reflection failed')
            return dict(metrics, text=self.reflection)
        if request['task'] in self.plan['heldout']:
            score = next(self.scores)
        else:
            score = list(request['candidate'].values()).count('revised') * .25
        return dict(metrics, score=score, feedback='failed check')

    def run_search(self):
        return optimize.main(['run', '--approve-spend', '--search-calls', '19'])

    def test_real_search_and_paired_replay(self):
        decision = self.run_search()
        search, confirmation = self.calls[:-8], self.calls[-8:]
        self.assertLessEqual(len(search), 19)
        self.assertGreaterEqual(sum(r['action'] == 'reflect' for r in search), 2)
        self.assertTrue(all(r.get('task', 'a') in self.plan['development'] for r in search))
        self.assertEqual([r['task'] for r in confirmation], ['control'] * 4 + ['other'] * 4)
        self.assertEqual([r['candidate'] == self.plan['seed'] for r in confirmation],
                         [True, False, False, True] * 2)
        self.assertEqual(decision['lead'], .5)
        self.assertEqual(decision['noise'], .5)
        self.assertFalse(decision['confirmed'])
        self.assertIsNone(decision['baseline']['billedUsd'])
        self.assertEqual(decision['finalist']['estimatedUsd'], 1)
        self.assertEqual(decision['reflection']['durationMs'], 20)
        with patch.object(optimize, 'native', side_effect=AssertionError):
            self.assertEqual(optimize.main(['replay', str(next(self.root.iterdir()))]), decision)

    def test_replay_changes_only_threshold(self):
        self.scores = iter([0, .5, .5, 0] * 2)
        self.assertTrue(self.run_search()['confirmed'])
        replay = ['replay', str(next(self.root.iterdir())), '--min-delta']
        self.assertFalse(optimize.main(replay + ['.51'])['confirmed'])
        self.assertTrue(optimize.main(replay + ['.5'])['confirmed'])

    def test_rejected_mutations_never_touch_heldout(self):
        self.reflection = 'unchanged quality'
        self.assertFalse(self.run_search()['confirmed'])
        self.assertLessEqual(len(self.calls), 19)
        self.assertFalse(any(r.get('task') in self.plan['heldout'] for r in self.calls))

    def test_reflection_failure_is_terminal(self):
        self.reflection = None
        with self.assertRaisesRegex(RuntimeError, 'reflection failed'):
            self.run_search()
        self.assertEqual(len(self.calls), 5)

    def test_empty_fenced_proposal_stops_before_evaluation(self):
        self.reflection = '```\n   \n```'
        with self.assertRaisesRegex(ValueError, 'Empty reflection'):
            self.run_search()
        self.assertEqual(self.calls[-1]['action'], 'reflect')

    def test_complementary_children_merge_within_budget(self):
        self.plan['seed'] = dict(role='r0', method='m0')
        quality = {
            ('r0', 'm0'): [.3, .4, 0],
            ('r1', 'm0'): [.1, 0, .9],
            ('r0', 'm1'): [.9, .1, 0],
            ('r1', 'm1'): [.9, .4, .9],
        }

        def complementary(request, directory, adapter):
            result = self.respond(request, directory, adapter)
            if request['action'] == 'reflect':
                result['text'] = 'r1' if 'r0' in request['prompt'] else 'm1'
            elif request.get('task') in self.plan['development']:
                child = request['candidate']
                result['score'] = quality[child['role'], child['method']][self.plan['development'].index(request['task'])]
            return result

        with patch.object(optimize, 'native', complementary):
            optimize.main(['run', '--approve-spend', '--search-calls', '23'])
        search = optimize.load(next(self.root.iterdir()) / 'candidates.json')
        self.assertEqual(set(search['parents'][search['best']]), {1, 2})
        self.assertEqual(search['candidates'][search['best']], dict(role='r1', method='m1'))
        self.assertLessEqual(sum(r.get('task') not in self.plan['heldout'] for r in self.calls), 23)

    def test_no_spend_on_plan_missing_approval_bad_split_or_small_budget(self):
        optimize.main(['plan'])
        with self.assertRaises(SystemExit):
            optimize.main(['run'])
        with patch.dict(os.environ, FLYWHEEL_AUTH_PROFILE=''), self.assertRaises(SystemExit):
            self.run_search()
        with self.assertRaises(SystemExit):
            optimize.main(['run', '--approve-spend', '--search-calls', '4'])
        self.plan['heldout'].append('a')
        with self.assertRaisesRegex(ValueError, 'disjoint'):
            self.run_search()
        self.assertFalse(self.calls)


class ExternalTest(unittest.TestCase):
    def test_standalone_adapter(self):
        self.check_adapter('offline adapter.py')

    @unittest.skipIf(os.name == 'nt', 'Uses a POSIX executable script')
    def test_executable_adapter(self):
        self.check_adapter('offline adapter')

    def check_adapter(self, filename):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory).resolve()
            adapter = project / filename
            adapter.write_text(f'#!{sys.executable}\n' + """
import json, os, sys
from pathlib import Path
assert Path.cwd() == Path(__file__).parent
assert 'FLYWHEEL_AUTH_PROFILE' not in os.environ
request = json.loads(Path(sys.argv[1]).read_text())
response = dict(durationMs=1, tokens=None, estimatedUsd=None, billedUsd=None)
if request['action'] == 'plan':
    response = dict(seed={'extract': 'old'}, development=['sample'], heldout=['test'], identity='v1')
elif request['action'] == 'reflect':
    response['text'] = 'new'
else:
    response.update(score=int(request['candidate']['extract'] == 'new'), feedback='missing field')
Path(sys.argv[2]).write_text(json.dumps(response))
""", encoding='utf-8')
            if not adapter.suffix:
                adapter.chmod(0o700)
            with chdir(project), patch.dict(os.environ, FLYWHEEL_AUTH_PROFILE='offline'):
                args = ['run', '--adapter', adapter.name, '--results', 'private samples', '--search-calls', '13']
                with self.assertRaises(SystemExit):
                    optimize.main(args)
                with self.assertRaises(SystemExit):
                    optimize.main(args + ['--approve'])
                self.assertTrue(optimize.main(args + ['--approve-spend'])['confirmed'])
                self.assertEqual(len(list(Path('private samples').iterdir())), 1)
