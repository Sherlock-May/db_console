//go:build linux

package main

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
)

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
		var st syscall.Statfs_t
		if syscall.Statfs(mp, &st) != nil {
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

// matchNASMount checks /proc/mounts and returns the longest matching writable network mount for targetDir.
func matchNASMount(targetDir string) (nasMount, bool) {
	clean := filepath.Clean(targetDir)
	if !filepath.IsAbs(clean) || clean == "/" {
		return nasMount{}, false
	}
	mounts := detectNASMounts()
	var best nasMount
	matched := false
	for _, m := range mounts {
		mp := filepath.Clean(m.Path)
		if clean == mp || strings.HasPrefix(clean, mp+string(os.PathSeparator)) {
			if !matched || len(mp) > len(best.Path) {
				best = m
				matched = true
			}
		}
	}
	return best, matched
}
