// Package fingerprint 对应 fingerprint.mjs：按 apiKey 确定性派生设备指纹（与原实现逐字一致）。
package fingerprint

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"

	"ccp-console/internal/config"
)

type cpuEntry struct {
	model   string
	cores   int
	threads int
}

var fingerprintCPUs = []cpuEntry{
	{"12th Gen Intel(R) Core(TM) i7-12650H", 10, 16},
	{"12th Gen Intel(R) Core(TM) i5-12400F", 6, 12},
	{"12th Gen Intel(R) Core(TM) i9-12900K", 16, 24},
	{"13th Gen Intel(R) Core(TM) i7-13700K", 16, 24},
	{"13th Gen Intel(R) Core(TM) i5-13600K", 14, 20},
	{"13th Gen Intel(R) Core(TM) i9-13900K", 24, 32},
	{"Intel(R) Core(TM) Ultra 7 155H", 16, 22},
	{"Intel(R) Core(TM) Ultra 9 285H", 16, 16},
	{"Intel(R) Core(TM) i9-14900K", 24, 32},
	{"Intel(R) Core(TM) i7-14700K", 20, 28},
	{"AMD Ryzen 7 7800X3D", 8, 16},
	{"AMD Ryzen 9 7950X", 16, 32},
	{"AMD Ryzen 5 7600", 6, 12},
	{"AMD Ryzen 9 7900X", 12, 24},
	{"AMD Ryzen 7 5800X3D", 8, 16},
}
var fingerprintMems = []int{8, 16, 24, 32, 48, 64}
var fingerprintTZs = []string{
	"America/New_York", "America/Chicago", "America/Los_Angeles", "America/Toronto",
	"Europe/London", "Europe/Berlin", "Europe/Paris", "Europe/Moscow",
	"Asia/Shanghai", "Asia/Tokyo", "Asia/Singapore", "Asia/Seoul", "Asia/Hong_Kong",
	"Australia/Sydney", "Pacific/Auckland",
}
var fingerprintMacCountRange = []int{2, 3, 4, 5}

const fpSalt = "command-code:device-fingerprint:v1"

var fpOSUsers = []string{"dev", "user", "admin", "coder", "engineer", "work"}
var fpMailDomains = []string{"gmail.com", "outlook.com", "qq.com", "163.com"}

func fpDigest(salt, apiKey, field string) []byte {
	h := sha256.New()
	h.Write([]byte(salt))
	h.Write([]byte{0})
	h.Write([]byte(apiKey))
	h.Write([]byte{0})
	h.Write([]byte(field))
	return h.Sum(nil)
}

func fpPickIndex(salt, apiKey, field string, n int, labelOf func(int) string) int {
	bestIdx := 0
	var bestScore []byte
	for i := 0; i < n; i++ {
		score := fpDigest(salt, apiKey, field+"\x00"+labelOf(i))
		if bestScore == nil || bytes.Compare(score, bestScore) > 0 {
			bestScore = score
			bestIdx = i
		}
	}
	return bestIdx
}

func fingerprintHash(value string) (string, bool) {
	v := strings.TrimSpace(value)
	if v == "" {
		return "", false
	}
	h := sha256.New()
	h.Write([]byte(fpSalt))
	h.Write([]byte{0})
	h.Write([]byte(strings.ToLower(v)))
	return hex.EncodeToString(h.Sum(nil)), true
}

// Components 是 fingerprint.components。
type Components struct {
	MachineIDHash    string   `json:"machineIdHash"`
	MacHashes        []string `json:"macHashes"`
	OSUserHash       string   `json:"osUserHash"`
	HostnameHash     string   `json:"hostnameHash"`
	GitEmailHash     string   `json:"gitEmailHash"`
	Platform         string   `json:"platform"`
	Arch             string   `json:"arch"`
	OSRelease        string   `json:"osRelease"`
	CPUModel         string   `json:"cpuModel"`
	CPUCount         int      `json:"cpuCount"`
	MemGiB           int      `json:"memGiB"`
	IsContainer      bool     `json:"isContainer"`
	Timezone         string   `json:"timezone"`
	Runtime          string   `json:"runtime"`
	CollectorVersion int      `json:"collectorVersion"`
}

// Fingerprint 是 /v1/fingerprint/record 的请求体。
type Fingerprint struct {
	Thumbmark  string     `json:"thumbmark"`
	Components Components `json:"components"`
}

// GenerateFingerprint 按 apiKey 确定性生成设备指纹。
func GenerateFingerprint(apiKey string) Fingerprint {
	cfg := config.Get()
	salt := cfg.FingerprintSalt
	profile := cfg.DeviceProfile

	cpuIdx := fpPickIndex(salt, apiKey, "cpu", len(fingerprintCPUs), func(i int) string {
		return fmt.Sprintf("%s|%d", fingerprintCPUs[i].model, fingerprintCPUs[i].cores)
	})
	cpu := fingerprintCPUs[cpuIdx]
	memGiB := fingerprintMems[fpPickIndex(salt, apiKey, "mem", len(fingerprintMems), func(i int) string { return fmt.Sprint(fingerprintMems[i]) })]
	tz := fingerprintTZs[fpPickIndex(salt, apiKey, "timezone", len(fingerprintTZs), func(i int) string { return fingerprintTZs[i] })]
	macCount := fingerprintMacCountRange[fpPickIndex(salt, apiKey, "macCount", len(fingerprintMacCountRange), func(i int) string { return fmt.Sprint(fingerprintMacCountRange[i]) })]
	osUser := fpOSUsers[fpPickIndex(salt, apiKey, "osUser", len(fpOSUsers), func(i int) string { return fpOSUsers[i] })]
	mailDomain := fpMailDomains[fpPickIndex(salt, apiKey, "mailDomain", len(fpMailDomains), func(i int) string { return fpMailDomains[i] })]

	hexN := func(field string, n int) string {
		return hex.EncodeToString(fpDigest(salt, apiKey, field)[:n])
	}
	mid := hexN("machineId", 16)
	machineID := mid[0:8] + "-" + mid[8:12] + "-" + mid[12:16] + "-" + mid[16:20] + "-" + mid[20:32]

	macs := make([]string, 0, macCount)
	for i := 0; i < macCount; i++ {
		b := fpDigest(salt, apiKey, fmt.Sprintf("mac%d", i))[:6]
		parts := make([]string, 6)
		for j, x := range b {
			parts[j] = fmt.Sprintf("%02x", x)
		}
		macs = append(macs, strings.Join(parts, ":"))
	}
	sortStrings(macs)

	hostname := "DESKTOP-" + strings.ToUpper(hexN("hostname", 4))
	gitEmail := osUser + "." + hexN("gitEmail", 3) + "@" + mailDomain

	machineIDHash, _ := fingerprintHash(machineID)
	macHashes := []string{}
	for _, m := range macs {
		if h, ok := fingerprintHash(m); ok {
			macHashes = append(macHashes, h)
		}
	}
	osUserHash, _ := fingerprintHash(osUser)
	hostnameHash, _ := fingerprintHash(hostname)
	gitEmailHash, _ := fingerprintHash(gitEmail)

	thumbSeed := []string{}
	if t := strings.TrimSpace(machineID); t != "" {
		thumbSeed = append(thumbSeed, t)
	}
	if j := strings.Join(macs, ","); j != "" {
		thumbSeed = append(thumbSeed, j)
	}
	if strings.TrimSpace(machineID) == "" {
		thumbSeed = append(thumbSeed, hostname, cpu.model)
	}
	seed := strings.Join(thumbSeed, "|")
	if seed == "" {
		seed = "unknown"
	}
	h := sha256.New()
	h.Write([]byte(fpSalt))
	h.Write([]byte{0})
	h.Write([]byte("machine"))
	h.Write([]byte{0})
	h.Write([]byte(seed))
	thumbmark := hex.EncodeToString(h.Sum(nil))

	return Fingerprint{
		Thumbmark: thumbmark,
		Components: Components{
			MachineIDHash:    machineIDHash,
			MacHashes:        macHashes,
			OSUserHash:       osUserHash,
			HostnameHash:     hostnameHash,
			GitEmailHash:     gitEmailHash,
			Platform:         profile.Platform,
			Arch:             profile.Arch,
			OSRelease:        profile.OSRelease,
			CPUModel:         cpu.model,
			CPUCount:         cpu.threads,
			MemGiB:           memGiB,
			IsContainer:      profile.IsContainer,
			Timezone:         tz,
			Runtime:          "cli",
			CollectorVersion: 1,
		},
	}
}

func sortStrings(a []string) {
	for i := 1; i < len(a); i++ {
		for j := i; j > 0 && a[j] < a[j-1]; j-- {
			a[j], a[j-1] = a[j-1], a[j]
		}
	}
}
