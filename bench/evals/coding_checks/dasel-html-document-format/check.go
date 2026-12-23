// Supplementary check for dasel-html-document-format. Exit 0 = pass, anything else = fail.
//
// Run from the repository root after the model patch is applied, as an unprivileged user with a passwd entry:
//
//	mkdir zzcheck && cp check.go zzcheck/main.go && go run -tags html ./zzcheck
//
// It covers behaviour that instruction.md states and the original tests leave unchecked. All of the
// specification is line 1 of instruction.md, so each citation is "L1" plus the quoted clause.
// Keys that start with "disputed_" are reported but never change the verdict.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"

	"github.com/tomwright/dasel/v3/model"
	"github.com/tomwright/dasel/v3/parsing"
	_ "github.com/tomwright/dasel/v3/parsing/html"
)

func plain(v *model.Value) any {
	switch v.Type() {
	case model.TypeMap:
		m := map[string]any{}
		kvs, err := v.MapKeyValues()
		must(err)
		for _, kv := range kvs {
			m[kv.Key] = plain(kv.Value)
		}
		return m
	case model.TypeSlice:
		l := []any{}
		must(v.RangeSlice(func(_ int, x *model.Value) error { l = append(l, plain(x)); return nil }))
		return l
	case model.TypeString:
		s, err := v.StringValue()
		must(err)
		return s
	}
	return "unexpected type " + v.Type().String()
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func read(in, mode string) map[string]any {
	o := parsing.DefaultReaderOptions()
	if mode != "" {
		o.Ext["html-mode"] = mode
	}
	r, err := parsing.Format("html").NewReader(o)
	must(err)
	v, err := r.Read([]byte(in))
	must(err)
	return plain(v).(map[string]any)
}

var (
	results = map[string]any{}
	failed  bool
)

// check records "ok", or what was got and wanted. want is JSON.
func check(name, want string, got func() any) {
	defer func() {
		if e := recover(); e != nil {
			results[name] = "panic: " + fmt.Sprint(e)
		}
		if results[name] != "ok" && !strings.HasPrefix(name, "disputed_") {
			failed = true
		}
	}()
	var w any
	must(json.Unmarshal([]byte(want), &w))
	if g := got(); reflect.DeepEqual(g, w) {
		results[name] = "ok"
	} else {
		results[name] = map[string]any{"got": g, "want": w}
	}
}

func body(name, in, want string) {
	check(name, want, func() any { return read(in, "")["body"] })
}

func main() {
	// L1 "block-level elements including div, ul, ol, table, blockquote, and h1 through h6 implicitly
	// close an open p". Only the p and the presence of its new sibling are compared.
	for tag, inner := range map[string]string{
		"div": "k", "ul": "<li>k</li>", "ol": "<li>k</li>", "table": "<tbody><tr><td>k</td></tr></tbody>", "blockquote": "k",
		"h1": "k", "h2": "k", "h3": "k", "h4": "k", "h5": "k", "h6": "k",
	} {
		check("block_closes_p_"+tag, `["lead",true]`, func() any {
			b := read("<p>lead<"+tag+">"+inner+"</"+tag+">", "")["body"].(map[string]any)
			_, sibling := b[tag]
			return []any{b["p"], sibling}
		})
	}

	// L1 "each element becomes a map where child elements are keys" and "same-tag siblings group into a
	// slice". These documents close every element, so implicit closing has nothing to do: the items of an
	// inner container are its children and are not siblings of the outer items. tbody is explicit, so a
	// parser that inserts it as the HTML standard does gives the same result.
	body("nested_dl", `<dl><dt>A</dt><dd><dl><dt>x</dt><dd>y</dd></dl></dd><dt>B</dt><dd>C</dd></dl>`,
		`{"dl":{"dt":["A","B"],"dd":[{"dl":{"dt":"x","dd":"y"}},"C"]}}`)
	body("nested_ol", `<ol><li>A<ol><li>x</li><li>y</li></ol></li><li>B</li></ol>`,
		`{"ol":{"li":[{"#text":"A","ol":{"li":["x","y"]}},"B"]}}`)
	body("nested_table", `<table><tbody><tr><td><table><tbody><tr><td>in</td></tr></tbody></table></td><td>out</td></tr></tbody></table>`,
		`{"table":{"tbody":{"tr":{"td":[{"table":{"tbody":{"tr":{"td":"in"}}}},"out"]}}}}`)

	// L1 "orphan content goes into body", when the document also has an explicit body.
	body("orphan_before_explicit_body", `<html><em>stray</em><body><p>x</p></body></html>`, `{"em":"stray","p":"x"}`)

	// L1 "the reader decodes named, numeric, and hex entities in text and attributes".
	body("named_entities", `<i title="caf&eacute;">&copy; Acme</i>`, `{"i":{"-title":"café","#text":"© Acme"}}`)

	// L1 "the root is an html element node with tag, attrs, text, and children fields where attrs uses
	// plain keys without the dash prefix".
	check("structured_root_attrs", `["html",{"lang":"fr","dir":"ltr"}]`, func() any {
		root := read(`<html LANG="fr" dir="ltr"><body><p>x</p></body></html>`, "structured")
		return []any{root["tag"], root["attrs"]}
	})

	// L1 "Dasel should support HTML documents as a format named "html"". Dasel is a command-line tool, and
	// every other format is usable with -i and -o. Either the default build or a build with the html tag may
	// provide it, because the original tests use that tag.
	dir, err := os.MkdirTemp("", "dasel-check")
	must(err)
	defer os.RemoveAll(dir)
	cli := func(stdin string, args ...string) string {
		var out []byte
		for _, tag := range []string{"", "html"} {
			bin := filepath.Join(dir, "dasel"+tag)
			if _, err := os.Stat(bin); err != nil {
				if out, err = exec.Command("go", "build", "-tags", tag, "-o", bin, "./cmd/dasel").CombinedOutput(); err != nil {
					continue
				}
			}
			c := exec.Command(bin, args...)
			c.Stdin = strings.NewReader(stdin)
			if out, err = c.CombinedOutput(); err == nil {
				break
			}
		}
		return string(out)
	}
	check("cli_reads_html", `"hey"`, func() any {
		out := cli("<p>hey</p>", "-i", "html", "-o", "json", "body.p")
		var v any
		if json.Unmarshal([]byte(out), &v) != nil {
			return out
		}
		return v
	})
	check("cli_writes_html", `true`, func() any {
		out := cli(`{"p":"hey"}`, "-i", "json", "-o", "html")
		if strings.Contains(out, "<p>hey</p>") {
			return true
		}
		return out
	})

	// Not graded. L1 says li, td, tr and dt/dd close their own kind but does not list them among the
	// elements that close an open p, so a literal reader can leave the item inside the p.
	body("disputed_li_after_open_p", `<ul><li><p>one<li><p>two</ul>`, `{"ul":{"li":[{"p":"one"},{"p":"two"}]}}`)
	body("disputed_td_after_open_p", `<table><tbody><tr><td><p>one<td>two</tbody></table>`, `{"table":{"tbody":{"tr":{"td":[{"p":"one"},"two"]}}}}`)

	out, err := json.Marshal(results)
	must(err)
	fmt.Println("CHECK " + string(out))
	if failed {
		os.RemoveAll(dir)
		os.Exit(1)
	}
}
