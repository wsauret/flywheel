import json
import os
import sys
import tempfile
import unittest
from contextlib import chdir, redirect_stdout
from io import StringIO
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
        self.seed_scores = iter(())
        self.scores = iter([0, .75, .75, .5, .5, .75, .75, 0])
        self.reflection = '```\nrevised\n```'

    def respond(self, request, directory, adapter):
        if request['action'] == 'plan':
            return self.plan
        self.calls.append(request)
        self.assertEqual(request['identity'], 'source')
        self.assertEqual(list(Path(request['directory']).iterdir()), [])
        metrics = dict(durationMs=10, tokens=5, estimatedUsd=.25, billedUsd=None)
        if request.get('includedChatGPT'):
            metrics['billedUsd'] = 0
        if request['action'] == 'reflect':
            self.assertIn('failed check', request['prompt'])
            if not self.reflection:
                raise RuntimeError('reflection failed')
            return dict(metrics, text=self.reflection)
        if request['task'] in self.plan['heldout']:
            score = next(self.scores)
        elif request['candidate'] == self.plan['seed']:
            score = next(self.seed_scores, 0)
        else:
            score = list(request['candidate'].values()).count('revised') * .25
        if request.get('persona') == 'reviewer-code-quality':
            metrics.update(controlAlarms=0)
        return dict(metrics, score=score, feedback='failed check')

    def run_search(self):
        return optimize.main(['run', '--approve-spend', '--search-calls', '19'])

    def test_real_search_and_paired_replay(self):
        self.seed_scores = iter([0, .1, .2, .2, .1, 0])
        decision = self.run_search()
        search, confirmation = self.calls[:-8], self.calls[-8:]
        self.assertEqual([r.get('task') for r in search[:6]], self.plan['development'] * 2)
        self.assertTrue(all(r['candidate'] == self.plan['seed'] for r in search[:6]))
        self.assertEqual(search[7]['action'], 'reflect')
        self.assertEqual(decision['development']['calls'], len(search) - 2)
        self.assertEqual(decision['development']['estimatedUsd'], (len(search) - 2) * .25)
        candidates = optimize.load(next(self.root.iterdir()) / 'candidates.json')
        self.assertEqual(candidates['scores'][0], {'0': .1, '1': .1, '2': .1})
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

    def test_review_approval_pins_the_plan_before_any_trial(self):
        args = ['--reviewer', '--model', 'gpt-6.2-sol', '--effort', 'high', '--search-calls', '19']
        with redirect_stdout(StringIO()) as output:
            optimize.main(['plan', *args])
        approval = json.loads(output.getvalue())['planId']
        run = ['run', *args, '--approve-spend']
        with self.assertRaises(SystemExit):
            optimize.main(run)
        for change in [['--search-calls', '20'], ['--effort', 'medium'], ['--model', 'other'], ['--min-delta', '.01']]:
            with self.assertRaises(SystemExit):
                optimize.main(run + ['--approved-plan', approval, *change])
        with patch.dict(os.environ, FLYWHEEL_AUTH_PROFILE='different'), self.assertRaises(SystemExit):
            optimize.main(run + ['--approved-plan', approval])
        self.plan['development'].reverse()
        with self.assertRaises(SystemExit):
            optimize.main(run + ['--approved-plan', approval])
        self.assertFalse(self.calls)
        self.plan['development'].reverse()
        self.seed_scores = iter([1] * 6)
        self.assertTrue(optimize.main(run + ['--approved-plan', approval])['calibration']['stopped'])
        self.assertTrue(all(call['persona'] == 'reviewer-code-quality' for call in self.calls))

    def test_included_run_stops_when_billed_usage_is_not_verified_zero(self):
        args = ['--included-chatgpt', '--search-calls', '19']
        with redirect_stdout(StringIO()) as output:
            optimize.main(['plan', *args])
        approval = json.loads(output.getvalue())['planId']
        for amount in [None, .25]:
            with self.subTest(billed=amount):
                self.calls.clear()
                self.seed_scores = iter([1] * 6)
                def respond(request, directory, adapter):
                    result = self.respond(request, directory, adapter)
                    if request['action'] != 'plan':
                        result['billedUsd'] = amount
                    return result
                with patch.object(optimize, 'native', respond), self.assertRaisesRegex(RuntimeError, 'billing'):
                    optimize.main(['run', *args, '--approve-spend', '--approved-plan', approval])
                self.assertEqual(len(self.calls), 1)

    def test_more_control_alarms_block_an_otherwise_confirmed_gain(self):
        self.scores = iter([1, 0, 1, 1, 0, 1, 1, 0])
        def respond(request, directory, adapter):
            result = self.respond(request, directory, adapter)
            if request['action'] == 'evaluate':
                result['controlAlarms'] = int(request['task'] == 'control' and result['score'] == 0)
            return result
        self.plan['controlAlarms'] = True
        with patch.object(optimize, 'native', respond):
            decision = self.run_search()
        self.assertEqual(decision['lead'], .25)
        self.assertEqual(decision['baseline']['controlAlarms'], 0)
        self.assertEqual(decision['finalist']['controlAlarms'], 1)
        self.assertFalse(decision['confirmed'])
        self.assertEqual(optimize.main(['replay', str(next(self.root.iterdir()))]), decision)

    def test_dispute_stops_before_another_call_and_replays_partial_costs(self):
        for call, phase, arm in [(2, 'calibration', 'development'), (7, 'search', 'development'),
                                 (20, 'heldout', 'finalist')]:
            with self.subTest(phase=phase):
                self.calls.clear()
                self.plan['verifyControlAlarms'] = phase == 'search'
                self.scores = iter([0, .75, .75, .5] * 2)

                def respond(request, directory, adapter):
                    result = self.respond(request, directory, adapter)
                    if request['action'] == 'evaluate':
                        result['controlAlarms'] = int(len(self.calls) == call)
                        if len(self.calls) == call:
                            result['feedback'] = 'private disputed finding'
                            if phase != 'search':
                                result['disputed'] = True
                    return result

                with patch.object(optimize, 'native', respond), redirect_stdout(StringIO()) as output:
                    decision = self.run_search()
                self.assertEqual(len(self.calls), call)
                self.assertNotIn('private disputed finding', output.getvalue())
                self.assertFalse(decision['confirmed'])
                self.assertIn('independent', decision['reason'])
                dispute = decision['dispute']
                self.assertEqual(dispute['task'], self.calls[-1]['task'])
                self.assertEqual(dispute['phase'], phase)
                self.assertEqual(dispute['call'], call)
                root = Path(self.calls[-1]['directory']).parents[1]
                self.assertEqual(root / dispute['evidence'], Path(self.calls[-1]['directory']))
                count = 1 if arm == 'finalist' else call
                self.assertEqual(decision[arm]['durationMs'], 10 * count)
                self.assertEqual(decision[arm]['estimatedUsd'], .25 * count)
                with patch.object(optimize, 'native', side_effect=AssertionError):
                    self.assertEqual(optimize.main(['replay', str(root)]), decision)

    def test_invalid_dispute_is_not_a_grade(self):
        def respond(request, directory, adapter):
            return dict(self.respond(request, directory, adapter), disputed='false')
        with patch.object(optimize, 'native', respond), self.assertRaisesRegex(ValueError, 'disputed'):
            self.run_search()
        self.assertEqual(len(self.calls), 1)

    def test_calibration_stops_at_noise_and_replays_without_spend(self):
        # Opposite changes cancel in the pass means, not in the paired differences.
        self.seed_scores = iter([.7, .9, .7, .9, .7, .9])
        decision = self.run_search()
        self.assertEqual([r.get('task') for r in self.calls], self.plan['development'] * 2)
        self.assertFalse(decision['confirmed'])
        self.assertEqual(decision['reflection']['calls'], 0)
        self.assertEqual(decision['development']['calls'], 6)
        calibration = decision['calibration']
        self.assertEqual(calibration['headroom'], .2)
        self.assertEqual(calibration['noise'], .2)
        self.assertTrue(calibration['stopped'])
        self.assertIn('harder', calibration['nextStep'])
        with patch.object(optimize, 'native', side_effect=AssertionError):
            self.assertEqual(optimize.main(['replay', str(next(self.root.iterdir()))]), decision)

    def test_calibration_minimum_is_inclusive_at_original_budget_floor(self):
        for minimum, stopped in [('.1', False), ('.101', True)]:
            with self.subTest(minimum=minimum):
                self.calls.clear()
                self.seed_scores = iter([.9] * 6)
                decision = optimize.main(['run', '--approve-spend', '--search-calls', '15',
                                          '--min-delta', minimum])
                self.assertEqual(any(r['action'] == 'reflect' for r in self.calls), not stopped)
                self.assertLessEqual(len(self.calls), 15)
                self.assertEqual(decision['calibration']['stopped'], stopped)
                self.assertEqual(decision['calibration']['headroom'], .1)
                self.assertEqual(decision['calibration']['noise'], 0)

    def test_replay_before_calibration(self):
        self.scores = iter([0, .5, .5, 0] * 2)
        self.run_search()
        root = next(self.root.iterdir())
        plan = optimize.load(root / 'plan.json')
        del plan['calibrationCalls']
        optimize.driver['save'](root / 'plan.json', plan)
        trials = optimize.load(root / 'trials.json')
        optimize.driver['save'](root / 'trials.json', trials[3:])
        decision = optimize.main(['replay', str(root)])
        self.assertNotIn('calibration', decision)
        self.assertTrue(decision['confirmed'])

    def test_rejected_mutations_never_touch_heldout(self):
        self.reflection = 'unchanged quality'
        self.assertFalse(self.run_search()['confirmed'])
        self.assertLessEqual(len(self.calls), 19)
        self.assertFalse(any(r.get('task') in self.plan['heldout'] for r in self.calls))

    def test_only_repeatable_misses_screen_and_two_stalls_exhaust_search(self):
        self.seed_scores = iter([1, .2, 0, 1, .2, .9, 1, .2])
        self.reflection = 'unchanged quality'
        decision = self.run_search()
        self.assertEqual([r.get('task') for r in self.calls[6:]], ['b', 'b', None, 'b'])
        self.assertEqual([s['result'] for s in decision['screens']], ['skipped', 'rejected'])
        self.assertEqual([t['reason'] for t in decision['targets']], ['ceiling', 'stalled', 'unstable'])
        self.assertEqual(decision['stop'], 'exhausted')
        with patch.object(optimize, 'native', side_effect=AssertionError):
            self.assertEqual(optimize.main(['replay', str(next(self.root.iterdir()))]), decision)

    def test_screen_win_full_loss_retires_even_when_full_task_scores_tie(self):
        self.seed_scores = iter([0, 1, 1] * 2)

        def respond(request, directory, adapter):
            result = self.respond(request, directory, adapter)
            if request.get('task') in self.plan['development'] and len(self.calls) > 9:
                result['score'] = 0
            return result

        with patch.object(optimize, 'native', respond):
            decision = self.run_search()
        self.assertEqual([r.get('task') for r in self.calls[6:]], ['a', None, 'a', 'a', 'b', 'c'])
        self.assertEqual(decision['screens'][0]['result'], 'inversion')
        self.assertEqual(decision['targets'][0]['reason'], 'screen inversion')
        self.assertIsNone(decision['targets'][0]['tau'])
        self.assertFalse(decision['confirmed'])

    def test_solved_target_is_not_repeated_and_gain_reaches_confirmation(self):
        self.seed_scores = iter([1, 0, 1] * 2)
        self.scores = iter([0, .5, .5, 0] * 2)

        def respond(request, directory, adapter):
            result = self.respond(request, directory, adapter)
            if request.get('task') in self.plan['development'] and request['candidate'] != self.plan['seed']:
                result['score'] = 1 if request['task'] != 'a' else .9
            return result

        with patch.object(optimize, 'native', respond):
            decision = self.run_search()
        self.assertEqual(len(self.calls), 12 + 8)
        self.assertEqual(decision['targets'][1]['reason'], 'solved')
        self.assertEqual(decision['targets'][0]['pairs'], 1)
        self.assertTrue(decision['targets'][0]['sparse'])
        self.assertTrue(decision['confirmed'])

    def test_reflection_failure_is_terminal(self):
        self.reflection = None
        with self.assertRaisesRegex(RuntimeError, 'reflection failed'):
            self.run_search()
        self.assertEqual(len(self.calls), 8)

    def test_empty_fenced_proposal_stops_before_evaluation(self):
        self.reflection = '```\n   \n```'
        with self.assertRaisesRegex(ValueError, 'Empty reflection'):
            self.run_search()
        self.assertEqual(self.calls[-1]['action'], 'reflect')

    def test_complementary_children_merge_within_budget(self):
        self.plan['seed'] = dict(role='r0', method='m0')
        quality = {
            ('r0', 'm0'): [.3, .4, 0],
            ('r1', 'm0'): [.1, 0, 1],
            ('r0', 'm1'): [1, .1, 0],
            ('r1', 'm1'): [1, .4, 1],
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
            decision = optimize.main(['run', '--approve-spend', '--search-calls', '26'])
        search = optimize.load(next(self.root.iterdir()) / 'candidates.json')
        self.assertEqual(set(search['parents'][search['best']]), {1, 2})
        self.assertEqual(search['candidates'][search['best']], dict(role='r1', method='m1'))
        self.assertLessEqual(sum(r.get('task') not in self.plan['heldout'] for r in self.calls), 26)
        self.assertEqual([s['task'] for s in decision['screens']], ['c', 'a'])
        target = decision['targets'][1]
        self.assertEqual(target['reason'], 'rank inversion')
        self.assertEqual(target['retiredAt'], dict(candidate=2, pairs=2, inversions=2))
        self.assertEqual(target['pairs'], 4)
        self.assertEqual(target['inversions'], 2)
        self.assertEqual(target['tau'], 0)

    def test_no_spend_on_plan_missing_approval_bad_split_or_small_budget(self):
        with redirect_stdout(StringIO()) as output:
            optimize.main(['plan'])
        plan = json.loads(output.getvalue())
        self.assertEqual(plan['calibrationCalls'], 6)
        self.assertEqual(plan['searchCalls'], 27)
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
