//go:build linux

package main

import "syscall"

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
	var sa, sb syscall.Statfs_t
	if err := syscall.Statfs(a, &sa); err != nil {
		return true
	}
	if err := syscall.Statfs(b, &sb); err != nil {
		return true
	}
	return sa.Dev == sb.Dev
}
