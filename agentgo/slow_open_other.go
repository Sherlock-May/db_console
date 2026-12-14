//go:build !linux

package main

import (
	"errors"
	"os"
)

func openLogDescriptor(string, []string) (*os.File, error) {
	return nil, errors.New("FILE 慢日志读取仅支持 Linux Agent。")
}
