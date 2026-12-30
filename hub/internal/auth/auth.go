// Package auth 生成与校验配对码、设备令牌等凭据。
package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"strings"
)

// codeAlphabet 去掉易混字符：无 I、L、O、0、1。
const codeAlphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"

// CodeLength 是配对码的有效字符数（显示为 XXXXX-XXXXX）。
const CodeLength = 10

// NormalizeCode 把用户输入的配对码转成匹配用的规范形式（大写、去分隔符）。
func NormalizeCode(code string) string {
	var b strings.Builder
	for _, r := range strings.ToUpper(strings.TrimSpace(code)) {
		if (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// GenerateCode 生成一个配对码（带连字符的显示形式），用拒绝采样保证均匀无偏。
func GenerateCode() (string, error) {
	if err := checkAlphabetSize(); err != nil {
		return "", err
	}
	out := make([]byte, 0, CodeLength)
	buf := make([]byte, 32)
	for len(out) < CodeLength {
		if _, err := rand.Read(buf); err != nil {
			return "", err
		}
		for _, b := range buf {
			if int(b) >= 256-256%len(codeAlphabet) {
				continue
			}
			out = append(out, codeAlphabet[int(b)%len(codeAlphabet)])
			if len(out) == CodeLength {
				break
			}
		}
	}
	return string(out[:5]) + "-" + string(out[5:]), nil
}

func checkAlphabetSize() error {
	if len(codeAlphabet) == 0 || len(codeAlphabet) > 256 {
		return errors.New("invalid code alphabet")
	}
	return nil
}

// HashCode 返回规范化配对码的 SHA-256 摘要，作为数据库主键。
func HashCode(code string) []byte {
	sum := sha256.Sum256([]byte(NormalizeCode(code)))
	return sum[:]
}

// GenerateDeviceToken 生成 32 字节随机设备令牌（base64url，无填充）及其 SHA-256 摘要。
func GenerateDeviceToken() (token string, tokenHash []byte, err error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", nil, err
	}
	token = base64.RawURLEncoding.EncodeToString(b)
	return token, HashToken(token), nil
}

// HashToken 返回设备令牌的 SHA-256 摘要（服务端只存摘要）。
func HashToken(token string) []byte {
	sum := sha256.Sum256([]byte(token))
	return sum[:]
}
