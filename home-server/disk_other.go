//go:build !linux && !windows

package main

import "errors"

func diskFreeBytes(dir string) (int64, int64, error) {
	return 0, 0, errors.New("diskFreeBytes unsupported on this platform")
}

func sameDevice(a, b string) bool { return true }
