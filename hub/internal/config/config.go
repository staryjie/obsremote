// Package config 负责 Hub 配置加载（YAML + 环境变量覆盖）。
package config

import (
	"strings"

	"github.com/spf13/viper"
)

type Retention struct {
	WindowDays          int `mapstructure:"window_days"`
	MaxRevisionsPerFile int `mapstructure:"max_revisions_per_file"`
	// BlobGraceHours 是孤儿 blob（refcount=0）的保护小时数：创建时间晚于 now-grace 的不删。
	BlobGraceHours int `mapstructure:"blob_grace_hours"`
	// DocGraceHours 是 CRDT 文档层（doc_updates/doc_snapshots）的清理宽限期：
	// 只删除已被最新快照覆盖且创建时间早于 now-grace 的增量更新、以及超过宽限期的旧快照；<= 0 表示不清理。
	DocGraceHours int `mapstructure:"doc_grace_hours"`
	// BackupKeepDays 是 data/backups 下备份包的保留天数：早于 now-days 的会被自动清理；<= 0 表示不按天数清理。
	BackupKeepDays int `mapstructure:"backup_keep_days"`
	// BackupKeepMax 是 data/backups 下最多保留的备份份数：超出时从最旧的删起；<= 0 表示不按份数限制。
	BackupKeepMax int `mapstructure:"backup_keep_max"`
}

type Events struct {
	RetentionDays     int `mapstructure:"retention_days"`
	MaxEventsPerVault int `mapstructure:"max_events_per_vault"`
}

type Auth struct {
	PairingTTLSeconds int `mapstructure:"pairing_ttl_seconds"`
	RedeemPerMinute   int `mapstructure:"redeem_per_minute"`
	// DeviceTokenTTLDays 是设备令牌的有效期（天）：0 表示永不过期；默认 30。
	DeviceTokenTTLDays int `mapstructure:"device_token_ttl_days"`
}

type Limits struct {
	MaxBlobBytes int64 `mapstructure:"max_blob_bytes"`
}

type Admin struct {
	// Token 是管理 Web 界面的访问令牌；为空时管理面禁用。
	Token string `mapstructure:"token"`
}

// MinAdminTokenLength 是管理令牌的最小长度：配置了令牌但少于该长度时 Hub 拒绝启动。
const MinAdminTokenLength = 16

type Config struct {
	Listen    string    `mapstructure:"listen"`
	DataDir   string    `mapstructure:"data_dir"`
	Retention Retention `mapstructure:"retention"`
	Events    Events    `mapstructure:"events"`
	Auth      Auth      `mapstructure:"auth"`
	Limits    Limits    `mapstructure:"limits"`
	Admin     Admin     `mapstructure:"admin"`
}

// Load 读取配置：空 path 时仅使用默认值 + OBSREMOTE_* 环境变量。
func Load(path string) (*Config, error) {
	v := viper.New()
	v.SetDefault("listen", "0.0.0.0:8787")
	v.SetDefault("data_dir", "./data")
	v.SetDefault("retention.window_days", 30)
	v.SetDefault("retention.max_revisions_per_file", 50)
	v.SetDefault("retention.blob_grace_hours", 24)
	v.SetDefault("retention.doc_grace_hours", 24)
	v.SetDefault("retention.backup_keep_days", 7)
	v.SetDefault("retention.backup_keep_max", 5)
	v.SetDefault("events.retention_days", 7)
	v.SetDefault("events.max_events_per_vault", 100000)
	v.SetDefault("auth.pairing_ttl_seconds", 600)
	v.SetDefault("auth.redeem_per_minute", 10)
	v.SetDefault("auth.device_token_ttl_days", 30)
	v.SetDefault("limits.max_blob_bytes", 512*1024*1024)
	v.SetDefault("admin.token", "")

	v.SetEnvPrefix("OBSREMOTE")
	v.SetEnvKeyReplacer(strings.NewReplacer(".", "_"))
	v.AutomaticEnv()

	if path != "" {
		v.SetConfigFile(path)
		if err := v.ReadInConfig(); err != nil {
			return nil, err
		}
	}

	var cfg Config
	if err := v.Unmarshal(&cfg); err != nil {
		return nil, err
	}
	return &cfg, nil
}
