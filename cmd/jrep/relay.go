//go:build unix

package main

// The relay is a small background process that holds jrep's connections
// to TypeSafe open between runs, so a search doesn't start with a fresh
// TCP and TLS handshake (two round trips). Only the connections live
// there: each run still walks, splits, caches, rate-limits and prints by
// itself, and sends its API key with every call. See jev.ServeRelay.
//
// A run that finds no relay starts one in the background and goes direct
// itself, so the first run pays nothing extra and later runs reuse the
// relay's connections. Anything that goes wrong with the relay sends the
// run direct, as if it didn't exist. JREP_NO_DAEMON=1 turns it off.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/K1erans/Jrep/jev"
)

// relayArg is the hidden first argument that runs jrep as the relay.
const relayArg = "--internal-relay"

// relayIdle is how long the relay stays up with no calls. The relay pings
// its idle connections, and TypeSafe's edge (Cloudflare) kept a pinged
// connection open through 8 idle minutes; an unpinged one closed within 4-8.
const relayIdle = 10 * time.Minute

// maxSocketPath leaves room under the OS limit (104 bytes on macOS).
const maxSocketPath = 100

// relayEnv are the variables that change how the relay itself connects,
// so runs that differ in them use different relays. The API key, base URL,
// rate limits and cache folder don't: they stay in each run.
var relayEnv = []string{
	"HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy",
	"SSL_CERT_FILE", "SSL_CERT_DIR", "GODEBUG",
}

// relayOff reports whether JREP_NO_DAEMON turns the relay off.
func relayOff() bool {
	v := os.Getenv("JREP_NO_DAEMON")
	return v != "" && v != "0" && !strings.EqualFold(v, "false")
}

// relayDialer returns a dialer for jev.HTTPOptions.Relay, or nil when the
// relay is off. The socket is found on the first dial, so a search
// answered from the cache touches nothing.
func relayDialer() func(context.Context) (net.Conn, error) {
	if relayOff() {
		return nil
	}
	var (
		find  sync.Once
		sock  string
		spawn sync.Once
	)
	return func(ctx context.Context) (net.Conn, error) {
		find.Do(func() { sock, _ = relaySocket() })
		if sock == "" {
			return nil, errors.New("no private folder for the relay socket")
		}
		var d net.Dialer
		c, err := d.DialContext(ctx, "unix", sock)
		if err != nil {
			// Start one for later runs; this one goes direct.
			spawn.Do(func() { startRelay(sock) })
		}
		return c, err
	}
}

// relaySocket is the relay's socket path for this binary and environment.
func relaySocket() (string, error) {
	dir, err := relayDir()
	if err != nil {
		return "", err
	}
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	st, err := os.Stat(exe)
	if err != nil {
		return "", err
	}
	// A rebuilt or upgraded jrep gets a relay of its own.
	h := sha256.New()
	fmt.Fprintf(h, "%s\x00%d\x00%d\x00%d", exe, st.Size(), st.ModTime().UnixNano(), os.Getuid())
	for _, k := range relayEnv {
		v, ok := os.LookupEnv(k)
		fmt.Fprintf(h, "\x00%s=%t:%s", k, ok, v)
	}
	sock := filepath.Join(dir, "relay-"+hex.EncodeToString(h.Sum(nil))[:16]+".sock")
	if len(sock) > maxSocketPath {
		return "", fmt.Errorf("relay socket path too long: %s", sock)
	}
	return sock, nil
}

// relayDir is a folder only this user can open: jrep under
// $XDG_RUNTIME_DIR, else relay in jrep's folder of the user cache folder.
func relayDir() (string, error) {
	var dir string
	if x := os.Getenv("XDG_RUNTIME_DIR"); filepath.IsAbs(x) {
		dir = filepath.Join(x, "jrep")
	} else {
		base, err := os.UserCacheDir()
		if err != nil {
			return "", err
		}
		dir = filepath.Join(base, "jrep", "relay")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	fi, err := os.Lstat(dir)
	if err != nil {
		return "", err
	}
	if !fi.IsDir() {
		return "", fmt.Errorf("%s is not a folder", dir)
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); !ok || int(st.Uid) != os.Getuid() {
		return "", fmt.Errorf("%s belongs to another user", dir)
	}
	if fi.Mode().Perm()&0o077 != 0 {
		if err := os.Chmod(dir, 0o700); err != nil {
			return "", err
		}
	}
	return dir, nil
}

// startRelay starts a relay on sock in the background, detached from this
// run's terminal, session and output, and doesn't wait for it.
func startRelay(sock string) {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	cmd := exec.Command(exe, relayArg, sock)
	cmd.Dir = "/"
	// The relay never needs the key: every call carries its own.
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "TYPESAFE_API_KEY=") {
			cmd.Env = append(cmd.Env, kv)
		}
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if cmd.Start() == nil {
		cmd.Process.Release()
	}
}

// relayMain runs the relay on sock until it has been idle for relayIdle,
// its socket is deleted or replaced, or it gets SIGTERM.
func relayMain(sock string) int {
	signal.Ignore(syscall.SIGHUP, syscall.SIGINT)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM)
	defer stop()
	syscall.Umask(0o077)

	// One relay per socket. A relay that is shutting down still holds the
	// lock, so wait a little for it rather than give up.
	lock, err := os.OpenFile(sock+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return 1
	}
	defer lock.Close()
	for deadline := time.Now().Add(5 * time.Second); ; {
		err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			break
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) || time.Now().After(deadline) {
			return 0
		}
		time.Sleep(50 * time.Millisecond)
	}

	// Holding the lock, any socket there is a dead relay's.
	// Create the socket with 0600 from birth (umask 0177) so there is no
	// window between Listen and Chmod where it is 0700.
	os.Remove(sock)
	prevMask := syscall.Umask(0o177)
	ln, err := net.Listen("unix", sock)
	syscall.Umask(prevMask)
	if err != nil {
		return 1
	}
	ul := ln.(*net.UnixListener)
	ul.SetUnlinkOnClose(false)
	os.Chmod(sock, 0o600)
	mine, err := os.Stat(sock)
	if err != nil {
		ln.Close()
		return 1
	}
	removeIfMine := func() {
		if fi, err := os.Stat(sock); err == nil && os.SameFile(fi, mine) {
			os.Remove(sock)
		}
	}
	defer removeIfMine()

	// Deleting the socket is the way to stop a relay by hand.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		t := time.NewTicker(time.Second)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if fi, err := os.Stat(sock); err != nil || !os.SameFile(fi, mine) {
					cancel()
					return
				}
			}
		}
	}()
	if err := jev.ServeRelay(ctx, ln, jev.RelayOptions{IdleTimeout: relayIdle}); err != nil {
		return 1
	}
	return 0
}
