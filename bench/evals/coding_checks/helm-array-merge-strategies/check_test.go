// Supplementary check for helm-array-merge-strategies. Quoted text is from instruction.md.
//
// The original tests read the coalescing functions and the stored release config. This check reads the values
// that templates receive in a client-side dry run of install and upgrade, which is what the annotations are for.
// It uses only names that exist at the base commit or that the instruction gives. Where the instruction leaves
// the order of elements open, the check compares them without an order.
//
// Left open by the instruction, so not judged: whether a CLI override also reaches subcharts, null fields inside
// a matched array element, which side wins inside a matched global element, whether `ResetValues` also turns off the
// strategy between chart defaults and user values, and lint without a values.yaml.
//
// Run: copy this file to /app/zzcheck/ of the patched tree, then
//
//	go test -vet=off -count=1 -timeout 60s -v ./zzcheck
package zzcheck

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	v3chart "helm.sh/helm/v4/internal/chart/v3"
	v3rules "helm.sh/helm/v4/internal/chart/v3/lint/rules"
	v3support "helm.sh/helm/v4/internal/chart/v3/lint/support"
	"helm.sh/helm/v4/pkg/action"
	"helm.sh/helm/v4/pkg/chart/common"
	"helm.sh/helm/v4/pkg/chart/common/util"
	chart "helm.sh/helm/v4/pkg/chart/v2"
	"helm.sh/helm/v4/pkg/chart/v2/lint/rules"
	"helm.sh/helm/v4/pkg/chart/v2/lint/support"
	"helm.sh/helm/v4/pkg/chart/v2/loader"
	"helm.sh/helm/v4/pkg/cli/values"
	"helm.sh/helm/v4/pkg/getter"
	kubefake "helm.sh/helm/v4/pkg/kube/fake"
	rcommon "helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
	"helm.sh/helm/v4/pkg/storage"
	"helm.sh/helm/v4/pkg/storage/driver"
)

type obj = map[string]any
type list = []any

// Every chart renders the values that its templates receive as one JSON line.
const dumpTemplate = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: x\ndump: '{{ .Values | toJson }}'\n"

func newChart(name string, annotations map[string]string, vals obj, deps ...*chart.Chart) *chart.Chart {
	c := &chart.Chart{
		Metadata:  &chart.Metadata{APIVersion: "v2", Name: name, Version: "1.0.0", Annotations: annotations},
		Templates: []*common.File{{Name: "templates/" + name + ".yaml", Data: []byte(dumpTemplate)}},
		Values:    vals,
	}
	for _, d := range deps {
		c.Metadata.Dependencies = append(c.Metadata.Dependencies, &chart.Dependency{Name: d.Name(), Version: "1.0.0"})
	}
	c.SetDependencies(deps...)
	return c
}

func appendTo(path string) map[string]string {
	return map[string]string{"helm.sh/merge-strategy/" + path: "append"}
}

func mergeBy(path, key string) map[string]string {
	return map[string]string{"helm.sh/merge-strategy/" + path: "merge", "helm.sh/merge-key/" + path: key}
}

func config() *action.Configuration {
	return &action.Configuration{
		Releases:     storage.Init(driver.NewMemory()),
		KubeClient:   &kubefake.PrintingKubeClient{Out: io.Discard},
		Capabilities: common.DefaultCapabilities,
	}
}

// rendered returns the values that the templates of each chart received, by chart name.
func rendered(t *testing.T, rel any, err error) map[string]obj {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]obj{}
	name := ""
	for _, line := range strings.Split(rel.(*release.Release).Manifest, "\n") {
		if source, ok := strings.CutPrefix(line, "# Source: "); ok {
			name = strings.TrimSuffix(filepath.Base(source), ".yaml")
		}
		if dump, ok := strings.CutPrefix(line, "dump: '"); ok {
			var v obj
			if err := json.Unmarshal([]byte(strings.TrimSuffix(dump, "'")), &v); err != nil {
				t.Fatal(err)
			}
			out[name] = v
		}
	}
	return out
}

func install(t *testing.T, c *chart.Chart, vals obj, strategies, keys []string) map[string]obj {
	t.Helper()
	i := action.NewInstall(config())
	i.ReleaseName, i.Namespace, i.DryRunStrategy = "r", "default", action.DryRunClient
	i.MergeStrategies, i.MergeKeys = strategies, keys
	rel, err := i.Run(c, vals)
	return rendered(t, rel, err)
}

func upgrade(t *testing.T, old *chart.Chart, oldConfig obj, c *chart.Chart, vals obj, set func(*action.Upgrade)) map[string]obj {
	t.Helper()
	cfg := config()
	if err := cfg.Releases.Create(&release.Release{
		Name: "r", Namespace: "default", Version: 1, Info: &release.Info{Status: rcommon.StatusDeployed}, Chart: old, Config: oldConfig,
	}); err != nil {
		t.Fatal(err)
	}
	u := action.NewUpgrade(cfg)
	u.Namespace, u.DryRunStrategy = "default", action.DryRunClient
	set(u)
	rel, err := u.Run("r", c, vals)
	return rendered(t, rel, err)
}

func at(v any, path ...string) any {
	for _, p := range path {
		m, _ := v.(map[string]any)
		v = m[p]
	}
	return v
}

func text(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func equal(t *testing.T, what string, got any, want ...any) {
	t.Helper()
	if text(got) != text(want) {
		t.Errorf("%s: got %s, want %s", what, text(got), text(want))
	}
}

func sameElements(t *testing.T, what string, got any, want ...any) {
	t.Helper()
	sorted := func(l list) []string {
		out := []string{}
		for _, e := range l {
			out = append(out, text(e))
		}
		sort.Strings(out)
		return out
	}
	l, _ := got.([]any)
	if !reflect.DeepEqual(sorted(l), sorted(want)) {
		t.Errorf("%s: got %s, want %s in any order", what, text(got), text(want))
	}
}

func items(v ...any) obj { return obj{"items": list(v)} }

// "CLI overrides use `MergeStrategies` and `MergeKeys` fields (string slices in `path=value` format)"
func TestCLIStrategyReachesTemplates(t *testing.T) {
	got := install(t, newChart("p", nil, items("default")), items("user"), []string{"items=append"}, nil)
	equal(t, "install", at(got["p"], "items"), "default", "user")
	got = upgrade(t, newChart("p", nil, items("default")), nil, newChart("p", nil, items("default")), items("user"),
		func(u *action.Upgrade) { u.MergeStrategies = []string{"items=append"} })
	equal(t, "upgrade", at(got["p"], "items"), "default", "user")
}

// "taking precedence over chart annotations for the same path"
func TestCLIOverridesAnnotations(t *testing.T) {
	defaults := func() obj { return items(obj{"id": "1", "name": "d", "d": true}) }
	user := func() obj { return items(obj{"id": "1", "name": "u", "u": true}) }
	want := obj{"id": "1", "name": "u", "d": true, "u": true}
	got := install(t, newChart("p", appendTo("items"), defaults()), user(), []string{"items=merge"}, []string{"items=id"})
	equal(t, "strategy and key", at(got["p"], "items"), want)
	got = install(t, newChart("p", mergeBy("items", "name"), defaults()), user(), nil, []string{"items=id"})
	equal(t, "key", at(got["p"], "items"), want)
}

// "`append` concatenates chart defaults before user elements". A declared subchart has its defaults once.
func TestSubchartDefaultsAppearOnce(t *testing.T) {
	child := func() *chart.Chart { return newChart("c", appendTo("items"), items("child")) }
	got := install(t, newChart("p", nil, obj{}, child()), obj{}, nil, nil)
	equal(t, "defaults only", at(got["c"], "items"), "child")
	got = install(t, newChart("p", nil, obj{"c": items("parent")}, child()), obj{}, nil, nil)
	equal(t, "values from the parent chart", at(got["c"], "items"), "child", "parent")
	got = install(t, newChart("p", nil, obj{}, child()), obj{"c": items("user")}, nil, nil)
	equal(t, "values from the user", at(got["c"], "items"), "child", "user")
}

// "Strategies are chart-scoped: a parent's strategy does not affect subcharts."
func TestParentStrategyStaysInParent(t *testing.T) {
	got := install(t, newChart("p", appendTo("items"), items("default"), newChart("c", nil, items("child"))),
		obj{"items": list{"user"}, "c": items("user")}, nil, nil)
	equal(t, "parent", at(got["p"], "items"), "default", "user")
	equal(t, "subchart", at(got["c"], "items"), "user")
}

// "when a subchart declares a strategy for a path prefixed with `global.`, that strategy applies when global
// values are merged into the subchart's scope"
func TestGlobalStrategyCombinesScopes(t *testing.T) {
	tags := func(v any) obj { return obj{"tags": list{v}} }
	global := func(v any) obj { return obj{"global": v} }
	run := func(annotations map[string]string, scoped, shared obj) obj {
		got, err := util.CoalesceValues(newChart("p", nil, obj{"c": global(scoped), "s": global(scoped), "global": shared},
			newChart("c", annotations, obj{}), newChart("s", nil, obj{})), obj{})
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	got := run(appendTo("global.tags"), tags("scoped"), tags("shared"))
	sameElements(t, "annotated subchart", at(got, "c", "global", "tags"), "scoped", "shared")
	equal(t, "other subchart", at(got, "s", "global", "tags"), "shared")
	equal(t, "parent", at(got, "global", "tags"), "shared")

	got = run(appendTo("global.a.tags"), obj{"a": tags("scoped")}, obj{"a": tags("shared")})
	sameElements(t, "nested path", at(got, "c", "global", "a", "tags"), "scoped", "shared")
	equal(t, "nested path in the parent", at(got, "global", "a", "tags"), "shared")

	got = run(mergeBy("global.tags", "id"), tags(obj{"id": "1", "x": true}), tags(obj{"id": "1", "y": true}))
	equal(t, "merge", at(got, "c", "global", "tags"), obj{"id": "1", "x": true, "y": true})
}

func TestGlobalStrategyRendersOnce(t *testing.T) {
	c := newChart("p", nil, obj{"c": obj{"global": obj{"tags": list{"scoped"}}}, "global": obj{"tags": list{"shared"}}},
		newChart("c", appendTo("global.tags"), obj{}))
	got := install(t, c, obj{}, nil, nil)
	sameElements(t, "subchart", at(got["c"], "global", "tags"), "scoped", "shared")
}

// "`ReuseValues` merges old config with new values using strategy-aware table coalescing (append: old before new)"
func TestReuseValuesRendersOnce(t *testing.T) {
	reuse := func(u *action.Upgrade) { u.ReuseValues = true }
	c := func() *chart.Chart { return newChart("p", appendTo("items"), items("default")) }
	got := upgrade(t, c(), items("old"), c(), items("new"), reuse)
	equal(t, "new values", at(got["p"], "items"), "default", "old", "new")
	got = upgrade(t, c(), items("old"), c(), obj{}, reuse)
	equal(t, "no new values", at(got["p"], "items"), "default", "old")

	m := func() *chart.Chart { return newChart("p", mergeBy("items", "id"), items(obj{"id": "1", "d": true, "v": "d"})) }
	got = upgrade(t, m(), items(obj{"id": "1", "o": true, "v": "o"}), m(), items(obj{"id": "1", "n": true, "v": "n"}), reuse)
	equal(t, "merge", at(got["p"], "items"), obj{"id": "1", "d": true, "o": true, "n": true, "v": "n"})
}

// "`ResetThenReuseValues` uses new chart defaults as base, merging old config on top with strategies."
func TestResetThenReuseValuesUsesNewDefaults(t *testing.T) {
	old := func() *chart.Chart { return newChart("p", appendTo("items"), items("old default")) }
	next := func() *chart.Chart { return newChart("p", appendTo("items"), items("new default")) }
	got := upgrade(t, old(), items("old"), next(), items("new"), func(u *action.Upgrade) { u.ResetThenReuseValues = true })
	equal(t, "reset then reuse", at(got["p"], "items"), "new default", "old", "new")
}

// "This applies to both stable and internal chart formats", and the accessor "must expose annotations".
func TestInternalChartFormat(t *testing.T) {
	got, err := util.CoalesceValues(&v3chart.Chart{
		Metadata: &v3chart.Metadata{APIVersion: "v3", Name: "p", Version: "1.0.0", Annotations: appendTo("items")},
		Values:   items("default"),
	}, items("user"))
	if err != nil {
		t.Fatal(err)
	}
	equal(t, "v3 chart", got["items"], "default", "user")
}

// "`merge` matches array-of-objects by a key field". A port is the same port from values.yaml, a file, and --set.
func TestNumericKeyMatchesFromEverySource(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "Chart.yaml", "apiVersion: v2\nname: p\nversion: 1.0.0\nannotations:\n  helm.sh/merge-strategy/ports: merge\n  helm.sh/merge-key/ports: port\n")
	write(t, dir, "values.yaml", "ports:\n- port: 80\n  name: http\n  protocol: TCP\n- port: 443\n  name: https\n")
	write(t, dir, "templates/p.yaml", dumpTemplate)
	write(t, dir, "user.yaml", "ports:\n- port: 80\n  name: web\n")
	for source, options := range map[string]values.Options{
		"--values":   {ValueFiles: []string{filepath.Join(dir, "user.yaml")}},
		"--set":      {Values: []string{"ports[0].port=80,ports[0].name=web"}},
		"--set-json": {JSONValues: []string{`ports=[{"port":80,"name":"web"}]`}},
	} {
		c, err := loader.Load(dir)
		if err != nil {
			t.Fatal(err)
		}
		vals, err := options.MergeValues(getter.Providers{})
		if err != nil {
			t.Fatal(err)
		}
		equal(t, source, at(install(t, c, vals, nil, nil)["p"], "ports"),
			obj{"port": 80, "name": "web", "protocol": "TCP"}, obj{"port": 443, "name": "https"})
	}
}

// "Non-map elements and elements missing the merge key are preserved in the result."
func TestMergePreservesUnmatchedElements(t *testing.T) {
	keyed := func(id string, more obj) obj {
		more["meta"] = obj{"id": id}
		return more
	}
	defaults := items("default", obj{"plain": "default"}, obj{"meta": "flat"}, keyed("1", obj{"a": "d", "b": obj{"x": "d", "y": "d"}}), keyed("2", obj{}))
	user := items("user", obj{"plain": "user"}, keyed("1", obj{"a": "u", "b": obj{"x": "u"}}), keyed("3", obj{}))
	got, err := util.CoalesceValues(newChart("p", mergeBy("items", "meta.id"), defaults), user)
	if err != nil {
		t.Fatal(err)
	}
	sameElements(t, "merge", got["items"], "default", "user", obj{"plain": "default"}, obj{"plain": "user"}, obj{"meta": "flat"},
		keyed("1", obj{"a": "u", "b": obj{"x": "u", "y": "d"}}), keyed("2", obj{}), keyed("3", obj{}))
}

// "Chart arrays must be deep-copied before strategy application to avoid mutating chart defaults."
func TestResultDoesNotShareChartDefaults(t *testing.T) {
	for name, annotations := range map[string]map[string]string{"append": appendTo("items"), "merge": mergeBy("items", "id")} {
		c := newChart("p", annotations, items(obj{"id": "1", "n": obj{"v": "default"}}, obj{"id": "2", "n": obj{"v": "default"}}))
		before := text(c.Values)
		got, err := util.CoalesceValues(c, items(obj{"id": "1", "u": true}))
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range got["items"].([]any) {
			if n, ok := at(e, "n").(map[string]any); ok {
				n["v"] = "changed"
			}
		}
		if text(c.Values) != before {
			t.Errorf("%s: a change of the result changed the chart defaults to %s", name, text(c.Values))
		}
	}
}

func write(t *testing.T, dir, name, content string) {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

const lintValues = "spec:\n  list: [a]\n  table: {}\nkeyed: []\nnokey: []\nodd: []\n"

// lint returns the warnings of the Chart.yaml rule about the annotations.
func lint(t *testing.T, version, annotations string) []string {
	dir := t.TempDir()
	write(t, dir, "Chart.yaml", "apiVersion: "+version+"\nname: p\nversion: 1.0.0\nicon: https://example.com/i.png\nannotations:\n"+annotations)
	write(t, dir, "values.yaml", lintValues)
	var out []string
	if version == "v3" {
		l := v3support.Linter{ChartDir: dir}
		v3rules.Chartfile(&l)
		for _, m := range l.Messages {
			if m.Severity == v3support.WarningSev {
				out = append(out, m.Err.Error())
			}
		}
		return out
	}
	l := support.Linter{ChartDir: dir}
	rules.Chartfile(&l)
	for _, m := range l.Messages {
		if m.Severity == support.WarningSev {
			out = append(out, m.Err.Error())
		}
	}
	return out
}

// The original ValidAnnotations tests have no values.yaml, so their paths are "not found". These charts have one.
func TestLintAcceptsValidAnnotations(t *testing.T) {
	for _, version := range []string{"v2", "v3"} {
		got := lint(t, version, "  helm.sh/merge-strategy/spec.list: append\n  helm.sh/merge-strategy/keyed: merge\n  helm.sh/merge-key/keyed: metadata.name\n")
		if len(got) != 0 {
			t.Errorf("%s: unexpected warnings %q", version, got)
		}
	}
}

// "It emits warnings for: ... (message contains ...)"
func TestLintReportsNestedPaths(t *testing.T) {
	for _, version := range []string{"v2", "v3"} {
		for name, c := range map[string]struct{ annotations, path, word string }{
			"unsupported":       {"  helm.sh/merge-strategy/odd: replace\n", "odd", "unsupported"},
			"merge without key": {"  helm.sh/merge-strategy/nokey: merge\n", "nokey", ""},
			"orphan key":        {"  helm.sh/merge-key/spec.list: id\n", "spec.list", ""},
			"not found":         {"  helm.sh/merge-strategy/spec.gone: append\n", "spec.gone", "not found"},
			"non-array":         {"  helm.sh/merge-strategy/spec.table: append\n", "spec.table", "non-array"},
			"keyed not found":   {"  helm.sh/merge-strategy/gone: merge\n  helm.sh/merge-key/gone: id\n", "gone", "not found"},
		} {
			found := false
			got := lint(t, version, c.annotations)
			for _, w := range got {
				found = found || strings.Contains(w, c.path) && strings.Contains(w, c.word)
			}
			if !found {
				t.Errorf("%s %s: no warning with %q and %q in %q", version, name, c.path, c.word, got)
			}
		}
	}
}
