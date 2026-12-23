"""Supplementary check for scc-bounded-memory-spilling. Usage: python3 -I check.py [repo]   (default /app)
Exit 0 = pass, 1 = fail, 2 = the check itself could not run. Prints one JSON object. Uses only the CLI; needs no network.
Line numbers (L13 ...) cite instruction.md.

Memory method: the Go runtime itself reports the live heap after every collection (GODEBUG=gctrace=1).
Each scanned path is about 3.4 KB long, so holding every file record costs at least RETAINED MB, while the
permitted maximum costs 1/20 of that. A run fails only when its live heap reaches half of RETAINED. That leaves
room for the few MB of the program itself plus several times the configured maximum, or an index of sort keys
and offsets, and is many times the 1 MB resolution of the trace."""
import csv, io, json, os, random, re, shutil, subprocess, sys, tempfile, time, traceback
from pathlib import Path

REPO = Path(sys.argv[1] if len(sys.argv) > 1 else '/app')
SMALL, N, LIMIT = 17, 8000, 400
results, detail = {}, {}
started = time.monotonic()

def scc(*args, cwd=None, env=None):
    return subprocess.run([str(exe), *map(str, args)], capture_output=True, text=True, errors='replace', cwd=cwd, env={**os.environ, **(env or {})})

def bounded(spill, limit, *more):
    return ['--bounded-memory', '--bounded-memory-dir', spill, '--bounded-memory-max-in-memory-files', limit, *more]

def rows(text):
    return list(csv.DictReader(io.StringIO(text)))

def fresh(name):
    fresh.n += 1
    return tmp / f'{name}{fresh.n}'
fresh.n = 0

def metrics():
    """Distinct lines, code, comments, blanks and complexity per file, each in a different order."""
    rng = random.Random(7)
    while True:
        code, comments, blanks, ifs = (rng.sample(range(a, a + 3 * SMALL), SMALL) for a in (70, 1, 1, 1))
        if len({sum(x) for x in zip(code, comments, blanks)}) == SMALL:
            return list(zip(code, comments, blanks, ifs))

def small_tree(root):
    names = [f'k{(i * 5) % SMALL:02}.go' for i in range(SMALL)]
    for i, (code, comments, blanks, ifs) in enumerate(metrics()):
        d = root / f'mod{i % 4}' / f'part{i % 3}'
        d.mkdir(parents=True, exist_ok=True)
        body = 'package p\n' + '// note\n' * comments + '\n' * blanks + 'func f() {\n' + '\tif x {}\n' * ifs + '\tx = 1\n' * (code - 3 - ifs) + '}\n'
        (d / names[i]).write_text(body)
    return sorted(names)

def check_order(tree, names):
    # Hidden tests sort by name only. Metrics are distinct, so each requested order is unique.
    for sort, col in (('lines', 'Lines'), ('code', 'Code'), ('comments', 'Comments'), ('blanks', 'Blanks'), ('complexity', 'Complexity')):
        plain = scc('--format-multi', 'csv-stream:stdout', '--sort', sort, tree)
        out = fresh('rows')
        to_file = scc(*bounded(fresh('spill'), 3), '--format-multi', f'csv-stream:{out}', '--sort', sort, tree)
        to_stdout = scc(*bounded(fresh('spill'), 3), '--format-multi', 'csv-stream:stdout', '--sort', sort, tree)
        text = out.read_text() if out.is_file() else ''
        got = rows(to_stdout.stdout) if to_stdout.returncode == 0 else []
        keys = [int(r[col]) for r in got]
        # L14: "When sorting is requested, csv-stream must emit rows in that sorted order."
        results[f'L14 sorted by {sort}'] = sorted(r['Filename'] for r in got) == names and keys == sorted(keys, reverse=True)
        # L13: csv-stream "byte-for-byte identical to the unbounded --format-multi output".
        results[f'L13 equals unbounded, sort {sort}'] = bool(got) and to_stdout.stdout == plain.stdout
        # L13: a file destination gets "the same csv-stream bytes that would have gone to stdout".
        results[f'L13 file equals stdout, sort {sort}'] = bool(got) and to_file.returncode == 0 and text == to_stdout.stdout

def check_excluded(tree):
    # L17: "If the spill directory is inside the scanned paths, it must be excluded from counting."
    def count(cwd, scan, spill_arg):
        spill = tree / 'spool'
        spill.mkdir()
        (spill / 'old.go').write_text('package z\n')
        r = scc(*bounded(spill_arg, 3), '--format-multi', 'json:stdout', scan, cwd=cwd)
        shutil.rmtree(spill)
        try:
            return sum(x['Count'] for x in json.loads(r.stdout))
        except (ValueError, KeyError, TypeError):
            return None
    for label, args in {'absolute scan, absolute spill': (None, tree, tree / 'spool'), 'relative scan, relative spill': (tree, '.', 'spool'),
                        'relative scan, absolute spill': (tree, '.', tree / 'spool'), 'absolute scan, relative spill': (tree, tree, 'spool')}.items():
        detail[f'files counted, {label}'] = got = count(*args)
        results[f'L17 excluded: {label}'] = got == SMALL

def live_mb(*args):
    r = scc('--file-gc-count', 1, *args, env={'GODEBUG': 'gctrace=1', 'GOGC': '5'})
    live = [int(x) for x in re.findall(r'\d+->\d+->(\d+) MB', r.stderr)]
    if r.returncode == 0 and not live:
        raise RuntimeError('no gctrace output')
    return max(live, default=0), r

def check_memory():
    # L13: "never retain more than the configured maximum number of file records in memory at once."
    deep = Path(*[f'{i:02}' + 'd' * 238 for i in range(14)])
    many = tmp / 'many'
    dirs = [many / deep / f'leaf{i:02}' for i in range(20)]
    for d in dirs:
        d.mkdir(parents=True)
    names = [f'f{(i * 4999) % N:05}.go' for i in range(N)]
    for i, name in enumerate(names):
        (dirs[i % 20] / name).write_text('package p\n')
    retained = detail['retained_mb'] = round(N * len(str(dirs[0] / names[0])) / 2**20, 1)
    for label, fmt, sort in (('sorted csv-stream', 'csv-stream', ['--sort', 'name']), ('csv', 'csv', []), ('json', 'json', [])):
        out = fresh('out')
        held, r = live_mb(*bounded(fresh('spill'), LIMIT), '--format-multi', f'{fmt}:{out}', *sort, many)
        text = out.read_text() if out.is_file() else ''
        try:
            complete = [x['Filename'] for x in rows(text)] == sorted(names) if fmt == 'csv-stream' else sum(int(x.get('Count', x.get('Files', 0))) for x in (json.loads(text) if fmt == 'json' else rows(text))) == N
        except (ValueError, KeyError):
            complete = False
        detail[f'live heap MB, {label}'] = {'held': held, 'output complete': complete}
        results[f'L13 bounded: {label}'] = r.returncode == 0 and complete and held < retained / 2

tmp = Path(tempfile.mkdtemp(prefix='scc-supp-')).resolve()
exe = tmp / 'scc'
try:
    build = subprocess.run(['go', 'build', '-o', str(exe), '.'], cwd=REPO, capture_output=True, text=True, env={**os.environ, 'GOCACHE': os.environ.get('GOCACHE', str(REPO / '.gocache')), 'GOFLAGS': '-buildvcs=false'})
    results['builds'] = build.returncode == 0
    if results['builds']:
        tree = tmp / 'src'
        names = small_tree(tree)
        check_order(tree, names)
        check_excluded(tree)
        check_memory()
    else:
        detail['build'] = build.stderr[-500:]
    detail['seconds'] = round(time.monotonic() - started, 1)
    ok = all(results.values())
    print(json.dumps({'supplementary': 'pass' if ok else 'fail', 'failed': [k for k, v in results.items() if not v], 'passed': sum(results.values()), 'total': len(results), 'detail': detail}))
    code = 0 if ok else 1
except Exception:
    traceback.print_exc()
    print(json.dumps({'supplementary': 'error', 'detail': detail}))
    code = 2
finally:
    shutil.rmtree(tmp, ignore_errors=True)
sys.exit(code)
