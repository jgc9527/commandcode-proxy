// Package state 对应 state.mjs：进程级共享状态。
package state

import "sync/atomic"

const TimeoutReduceContextThreshold = 3

var (
	inflight             atomic.Int64
	retryRewinds         atomic.Int64
	retryRecovered       atomic.Int64
	consecutiveTimeouts  atomic.Int64
)

func IncInflight() { inflight.Add(1) }
func DecInflight() {
	for {
		v := inflight.Load()
		if v <= 0 {
			return
		}
		if inflight.CompareAndSwap(v, v-1) {
			return
		}
	}
}
func GetInflight() int { return int(inflight.Load()) }

func ResetConsecutiveTimeouts() { consecutiveTimeouts.Store(0) }
func IncConsecutiveTimeouts() int { return int(consecutiveTimeouts.Add(1)) }
func GetConsecutiveTimeouts() int { return int(consecutiveTimeouts.Load()) }

func OnRetryRewind()    { retryRewinds.Add(1) }
func OnRetryRecovered() { retryRecovered.Add(1) }
func RetryRewinds() int { return int(retryRewinds.Load()) }
func RetryRecovered() int { return int(retryRecovered.Load()) }
