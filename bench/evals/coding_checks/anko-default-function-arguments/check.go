// Supplementary check for anko-default-function-arguments. It runs scripts through the public parser and vm
// packages and through the built command, and compares the value or the kind of error.
//
// Run: copy this file to /app/zzcheck/main.go of the patched tree, then go run ./zzcheck. It prints one line,
// CHECK {name: "ok"|message}. `disputed` cases are reported and never scored: the instruction leaves them open,
// or the reference itself fails them.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/mattn/anko/core"
	"github.com/mattn/anko/env"
	"github.com/mattn/anko/parser"
	"github.com/mattn/anko/vm"
)

const invalid = "invalid default argument declaration"

type kase struct{ name, script, want string } // want: value, "ERR" (run error), "INVALID" (parse error)

var cases = []kase{
	{"basic", `func a(b = 1) { return b }; a()`, "1"},
	{"multi_partial", `func a(b, c = 2, d = 3) { return [b, c, d] }; a(9, 8)`, "[9 8 3]"},
	{"later_uses_supplied", `func a(b = 1, c = b * 10) { return c }; a(4)`, "40"},
	{"chain", `func a(b = 1, c = b + 1, d = b + c) { return d }; a()`, "3"},
	{"each_call_fresh", `n = 0; func t() { n = n + 1; return n }; func a(b = t()) { return b }; a(); a(); a()`, "3"},
	{"not_evaluated_when_supplied", `n = 0; func t() { n = n + 1; return n }; func a(b = t()) { return b }; a(7); n`, "0"},
	{"not_evaluated_at_declaration", `n = 0; func t() { n = n + 1; return n }; func a(b = t()) { return b }; n`, "0"},
	{"left_to_right_order", `s = ""; func t(x) { s = s + x; return x }; func a(b = t("b"), c = t("c"), d = t("d")) { return s }; a()`, "bcd"},
	{"fresh_mutable", `func a(b = [1]) { b += 2; return len(b) }; a(); a()`, "2"},
	{"explicit_nil_kept", `func a(b = 1) { return b }; a(nil)`, "<nil>"},
	{"explicit_nil_kept_mixed", `func a(b = 1, c = 2) { return [b, c] }; a(nil)`, "[<nil> 2]"},
	{"explicit_zero_false", `func a(b = 1, c = true) { return [b, c] }; a(0, false)`, "[0 false]"},
	{"param_is_local", `b = 5; func a(b = 1) { b = 2; return b }; a(); b`, "5"},
	{"default_param_is_local_later", `c = 5; func a(b = 1, c = b + 1) { return c }; a(); c`, "5"},
	{"lexical_scope", `func mk() { x = 5; return func(b = x) { return b } }; f = mk(); f()`, "5"},
	{"module_variable", `module m { x = 4; func b(c = x) { return c } }; m.b()`, "4"},
	{"string_with_punct", `func a(b = "x, y) = {z") { return b }; a()`, "x, y) = {z"},
	{"map_default", `func a(b = {"k": 1, "j": 2}) { return b["j"] }; a()`, "2"},
	{"call_default_commas", `func add(x, y) { return x + y }; func a(b = add(1, 2), c = 5) { return b + c }; a()`, "8"},
	{"comparison_default", `func a(b = 1 == 1, c = 2 != 2) { return [b, c] }; a()`, "[true false]"},
	{"ternary_default", `func a(b, c = b > 1 ? "big" : "small") { return c }; a(2)`, "big"},
	{"nil_default", `func a(b = nil) { return b == nil }; a()`, "true"},
	{"func_literal_default", `func a(b = func(x) { return x + 1 }) { return b(1) }; a()`, "2"},
	{"disputed_func_literal_default_nested_default", `func a(b = func(x = 3) { return x }) { return b() }; a()`, "3"},
	{"nested_function_in_body", `func a(b = 1) { func c(d = b + 1) { return d }; return c() }; a()`, "2"},
	{"func_in_call_argument", `func ap(f) { return f() }; ap(func(x = 6) { return x })`, "6"},
	{"func_in_map", `m = {"f": func(x = 6) { return x }}; m["f"]()`, "6"},
	{"variadic_required_default", `func a(b, c = 2, d...) { return [b, c, len(d)] }; a(1)`, "[1 2 0]"},
	{"variadic_all", `func a(b, c = 2, d...) { return [b, c, d] }; a(1, 5, 6, 7)`, "[1 5 [6 7]]"},
	{"variadic_missing_required", `func a(b, c = 2, d...) { return b }; a()`, "ERR"},
	{"variadic_only_still_works", `func a(d...) { return d }; a(1, 2)`, "[1 2]"},
	{"disputed_spread_into_variadic", `func a(b = 1, c...) { return [b, c] }; a(9, [2, 3]...)`, "[9 [2 3]]"},
	{"missing_required", `func a(b, c = 2) { return c }; a()`, "ERR"},
	{"missing_second_required", `func a(b, c, d = 2) { return d }; a(1)`, "ERR"},
	{"too_many", `func a(b, c = 2) { return c }; a(1, 2, 3)`, "ERR"},
	{"plain_too_few", `func a(b, c) { return c }; a(1)`, "ERR"},
	{"plain_too_many", `func a(b) { return b }; a(1, 2)`, "ERR"},
	{"default_error_propagates", `func a(b = nosuchvar) { return 1 }; a()`, "ERR"},
	{"default_error_only_when_needed", `func a(b = nosuchvar) { return 1 }; a(2)`, "1"},
	{"forward_reference_is_error", `func a(b = zz, zz = 1) { return b }; a()`, "ERR"},
	{"goroutine", `c = make(chan int64, 1); go func(x = 3) { c <- x }(); <-c`, "3"},
	{"newlines", "func a(b = 1,\n c = 2) {\n return b + c\n}\na()", "3"},
	{"assign_function_value", `f = func(a = 1, b = 2) { return a + b }; f(5)`, "7"},
	{"method_chain", `func a(b = 1) { return func(c = b + 1) { return b + c } }; a()()`, "3"},
	{"invalid_named", `func a(b = 1, c) { return c }`, "INVALID"},
	{"invalid_middle", `func a(b, c = 1, d) { return d }`, "INVALID"},
	{"invalid_anonymous", `f = func(b = 1, c) { return c }`, "INVALID"},
	{"invalid_anonymous_variadic", `f = func(b = 1, c... = 2) { return c }`, "INVALID"},
	{"invalid_variadic_only", `func a(c... = 2) { return c }`, "INVALID"},
	{"invalid_variadic_after_plain", `func a(b, c... = [1]) { return c }`, "INVALID"},
	{"invalid_before_variadic", `func a(b = 1, c, d...) { return c }`, "INVALID"},
	{"invalid_in_body", `func a() { return func(b = 1, c) { return c } }`, "INVALID"},
	{"invalid_in_module", `module m { func a(b = 1, c) { return c } }`, "INVALID"},
	{"disputed_invalid_in_default", `func a(b = func(x = 1, y) { return y }) { return b }`, "INVALID"},
	{"invalid_second_function", `func ok(b = 1) { return b }; func a(b = 1, c) { return c }`, "INVALID"},
	{"invalid_complex_default", `func a(b = [1, 2], c) { return c }`, "INVALID"},
	{"invalid_multiline", "x = 1\nfunc a(b = 1, c) {\n return c\n}\n", "INVALID"},
	{"disputed_plain_syntax_error", `func a(b { return b }`, "SYNTAX"},
	{"disputed_variadic_other_spelling", `func a(b = 1, c = 2...) { return c }`, "INVALID"},
	{"plain_syntax_error2", `x = = 1`, "SYNTAX"},
}

func run(k kase) (got string) {
	defer func() {
		if r := recover(); r != nil {
			got = fmt.Sprint("PANIC ", r)
		}
	}()
	e := env.NewEnv()
	core.Import(e)
	stmt, err := parser.ParseSrc(k.script)
	if err != nil {
		if strings.Contains(err.Error(), invalid) {
			return "INVALID"
		}
		return "PARSE " + err.Error()
	}
	v, err := vm.Run(e, nil, stmt)
	if err != nil {
		return "ERR " + err.Error()
	}
	return fmt.Sprint(v)
}

// repl feeds lines to the built CLI over a pipe and returns its stdout values and the number of error lines.
// It covers what the disputed original test TestRunInteractive asserts, without its 10 ms read timeouts.
func repl(bin, input string) string {
	cmd := exec.Command(bin)
	cmd.Stdin = strings.NewReader(input)
	var stdout, stderr strings.Builder
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		return "exit " + err.Error()
	}
	values := strings.Fields(strings.ReplaceAll(stdout.String(), ">", " "))
	return fmt.Sprint(values, " ", strings.Count(stderr.String(), "\n"))
}

func main() {
	out := map[string]string{}
	bin := filepath.Join(os.TempDir(), "anko-check")
	if b, err := exec.Command("go", "build", "-o", bin, ".").CombinedOutput(); err != nil {
		out["repl_builds"] = string(b)
	} else {
		for name, c := range map[string][2]string{
			"repl_plain": {"1 + 1\na = 1\nif a == 1 {\nb = 1\nb = 2\n}\n1++\nvar , b = 1, 2\n..\n3\nquit()\n", "[2 1 2 3] 3"},
		} {
			if got := repl(bin, c[0]); got == c[1] {
				out[name] = "ok"
			} else {
				out[name] = "got " + got + " want " + c[1]
			}
		}
	}
	for _, k := range cases {
		ch := make(chan string, 1)
		go func() { ch <- run(k) }()
		got := "TIMEOUT"
		select {
		case got = <-ch:
		case <-time.After(20 * time.Second):
		}
		ok := got == k.want || (k.want == "ERR" && strings.HasPrefix(got, "ERR")) || (k.want == "SYNTAX" && strings.HasPrefix(got, "PARSE"))
		if ok {
			out[k.name] = "ok"
		} else {
			out[k.name] = "got " + got + " want " + k.want
		}
	}
	report, err := json.Marshal(out)
	if err != nil {
		panic(err)
	}
	fmt.Println("CHECK " + string(report))
}
