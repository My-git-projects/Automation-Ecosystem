//go:build linux

package main

import (
	"os"
	"syscall"
)

func diskFreeBytes(dir string) (total, free int64, err error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return 0, 0, err
	}
	total = int64(st.Bsize) * int64(st.Blocks)
	free = int64(st.Bsize) * int64(st.Bavail)
	return total, free, nil
}

func sameDevice(a, b string) bool {
	devOf := func(p string) (any, bool) {
		info, err := os.Stat(p)
		if err != nil {
			return nil, false
		}
		if st, ok := info.Sys().(*syscall.Stat_t); ok {
			return st.Dev, true
		}
		return nil, false
	}
	da, oka := devOf(a)
	db, okb := devOf(b)
	if !oka || !okb {
		return true
	}
	return da == db
}
