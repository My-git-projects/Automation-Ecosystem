package main

import "time"

type systemStats struct {
	RAMTotalBytes uint64  `json:"ramTotalBytes"`
	RAMUsedBytes  uint64  `json:"ramUsedBytes"`
	CPUPercent    float64 `json:"cpuPercent"`
	NetRxMbps     float64 `json:"netRxMbps"`
	NetTxMbps     float64 `json:"netTxMbps"`
	UptimeSec     int64   `json:"uptimeSec"`
	Known         bool    `json:"known"`
}

func (a *App) systemStats() systemStats {
	st := systemStats{UptimeSec: int64(time.Since(a.startedAt).Seconds())}
	if total, avail, ok := readMeminfo(); ok {
		st.RAMTotalBytes = total
		if avail <= total {
			st.RAMUsedBytes = total - avail
		}
		st.Known = true
	}
	cpu, cpuOK := readCPU()
	rx, tx := readNet()
	now := time.Now()
	a.statsMu.Lock()
	defer a.statsMu.Unlock()
	if a.statsHasPrev && cpuOK && len(cpu) == len(a.prevCPU) && a.prevCPU != nil {
		var totalDiff, idleDiff uint64
		for i, v := range cpu {
			totalDiff += v - a.prevCPU[i]
		}
		if len(cpu) > 3 {
			idleDiff = (cpu[3] + cpu[4]) - (a.prevCPU[3] + a.prevCPU[4])
		}
		if totalDiff > 0 {
			st.CPUPercent = 100 * float64(totalDiff-idleDiff) / float64(totalDiff)
			if st.CPUPercent < 0 {
				st.CPUPercent = 0
			}
			if st.CPUPercent > 100 {
				st.CPUPercent = 100
			}
		}
	}
	if a.statsHasPrev && now.After(a.prevStatsAt) {
		dt := now.Sub(a.prevStatsAt).Seconds()
		if rx >= a.prevNet[0] {
			st.NetRxMbps = float64(rx-a.prevNet[0]) * 8 / dt / 1e6
		}
		if tx >= a.prevNet[1] {
			st.NetTxMbps = float64(tx-a.prevNet[1]) * 8 / dt / 1e6
		}
	}
	a.prevCPU = cpu
	a.prevNet = [2]uint64{rx, tx}
	a.prevStatsAt = now
	a.statsHasPrev = true
	return st
}
