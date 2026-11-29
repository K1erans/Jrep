//go:build unix

package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// TestMain lets the test binary stand in for jrep as its own relay, and
// keeps every test off the real runtime folder. Only the relay tests
// turn the relay on.
func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == relayArg {
		os.Exit(relayMain(os.Args[2]))
	}
	run, err := os.MkdirTemp("", "jrep-run-")
	if err != nil {
		panic(err)
	}
	os.Setenv("XDG_RUNTIME_DIR", run)
	os.Setenv("JREP_NO_DAEMON", "1")
	code := m.Run()
	os.RemoveAll(run) // any relay still up sees its socket go and stops
	os.Exit(code)
}

// fakeTypeSafe answers like TypeSafe and records which connection each
// key's calls arrive on.
type fakeTypeSafe struct {
	*httptest.Server
	calls, conns atomic.Int32
	mu           sync.Mutex
	addrs        map[string]map[string]bool // Authorization -> remote addrs
	handler      func(w http.ResponseWriter, r *http.Request)
}

func newFakeTypeSafe(t *testing.T) *fakeTypeSafe {
	f := &fakeTypeSafe{addrs: map[string]map[string]bool{}}
	f.Server = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.calls.Add(1)
		f.mu.Lock()
		a := r.Header.Get("Authorization")
		if f.addrs[a] == nil {
			f.addrs[a] = map[string]bool{}
		}
		f.addrs[a][r.RemoteAddr] = true
		h := f.handler
		f.mu.Unlock()
		body, _ := io.ReadAll(r.Body)
		if h != nil {
			h(w, r)
			return
		}
		noul := 0.1
		if bytes.Contains(body, []byte("charge")) {
			noul = 0.9
		}
		fmt.Fprintf(w, `{"model":"jev-1.13.0","answers":{"q0":{"type":"noul","noul":%v}}}`, noul)
	}))
	f.Config.ConnState = func(_ net.Conn, s http.ConnState) {
		if s == http.StateNew {
			f.conns.Add(1)
		}
	}
	f.Start()
	t.Cleanup(f.Close)
	return f
}

// shortTempBase returns a temp directory short enough that unix domain socket
// paths stay under maxSocketPath (100 bytes), even when $TMPDIR is deep.
func shortTempBase() string {
	if d := os.TempDir(); len(d) <= 40 {
		return d
	}
	return "/tmp"
}

// relayEnvFor turns the relay on in a fresh runtime folder and points
// jrep at f. It returns the relay's socket path.
func relayEnvFor(t *testing.T, f *fakeTypeSafe) string {
	t.Helper()
	run, err := os.MkdirTemp(shortTempBase(), "jr-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		os.RemoveAll(run)
		time.Sleep(1200 * time.Millisecond) // the relay sees and stops
	})
	t.Setenv("XDG_RUNTIME_DIR", run)
	t.Setenv("JREP_NO_DAEMON", "")
	t.Setenv("TYPESAFE_API_KEY", "k")
	t.Setenv("TYPESAFE_BASE_URL", f.URL)
	t.Setenv("JREP_CACHE_DIR", t.TempDir())
	sock, err := relaySocket()
	if err != nil {
		t.Fatal(err)
	}
	return sock
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); !ok(); {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func exists(path string) bool { _, err := os.Stat(path); return err == nil }

// relayRunning reports whether a relay holds sock's lock.
func relayRunning(sock string) bool {
	f, err := os.OpenFile(sock+".lock", os.O_RDWR, 0)
	if err != nil {
		return false
	}
	defer f.Close()
	if syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		return true
	}
	syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	return false
}

// search runs the real app once with --no-cache, so every run calls Jev.
func search(t *testing.T, ctx context.Context) (code int, stdout, stderr string) {
	t.Helper()
	var out, errOut bytes.Buffer
	code = realApp(&out, &errOut).run(ctx, []string{"--no-cache", "retries failed payments"})
	return code, out.String(), errOut.String()
}

// retryOnly is a one-file project, so each search makes exactly one call:
// the fake speaks HTTP/1.1, where concurrent calls need a connection each.
var retryOnly = map[string]string{"src/billing/retry.go": billing["src/billing/retry.go"]}

const asking = "jrep: asking Jev about 1 chunk\n"

const wantRetry = "0.90  src/billing/retry.go:1-6  func RetryFailedPayment(id string) error\n"

func TestRelayCarriesLaterRunsOverOneConnection(t *testing.T) {
	project(t, retryOnly)
	f := newFakeTypeSafe(t)
	sock := relayEnvFor(t, f)

	// The first run finds no relay: it goes direct and starts one.
	code, out, errOut := search(t, context.Background())
	if code != exitMatch || out != wantRetry {
		t.Fatalf("exit %d, stdout %q, stderr %q", code, out, errOut)
	}
	waitFor(t, "the relay socket", func() bool { return exists(sock) })
	fi, err := os.Stat(sock)
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("socket %v, err %v; want mode 0600", fi.Mode(), err)
	}
	if di, _ := os.Stat(filepath.Dir(sock)); di.Mode().Perm() != 0o700 {
		t.Fatalf("socket folder mode %v, want 0700", di.Mode())
	}
	direct := f.conns.Load()

	// Later runs share the relay's one connection, whatever their output.
	for i := 0; i < 3; i++ {
		code, out, errOut := search(t, context.Background())
		if code != exitMatch || out != wantRetry || errOut != asking {
			t.Fatalf("run %d: exit %d, stdout %q, stderr %q", i, code, out, errOut)
		}
	}
	if got := f.conns.Load() - direct; got != 1 {
		t.Fatalf("3 relayed runs opened %d connections, want 1", got)
	}

	// Another key gets a connection of its own.
	t.Setenv("TYPESAFE_API_KEY", "k2")
	if code, _, errOut := search(t, context.Background()); code != exitMatch {
		t.Fatalf("exit %d, stderr %q", code, errOut)
	}
	f.mu.Lock()
	for addr := range f.addrs["Bearer k2"] {
		if f.addrs["Bearer k"][addr] {
			t.Errorf("keys k and k2 shared connection %s", addr)
		}
	}
	f.mu.Unlock()

	// Deleting the socket stops the relay; the next run goes direct and
	// starts a new one.
	os.Remove(sock)
	waitFor(t, "the relay to stop", func() bool { return !relayRunning(sock) })
	before := f.conns.Load()
	if code, out, _ := search(t, context.Background()); code != exitMatch || out != wantRetry {
		t.Fatalf("after deleting the socket: exit %d, stdout %q", code, out)
	}
	if f.conns.Load() == before {
		t.Fatal("run after deleting the socket didn't go direct")
	}
	waitFor(t, "a new relay", func() bool { return exists(sock) && relayRunning(sock) })
}

func TestStaleRelaySocketIsReplaced(t *testing.T) {
	project(t, retryOnly)
	f := newFakeTypeSafe(t)
	sock := relayEnvFor(t, f)
	// What a killed relay leaves: a socket file nobody listens on.
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	ln.(*net.UnixListener).SetUnlinkOnClose(false)
	ln.Close()

	if code, out, errOut := search(t, context.Background()); code != exitMatch || out != wantRetry || errOut != asking {
		t.Fatalf("exit %d, stdout %q, stderr %q", code, out, errOut)
	}
	waitFor(t, "a new relay", func() bool {
		c, err := net.Dial("unix", sock)
		if err == nil {
			c.Close()
		}
		return err == nil
	})
	before := f.conns.Load()
	search(t, context.Background())
	search(t, context.Background())
	if got := f.conns.Load() - before; got != 1 {
		t.Fatalf("2 runs through the new relay opened %d connections, want 1", got)
	}
}

func TestConcurrentRunsStartOneRelay(t *testing.T) {
	project(t, retryOnly)
	f := newFakeTypeSafe(t)
	sock := relayEnvFor(t, f)
	var wg sync.WaitGroup
	errs := make(chan string, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			// Each starts its own relay process; all but one give way.
			startRelay(sock)
			if code, out, errOut := search(t, context.Background()); code != exitMatch || out != wantRetry {
				errs <- fmt.Sprintf("exit %d, stdout %q, stderr %q", code, out, errOut)
			}
		}()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Error(e)
	}
	waitFor(t, "the relay", func() bool { return exists(sock) && relayRunning(sock) })
	before := f.conns.Load()
	var wg2 sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg2.Add(1)
		go func() { defer wg2.Done(); search(t, context.Background()) }()
	}
	wg2.Wait()
	// Four concurrent runs through one relay: HTTP/1.1 to this fake, so
	// up to one connection each.
	if got := f.conns.Load() - before; got > 4 {
		t.Fatalf("4 concurrent relayed runs opened %d connections", got)
	}
}

func TestCtrlCDuringARelayedSearchStopsTheCall(t *testing.T) {
	project(t, retryOnly)
	f := newFakeTypeSafe(t)
	sock := relayEnvFor(t, f)
	search(t, context.Background())
	waitFor(t, "the relay", func() bool { return exists(sock) && relayRunning(sock) })

	arrived, cancelled := make(chan struct{}, 8), make(chan struct{}, 8)
	f.mu.Lock()
	f.handler = func(w http.ResponseWriter, r *http.Request) {
		arrived <- struct{}{}
		select {
		case <-r.Context().Done():
			cancelled <- struct{}{}
		case <-time.After(10 * time.Second):
		}
	}
	f.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	type result struct {
		code     int
		out, err string
	}
	done := make(chan result, 1)
	go func() {
		code, out, errOut := search(t, ctx)
		done <- result{code, out, errOut}
	}()
	<-arrived
	cancel() // what Ctrl-C does via signal.NotifyContext
	r := <-done
	if r.code != exitError || r.out != "" || !strings.Contains(r.err, "context canceled") {
		t.Fatalf("exit %d, stdout %q, stderr %q", r.code, r.out, r.err)
	}
	select {
	case <-cancelled:
	case <-time.After(5 * time.Second):
		t.Fatal("the call kept running at TypeSafe after Ctrl-C")
	}
}

func TestRelayIsKeyedOnHowItConnectsNotOnCredentials(t *testing.T) {
	run, err := os.MkdirTemp(shortTempBase(), "jr-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(run) })
	t.Setenv("XDG_RUNTIME_DIR", run)
	base, err := relaySocket()
	if err != nil {
		t.Fatal(err)
	}
	for _, kv := range [][2]string{{"TYPESAFE_API_KEY", "other"}, {"TYPESAFE_BASE_URL", "http://x"}, {"JREP_CACHE_DIR", "/elsewhere"}, {"JREP_MAX_RPS", "5"}} {
		t.Setenv(kv[0], kv[1])
		if s, _ := relaySocket(); s != base {
			t.Errorf("%s changed the relay socket; it stays in each run", kv[0])
		}
	}
	for _, k := range []string{"HTTPS_PROXY", "SSL_CERT_FILE"} {
		t.Setenv(k, "/x")
		s, _ := relaySocket()
		if s == base {
			t.Errorf("%s didn't change the relay socket", k)
		}
		base = s
	}
}

func TestRelayFolderIsMadePrivate(t *testing.T) {
	run := t.TempDir()
	t.Setenv("XDG_RUNTIME_DIR", run)
	if err := os.Mkdir(filepath.Join(run, "jrep"), 0o755); err != nil {
		t.Fatal(err)
	}
	dir, err := relayDir()
	if err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(dir); fi.Mode().Perm() != 0o700 {
		t.Fatalf("mode %v, want 0700", fi.Mode())
	}
	// A symlink could point anywhere: refuse it.
	os.Remove(dir)
	os.Symlink(t.TempDir(), dir)
	if _, err := relayDir(); err == nil {
		t.Fatal("accepted a symlinked relay folder")
	}
}

func TestNoDaemonTurnsTheRelayOff(t *testing.T) {
	for v, off := range map[string]bool{"1": true, "yes": true, "": false, "0": false, "false": false} {
		t.Setenv("JREP_NO_DAEMON", v)
		if got := relayDialer() == nil; got != off {
			t.Errorf("JREP_NO_DAEMON=%q: off %v, want %v", v, got, off)
		}
	}
}

func TestRelayThatCantStartLeavesSearchesWorking(t *testing.T) {
	project(t, retryOnly)
	f := newFakeTypeSafe(t)
	relayEnvFor(t, f)
	// A runtime folder that can't hold a socket.
	t.Setenv("XDG_RUNTIME_DIR", "/proc/self")
	t.Setenv("HOME", "/proc/self")
	t.Setenv("XDG_CACHE_HOME", "/proc/self")
	for i := 0; i < 2; i++ {
		if code, out, errOut := search(t, context.Background()); code != exitMatch || out != wantRetry || errOut != asking {
			t.Fatalf("exit %d, stdout %q, stderr %q", code, out, errOut)
		}
	}
}
