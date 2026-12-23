// Supplementary check for termenv-preserve-ansi-resets. It judges what a terminal shows, not the exact
// bytes, so ESC[m and ESC[0m are equal and redundant sequences are harmless. Quoted text is from
// instruction.md. The instruction does not say whether truncate(width, string) adds a tail of its own,
// so the check accepts any tail that keeps the width and the style.
//
// Run: copy this file to /app/zzcheck/ of the patched tree, then
//
//	go test -vet=off -count=1 -timeout 60s -v ./zzcheck
package zzcheck

import (
	"bytes"
	"io"
	"sort"
	"strconv"
	"strings"
	"testing"
	"text/template"
	"unicode/utf8"

	"github.com/muesli/termenv"
	"github.com/muesli/termenv/ansi"
)

type cell struct{ r, sgr, link string }

// render interprets s as a terminal does. It returns the visible cells and the state left at the end.
func render(t *testing.T, s string) (cells []cell, last cell) {
	t.Helper()
	attrs := map[string]string{}
	link := ""
	key := func() string {
		var out []string
		for k, v := range attrs {
			out = append(out, k+"="+v)
		}
		sort.Strings(out)
		return strings.Join(out, ",")
	}
	for i := 0; i < len(s); {
		if s[i] != '\x1b' {
			r := []rune(s[i:])[0]
			cells = append(cells, cell{string(r), key(), link})
			i += len(string(r))
			continue
		}
		if i+1 >= len(s) {
			t.Fatalf("split sequence in %q", s)
		}
		switch s[i+1] {
		case '[':
			j := i + 2
			for j < len(s) && (s[j] < '@' || s[j] > '~') {
				j++
			}
			if j == len(s) {
				t.Fatalf("split CSI in %q", s)
			}
			if s[j] == 'm' {
				p := strings.Split(s[i+2:j], ";")
				for k := 0; k < len(p); k++ {
					n, _ := strconv.Atoi(p[k])
					switch {
					case n == 0:
						attrs = map[string]string{}
					case n == 38 || n == 48:
						attrs[strconv.Itoa(n-8)] = strings.Join(p[k:], ";")
						k = len(p)
					case n >= 30 && n <= 37:
						attrs["30"] = p[k]
					case n >= 40 && n <= 47:
						attrs["40"] = p[k]
					default:
						attrs[strconv.Itoa(n)] = ""
					}
				}
			}
			i = j + 1
		case ']':
			rest := s[i+2:]
			st, bel := strings.Index(rest, "\x1b\\"), strings.IndexByte(rest, '\a')
			end, n := st, 2
			if st < 0 || (bel >= 0 && bel < st) {
				end, n = bel, 1
			}
			if end < 0 {
				t.Fatalf("split OSC in %q", s)
			}
			if body := rest[:end]; strings.HasPrefix(body, "8;") {
				link = strings.SplitN(body, ";", 3)[2]
			}
			i += 2 + end + n
		default:
			i += 2
		}
	}
	return cells, cell{"", key(), link}
}

func text(cells []cell) string {
	var b strings.Builder
	for _, c := range cells {
		b.WriteString(c.r)
	}
	return b.String()
}

// expect checks the exact visible text and its style.
func expect(t *testing.T, out, want, sgr string) {
	t.Helper()
	cells, _ := render(t, out)
	if text(cells) != want {
		t.Errorf("visible text %q, want %q (%q)", text(cells), want, out)
	}
	styled(t, out, sgr)
}

// styled checks that every visible cell has the wanted style and that nothing stays open.
func styled(t *testing.T, out, sgr string) {
	t.Helper()
	cells, last := render(t, out)
	for _, c := range cells {
		if !strings.Contains(","+c.sgr+",", ","+sgr+",") {
			t.Errorf("%q lost the style %q (%q)", c.r, sgr, out)
		}
	}
	if last.sgr != "" || last.link != "" {
		t.Errorf("left open %+v (%q)", last, out)
	}
}

const bold, green = "1=", "30=32"

func out(p termenv.Profile, preserve bool) *termenv.Output {
	return termenv.NewOutput(io.Discard, termenv.WithProfile(p), termenv.WithPreserveResets(preserve))
}

// "re-open the enclosing style after each reset run"; "Treat as reset ESC[m and any ESC[...m where any parameter parses to 0"
func TestStyleReopensAfterReset(t *testing.T) {
	for _, r := range []string{"\x1b[0m", "\x1b[m", "\x1b[00m", "\x1b[3;0m", "\x1b[0;3m", "\x1b[0m\x1b[m"} {
		s := termenv.String("a" + r + "b").Foreground(termenv.ANSI.Color("2")).PreserveResets()
		expect(t, s.String(), "ab", green)
		expect(t, s.Styled("a"+r+"b"), "ab", green)
	}
}

// "after each reset run", not after each reset
func TestStyleReopensOncePerRun(t *testing.T) {
	got := termenv.String("a\x1b[0m\x1b[m\x1b[0mb").Bold().PreserveResets().String()
	if n := strings.Count(got[:strings.IndexByte(got, 'b')], "\x1b[1m"); n != 2 {
		t.Errorf("%d openings before b, want 2 (%q)", n, got)
	}
}

// Without the option, the style is not re-opened.
func TestDefaultUnchanged(t *testing.T) {
	if got := termenv.String("a\x1b[0mb").Bold().String(); got != "\x1b[1ma\x1b[0mb\x1b[0m" {
		t.Errorf("got %q", got)
	}
}

// "Output.String must create styles inheriting the default"
func TestOutputStringInherits(t *testing.T) {
	expect(t, out(termenv.ANSI, true).String("a\x1b[0mb").Bold().String(), "ab", bold)
}

func run(t *testing.T, o *termenv.Output, src, in string) string {
	t.Helper()
	tpl, err := template.New("t").Funcs(o.TemplateFuncs()).Parse(src)
	if err != nil {
		t.Fatal(err)
	}
	var b bytes.Buffer
	if err := tpl.Execute(&b, in); err != nil {
		t.Fatal(err)
	}
	return b.String()
}

// "Output.TemplateFuncs() propagates the default to all template helpers"
func TestTemplateHelpersInherit(t *testing.T) {
	o := out(termenv.ANSI, true)
	for src, sgr := range map[string]string{
		`{{ Bold . }}`: bold, `{{ Faint . }}`: "2=", `{{ Italic . }}`: "3=", `{{ Underline . }}`: "4=",
		`{{ Overline . }}`: "53=", `{{ Blink . }}`: "5=", `{{ Reverse . }}`: "7=", `{{ CrossOut . }}`: "9=",
		`{{ Foreground "2" . }}`: green, `{{ Background "2" . }}`: "40=42", `{{ Color "2" "1" . }}`: green,
	} {
		expect(t, run(t, o, src, "a\x1b[0mb"), "ab", sgr)
	}
}

// The same rule for the two truncation helpers.
func TestTemplateTruncateInherits(t *testing.T) {
	o := out(termenv.ANSI, true)
	expect(t, run(t, o, `{{ Truncate 3 "." . }}`, "\x1b[1ma\x1b[0mbcd"), "ab.", bold)
	got := run(t, o, `{{ truncate 5 . }}`, "\x1b[1ma\x1b[0mbcdefgh")
	if cells, _ := render(t, got); !strings.HasPrefix(text(cells), "ab") || len(cells) > 5 {
		t.Errorf("truncate gave %q", got)
	}
	styled(t, got, bold)
}

// "Output.Truncate enables preserve-resets when outputDefault || opts.PreserveResets"
func TestOutputTruncatePreserves(t *testing.T) {
	in := "\x1b[1ma\x1b[0mbcd"
	for _, w := range []int{3, 10} {
		want := map[int]string{3: "abc", 10: "abcd"}[w]
		expect(t, out(termenv.ANSI, true).Truncate(in, w, termenv.TruncateOptions{}), want, bold)
		expect(t, out(termenv.ANSI, false).Truncate(in, w, termenv.TruncateOptions{PreserveResets: true}), want, bold)
	}
}

// "Tail counts toward width and inherits active style. Append a final SGR reset if styles are active."
func TestTruncateTail(t *testing.T) {
	expect(t, ansi.TruncateANSI("\x1b[1mabcdef", 3, ansi.TruncateOptions{Tail: "."}), "ab.", bold)
	expect(t, ansi.TruncateANSI("\x1b[1mabcdef", 3, ansi.TruncateOptions{}), "abc", bold)
	expect(t, ansi.TruncateANSI("\x1b[1;31;4mHello World\x1b[0m", 5, ansi.TruncateOptions{}), "Hello", "1=,30=31,4=")
	expect(t, ansi.TruncateANSI("\x1b[1mAB日本CD\x1b[0m", 5, ansi.TruncateOptions{Tail: "."}), "AB日.", bold)
	expect(t, termenv.String("abcdef").Bold().Truncate(3, termenv.TruncateOptions{Tail: "."}), "ab.", bold)
}

// "Close open OSC 8 hyperlinks", with either terminator
func TestTruncateClosesHyperlink(t *testing.T) {
	for _, open := range []string{"\x1b]8;;https://x.com\x1b\\", "\x1b]8;;https://x.com\a"} {
		got := ansi.TruncateANSI(open+"abcdef", 3, ansi.TruncateOptions{})
		expect(t, got, "abc", "")
		if cells, _ := render(t, got); len(cells) > 0 && cells[0].link != "https://x.com" {
			t.Errorf("lost the link (%q)", got)
		}
	}
	// Width zero shows nothing. An empty string and an opened and closed link are both valid.
	expect(t, ansi.TruncateANSI("\x1b]8;;https://x.com\x1b\\Z", 0, ansi.TruncateOptions{}), "", "")
}

// "Close open OSC 8 hyperlinks", with link parameters
func TestTruncateClosesHyperlinkWithParams(t *testing.T) {
	expect(t, ansi.TruncateANSI("\x1b]8;id=1;https://x.com\x1b\\abcdef", 3, ansi.TruncateOptions{}), "abc", "")
}

// "Truncation must never split CSI/OSC sequences; they have zero visible width"
func TestOtherSequencesHaveNoWidth(t *testing.T) {
	for _, seq := range []string{"\x1b[2K", "\x1b]0;title\a"} {
		if w := ansi.ANSIWidth(seq + "ab"); w != 2 {
			t.Errorf("width %d of %q", w, seq+"ab")
		}
		expect(t, ansi.TruncateANSI(seq+"abcd", 2, ansi.TruncateOptions{}), "ab", "")
	}
}

// "Under Ascii, Style.Truncate returns plain text without tail; Output.Truncate returns text with tail; no ANSI emitted."
func TestAscii(t *testing.T) {
	o, opts := out(termenv.Ascii, true), termenv.TruncateOptions{Tail: "."}
	if got := o.String("abcdef").Bold().Truncate(3, opts); got != "abc" {
		t.Errorf("Style.Truncate %q", got)
	}
	if got := o.Truncate("abcdef", 3, opts); got != "ab." {
		t.Errorf("Output.Truncate %q", got)
	}
}

func TestAsciiEmitsNoANSI(t *testing.T) {
	o, opts := out(termenv.Ascii, true), termenv.TruncateOptions{Tail: "."}
	for name, got := range map[string]string{
		"Style.Truncate":  o.String("\x1b[1mabcdef").Truncate(3, opts),
		"Output.Truncate": o.Truncate("\x1b[1mabcdef", 3, opts),
	} {
		if strings.Contains(got, "\x1b") {
			t.Errorf("%s emitted %q", name, got)
		}
	}
}

// "Add Truncate(width, tail, string) and truncate(width, string) template helpers"
func TestAsciiTemplateTruncate(t *testing.T) {
	o := out(termenv.Ascii, false)
	for _, src := range []string{`{{ Truncate 5 "." . }}`, `{{ truncate 5 . }}`} {
		if got := run(t, o, src, "abcdefgh"); !strings.HasPrefix(got, "ab") || utf8.RuneCountInString(got) > 5 {
			t.Errorf("%s gave %q", src, got)
		}
	}
}
