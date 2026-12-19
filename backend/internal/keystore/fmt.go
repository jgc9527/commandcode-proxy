package keystore

import (
	"strconv"
	"strings"
)

func jsonInt(n int64) string { return strconv.FormatInt(n, 10) }
func jsonFloat(f float64) string {
	s := strconv.FormatFloat(f, 'f', -1, 64)
	return strings.TrimRight(strings.TrimRight(s, "0"), ".")
}
