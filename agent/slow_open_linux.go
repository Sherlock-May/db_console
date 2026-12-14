package main

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

func openLogDescriptor(resolved string, roots []string) (*os.File, error) {
	fd, err := syscall.Open(resolved, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	file := os.NewFile(uintptr(fd), resolved)
	info, statErr := file.Stat()
	actual, linkErr := os.Readlink(fmt.Sprintf("/proc/self/fd/%d", fd))
	if statErr != nil || !info.Mode().IsRegular() || linkErr != nil || !permittedLog(actual, roots) {
		file.Close()
		return nil, errors.New("慢日志必须是允许目录内的普通文件。")
	}
	return file, nil
}
