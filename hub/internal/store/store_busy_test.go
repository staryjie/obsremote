package store

import (
	"fmt"
	"sync"
	"testing"
)

// 并发追加 doc update 不应因为 SQLite 事务升级（deferred -> 写）而报 SQLITE_BUSY。
func TestConcurrentDocUpdatesDoNotBusy(t *testing.T) {
	st, _ := openTemp(t)
	defer func() { _ = st.Close() }()
	now := int64(1_000_000_000_000)
	seedFileRow(t, st, "v1", "f1", now)

	const workers, perWorker = 4, 10
	var wg sync.WaitGroup
	start := make(chan struct{})
	errs := make(chan error, workers*perWorker)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			<-start
			for i := 0; i < perWorker; i++ {
				if _, _, err := st.AppendDocUpdate("v1", "f1", fmt.Sprintf("dev-%d", w), DocUpdateInput{
					UpdateID:        fmt.Sprintf("u-%d-%d", w, i),
					BlobID:          fmt.Sprintf("blob-%d-%d", w, i),
					CiphertextBytes: 10,
				}, now+1); err != nil {
					errs <- err
				}
			}
		}(w)
	}
	close(start)
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Errorf("AppendDocUpdate: %v", err)
	}
}
