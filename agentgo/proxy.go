package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"log"
	"net"
	"os"
	"strconv"
	"strings"
	"time"
)

// Optional mTLS transport for a single local MySQL endpoint. No SQL or credentials in the task queue.
func proxyTarget(list []*endpoints, requested string) (string, string, error) {
	var network, address string
	for _, ep := range list {
		match := ep.sockets[requested]
		for _, port := range ep.hosts {
			if strconv.Itoa(port) == requested {
				match = true
			}
		}
		if !match {
			continue
		}
		if address != "" {
			return "", "", errors.New("ambiguous endpoint")
		}
		if ep.sockets[requested] {
			network, address = "unix", requested
			continue
		}
		if sockets := keys(ep.sockets); len(sockets) > 0 {
			network, address = "unix", sockets[0]
			continue
		}
		for _, addr := range keys(ep.hosts) {
			if strconv.Itoa(ep.hosts[addr]) == requested {
				network, address = "tcp", addr
				break
			}
		}
	}
	if address == "" {
		return "", "", errors.New("unknown endpoint")
	}
	return network, address, nil
}

func proxyStream(ctx context.Context, c net.Conn) {
	defer c.Close()
	c.SetDeadline(time.Now().Add(6 * time.Second))
	line := make([]byte, 0, 256)
	for len(line) < 256 {
		var b [1]byte
		if _, err := io.ReadFull(c, b[:]); err != nil {
			return
		}
		if b[0] == '\n' {
			break
		}
		line = append(line, b[0])
	}
	if len(line) == 0 || len(line) == 256 || strings.ContainsRune(string(line), 0) {
		return
	}
	find, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	list, err := discover(find)
	if err != nil {
		return
	}
	network, address, err := proxyTarget(list, string(line))
	if err != nil {
		return
	}
	local, err := (&net.Dialer{}).DialContext(find, network, address)
	if err != nil {
		return
	}
	defer local.Close()
	c.SetDeadline(time.Now().Add(8 * time.Hour))
	go func() { io.Copy(local, c); local.Close() }()
	io.Copy(c, local)
}

func serveProxy(ctx context.Context, listen string) error {
	dir := env("CMDB_PROXY_DIR", "/etc/mysql-cmdb/proxy")
	key, err := tls.LoadX509KeyPair(dir+"/server.crt", dir+"/server.key")
	if err != nil {
		return err
	}
	pem, err := os.ReadFile(dir + "/ca.crt")
	if err != nil {
		return err
	}
	ca := x509.NewCertPool()
	if !ca.AppendCertsFromPEM(pem) {
		return errors.New("invalid proxy CA")
	}
	server, err := tls.Listen("tcp", listen, &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{key}, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: ca, VerifyConnection: func(s tls.ConnectionState) error {
		return s.PeerCertificates[0].VerifyHostname("cmdb-platform")
	}})
	if err != nil {
		return err
	}
	defer server.Close()
	go func() { <-ctx.Done(); server.Close() }()
	log.Print("mTLS MySQL transport ready")
	slots := make(chan struct{}, 16)
	for {
		c, err := server.Accept()
		if err != nil {
			return err
		}
		select {
		case slots <- struct{}{}:
			go func() { defer func() { <-slots }(); proxyStream(ctx, c) }()
		default:
			c.Close()
		}
	}
}
