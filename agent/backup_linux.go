//go:build linux

package main

import (
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
)

var (
	statfsMu       sync.Mutex
	statfsInflight = map[string]bool{}
)

func statfsWithTimeout(mp string, timeout time.Duration) (syscall.Statfs_t, error) {
	statfsMu.Lock()
	if statfsInflight[mp] {
		statfsMu.Unlock()
		return syscall.Statfs_t{}, errors.New("statfs busy")
	}
	statfsInflight[mp] = true
	statfsMu.Unlock()

	type res struct {
		st  syscall.Statfs_t
		err error
	}
	ch := make(chan res, 1)
	go func() {
		var st syscall.Statfs_t
		err := syscall.Statfs(mp, &st)
		statfsMu.Lock()
		delete(statfsInflight, mp)
		statfsMu.Unlock()
		ch <- res{st, err}
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case r := <-ch:
		return r.st, r.err
	case <-timer.C:
		return syscall.Statfs_t{}, errors.New("statfs timeout")
	}
}

type nasMount struct {
	Device  string  `json:"device"`
	Path    string  `json:"path"`
	FSType  string  `json:"fstype"`
	Total   uint64  `json:"total"`
	Free    uint64  `json:"free"`
	Used    uint64  `json:"used"`
	Percent float64 `json:"percent"`
}

func isNetworkFS(fsType string) bool {
	switch strings.ToLower(fsType) {
	case "nfs", "nfs4", "cifs", "smb3", "glusterfs", "ceph", "fuse.sshfs":
		return true
	}
	return false
}

func hasReadOnlyOpt(opts string) bool {
	for _, part := range strings.Split(opts, ",") {
		if strings.TrimSpace(part) == "ro" {
			return true
		}
	}
	return false
}

func detectNASMounts() []nasMount {
	raw, err := os.ReadFile("/proc/mounts")
	if err != nil {
		return nil
	}
	var out []nasMount
	seen := map[string]bool{}
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		dev, mp, fstype, opts := fields[0], fields[1], fields[2], fields[3]
		mp = strings.ReplaceAll(mp, `\040`, " ")
		if !isNetworkFS(fstype) || hasReadOnlyOpt(opts) || seen[mp] {
			continue
		}
		seen[mp] = true
		st, err := statfsWithTimeout(mp, 3*time.Second)
		if err != nil {
			continue
		}
		total := st.Blocks * uint64(st.Bsize)
		free := st.Bavail * uint64(st.Bsize)
		used := uint64(0)
		if total > free {
			used = total - free
		}
		pct := 0.0
		if total > 0 {
			pct = float64(int(1000*float64(used)/float64(total))) / 10
		}
		out = append(out, nasMount{
			Device: dev, Path: mp, FSType: fstype,
			Total: total, Free: free, Used: used, Percent: pct,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out
}

func resolveTargetPath(targetDir string) string {
	clean := filepath.Clean(targetDir)
	if resolved, err := filepath.EvalSymlinks(clean); err == nil {
		return resolved
	}
	// Resolve deepest existing ancestor if leaf subdir has not been created yet.
	cur := clean
	var tail []string
	for cur != "/" && cur != "." {
		tail = append([]string{filepath.Base(cur)}, tail...)
		parent := filepath.Dir(cur)
		if resolved, err := filepath.EvalSymlinks(parent); err == nil {
			return filepath.Join(append([]string{resolved}, tail...)...)
		}
		if parent == cur {
			break
		}
		cur = parent
	}
	return clean
}

// matchNASMount checks /proc/mounts and returns the longest matching writable network mount for targetDir.
func matchNASMount(targetDir string) (nasMount, bool) {
	clean := resolveTargetPath(targetDir)
	if !filepath.IsAbs(clean) || clean == "/" {
		return nasMount{}, false
	}
	raw, err := os.ReadFile("/proc/mounts")
	if err != nil {
		return nasMount{}, false
	}
	// Find the deepest mount point (including local FS) to prevent local overmount/submount bypass.
	bestPath, bestFS, bestOpts := "", "", ""
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		mp := filepath.Clean(strings.ReplaceAll(fields[1], `\040`, " "))
		if clean == mp || mp == "/" || strings.HasPrefix(clean, mp+string(os.PathSeparator)) {
			if len(mp) >= len(bestPath) {
				bestPath, bestFS, bestOpts = mp, fields[2], fields[3]
			}
		}
	}
	if bestPath == "" || !isNetworkFS(bestFS) || hasReadOnlyOpt(bestOpts) {
		return nasMount{}, false
	}
	for _, m := range detectNASMounts() {
		if filepath.Clean(m.Path) == bestPath {
			return m, true
		}
	}
	return nasMount{}, false
}
