// store.go：请求记录的 SQLite 持久化（<CCP_ROOT>/requests.db）。
//
// 设计要点：
//   - 纯 Go 驱动 modernc.org/sqlite（无 CGO，交叉编译不受影响）；
//   - WAL + synchronous(NORMAL) + busy_timeout + auto_vacuum(FULL)（删除即缩页）+
//     wal_autocheckpoint + journal_size_limit + _txlock=immediate；单连接（SetMaxOpenConns(1)）串行化访问；
//   - 写入与裁剪在同一事务：INSERT 新记录 → 按条数上限删最旧 → 按容量上限
//     （page_count × page_size）循环删最旧直到不超过上限 → 更新 meta.last_seq；
//   - 数据库不可用（打开失败 / 磁盘错误）时内存环照常工作：Query/Get/Count 退回内存实现；
//   - 启动时若存在旧的 requests.jsonl 且数据库为空，把最近记录导入数据库后把旧文件改名为 requests.jsonl.migrated。
package telemetry

import (
	"bufio"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	_ "modernc.org/sqlite"

	"ccp-console/internal/logging"
)

// DBName 是请求记录数据库文件名（位于 CCP_ROOT 下）。
const DBName = "requests.db"

// legacyLogName 是上一版（NDJSON）持久化文件名：启动时若数据库为空则导入并迁移。
const legacyLogName = "requests.jsonl"

// journalSizeLimit 是 WAL 文件自动截断阈值（4 MB）。
const journalSizeLimit = 4 << 20

// walCheckpointEvery 是定期执行 wal_checkpoint(TRUNCATE) 的写入次数间隔。
const walCheckpointEvery = 64

var (
	storeMu sync.Mutex
	storeDB *sql.DB
	dbPath  string
	// writeSeq 统计写入次数（用于周期性 WAL checkpoint）。
	writeSeq atomic.Int64
	// lastWarnMs 限频（10s）持久化失败告警。
	lastWarnMs atomic.Int64
	// dbDisabled 为 true 时（打开失败）不再重试打开，全部走内存回退。
	dbDisabled atomic.Bool
)

// dbConn 返回当前数据库连接（未初始化或不可用时返回 nil）。
func dbConn() *sql.DB {
	storeMu.Lock()
	defer storeMu.Unlock()
	return storeDB
}

// warnPersist 限频（10s）记录持久化失败，避免磁盘满时刷屏。
func warnPersist(err error) {
	if err == nil {
		return
	}
	now := time.Now().UnixMilli()
	prev := lastWarnMs.Load()
	if now-prev < 10_000 || !lastWarnMs.CompareAndSwap(prev, now) {
		return
	}
	logging.Log("warn", "request records persist failed", map[string]any{"error": err.Error(), "file": DBName})
}

// sqliteDSN 构造 modernc.org/sqlite 的 file: DSN（带连接级 pragma）。
// 路径经 url.URL 编码，Windows 盘符路径写成 file:///C:/...。
func sqliteDSN(path string) string {
	abs, err := filepath.Abs(path)
	if err != nil {
		abs = path
	}
	p := filepath.ToSlash(abs)
	if runtime.GOOS == "windows" && !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	q := url.Values{}
	q.Add("_pragma", "busy_timeout(5000)")
	q.Add("_pragma", "auto_vacuum(FULL)")
	q.Add("_pragma", "journal_mode(WAL)")
	q.Add("_pragma", "synchronous(NORMAL)")
	q.Add("_pragma", fmt.Sprintf("wal_autocheckpoint(%d)", walCheckpointEvery))
	q.Add("_pragma", fmt.Sprintf("journal_size_limit(%d)", journalSizeLimit))
	q.Set("_txlock", "immediate")
	return (&url.URL{Scheme: "file", Path: p, RawQuery: q.Encode()}).String()
}

const schemaSQL = `
CREATE TABLE IF NOT EXISTS requests (
	seq INTEGER PRIMARY KEY,
	id TEXT NOT NULL UNIQUE,
	ts INTEGER NOT NULL,
	end_ts INTEGER NOT NULL,
	protocol TEXT NOT NULL,
	model TEXT NOT NULL,
	stream INTEGER NOT NULL,
	status INTEGER NOT NULL,
	outcome TEXT NOT NULL,
	error_type TEXT,
	latency_ms INTEGER NOT NULL,
	ttft_ms INTEGER,
	input_tokens INTEGER NOT NULL,
	output_tokens INTEGER NOT NULL,
	cached_tokens INTEGER NOT NULL,
	retries INTEGER NOT NULL,
	key_id TEXT,
	bytes_in INTEGER NOT NULL,
	bytes_out INTEGER NOT NULL,
	api_key TEXT NOT NULL,
	upstream_key TEXT NOT NULL,
	request_body TEXT NOT NULL,
	response_body TEXT NOT NULL,
	request_body_truncated INTEGER NOT NULL,
	response_body_truncated INTEGER NOT NULL,
	size_bytes INTEGER NOT NULL,
	search_text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(ts);
CREATE INDEX IF NOT EXISTS idx_requests_outcome ON requests(outcome);
CREATE INDEX IF NOT EXISTS idx_requests_protocol ON requests(protocol);
CREATE TABLE IF NOT EXISTS meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
`

// Init 打开 <root>/requests.db（首次创建表结构），恢复序号、把最近记录载入内存环，
// 并在需要时执行一次裁剪 / 迁移旧的 requests.jsonl。root 为空时仅使用内存（不持久化）。
func Init(root string) {
	mu.Lock()
	records = nil
	seq = 0
	today = totalBucket{}
	// 归零秒桶，避免同进程重复 Init（测试）残留
	buckets = [bucketsN]bucket{}
	mu.Unlock()

	storeMu.Lock()
	if storeDB != nil {
		_ = storeDB.Close()
		storeDB = nil
	}
	dbPath = ""
	if root != "" {
		dbPath = filepath.Join(root, DBName)
	}
	path := dbPath
	storeMu.Unlock()
	dbDisabled.Store(false)
	lastWarnMs.Store(0)

	if path == "" {
		return
	}

	maxCount, maxBytes, _ := limits()
	db, err := openDB(path)
	if err != nil {
		warnPersist(err)
		logging.Log("warn", "request records database unavailable, using memory only", map[string]any{"error": err.Error(), "file": DBName})
		dbDisabled.Store(true)
		return
	}

	// 旧版 requests.jsonl 迁移：数据库为空时导入，然后重命名旧文件。
	if err := migrateLegacyJSONL(db, filepath.Join(root, legacyLogName), maxCount, maxBytes); err != nil {
		warnPersist(err)
	}

	// 启动时按当前限制裁剪一次（限制可能在进程停止期间被调小）。
	if err := prune(db, maxCount, maxBytes); err != nil {
		warnPersist(err)
	}

	// 迁移 / 裁剪之后恢复序号：max(meta.last_seq, 表内最大 seq)。
	var lastSeq int64
	if err := db.QueryRow(`SELECT COALESCE(MAX(seq),0) FROM requests`).Scan(&lastSeq); err != nil {
		warnPersist(err)
	}
	if v, ok := readMeta(db, "last_seq"); ok {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > lastSeq {
			lastSeq = n
		}
	}

	// 载入内存环（最近 ringCapFor(maxCount) 条，旧→新顺序）供延迟统计与降级回退。
	if ring, err := loadRing(db, ringCapFor(maxCount)); err == nil {
		mu.Lock()
		records = ring
		seq = lastSeq
		for i := range records {
			if n, ok := seqFromID(records[i].ID); ok && n > seq {
				seq = n
			}
		}
		trimBodyBudgetLocked()
		mu.Unlock()
	} else {
		warnPersist(err)
		mu.Lock()
		seq = lastSeq
		mu.Unlock()
	}

	storeMu.Lock()
	storeDB = db
	storeMu.Unlock()
	// 今日计数在首次读取时从数据库重建（见 ensureToday / TodayTokens）。
	var total int64
	_ = db.QueryRow(`SELECT COUNT(*) FROM requests`).Scan(&total)
	logging.Log("info", "Request records loaded", map[string]any{"count": total, "file": DBName})
	// 让内存环与数据库保持一致（记录数超出内存环容量时仅保留最近记录）。
	checkpointWAL(db)
}

// openDB 打开（或创建）数据库并初始化表结构。
func openDB(path string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", sqliteDSN(path))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, err
	}
	if _, err := db.Exec(schemaSQL); err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}

func readMeta(db *sql.DB, key string) (string, bool) {
	var v string
	if err := db.QueryRow(`SELECT value FROM meta WHERE key = ?`, key).Scan(&v); err != nil {
		return "", false
	}
	return v, true
}

// seqFromID 从 req_<base36 seq>_<base36 ts> 取序号；解析失败返回 false。
func seqFromID(id string) (int64, bool) {
	if !strings.HasPrefix(id, "req_") {
		return 0, false
	}
	rest := strings.TrimPrefix(id, "req_")
	i := strings.IndexByte(rest, '_')
	if i <= 0 {
		return 0, false
	}
	n, err := strconv.ParseInt(rest[:i], 36, 64)
	if err != nil {
		return 0, false
	}
	return n, true
}

// nullableStr 把 any（nil / string）转为可写入 SQL 的值。
func nullableStr(v any) any {
	if v == nil {
		return nil
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprint(v)
}

// nullableInt 把 any（nil / int）转为可写入 SQL 的值。
func nullableInt(v any) any {
	if v == nil {
		return nil
	}
	switch t := v.(type) {
	case int:
		return t
	case int64:
		return t
	case float64:
		return int64(t)
	default:
		return nil
	}
}

// recordSearchText 是 q 关键字匹配用的小写拼接文本（与旧内存实现一致：id model protocol outcome errorType）。
func recordSearchText(r Record) string {
	et := ""
	if r.ErrorType != nil {
		et = fmt.Sprint(r.ErrorType)
	}
	return strings.ToLower(strings.Join([]string{r.ID, r.Model, r.Protocol, r.Outcome, et}, " "))
}

// recordSizeBytes 是记录在数据库中的近似占用（各文本字段字节数 + 元数据开销）。
func recordSizeBytes(r Record) int64 {
	n := len(r.ID) + len(r.Model) + len(r.Protocol) + len(r.Outcome) + len(r.APIKey) + len(r.UpstreamKey) + len(r.RequestBody) + len(r.ResponseBody) + 96
	if r.ErrorType != nil {
		n += len(fmt.Sprint(r.ErrorType))
	}
	if r.KeyID != nil {
		n += len(fmt.Sprint(r.KeyID))
	}
	return int64(n)
}

func insertParams(mySeq int64, r Record) []any {
	stream := 0
	if r.Stream {
		stream = 1
	}
	reqTrunc, respTrunc := 0, 0
	if r.RequestBodyTruncated {
		reqTrunc = 1
	}
	if r.ResponseBodyTruncated {
		respTrunc = 1
	}
	return []any{
		mySeq, r.ID, r.TS, r.EndTS, r.Protocol, r.Model, stream, r.Status, r.Outcome,
		nullableStr(r.ErrorType), r.LatencyMs, nullableInt(r.TTFTMs),
		r.InputTokens, r.OutputTokens, r.CachedTokens, r.Retries, nullableStr(r.KeyID),
		r.BytesIn, r.BytesOut, r.APIKey, r.UpstreamKey, r.RequestBody, r.ResponseBody,
		reqTrunc, respTrunc, recordSizeBytes(r), recordSearchText(r),
	}
}

const insertSQL = `INSERT INTO requests(seq, id, ts, end_ts, protocol, model, stream, status, outcome, error_type, latency_ms, ttft_ms, input_tokens, output_tokens, cached_tokens, retries, key_id, bytes_in, bytes_out, api_key, upstream_key, request_body, response_body, request_body_truncated, response_body_truncated, size_bytes, search_text) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`

// writeMu 串行化「插入 + 裁剪」写入序列（避免并发请求的裁剪事务互相穿插）。
var writeMu sync.Mutex

// storeInsert 写入一条记录并按上限裁剪：插入（含条数上限裁剪）在一个事务里提交，
// 之后按数据库页占用（page_count × page_size）分批删除最旧记录。
// 注意：auto_vacuum=FULL 下页数只在事务提交后才会收缩，因此容量裁剪必须按「提交 → 重新测量」的循环进行。
func storeInsert(mySeq int64, rec Record, maxCount int, maxBytes int64) (pruned bool, err error) {
	storeMu.Lock()
	db := storeDB
	storeMu.Unlock()
	if db == nil {
		return false, nil
	}
	writeMu.Lock()
	defer writeMu.Unlock()
	tx, err := db.Begin()
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.Exec(insertSQL, insertParams(mySeq, rec)...); err != nil {
		return false, err
	}
	// 条数上限。
	if maxCount > 0 {
		var count int64
		if err := tx.QueryRow(`SELECT COUNT(*) FROM requests`).Scan(&count); err != nil {
			return false, err
		}
		if count > int64(maxCount) {
			n, err := deleteOldestTx(tx, count-int64(maxCount))
			if err != nil {
				return false, err
			}
			pruned = pruned || n > 0
		}
	}
	if err := upsertMeta(tx, "last_seq", strconv.FormatInt(mySeq, 10)); err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	// 容量上限（提交后测量页占用，分批删除直到不超过上限）。
	if maxBytes > 0 {
		deleted, err := pruneBySize(db, maxBytes)
		if err != nil {
			return pruned, err
		}
		pruned = pruned || deleted
	}
	if writeSeq.Add(1)%walCheckpointEvery == 0 {
		checkpointWAL(db)
	}
	return pruned, nil
}

// dbPageBytes 返回数据库逻辑占用（page_count × page_size）。须在事务外调用。
func dbPageBytes(db *sql.DB) (int64, error) {
	var pageCount, pageSize int64
	if err := db.QueryRow(`PRAGMA page_count`).Scan(&pageCount); err != nil {
		return 0, err
	}
	if err := db.QueryRow(`PRAGMA page_size`).Scan(&pageSize); err != nil {
		return 0, err
	}
	return pageCount * pageSize, nil
}

// pruneBySize 分批删除最旧记录直到数据库页占用不超过 maxBytes（每批一个事务：提交后页数才会收缩）。
// 每批删除条数按「超出量 / 平均行大小」估算，至少 1 条、最多当前全部记录；单条超大记录也能被删干净。
func pruneBySize(db *sql.DB, maxBytes int64) (deleted bool, err error) {
	for iter := 0; iter < 256; iter++ {
		size, err := dbPageBytes(db)
		if err != nil {
			return deleted, err
		}
		if size <= maxBytes {
			return deleted, nil
		}
		var count, sumBytes int64
		if err := db.QueryRow(`SELECT COUNT(*), COALESCE(SUM(size_bytes),0) FROM requests`).Scan(&count, &sumBytes); err != nil {
			return deleted, err
		}
		if count == 0 {
			return deleted, nil
		}
		over := size - maxBytes
		avg := sumBytes / count
		if avg < 1 {
			avg = 1
		}
		k := (over + avg - 1) / avg
		if k < 1 {
			k = 1
		}
		if k > count {
			k = count
		}
		n, err := deleteOldest(db, k)
		if err != nil {
			return deleted, err
		}
		if n > 0 {
			deleted = true
		}
	}
	return deleted, nil
}

// deleteOldestTx 在事务内删除最旧的 k 条记录（按 seq 升序）。
func deleteOldestTx(tx *sql.Tx, k int64) (int64, error) {
	rows, err := tx.Query(`DELETE FROM requests WHERE seq IN (SELECT seq FROM requests ORDER BY seq ASC LIMIT ?) RETURNING seq`, k)
	if err != nil {
		return 0, err
	}
	var n int64
	for rows.Next() {
		var s int64
		if err := rows.Scan(&s); err != nil {
			_ = rows.Close()
			return n, err
		}
		n++
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return n, err
	}
	return n, rows.Close()
}

// deleteOldest 在独立事务里删除最旧的 k 条记录并提交（提交后 auto_vacuum 才会收缩页数）。
func deleteOldest(db *sql.DB, k int64) (int64, error) {
	tx, err := db.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()
	n, err := deleteOldestTx(tx, k)
	if err != nil {
		return 0, err
	}
	return n, tx.Commit()
}

func upsertMeta(tx *sql.Tx, key, value string) error {
	_, err := tx.Exec(`INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value)
	return err
}

// prune 按条数 / 容量上限裁剪整个数据库（启动时与热更新限制时调用）。
func prune(db *sql.DB, maxCount int, maxBytes int64) error {
	writeMu.Lock()
	defer writeMu.Unlock()
	if maxCount > 0 {
		var count int64
		if err := db.QueryRow(`SELECT COUNT(*) FROM requests`).Scan(&count); err != nil {
			return err
		}
		if count > int64(maxCount) {
			if _, err := deleteOldest(db, count-int64(maxCount)); err != nil {
				return err
			}
		}
	}
	if maxBytes > 0 {
		if _, err := pruneBySize(db, maxBytes); err != nil {
			return err
		}
	}
	checkpointWAL(db)
	return nil
}

// checkpointWAL 把 WAL 内容写回主库并截断 WAL（尽力而为）。
func checkpointWAL(db *sql.DB) {
	if db == nil {
		return
	}
	var busy, logFrames, ckptFrames int
	_ = db.QueryRow(`PRAGMA wal_checkpoint(TRUNCATE)`).Scan(&busy, &logFrames, &ckptFrames)
}

// loadRing 从数据库读取最近 limit 条记录（旧→新顺序）载入内存环。
func loadRing(db *sql.DB, limit int) ([]Record, error) {
	if limit <= 0 {
		limit = reqCap
	}
	rows, err := db.Query(`SELECT id, ts, end_ts, protocol, model, stream, status, outcome, error_type, latency_ms, ttft_ms, input_tokens, output_tokens, cached_tokens, retries, key_id, bytes_in, bytes_out, api_key, upstream_key, request_body, response_body, request_body_truncated, response_body_truncated FROM requests ORDER BY seq DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Record, 0, limit)
	for rows.Next() {
		r, err := scanRecord(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// 反转为旧→新。
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out, nil
}

// rowScanner 兼容 *sql.Row 与 *sql.Rows。
type rowScanner interface {
	Scan(dest ...any) error
}

// scanRecord 从一行查询结果还原 Record（不含 seq/size_bytes/search_text）。
func scanRecord(s rowScanner) (Record, error) {
	var r Record
	var stream, reqTrunc, respTrunc int
	var errType, keyID sql.NullString
	var ttftNum sql.NullInt64
	err := s.Scan(&r.ID, &r.TS, &r.EndTS, &r.Protocol, &r.Model, &stream, &r.Status, &r.Outcome, &errType, &r.LatencyMs, &ttftNum, &r.InputTokens, &r.OutputTokens, &r.CachedTokens, &r.Retries, &keyID, &r.BytesIn, &r.BytesOut, &r.APIKey, &r.UpstreamKey, &r.RequestBody, &r.ResponseBody, &reqTrunc, &respTrunc)
	if err != nil {
		return Record{}, err
	}
	r.Stream = stream != 0
	r.RequestBodyTruncated = reqTrunc != 0
	r.ResponseBodyTruncated = respTrunc != 0
	if errType.Valid {
		r.ErrorType = errType.String
	}
	if keyID.Valid {
		r.KeyID = keyID.String
	}
	if ttftNum.Valid {
		r.TTFTMs = int(ttftNum.Int64)
	}
	return r, nil
}

// getDB 按 id 查询单条完整记录。
func getDB(db *sql.DB, id string) (Record, bool, error) {
	row := db.QueryRow(`SELECT id, ts, end_ts, protocol, model, stream, status, outcome, error_type, latency_ms, ttft_ms, input_tokens, output_tokens, cached_tokens, retries, key_id, bytes_in, bytes_out, api_key, upstream_key, request_body, response_body, request_body_truncated, response_body_truncated FROM requests WHERE id = ?`, id)
	r, err := scanRecord(row)
	if err == sql.ErrNoRows {
		return Record{}, false, nil
	}
	if err != nil {
		return Record{}, false, err
	}
	return r, true, nil
}

// countDB 返回请求记录总数。
func countDB(db *sql.DB) (int64, error) {
	var n int64
	err := db.QueryRow(`SELECT COUNT(*) FROM requests`).Scan(&n)
	return n, err
}

// queryWhere 构造 Query 的 WHERE 子句与参数（不含 before 游标）。
func queryWhere(o QueryOpts) (string, []any) {
	conds := []string{}
	args := []any{}
	if o.From > 0 {
		conds = append(conds, "ts >= ?")
		args = append(args, o.From)
	}
	if o.To > 0 {
		conds = append(conds, "ts <= ?")
		args = append(args, o.To)
	}
	if o.Protocol != "" && o.Protocol != "all" {
		conds = append(conds, "protocol = ?")
		args = append(args, o.Protocol)
	}
	if o.Outcome != "" && o.Outcome != "all" {
		if o.Outcome == "error" {
			conds = append(conds, "outcome NOT IN ('ok','retry_recovered','aborted')")
		} else {
			conds = append(conds, "outcome = ?")
			args = append(args, o.Outcome)
		}
	}
	if o.Model != "" && o.Model != "all" {
		conds = append(conds, "model = ?")
		args = append(args, o.Model)
	}
	if needle := strings.ToLower(o.Q); needle != "" {
		conds = append(conds, "instr(search_text, ?) > 0")
		args = append(args, needle)
	}
	if len(conds) == 0 {
		return "", args
	}
	return " WHERE " + strings.Join(conds, " AND "), args
}

// queryDB 在数据库上执行倒序查询：返回摘要列表（不含正文与密钥）与匹配总数。
func queryDB(db *sql.DB, o QueryOpts, limit int) ([]Record, int, error) {
	where, args := queryWhere(o)
	var total int
	if err := db.QueryRow(`SELECT COUNT(*) FROM requests`+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	// 游标 before：只取 seq 小于该记录 seq 的记录（id 不存在时视为不限制）。
	pageWhere, pageArgs := where, append([]any{}, args...)
	if o.Before != "" {
		var beforeSeq int64
		err := db.QueryRow(`SELECT seq FROM requests WHERE id = ?`, o.Before).Scan(&beforeSeq)
		if err == nil {
			if pageWhere == "" {
				pageWhere = " WHERE seq < ?"
			} else {
				pageWhere += " AND seq < ?"
			}
			pageArgs = append(pageArgs, beforeSeq)
		} else if err != sql.ErrNoRows {
			return nil, 0, err
		}
	}
	rows, err := db.Query(`SELECT id, ts, end_ts, protocol, model, stream, status, outcome, error_type, latency_ms, ttft_ms, input_tokens, output_tokens, cached_tokens, retries, key_id, bytes_in, bytes_out, '' AS api_key, '' AS upstream_key, '' AS request_body, '' AS response_body, 0 AS request_body_truncated, 0 AS response_body_truncated FROM requests`+pageWhere+` ORDER BY seq DESC LIMIT ?`, append(pageArgs, limit)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	items := make([]Record, 0, limit)
	for rows.Next() {
		r, err := scanRecord(rows)
		if err != nil {
			return nil, 0, err
		}
		items = append(items, r)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	return items, total, nil
}

// ApplyLimits 在设置热更新后调用：按新限制立即裁剪数据库，并把内存环裁剪到新条数上限。
func ApplyLimits() {
	maxCount, maxBytes, _ := limits()
	if db := dbConn(); db != nil {
		if err := prune(db, maxCount, maxBytes); err != nil {
			warnPersist(err)
		}
		// 重新载入内存环（裁剪后可能变少，且正文捕获上限变化不影响已有记录）。
		if ring, err := loadRing(db, ringCapFor(maxCount)); err == nil {
			mu.Lock()
			records = ring
			trimBodyBudgetLocked()
			mu.Unlock()
		}
		// 裁剪可能淘汰了今天的记录：让今日计数在下次读取时从数据库重建。
		mu.Lock()
		today.sec = 0
		mu.Unlock()
		return
	}
	mu.Lock()
	if capN := ringCapFor(maxCount); len(records) > capN {
		drop := len(records) - capN
		for i := 0; i < drop; i++ {
			records[i] = Record{}
		}
		records = records[drop:]
	}
	mu.Unlock()
}

// Flush 在进程退出前调用：执行一次 WAL checkpoint 并关闭数据库连接。
func Flush() {
	storeMu.Lock()
	db := storeDB
	storeDB = nil
	storeMu.Unlock()
	if db != nil {
		checkpointWAL(db)
		_ = db.Close()
	}
}

// ReqLogPath 返回当前数据库文件路径（未初始化时为空）。
func ReqLogPath() string {
	storeMu.Lock()
	defer storeMu.Unlock()
	return dbPath
}

// CompactRequests 立即执行一次 WAL checkpoint（测试 / 运维用；SQLite 下压缩由容量上限裁剪完成）。
func CompactRequests() {
	if db := dbConn(); db != nil {
		checkpointWAL(db)
	}
}

// PersistStats 返回数据库当前的记录条数与主库文件字节数（测试用；不含 -wal）。
func PersistStats() (count int, size int64) {
	if db := dbConn(); db != nil {
		if n, err := countDB(db); err == nil {
			count = int(n)
		}
	}
	if p := ReqLogPath(); p != "" {
		if st, err := os.Stat(p); err == nil {
			size = st.Size()
		}
	}
	return count, size
}

// RequestLogStats 是 /admin/api/requests/stats 返回的占用与限制信息。
type RequestLogStats struct {
	Count      int64  `json:"count"`
	DBBytes    int64  `json:"dbBytes"`
	WALBytes   int64  `json:"walBytes"`
	MaxCount   int    `json:"maxCount"`
	MaxMb      int    `json:"maxMb"`
	BodyMaxKb  int    `json:"bodyMaxKb"`
	Path       string `json:"path"`
	OldestTs   any    `json:"oldestTs"`
	NewestTs   any    `json:"newestTs"`
	Available  bool   `json:"available"`
	FileExists bool   `json:"fileExists"`
}

// Stats 返回请求记录存储的当前占用与生效限制。
func Stats() RequestLogStats {
	maxCount, maxBytes, bodyMax := limits()
	st := RequestLogStats{
		MaxCount: maxCount, MaxMb: int(maxBytes >> 20), BodyMaxKb: bodyMax >> 10,
		Path: ReqLogPath(),
	}
	if st.Path != "" {
		if fi, err := os.Stat(st.Path); err == nil {
			st.DBBytes = fi.Size()
			st.FileExists = true
		}
		if fi, err := os.Stat(st.Path + "-wal"); err == nil {
			st.WALBytes = fi.Size()
		}
	}
	db := dbConn()
	if db == nil {
		return st
	}
	st.Available = true
	_ = db.QueryRow(`SELECT COUNT(*) FROM requests`).Scan(&st.Count)
	var minTs, maxTs sql.NullInt64
	_ = db.QueryRow(`SELECT MIN(ts), MAX(ts) FROM requests`).Scan(&minTs, &maxTs)
	if minTs.Valid {
		st.OldestTs = minTs.Int64
	}
	if maxTs.Valid {
		st.NewestTs = maxTs.Int64
	}
	return st
}

// migrateLegacyJSONL 把旧版 requests.jsonl 导入空数据库，然后把旧文件改名为 requests.jsonl.migrated。
// 数据库非空或旧文件不存在时不做任何事。坏行跳过；保留最近 maxCount 条（maxCount=0 时全部）。
func migrateLegacyJSONL(db *sql.DB, path string, maxCount int, maxBytes int64) error {
	if _, err := os.Stat(path); err != nil {
		return nil // 不存在：正常情况
	}
	var existing int64
	if err := db.QueryRow(`SELECT COUNT(*) FROM requests`).Scan(&existing); err != nil {
		return err
	}
	if existing > 0 {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	recs := make([]Record, 0, 256)
	reader := bufio.NewReaderSize(f, 1<<20)
	for {
		line, readErr := reader.ReadBytes('\n')
		if len(strings.TrimSpace(string(line))) > 0 {
			var r Record
			if err := json.Unmarshal(line, &r); err == nil && r.ID != "" {
				if r.Protocol == "" {
					r.Protocol = "chat"
				}
				recs = append(recs, r)
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			_ = f.Close()
			return readErr
		}
	}
	_ = f.Close()
	if len(recs) == 0 {
		return nil
	}
	if maxCount > 0 && len(recs) > maxCount {
		recs = recs[len(recs)-maxCount:]
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	var maxSeq int64
	for _, r := range recs {
		s, ok := seqFromID(r.ID)
		if !ok {
			maxSeq++
			s = maxSeq
		}
		if s > maxSeq {
			maxSeq = s
		}
		if _, err := tx.Exec(insertSQL, insertParams(s, r)...); err != nil {
			// 重复 seq / id 跳过该条，不中断迁移。
			continue
		}
	}
	if err := upsertMeta(tx, "last_seq", strconv.FormatInt(maxSeq, 10)); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	// 容量上限由 Init 随后的 prune 统一处理（auto_vacuum 下需提交后才能收缩页数）。
	_ = maxBytes
	// 迁移成功：旧文件改名保留（避免下次启动重复判断）。
	migrated := path + ".migrated"
	_ = os.Remove(migrated)
	if err := os.Rename(path, migrated); err != nil {
		warnPersist(err)
	}
	logging.Log("info", "Migrated legacy request records into SQLite", map[string]any{"count": len(recs), "from": legacyLogName, "to": DBName})
	return nil
}
