package walk

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseUnifiedDiff(t *testing.T) {
	raw := `diff --git a/src/a.go b/src/a.go
index 1111111..2222222 100644
--- a/src/a.go
+++ b/src/a.go
@@ -5,2 +5,4 @@ func A() {
+line5
+line6
+line7
+line8
@@ -20,3 +22,0 @@ func B() {
-deleted1
-deleted2
-deleted3
diff --git a/src/new.go b/src/new.go
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.go
@@ -0,0 +1,5 @@
+package src
diff --git a/src/gone.go b/src/gone.go
deleted file mode 100644
index 4444444..0000000
--- a/src/gone.go
+++ /dev/null
@@ -1,3 +0,0 @@
-package src
diff --git a/src/old.go b/src/moved.go
similarity index 100%
rename from src/old.go
rename to src/moved.go
`
	s := parseUnifiedDiff([]byte(raw))
	if !s.HasFile("src/a.go") || !s.HasFile("src/new.go") || !s.HasFile("src/moved.go") {
		t.Fatalf("unexpected files: %+v", s.Files)
	}
	if s.HasFile("src/gone.go") {
		t.Fatalf("deleted file should not be in scope: %+v", s.Files)
	}
	if !s.Overlaps("src/a.go", 1, 5) || !s.Overlaps("src/a.go", 8, 12) {
		t.Error("expected overlap with added hunk 5-8")
	}
	if s.Overlaps("src/a.go", 9, 20) {
		t.Error("lines 9-20 should not overlap")
	}
	if !s.Overlaps("src/a.go", 18, 25) {
		t.Error("pure deletion at line 22 should overlap enclosing function 18-25")
	}
	if !s.Overlaps("src/new.go", 99, 100) {
		t.Error("new file should overlap any range")
	}
	if !s.Overlaps("src/moved.go", 1, 10) {
		t.Error("pure rename should overlap any range")
	}
}

func gitRun(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=test", "GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=test", "GIT_COMMITTER_EMAIL=test@example.com",
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func TestDiffWorkingTreeAndBase(t *testing.T) {
	dir := t.TempDir()
	gitRun(t, dir, "init", "-b", "main")
	write := func(rel, content string) {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("a.go", "package p\n\nfunc First() {\n\tprintln(1)\n}\n\nfunc Second() {\n\tprintln(2)\n}\n")
	write("b.go", "package p\n\nfunc Untouched() {}\n")
	gitRun(t, dir, "add", ".")
	gitRun(t, dir, "commit", "-m", "init")

	// Branch commit edits Second() in a.go; working tree adds untracked c.go.
	gitRun(t, dir, "checkout", "-b", "feat")
	write("a.go", "package p\n\nfunc First() {\n\tprintln(1)\n}\n\nfunc Second() {\n\tprintln(200)\n}\n")
	gitRun(t, dir, "add", "a.go")
	gitRun(t, dir, "commit", "-m", "edit second")
	write("c.go", "package p\n\nfunc BrandNew() {}\n")

	// Diff against HEAD sees only untracked c.go.
	headScope, err := Diff(dir, "")
	if err != nil {
		t.Fatal(err)
	}
	if headScope.HasFile("a.go") || headScope.HasFile("b.go") || !headScope.HasFile("c.go") {
		t.Fatalf("HEAD diff got %+v, want only c.go", headScope.Files)
	}

	// Diff against main sees a.go (only Second lines 7-9) and untracked c.go, not b.go.
	mainScope, err := Diff(dir, "main")
	if err != nil {
		t.Fatal(err)
	}
	if !mainScope.HasFile("a.go") || !mainScope.HasFile("c.go") || mainScope.HasFile("b.go") {
		t.Fatalf("main diff got %+v, want a.go and c.go", mainScope.Files)
	}
	if mainScope.Overlaps("a.go", 3, 5) {
		t.Errorf("First() lines 3-5 should not overlap diff: %+v", mainScope.Files["a.go"])
	}
	if !mainScope.Overlaps("a.go", 7, 9) {
		t.Errorf("Second() lines 7-9 should overlap diff: %+v", mainScope.Files["a.go"])
	}

	// Explicit range main..HEAD excludes untracked c.go.
	rangeScope, err := Diff(dir, "main..HEAD")
	if err != nil {
		t.Fatal(err)
	}
	if !rangeScope.HasFile("a.go") || rangeScope.HasFile("c.go") {
		t.Fatalf("main..HEAD diff got %+v, want only a.go", rangeScope.Files)
	}

	// Walk with Diff skips b.go completely.
	t.Chdir(dir)
	res, err := Walk([]string{"."}, Options{Diff: mainScope})
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, f := range res.Files {
		got = append(got, f.Rel)
	}
	if strings.Join(got, ",") != "a.go,c.go" {
		t.Fatalf("Walk with Diff got %v, want [a.go c.go]", got)
	}
}
