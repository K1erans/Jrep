package walk

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMatchGlob(t *testing.T) {
	cases := []struct {
		pat  string
		rel  string
		want bool
	}{
		{"*.go", "main.go", true},
		{"*.go", "src/billing/retry.go", true},
		{"*.go", "src/billing/retry.ts", false},
		{"src/billing/**", "src/billing/retry.go", true},
		{"src/billing/**", "src/billing/sub/deep.go", true},
		{"src/billing/**", "src/mail/send.go", false},
		{"src/billing/", "src/billing/retry.go", true},
		{"**/generated/**", "a/b/generated/c/d.go", true},
		{"**/generated/**", "generated/d.go", true},
		{"**/generated/**", "src/gen/d.go", false},
		{"src/**/*.ts", "src/a.ts", true},
		{"src/**/*.ts", "src/a/b/c.ts", true},
		{"src/**/*.ts", "src/a/b/c.go", false},
		{"./src/billing/*.go", "src/billing/retry.go", true},
		{"src/billing/*.go", "src/billing/sub/retry.go", false},
		{"*_mock.go", "pkg/pay/client_mock.go", true},
	}
	for _, tc := range cases {
		got, err := MatchGlob(tc.pat, tc.rel)
		if err != nil {
			t.Errorf("MatchGlob(%q, %q) unexpected error: %v", tc.pat, tc.rel, err)
			continue
		}
		if got != tc.want {
			t.Errorf("MatchGlob(%q, %q) = %v, want %v", tc.pat, tc.rel, got, tc.want)
		}
	}

	if _, err := MatchGlob("[unclosed", "a.go"); err == nil {
		t.Error("expected error for malformed glob")
	}
	if _, err := MatchGlob("   ", "a.go"); err == nil {
		t.Error("expected error for empty glob")
	}
}

func TestWalkIncludeExclude(t *testing.T) {
	dir := t.TempDir()
	files := map[string]string{
		"src/billing/retry.go": "package billing\nfunc Retry() {}\n",
		"src/billing/mock.go":  "package billing\nfunc Mock() {}\n",
		"src/mail/send.go":     "package mail\nfunc Send() {}\n",
		"src/mail/send.ts":     "export function send() {}\n",
	}
	for rel, body := range files {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	t.Chdir(dir)

	res, err := Walk([]string{"."}, Options{
		Include: []string{"src/**"},
		Exclude: []string{"src/billing/**", "*.ts"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Files) != 1 || res.Files[0].Rel != "src/mail/send.go" {
		t.Fatalf("got files %+v, want only src/mail/send.go", res.Files)
	}
}
