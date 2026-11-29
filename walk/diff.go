package walk

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
)

// LineRange is a 1-based inclusive line span [Start, End] in a file.
type LineRange struct {
	Start, End int
}

// DiffScope records the files and line ranges touched by a git diff.
type DiffScope struct {
	// Files maps repo-relative slash paths to changed 1-based line ranges.
	// A nil slice for a present key means the entire file is in scope (for
	// example an untracked, newly added, or renamed file).
	Files map[string][]LineRange
}

// HasFile reports whether rel (a repo-relative slash path) is in the diff.
func (d *DiffScope) HasFile(rel string) bool {
	if d == nil {
		return true
	}
	_, ok := d.Files[rel]
	return ok
}

// Overlaps reports whether the 1-based line range [start, end] in rel touches
// any changed hunk in the diff.
func (d *DiffScope) Overlaps(rel string, start, end int) bool {
	if d == nil {
		return true
	}
	ranges, ok := d.Files[rel]
	if !ok {
		return false
	}
	if len(ranges) == 0 {
		return true
	}
	for _, r := range ranges {
		if start <= r.End && end >= r.Start {
			return true
		}
	}
	return false
}

// Diff computes the files and line ranges changed in the git repository
// containing dir.
//
// When base is empty, it compares HEAD to the working tree (staged and
// unstaged edits) plus untracked non-ignored files.
// When base is a ref (such as "main" or "HEAD~1"), it resolves the merge-base
// with HEAD (falling back to base itself) and diffs that against the working
// tree, plus untracked non-ignored files.
// When base contains ".." (such as "main..HEAD" or "HEAD~2..HEAD"), it diffs
// that explicit git range directly without untracked files.
func Diff(dir, base string) (*DiffScope, error) {
	if dir == "" {
		dir = "."
	}
	root := gitTop(dir)
	if root == "" {
		return nil, errors.New("diff requires a git repository")
	}

	includeUntracked := true
	var diffArgs []string
	switch {
	case base == "":
		if gitHasHead(root) {
			diffArgs = []string{"-c", "core.quotepath=false", "diff", "--no-color", "-U0", "--no-ext-diff", "HEAD"}
		} else {
			// Unborn repo (no commits yet): every tracked + untracked file is in scope.
			return diffAllFiles(root)
		}
	case strings.Contains(base, ".."):
		includeUntracked = false
		diffArgs = []string{"-c", "core.quotepath=false", "diff", "--no-color", "-U0", "--no-ext-diff", base}
	default:
		ref := base
		if mb, err := gitMergeBase(root, base); err == nil && mb != "" {
			ref = mb
		}
		diffArgs = []string{"-c", "core.quotepath=false", "diff", "--no-color", "-U0", "--no-ext-diff", ref}
	}

	out, err := runGit(root, diffArgs...)
	if err != nil {
		return nil, fmt.Errorf("git diff: %w", err)
	}
	scope := parseUnifiedDiff(out)

	if includeUntracked {
		untracked, err := runGit(root, "-c", "core.quotepath=false", "ls-files", "-z", "--others", "--exclude-standard")
		if err != nil {
			return nil, fmt.Errorf("git ls-files untracked: %w", err)
		}
		for _, raw := range bytes.Split(untracked, []byte{0}) {
			if len(raw) == 0 {
				continue
			}
			rel := string(raw)
			if _, exists := scope.Files[rel]; !exists {
				scope.Files[rel] = nil
			}
		}
	}
	return scope, nil
}

func diffAllFiles(root string) (*DiffScope, error) {
	out, err := runGit(root, "-c", "core.quotepath=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	if err != nil {
		return nil, fmt.Errorf("git ls-files: %w", err)
	}
	scope := &DiffScope{Files: map[string][]LineRange{}}
	for _, raw := range bytes.Split(out, []byte{0}) {
		if len(raw) == 0 {
			continue
		}
		scope.Files[string(raw)] = nil
	}
	return scope, nil
}

func gitHasHead(root string) bool {
	cmd := exec.Command("git", "rev-parse", "--verify", "--quiet", "HEAD")
	cmd.Dir = root
	return cmd.Run() == nil
}

func gitMergeBase(root, base string) (string, error) {
	out, err := runGit(root, "merge-base", base, "HEAD")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

func runGit(dir string, args ...string) ([]byte, error) {
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg != "" {
			return nil, fmt.Errorf("%s", msg)
		}
		return nil, err
	}
	return stdout.Bytes(), nil
}

// parseUnifiedDiff extracts changed file paths and 1-based new-file line ranges
// from `git diff -U0` output.
func parseUnifiedDiff(diff []byte) *DiffScope {
	scope := &DiffScope{Files: map[string][]LineRange{}}
	var curFile string
	var isNew, isRenamed, isDeleted bool
	var hasHunk bool

	flush := func() {
		if curFile == "" || isDeleted {
			return
		}
		if isNew || (isRenamed && !hasHunk) {
			scope.Files[curFile] = nil
		}
	}

	for _, rawLine := range bytes.Split(diff, []byte{'\n'}) {
		line := strings.TrimSuffix(string(rawLine), "\r")
		switch {
		case strings.HasPrefix(line, "diff --git "):
			flush()
			curFile = ""
			isNew = false
			isRenamed = false
			isDeleted = false
			hasHunk = false
		case strings.HasPrefix(line, "new file mode "):
			isNew = true
		case strings.HasPrefix(line, "deleted file mode "):
			isDeleted = true
		case strings.HasPrefix(line, "rename to "):
			isRenamed = true
			curFile = strings.TrimPrefix(line, "rename to ")
		case strings.HasPrefix(line, "+++ "):
			p := strings.TrimPrefix(line, "+++ ")
			if p == "/dev/null" {
				isDeleted = true
				curFile = ""
			} else if strings.HasPrefix(p, "b/") {
				curFile = strings.TrimPrefix(p, "b/")
			} else {
				curFile = p
			}
		case strings.HasPrefix(line, "@@ "):
			if curFile == "" || isDeleted || isNew {
				continue
			}
			if r, ok := parseHunkHeader(line); ok {
				hasHunk = true
				scope.Files[curFile] = append(scope.Files[curFile], r)
			}
		}
	}
	flush()
	return scope
}

// parseHunkHeader parses `@@ -a[,b] +c[,d] @@` and returns the 1-based inclusive
// line range in the new file. Pure deletions (d == 0) cover the line where the
// deletion occurred ([max(1, c), c+1]) so the enclosing function is checked.
func parseHunkHeader(line string) (LineRange, bool) {
	plus := strings.Index(line, " +")
	if plus < 0 {
		return LineRange{}, false
	}
	rest := line[plus+2:]
	end := strings.IndexAny(rest, " \t")
	if end >= 0 {
		rest = rest[:end]
	}
	startStr, countStr, hasCount := strings.Cut(rest, ",")
	start, err := strconv.Atoi(startStr)
	if err != nil {
		return LineRange{}, false
	}
	count := 1
	if hasCount {
		count, err = strconv.Atoi(countStr)
		if err != nil {
			return LineRange{}, false
		}
	}
	if count == 0 {
		if start < 1 {
			return LineRange{Start: 1, End: 1}, true
		}
		return LineRange{Start: start, End: start + 1}, true
	}
	return LineRange{Start: start, End: start + count - 1}, true
}
