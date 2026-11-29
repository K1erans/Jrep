package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/K1erans/Jrep/jev/jevtest"
)

func TestRulesCLILifecycleAndCheck(t *testing.T) {
	project(t, map[string]string{
		"src/billing/retry.go": "package billing\n\nfunc RetryFailedPayment(id string) error {\n\treturn charge(id)\n}\n",
		"src/orders/pay.go":    "package orders\n\n// comment mentions smtp only\nfunc Checkout(id string) error {\n\treturn charge(id)\n}\n",
		"src/mail/send.go":     "package mail\n\nfunc SendReceipt(to string) error {\n\treturn smtp(to)\n}\n",
	})
	h := newHarness(&jevtest.Fake{Score: jevtest.Contains(map[string]string{
		"calls charge": "charge",
		"sends email":  "smtp",
	})})

	// 1. Add rules via CLI (creates .jrep.yaml automatically).
	if code := h.run("rules", "add", "payments-only-in-billing", "calls charge",
		"--paths", "src/**", "--exclude", "src/billing/**",
		"--description", "Route payments through src/billing",
		"--severity", "error", "--tag", "arch"); code != exitMatch {
		t.Fatalf("rules add 1 failed (%d): %s", code, h.errOut.String())
	}
	if code := h.run("rules", "add", "sends-email", "sends email",
		"--severity", "warning", "--tag", "comms", "--strip-comments"); code != exitMatch {
		t.Fatalf("rules add 2 failed (%d): %s", code, h.errOut.String())
	}

	// 2. Validate & list.
	if code := h.run("rules", "validate"); code != exitMatch || !strings.Contains(h.out.String(), "2 rules") {
		t.Fatalf("rules validate: code=%d out=%q err=%q", code, h.out.String(), h.errOut.String())
	}
	if code := h.run("rules", "list"); code != exitMatch || !strings.Contains(h.out.String(), "payments-only-in-billing") || !strings.Contains(h.out.String(), "sends-email") {
		t.Fatalf("rules list: code=%d out=%q err=%q", code, h.out.String(), h.errOut.String())
	}

	// 3. Check exits 1 because payments-only-in-billing (error) matches src/orders/pay.go.
	code := h.run("check")
	if code != exitNoMatch {
		t.Fatalf("check expected exit 1 (violations), got %d; out=%q err=%q", code, h.out.String(), h.errOut.String())
	}
	out := h.out.String()
	if !strings.Contains(out, "[error] payments-only-in-billing") || !strings.Contains(out, "src/orders/pay.go") {
		t.Fatalf("expected error finding in src/orders/pay.go, got:\n%s", out)
	}
	if strings.Contains(out, "src/billing/retry.go") {
		t.Fatalf("src/billing/retry.go should be excluded:\n%s", out)
	}
	// sends-email had --strip-comments, so src/orders/pay.go's comment must not match; only src/mail/send.go matches.
	if !strings.Contains(out, "[warning] sends-email") || !strings.Contains(out, "src/mail/send.go") {
		t.Fatalf("expected warning finding in src/mail/send.go, got:\n%s", out)
	}

	// 4. Tag filter to warning-only rule passes at default --fail-on error, fails at --fail-on warning.
	if code := h.run("check", "--tag", "comms"); code != exitMatch {
		t.Fatalf("warning-only check should exit 0 at --fail-on error, got %d; out=%q", code, h.out.String())
	}
	if code := h.run("check", "--tag", "comms", "--fail-on", "warning"); code != exitNoMatch {
		t.Fatalf("warning-only check should exit 1 at --fail-on warning, got %d; out=%q", code, h.out.String())
	}

	// 5. JSON output produces valid JSON lines.
	if code := h.run("check", "--json", "--rule", "payments-only-in-billing"); code != exitNoMatch {
		t.Fatalf("check --json code=%d err=%q", code, h.errOut.String())
	}
	var item map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(h.out.String())), &item); err != nil {
		t.Fatalf("invalid json %q: %v", h.out.String(), err)
	}
	if item["rule"] != "payments-only-in-billing" || item["severity"] != "error" {
		t.Fatalf("unexpected json item: %+v", item)
	}

	// 6. Remove the error rule; check now exits 0.
	if code := h.run("rules", "rm", "payments-only-in-billing"); code != exitMatch {
		t.Fatalf("rules rm failed (%d): %s", code, h.errOut.String())
	}
	if code := h.run("check"); code != exitMatch {
		t.Fatalf("check after removing error rule should exit 0, got %d; out=%q", code, h.out.String())
	}
}

func TestRulesInitCreatesValidFile(t *testing.T) {
	project(t, billing)
	h := newHarness(scorer())
	if code := h.run("rules", "init"); code != exitMatch {
		t.Fatalf("rules init failed (%d): %s", code, h.errOut.String())
	}
	if code := h.run("rules", "validate"); code != exitMatch {
		t.Fatalf("starter .jrep.yaml failed validate (%d): %s", code, h.errOut.String())
	}
	// Second init without --force fails.
	if code := h.run("rules", "init"); code != exitError {
		t.Fatalf("second rules init should fail without --force, got %d", code)
	}
}

func TestSearchFlagsIncludeExcludeStripCommentsAndDiff(t *testing.T) {
	dir := t.TempDir()
	runGit := func(args ...string) {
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
	write := func(rel, body string) {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	runGit("init", "-b", "main")
	write("src/billing/retry.go", "package billing\n\nfunc Retry(id string) {\n\tcharge(id)\n}\n")
	write("src/mail/send.go", "package mail\n\n// charge mentioned only in comment\nfunc Send(to string) {\n\tsmtp(to)\n}\n")
	runGit("add", ".")
	runGit("commit", "-m", "init")

	// Modify only src/mail/send.go in working tree.
	write("src/mail/send.go", "package mail\n\n// charge mentioned only in comment\nfunc Send(to string) {\n\tsmtp(to)\n\tsmtp(to)\n}\n")
	t.Chdir(dir)

	h := newHarness(scorer())

	// --exclude drops billing; --strip-comments hides the comment in mail -> no match.
	if code := h.run("retries failed payments", "--exclude", "src/billing/**", "--strip-comments"); code != exitNoMatch {
		t.Fatalf("expected no match with exclude+strip-comments, got %d: %s", code, h.out.String())
	}

	// --diff only searches changed src/mail/send.go -> matches "sends email", not "retries failed payments" (with --strip-comments).
	if code := h.run("sends email", "--diff"); code != exitMatch || !strings.Contains(h.out.String(), "src/mail/send.go") {
		t.Fatalf("expected --diff match in send.go, got code=%d out=%q err=%q", code, h.out.String(), h.errOut.String())
	}
	if code := h.run("retries failed payments", "--diff", "--strip-comments"); code != exitNoMatch {
		t.Fatalf("expected no match on diff+strip-comments, got code=%d out=%q", code, h.out.String())
	}
}
