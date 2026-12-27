// Package agentaudit：Agent 密钥调用审计日志（内存环形缓冲 + JSONL 追加文件）。
//
//   - 内存中按 seq 升序保留最近 MaxRecords 条记录，超出后丢弃最旧记录；
//   - 每次追加同步写入 <root>/agent-audit.jsonl，累计行数超过 2*MaxRecords 时
//     原子重写文件（同目录临时文件 + rename）只保留当前环形缓冲；
//   - 查询按时间倒序（seq 倒序）返回，支持按密钥/资源/动作/结果/项目/状态/时间/Q 过滤。
//
// 说明：契约中的写入函数原命名为 Record，但 Go 包级标识符不能与同名类型 Record 共存，
// 因此写入函数命名为 Add（类型 Record 保持不变）。
package agentaudit

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"ccp-console/internal/logging"
)

// MaxRecords 是内存环形缓冲与文件裁剪后保留的最大记录数。
const MaxRecords = 2000

// DataScope 描述一次审计记录的数据范围与返回行数。
type DataScope struct {
	Resource      string `json:"resource,omitempty"`
	MaxRows       int    `json:"maxRows,omitempty"`
	IncludeBodies bool   `json:"includeBodies,omitempty"`
	Returned      int    `json:"returned,omitempty"`
}

// Record 是一条 Agent 审计记录。
type Record struct {
	Seq          int64     `json:"seq"`
	ID           string    `json:"id"`
	TS           int64     `json:"ts"`
	EndTS        int64     `json:"endTs"`
	DurationMs   int64     `json:"durationMs"`
	Method       string    `json:"method"`
	Path         string    `json:"path"`
	Query        string    `json:"query,omitempty"`
	Resource     string    `json:"resource,omitempty"`
	Action       string    `json:"action,omitempty"`
	Project      string    `json:"project,omitempty"`
	KeyID        string    `json:"keyId,omitempty"`
	KeyName      string    `json:"keyName,omitempty"`
	KeyMask      string    `json:"keyMask,omitempty"`
	ClientIP     string    `json:"clientIp,omitempty"`
	UserAgent    string    `json:"userAgent,omitempty"`
	Status       int       `json:"status"`
	OK           bool      `json:"ok"`
	Result       string    `json:"result"`
	ErrorCode    string    `json:"errorCode,omitempty"`
	ErrorMessage string    `json:"errorMessage,omitempty"`
	DataScope    DataScope `json:"dataScope"`
	BytesOut     int       `json:"bytesOut"`
}

// QueryOpts 是审计记录查询条件（空值/0 表示不过滤）。
type QueryOpts struct {
	KeyID    string
	Resource string
	Action   string
	Result   string
	Project  string
	Q        string
	Status   int
	From     int64
	To       int64
	Before   int64
	Limit    int
}

// storeType 是审计日志的内存状态与持久化路径。
type storeType struct {
	mu        sync.Mutex
	path      string
	ring      []Record
	nextSeq   int64
	fileLines int
}

// store 是包级单例存储。
var store = &storeType{nextSeq: 1}

// Init 重置内存状态并加载 <root>/agent-audit.jsonl 中的有效记录（仅保留最后 MaxRecords 条）。
func Init(root string) {
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	s.path = filepath.Join(root, "agent-audit.jsonl")
	s.ring = nil
	s.nextSeq = 1
	s.fileLines = 0
	b, err := os.ReadFile(s.path)
	if err != nil {
		return
	}
	records := make([]Record, 0, MaxRecords)
	var maxSeq int64
	for _, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		// 文件行数包含所有非空行（含无效行），用于后续裁剪判断。
		s.fileLines++
		var r Record
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			continue
		}
		if r.Seq > maxSeq {
			maxSeq = r.Seq
		}
		records = append(records, r)
	}
	// 按 seq 升序排列后只保留最后 MaxRecords 条。
	sort.SliceStable(records, func(i, j int) bool { return records[i].Seq < records[j].Seq })
	if len(records) > MaxRecords {
		records = records[len(records)-MaxRecords:]
	}
	s.ring = records
	s.nextSeq = maxSeq + 1
	if s.nextSeq < 1 {
		s.nextSeq = 1
	}
}

// Add 追加一条审计记录：分配 seq（为 0 时）、写入环形缓冲并追加落盘，返回最终记录。
// 落盘失败只记录 warn 日志，不影响调用方。
func Add(r Record) Record {
	s := store
	s.mu.Lock()
	if r.Seq == 0 {
		r.Seq = s.nextSeq
		s.nextSeq++
	} else if r.Seq >= s.nextSeq {
		s.nextSeq = r.Seq + 1
	}
	s.ring = append(s.ring, r)
	if len(s.ring) > MaxRecords {
		s.ring = s.ring[len(s.ring)-MaxRecords:]
	}
	var writeErr error
	if s.path != "" {
		writeErr = s.appendLocked(r)
	}
	s.mu.Unlock()
	if writeErr != nil {
		logging.Log("warn", "Agent audit log write failed", map[string]any{"error": writeErr.Error()})
	}
	return r
}

// appendLocked 把记录以一行 JSON 追加写入文件，并在累计行数超过 2*MaxRecords 时原子重写裁剪。
func (s *storeType) appendLocked(r Record) error {
	line, err := json.Marshal(r)
	if err != nil {
		return err
	}
	line = append(line, '\n')
	if err := os.MkdirAll(filepath.Dir(s.path), 0755); err != nil {
		return err
	}
	f, err := os.OpenFile(s.path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, werr := f.Write(line)
	cerr := f.Close()
	if werr != nil {
		return werr
	}
	if cerr != nil {
		return cerr
	}
	s.fileLines++
	if s.fileLines > 2*MaxRecords {
		return s.rewriteLocked()
	}
	return nil
}

// rewriteLocked 原子重写审计文件：同目录临时文件写入当前环形缓冲后 rename 覆盖。
func (s *storeType) rewriteLocked() error {
	var buf bytes.Buffer
	for _, rec := range s.ring {
		b, err := json.Marshal(rec)
		if err != nil {
			return err
		}
		buf.Write(b)
		buf.WriteByte('\n')
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, buf.Bytes(), 0600); err != nil {
		return err
	}
	if err := os.Chmod(tmp, 0600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, s.path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	s.fileLines = len(s.ring)
	return nil
}

// Query 按条件从新到旧查询审计记录，返回最多 limit 条与满足条件的总数（limit 前）。
func Query(opts QueryOpts) (items []Record, total int) {
	limit := opts.Limit
	if limit <= 0 {
		limit = 100
	}
	if limit > 500 {
		limit = 500
	}
	q := strings.ToLower(strings.TrimSpace(opts.Q))
	s := store
	s.mu.Lock()
	defer s.mu.Unlock()
	capHint := limit
	if len(s.ring) < capHint {
		capHint = len(s.ring)
	}
	items = make([]Record, 0, capHint)
	for i := len(s.ring) - 1; i >= 0; i-- {
		r := s.ring[i]
		if opts.KeyID != "" && r.KeyID != opts.KeyID {
			continue
		}
		if opts.Resource != "" && r.Resource != opts.Resource {
			continue
		}
		if opts.Action != "" && r.Action != opts.Action {
			continue
		}
		if opts.Result != "" && r.Result != opts.Result {
			continue
		}
		if opts.Project != "" && r.Project != opts.Project {
			continue
		}
		if opts.Status > 0 && r.Status != opts.Status {
			continue
		}
		if opts.From > 0 && r.TS < opts.From {
			continue
		}
		if opts.To > 0 && r.TS > opts.To {
			continue
		}
		if opts.Before > 0 && r.Seq >= opts.Before {
			continue
		}
		if q != "" && !matchesQ(r, q) {
			continue
		}
		total++
		if len(items) < limit {
			items = append(items, r)
		}
	}
	return items, total
}

// matchesQ 判断记录是否命中关键字（大小写不敏感子串匹配 Path/ErrorMessage/KeyName/ClientIP/ID）。
func matchesQ(r Record, q string) bool {
	return strings.Contains(strings.ToLower(r.Path), q) ||
		strings.Contains(strings.ToLower(r.ErrorMessage), q) ||
		strings.Contains(strings.ToLower(r.KeyName), q) ||
		strings.Contains(strings.ToLower(r.ClientIP), q) ||
		strings.Contains(strings.ToLower(r.ID), q)
}

// ResultForStatus 把 HTTP 状态码映射为审计结果分类。
func ResultForStatus(status int) string {
	switch {
	case status >= 200 && status <= 299:
		return "ok"
	case status == 429:
		return "rate_limited"
	case status == 401 || status == 403:
		return "denied"
	default:
		return "error"
	}
}
