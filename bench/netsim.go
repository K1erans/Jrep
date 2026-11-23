package main

// Network simulation for the fake Jev: HTTPS with HTTP/2 like the real
// API, a round-trip delay on each new connection, and jrep's relay helper
// on or off. Localhost hides handshake cost; this puts it back.
//
//	go run ./bench -tls -rtt 85ms            # every run pays its own handshake
//	go run ./bench -tls -rtt 85ms -daemon    # runs share jrep's relay

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"flag"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
)

var (
	useTLS = flag.Bool("tls", false, "serve fake Jev over HTTPS (HTTP/2) with a self-signed certificate, trusted by jrep through SSL_CERT_FILE")
	rtt    = flag.Duration("rtt", 0, "simulated network round trip: a new connection's first reply waits 1 RTT for TCP, plus 1 for TLS with -tls")
	daemon = flag.Bool("daemon", false, "let jrep use its relay helper (otherwise runs get JREP_NO_DAEMON=1)")
)

// handshakes counts completed TLS handshakes with the fake Jev.
var handshakes atomic.Int64

// rttConn delays its first write, the server's first reply on a new
// connection, by the handshake round trips a real network would cost.
type rttConn struct {
	net.Conn
	d    time.Duration
	once sync.Once
}

func (c *rttConn) Write(p []byte) (int, error) {
	c.once.Do(func() { time.Sleep(c.d) })
	return c.Conn.Write(p)
}

type rttListener struct {
	net.Listener
	d time.Duration
}

func (l rttListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return &rttConn{Conn: conn, d: l.d}, nil
}

// fakeListener wraps ln for -rtt and -tls, counting raw bytes (TLS
// records included) and connections. It returns the URL scheme and any
// environment jrep needs to trust the server.
func fakeListener(ln net.Listener, c *counters, tmp string) (net.Listener, string, []string) {
	l := net.Listener(countListener{ln, c})
	handshakeRTTs := 1 // TCP
	if *useTLS {
		handshakeRTTs = 2 // TCP, then TLS 1.3
	}
	if *rtt > 0 {
		l = rttListener{l, *rtt * time.Duration(handshakeRTTs)}
	}
	if !*useTLS {
		return l, "http", nil
	}
	cert, pemPath := selfSigned(tmp)
	cfg := &tls.Config{
		Certificates: []tls.Certificate{cert},
		NextProtos:   []string{"h2", "http/1.1"},
		VerifyConnection: func(tls.ConnectionState) error {
			handshakes.Add(1)
			return nil
		},
	}
	return tls.NewListener(l, cfg), "https", []string{"SSL_CERT_FILE=" + pemPath}
}

// daemonEnv is the environment that turns jrep's relay on or off. With it
// on, relays live in a runtime folder inside tmp, and stop once the bench
// deletes tmp.
func daemonEnv(tmp string) []string {
	if !*daemon {
		return []string{"JREP_NO_DAEMON=1"}
	}
	run := filepath.Join(tmp, "run")
	must(os.MkdirAll(run, 0o700))
	return []string{"XDG_RUNTIME_DIR=" + run}
}

// selfSigned makes a certificate for 127.0.0.1 and writes it as PEM.
func selfSigned(tmp string) (tls.Certificate, string) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	must(err)
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "jrep bench"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1")},
		DNSNames:              []string{"localhost"},
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	must(err)
	p := filepath.Join(tmp, "cert.pem")
	must(os.WriteFile(p, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o644))
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, p
}
