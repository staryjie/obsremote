package admin

import (
	"flag"
	"fmt"
	"io"
	"path/filepath"
	"sort"

	"obsremote/hub/internal/blob"
	"obsremote/hub/internal/store"
)

// BlobPruneResult 是清理磁盘残留密文的结果。
type BlobPruneResult struct {
	BlobRows     int      `json:"blobRows"`
	BlobFiles    int      `json:"blobFiles"`
	OrphanFiles  int      `json:"orphanFiles"`
	Deleted      int      `json:"deleted"`
	DeletedBytes int64    `json:"deletedBytes"`
	Failed       int      `json:"failed"`
	Errors       []string `json:"errors,omitempty"`
}

// PruneBlobFiles 删除 blobs 表已无记录、磁盘上仍然残留的密文文件。
// dryRun 为 true 时只统计不删除。
func PruneBlobFiles(st *store.Store, bl *blob.Store, dryRun bool) (BlobPruneResult, error) {
	var res BlobPruneResult
	refs, err := st.ListBlobRefs()
	if err != nil {
		return res, err
	}
	res.BlobRows = len(refs)
	known := make(map[string]struct{}, len(refs))
	for _, r := range refs {
		known[r.VaultID+"\x00"+r.BlobID] = struct{}{}
	}
	files, err := bl.List()
	if err != nil {
		return res, err
	}
	res.BlobFiles = len(files)
	for _, f := range files {
		if _, ok := known[f.VaultID+"\x00"+f.BlobID]; ok {
			continue
		}
		res.OrphanFiles++
		if dryRun {
			continue
		}
		if err := bl.Delete(f.VaultID, f.BlobID); err != nil {
			res.Failed++
			res.Errors = append(res.Errors, fmt.Sprintf("%s/%s: %v", f.VaultID, f.BlobID, err))
			continue
		}
		res.Deleted++
		res.DeletedBytes += f.Size
	}
	sort.Strings(res.Errors)
	return res, nil
}

func runBlobs(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 || args[0] != "prune" {
		fmt.Fprint(stderr, usageText)
		return 2
	}
	fs := flag.NewFlagSet("blobs prune", flag.ContinueOnError)
	fs.SetOutput(stderr)
	configPath := fs.String("config", "", "config yaml path")
	dryRun := fs.Bool("dry-run", false, "只统计不删除")
	if err := fs.Parse(args[1:]); err != nil {
		return 2
	}
	st, cfg, err := openStore(*configPath)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	defer func() { _ = st.Close() }()
	bl, err := blob.Open(filepath.Join(cfg.DataDir, "blobs"))
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	res, err := PruneBlobFiles(st, bl, *dryRun)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 1
	}
	for _, e := range res.Errors {
		fmt.Fprintln(stderr, e)
	}
	fmt.Fprintf(stdout, "blob_rows=%d\nblob_files=%d\norphan_files=%d\ndeleted=%d\ndeleted_bytes=%d\nfailed=%d\n",
		res.BlobRows, res.BlobFiles, res.OrphanFiles, res.Deleted, res.DeletedBytes, res.Failed)
	return 0
}
