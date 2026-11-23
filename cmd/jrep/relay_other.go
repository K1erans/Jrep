//go:build !unix

package main

import (
	"context"
	"net"
)

const relayArg = "--internal-relay"

// The relay needs unix sockets and flock; elsewhere every run goes direct.
func relayDialer() func(context.Context) (net.Conn, error) { return nil }

func relayMain(string) int { return 1 }
