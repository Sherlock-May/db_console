//go:build !linux

package main

type nasMount struct {
	Device  string  `json:"device"`
	Path    string  `json:"path"`
	FSType  string  `json:"fstype"`
	Total   uint64  `json:"total"`
	Free    uint64  `json:"free"`
	Used    uint64  `json:"used"`
	Percent float64 `json:"percent"`
}

func detectNASMounts() []nasMount { return nil }
func matchNASMount(string) (nasMount, bool) { return nasMount{}, false }
