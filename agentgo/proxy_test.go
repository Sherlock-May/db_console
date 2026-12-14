package main

import "testing"

func TestProxyTarget(t *testing.T) {
	tcp := &endpoints{hosts: map[string]int{"127.0.0.1:3306": 3306}}
	sock := &endpoints{sockets: map[string]bool{"/tmp/mysql.sock": true}, hosts: map[string]int{"127.0.0.1:6606": 6606}}
	list := []*endpoints{tcp, sock}
	for _, tc := range [][3]string{{"3306", "tcp", "127.0.0.1:3306"}, {"6606", "unix", "/tmp/mysql.sock"}, {"/tmp/mysql.sock", "unix", "/tmp/mysql.sock"}} {
		n, a, err := proxyTarget(list, tc[0])
		if err != nil || n != tc[1] || a != tc[2] {
			t.Fatal(tc, n, a, err)
		}
	}
	for _, ep := range []string{"22", "/tmp/other", "127.0.0.1:3306", "3306"} {
		if _, _, err := proxyTarget(append(list, tcp), ep); err == nil {
			t.Fatal(ep)
		}
	}
}
