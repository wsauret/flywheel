"""Supplementary check for ink-grid-box-layout. Runs in the pinned image after the patch is applied:
    python3 -I check.py        (cwd-independent, offline, no sockets)
Writes /logs/verifier/check.json: {"result": "pass"|"fail"|"error", "cases": {title: "ok"|message}}.
A patch whose sources do not load gets the single failed case `builds`. Cases named `disputed ...` never score.
Quoted text is from instruction.md. No case depends on how a fraction of a cell rounds, on the stretching of auto
tracks, or on the row that a child with only `gridColumn` gets."""
import json,subprocess
from pathlib import Path
TEST=r"""
import {writeSync} from 'node:fs';
import React from 'react';
const say = (record: unknown) => writeSync(1, '@@' + JSON.stringify(record) + '\n');
let ink: any;
try { ink = await import('../src/index.js'); } catch (error) { say(['builds', String(error)]); process.exit(0); }
const {Box, Text, render, renderToString} = ink;
const {default: createStdout} = await import('./helpers/create-stdout.js');

const Grid = (props: any) => <Box display="grid" {...props} />;
const T = (text: string) => <Text key={text}>{text}</Text>;
// The hidden tests draw through `render`. These cases draw through the other public entry point, `renderToString`.
const draw = (node: any): string => renderToString(node, {columns: 60});
const at = (output: string, text: string) => {
	const lines = output.split('\n');
	const row = lines.findIndex(line => line.includes(text));
	return row < 0 ? 'missing' : `${lines[row]!.indexOf(text)},${row}`;
};
const expectAt = (output: string, expected: Record<string, string>) => {
	const actual = Object.fromEntries(Object.keys(expected).map(text => [text, at(output, text)]));
	if (JSON.stringify(actual) !== JSON.stringify(expected)) {
		throw new Error(`expected column,row ${JSON.stringify(expected)} but got ${JSON.stringify(actual)} in ${JSON.stringify(output)}`);
	}
};
const check = (title: string, run: () => void) => {
	say([title]);
	try { run(); say([title, 'ok']); } catch (error) { say([title, String(error)]); }
};

// "`auto` sizing". "When `gridTemplateRows` is omitted, rows are created automatically as needed."
check('auto column fits its widest child, a bordered box', () => expectAt(
	draw(<Grid gridTemplateColumns="auto 1fr" width={20}><Box borderStyle="single"><Text>abcd</Text></Box>{T('X')}</Grid>),
	{abcd: '1,1', '┐': '5,0', X: '6,0'},
));
check('created row fits text that wraps in its column', () => expectAt(
	draw(<Grid gridTemplateColumns="4 4" width={8}>{T('aaa bbb')}{T('X')}{T('Y')}</Grid>),
	{aaa: '0,0', bbb: '0,1', X: '4,0', Y: '0,2'},
));
check('auto row of a template fits a bordered box', () => expectAt(
	draw(<Grid gridTemplateColumns="5" gridTemplateRows="auto 1" width={5}><Box borderStyle="single"><Text>a</Text></Box>{T('Y')}</Grid>),
	{a: '1,1', '└': '0,2', Y: '0,3'},
));
check('rows are created up to an explicit gridRow', () => expectAt(
	draw(<Grid gridTemplateColumns="3" width={3}><Box gridRow={3}>{T('C')}</Box><Box gridRow={1}>{T('A')}</Box><Box gridRow={2}>{T('B')}</Box></Grid>),
	{A: '0,0', B: '0,1', C: '0,2'},
));

// "Children can be explicitly placed using `gridColumn` and `gridRow`, which accept a single 1-based index or a `"start / end"` string."
check('one child spans columns and rows', () => expectAt(
	draw(<Grid gridTemplateColumns="2 2 2" gridTemplateRows="1 1 1" width={6}><Box gridColumn="2 / 4" gridRow="1 / 3"><Text>abcdefgh</Text></Box><Box gridColumn={1} gridRow={3}>{T('Z')}</Box></Grid>),
	{abcd: '2,0', efgh: '2,1', Z: '0,2'},
));

// "The existing `gap`, `columnGap`, and `rowGap` properties should apply to grid tracks."
check('columnGap and rowGap override gap', () => expectAt(
	draw(<Grid gridTemplateColumns="2 2" gap={2} columnGap={1} rowGap={0} width={5}>{['A', 'B', 'C', 'D'].map(T)}</Grid>),
	{A: '0,0', B: '3,0', C: '0,1', D: '3,1'},
));
check('a column span covers the gap inside it', () => expectAt(
	draw(<Grid gridTemplateColumns="3 3 3" columnGap={1} width={11}><Box gridColumn="1 / 3"><Text>abcdefg</Text></Box>{T('X')}</Grid>),
	{abcdefg: '0,0', X: '8,0'},
));
// The height of a row span shows only when children stretch, which the text does not state, so no case asserts it.
check('rowGap separates rows that gridRow names', () => expectAt(
	draw(<Grid gridTemplateColumns="4 4" gridTemplateRows="1 1 1" rowGap={1} width={8}><Box gridColumn={2} gridRow={3}>{T('Z')}</Box><Box gridColumn={1} gridRow={2}>{T('Y')}</Box></Grid>),
	{Y: '0,2', Z: '4,4'},
));

// "remaining space after satisfying all minimums is distributed proportionally among `fr` maximums." This rule differs
// from a browser, which puts C of the first case at 10.5. The text decides, and an original test also follows it.
check('minmax fr shares what fixed tracks and gaps leave', () => expectAt(
	draw(<Grid gridTemplateColumns="4 minmax(3, 1fr) minmax(3, 3fr) 2" columnGap={1} width={27}>{['A', 'B', 'C', 'D'].map(T)}</Grid>),
	{A: '0,0', B: '5,0', C: '12,0', D: '25,0'},
));
check('minmax fr shares the height of rows', () => expectAt(
	draw(<Grid gridTemplateColumns="2" gridTemplateRows="minmax(1, 1fr) minmax(2, 2fr) 1" width={2} height={10}>{['A', 'B', 'C'].map(T)}</Grid>),
	{A: '0,0', B: '0,3', C: '0,9'},
));
check('minmax keeps its minimums when space runs out', () => expectAt(
	draw(<Grid gridTemplateColumns="minmax(5, 1fr) minmax(5, 9) 2" width={12}>{['A', 'B', 'C'].map(T)}</Grid>),
	{A: '0,0', B: '5,0', C: '10,0'},
));

// Tracks share the space inside the border and the padding of the box.
check('tracks lie inside the border and the padding', () => expectAt(
	draw(<Grid gridTemplateColumns="1fr 1fr" borderStyle="single" paddingX={1} width={12}>{['A', 'B', 'C'].map(T)}</Grid>),
	{A: '2,1', B: '6,1', C: '2,2', '└': '0,3', '┐': '11,0'},
));

check('new properties apply on the next render', () => {
	const stdout: any = createStdout(60);
	const view = (columns: string, start: number, names: string[]) => (
		<Grid gridTemplateColumns={columns} width={12}><Box gridColumn={start} gridRow={1}>{T('P')}</Box>{names.map(T)}</Grid>
	);
	const app = render(view('2 2 2', 3, ['A']), {stdout, debug: true});
	expectAt(stdout.get(), {P: '4,0', A: '0,0'});
	app.rerender(view('4 4 4', 2, ['A', 'B', 'C']));
	const output = stdout.get();
	app.unmount();
	expectAt(output, {P: '4,0', A: '0,0', B: '8,0', C: '0,1'});
});

// The text does not say where a child goes on an axis that it does not name.
check('disputed: two children of one gridColumn both show in that column', () => {
	const output = draw(<Grid gridTemplateColumns="3 3" width={6}><Box gridColumn={2}>{T('A')}</Box><Box gridColumn={2}>{T('B')}</Box></Grid>);
	const cells = [at(output, 'A'), at(output, 'B')].sort().join(' ');
	if (cells !== '3,0 3,1') throw new Error(`expected 3,0 and 3,1 but got ${cells} in ${JSON.stringify(output)}`);
});
check('disputed: two children of one gridRow both show in that row', () => {
	const output = draw(<Grid gridTemplateColumns="3 3" width={6}><Box gridRow={1}>{T('A')}</Box><Box gridRow={1}>{T('B')}</Box></Grid>);
	const cells = [at(output, 'A'), at(output, 'B')].sort().join(' ');
	if (cells !== '0,0 3,0') throw new Error(`expected 0,0 and 3,0 but got ${cells} in ${JSON.stringify(output)}`);
});
// The text does not say how large a grid without `width` or `height` is beside its siblings.
check('disputed: a sibling below starts after the created rows', () => expectAt(
	draw(<Box flexDirection="column"><Grid gridTemplateColumns="2 2" width={4}>{['A', 'B', 'C', 'D'].map(T)}</Grid>{T('END')}</Box>),
	{D: '2,1', END: '0,2'},
));
check('disputed: a sibling to the right starts after the fixed tracks', () => expectAt(
	draw(<Box><Grid gridTemplateColumns="5 5">{['A', 'B'].map(T)}</Grid>{T('X')}</Box>),
	{A: '0,0', B: '5,0', X: '10,0'},
));
process.exit(0);
"""
# "Update the `display` style property to accept `"grid"`", and the values that the other four properties accept.
TYPES=r"""import React from 'react';
import {Box} from '../src/index.js';
export const container = <Box display="grid" gridTemplateColumns="5 1fr auto minmax(1, 2fr)" gridTemplateRows="1 auto" />;
export const items = [<Box key="a" gridColumn={1} gridRow={2} />, <Box key="b" gridColumn="1 / 3" gridRow="2 / 4" />];
"""
TYPED='the properties type-check on Box'
SCORED=TEST.count("\ncheck('")-TEST.count("\ncheck('disputed")+1
app=Path('/app');spec=app/'test/supplementary-check.tsx';types=app/'test/supplementary-types.tsx';config=app/'tsconfig.supplementary.json'
files={spec:TEST,types:TYPES,config:json.dumps({'extends':'./tsconfig.json','compilerOptions':{'noEmit':True},'include':['src','test/'+types.name]})}
cases={};running=None
try:
    for path,text in files.items():path.write_text(text)
    # The limit only ends a placement loop that never finds a free cell. No assertion depends on time.
    try:log=subprocess.run(['node','--import=tsx','test/'+spec.name],cwd=app,capture_output=True,text=True,timeout=240).stdout
    except subprocess.TimeoutExpired as hung:log=(hung.stdout or b'').decode(errors='replace')
    tsc=subprocess.run(['node_modules/.bin/tsc','-p',config.name,'--pretty','false'],cwd=app,capture_output=True,text=True)
finally:
    for path in files:path.unlink(missing_ok=True)
for line in log.split('\n'):
    if not line.startswith('@@'):continue
    title,*message=json.loads(line[2:])
    running=None if message else title
    if message:cases[title]=message[0][:400]
if running:cases[running]='did not finish'
if list(cases)!=['builds']:
    # Type errors elsewhere in the patch are not this check's subject.
    errors=[l for l in tsc.stdout.split('\n') if l.startswith('test/'+types.name)]
    if errors or tsc.returncode in (0,1,2):cases[TYPED]=errors[0][:400] if errors else 'ok'
scored=[m for t,m in cases.items() if not t.startswith('disputed')]
if any(m!='ok' for m in scored):result='fail'
elif len(scored)==SCORED:result='pass'
else:result='error'
Path('/logs/verifier/check.json').write_text(json.dumps({'result':result,'cases':cases},indent=1))
