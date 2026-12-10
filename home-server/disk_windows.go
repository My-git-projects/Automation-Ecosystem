//go:build windows

package main

import (
	"syscall"
	"unsafe"
)

func diskFreeBytes(dir string) (total, free int64, err error) {
	kernel32 := syscall.NewLazyDLL("kernel32.dll")
	fn := kernel32.NewProc("GetDiskFreeSpaceExW")
	path, err := syscall.UTF16PtrFromString(dir)
	if err != nil {
		return 0, 0, err
	}
	var freeAvail, totalAvail, totalBytes uint64
	r1, _, callErr := fn.Call(uintptr(unsafe.Pointer(path)),
		uintptr(unsafe.Pointer(&freeAvail)),
		uintptr(unsafe.Pointer(&totalAvail)),
		uintptr(unsafe.Pointer(&totalBytes)))
	if r1 == 0 {
		return 0, 0, callErr
	}
	return int64(totalBytes), int64(freeAvail), nil
}

// Windows: volume comparison is not needed for correctness here (trash now
// lives on the storage tree); report same-device to avoid false warnings.
func sameDevice(a, b string) bool { return true }
