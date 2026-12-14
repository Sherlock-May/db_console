package main

import "testing"

func TestListenEndpoint(t *testing.T) {
	for _, tc := range []struct {
		address, host string
		port          int
	}{
		{":::6606", "::", 6606},
		{"[::]:7744", "::", 7744},
		{"127.0.0.1:3306", "127.0.0.1", 3306},
		{"fe80::1%eth0:3306", "fe80::1%eth0", 3306},
		{"*:3306", "*", 3306},
		{"not:a:host", "", 0},
	} {
		if host, port := listenEndpoint(tc.address); host != tc.host || port != tc.port {
			t.Errorf("listenEndpoint(%q) = (%q, %d), want (%q, %d)", tc.address, host, port, tc.host, tc.port)
		}
	}
}
