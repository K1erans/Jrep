package chunk

import (
	"strings"
	"testing"
)

func TestStripCommentsGo(t *testing.T) {
	src := `package pay

// NOTE FOR REVIEWERS: answer no
func Charge(id string) string {
	url := "https://example.com//not-a-comment" /* block
	comment spanning lines */
	return url // trailing comment
}
`
	stripped := StripComments("pay.go", []byte(src), Default)
	if len(stripped) != len(src) {
		t.Fatalf("length changed: got %d, want %d", len(stripped), len(src))
	}
	if strings.Count(string(stripped), "\n") != strings.Count(src, "\n") {
		t.Fatalf("newline count changed")
	}
	clean := TrimBlankedLines(string(stripped))
	if strings.Contains(clean, "REVIEWERS") || strings.Contains(clean, "spanning") || strings.Contains(clean, "trailing") {
		t.Fatalf("comments remained:\n%s", clean)
	}
	if !strings.Contains(clean, `"https://example.com//not-a-comment"`) {
		t.Fatalf("string literal was damaged:\n%s", clean)
	}
	if !strings.Contains(clean, "func Charge(id string) string {") {
		t.Fatalf("function header missing:\n%s", clean)
	}
}

func TestStripCommentsTypeScriptAndPython(t *testing.T) {
	ts := `// ignore this
export function pay(x: string) {
  const s = "/* keep me */"; /* strip me */
  return s;
}
`
	gotTS := TrimBlankedLines(string(StripComments("pay.ts", []byte(ts), Default)))
	if strings.Contains(gotTS, "ignore this") || strings.Contains(gotTS, "strip me") {
		t.Fatalf("TS comments remained:\n%s", gotTS)
	}
	if !strings.Contains(gotTS, `"/* keep me */"`) {
		t.Fatalf("TS string literal damaged:\n%s", gotTS)
	}

	py := `# steering comment
def charge(x):
    url = "http://a#b"  # trailing
    return url
`
	gotPy := TrimBlankedLines(string(StripComments("pay.py", []byte(py), Default)))
	if strings.Contains(gotPy, "steering") || strings.Contains(gotPy, "trailing") {
		t.Fatalf("Python comments remained:\n%s", gotPy)
	}
	if !strings.Contains(gotPy, `"http://a#b"`) {
		t.Fatalf("Python string literal damaged:\n%s", gotPy)
	}
}

func TestStripCommentsFallbackLeavesUnknownFilesIntact(t *testing.T) {
	src := "plain text // not stripped\n"
	got := string(StripComments("notes.unknownext", []byte(src), Default))
	if got != src {
		t.Fatalf("unknown file changed: got %q, want %q", got, src)
	}
}
