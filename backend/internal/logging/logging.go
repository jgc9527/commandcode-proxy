// Package logging 对应 logger.mjs：级别过滤 + 内存环形缓冲 + 文件追加 + 订阅（SSE 用）。
// 输出格式：[ISO] [level] msg JSON
package logging

import (
	"encoding/json"
	"fmt"
	"os"
	"sync"
	"time"

	"ccp-console/internal/config"
)

var levelValues = map[string]int{"debug": 10, "info": 20, "warn": 30, "error": 40}

const RingCap = 1000

// Entry 是一条日志。
type Entry struct {
	Seq   int64  `json:"seq"`
	TS    string `json:"ts"`
	Level string `json:"level"`
	Msg   string `json:"msg"`
	Data  any    `json:"data,omitempty"`
}

var (
	mu      sync.Mutex
	ring    []Entry
	ringSeq int64
	subs    = map[int]func(Entry){}
	subNext int
	fileMu  sync.Mutex
)

func levelValue(name string) int {
	if v, ok := levelValues[name]; ok {
		return v
	}
	return levelValues["info"]
}

// safeData 压平 data：防超大值爆日志；不可序列化时退回字符串。
func safeData(data any) (any, bool) {
	if data == nil {
		return nil, false
	}
	b, err := json.Marshal(data)
	if err != nil {
		return fmt.Sprint(data), true
	}
	if len(b) > 4000 {
		return string(b[:4000]) + "…(truncated)", true
	}
	var v any
	if err := json.Unmarshal(b, &v); err != nil {
		return string(b), true
	}
	return v, true
}

// Log 写一条日志（级别低于 logLevel 的丢弃）。
func Log(level, msg string, data ...any) {
	cfg := config.Get()
	if levelValue(level) < levelValue(cfg.LogLevel) {
		return
	}
	ts := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	var clean any
	hasData := false
	if len(data) > 0 && data[0] != nil {
		clean, hasData = safeData(data[0])
	}
	line := fmt.Sprintf("[%s] [%s] %s", ts, level, msg)
	if hasData {
		if b, err := json.Marshal(clean); err == nil {
			line += " " + string(b)
		}
	}
	fmt.Fprintln(os.Stdout, line)
	if cfg.LogFile != "" {
		fileMu.Lock()
		if f, err := os.OpenFile(cfg.LogFile, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0644); err == nil {
			_, _ = f.WriteString(line + "\n")
			_ = f.Close()
		}
		fileMu.Unlock()
	}
	mu.Lock()
	ringSeq++
	entry := Entry{Seq: ringSeq, TS: ts, Level: level, Msg: msg}
	if hasData {
		entry.Data = clean
	}
	ring = append(ring, entry)
	if len(ring) > RingCap {
		ring = ring[len(ring)-RingCap:]
	}
	listeners := make([]func(Entry), 0, len(subs))
	for _, cb := range subs {
		listeners = append(listeners, cb)
	}
	mu.Unlock()
	for _, cb := range listeners {
		func() {
			defer func() { _ = recover() }()
			cb(entry)
		}()
	}
}

// Subscribe 订阅日志；返回取消函数。
func Subscribe(fn func(Entry)) func() {
	mu.Lock()
	id := subNext
	subNext++
	subs[id] = fn
	mu.Unlock()
	return func() {
		mu.Lock()
		delete(subs, id)
		mu.Unlock()
	}
}

// RingSeqNow 返回当前序号。
func RingSeqNow() int64 {
	mu.Lock()
	defer mu.Unlock()
	return ringSeq
}

// Query 查询日志：级别过滤，倒序（最新在前），limit 截断。
func Query(level string, limit int, before int64, hasBefore bool) []Entry {
	if limit <= 0 {
		limit = 200
	}
	min := 0
	if level != "" && level != "all" {
		min = levelValue(level)
	}
	mu.Lock()
	defer mu.Unlock()
	out := make([]Entry, 0, limit)
	for i := len(ring) - 1; i >= 0; i-- {
		e := ring[i]
		if hasBefore && e.Seq >= before {
			continue
		}
		if min != 0 && levelValue(e.Level) < min {
			continue
		}
		out = append(out, e)
		if len(out) >= limit {
			break
		}
	}
	return out
}

// Export 导出文本（按时间正序）。
func Export(level string) string {
	min := 0
	if level != "" && level != "all" {
		min = levelValue(level)
	}
	mu.Lock()
	defer mu.Unlock()
	out := ""
	for _, e := range ring {
		if min != 0 && levelValue(e.Level) < min {
			continue
		}
		line := fmt.Sprintf("[%s] [%s] %s", e.TS, e.Level, e.Msg)
		if e.Data != nil {
			if b, err := json.Marshal(e.Data); err == nil {
				line += " " + string(b)
			}
		}
		out += line + "\n"
	}
	return out
}
