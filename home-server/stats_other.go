//go:build !linux

package main

func readMeminfo() (total, available uint64, ok bool) { return 0, 0, false }
func readCPU() ([]uint64, bool)                       { return nil, false }
func readNet() (rx, tx uint64)                        { return 0, 0 }
