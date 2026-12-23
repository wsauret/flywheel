// Supplementary check for pebble-durability-wait-apis. It is reported next to
// the original grade and never changes it. "L<n>" cites a line of
// instruction.md.
//
// Run: copy this file to /app/internal/suppdurability/ of the patched tree, then
//
//	go test -vet=off -count=1 -timeout 110s ./internal/suppdurability
//
// The package lives inside the module only because the instruction types
// sequence numbers as internal/base.SeqNum. Everything else is exported API. A
// build failure means that the patch lacks the stated API and is a fail.
package suppdurability

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cockroachdb/pebble"
	"github.com/cockroachdb/pebble/internal/base"
	"github.com/cockroachdb/pebble/record"
	"github.com/cockroachdb/pebble/vfs"
	"github.com/cockroachdb/pebble/vfs/errorfs"
)

// settle bounds waits that must succeed. It only decides how long a hang takes
// to be reported.
const settle = 15 * time.Second

type quietLogger struct{}

func (quietLogger) Infof(string, ...interface{})  {}
func (quietLogger) Errorf(string, ...interface{}) {}
func (quietLogger) Fatalf(string, ...interface{}) {}

type testDB struct {
	*pebble.DB
	failSync  atomic.Bool
	syncDelay atomic.Int64
	mu        sync.Mutex
	infos     []pebble.BatchDurableInfo
}

func openDB(t *testing.T, listen bool, cmp *pebble.Comparer) *testDB {
	t.Helper()
	e := &testDB{}
	inj := errorfs.InjectorFunc(func(op errorfs.Op) error {
		switch op.Kind {
		case errorfs.OpFileSync, errorfs.OpFileSyncData, errorfs.OpFileSyncTo:
			time.Sleep(time.Duration(e.syncDelay.Load()))
			if e.failSync.Load() {
				return errorfs.ErrInjected
			}
		}
		return nil
	})
	opts := &pebble.Options{
		FS:                          errorfs.Wrap(vfs.NewMem(), inj),
		Logger:                      quietLogger{},
		Comparer:                    cmp,
		DisableAutomaticCompactions: true,
	}
	if listen {
		opts.EventListener = &pebble.EventListener{BatchDurable: func(i pebble.BatchDurableInfo) {
			e.mu.Lock()
			defer e.mu.Unlock()
			e.infos = append(e.infos, i)
		}}
	}
	d, err := pebble.Open("", opts)
	if err != nil {
		t.Fatal(err)
	}
	e.DB = d
	return e
}

func (e *testDB) close() {
	e.failSync.Store(false)
	e.syncDelay.Store(0)
	_ = e.Close()
}

// event returns the BatchDurable event with the given correlation ID (L3).
func (e *testDB) event(t *testing.T, id uint64) pebble.BatchDurableInfo {
	t.Helper()
	for deadline := time.Now().Add(settle); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		e.mu.Lock()
		for _, i := range e.infos {
			if i.CorrelationID == id {
				e.mu.Unlock()
				return i
			}
		}
		e.mu.Unlock()
	}
	t.Fatalf("L3: no BatchDurable event for correlation ID %d", id)
	return pebble.BatchDurableInfo{}
}

func syncWith(id uint64) *pebble.WriteOptions {
	return &pebble.WriteOptions{Sync: true, CommitCorrelationID: id}
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// checkKeysDurable asserts that all n sequence numbers of a durable batch, and
// no later one, are durable through every API that takes or reports one.
func checkKeysDurable(t *testing.T, e *testDB, first base.SeqNum, n int) {
	t.Helper()
	last := first + base.SeqNum(n) - 1
	ctx, cancel := context.WithTimeout(context.Background(), settle)
	defer cancel()
	var all []base.SeqNum
	for s := first; s <= last; s++ {
		all = append(all, s)
	}
	// L7: block until every sequence number in a slice is durable.
	if err := e.WaitForDurabilityBatchContext(ctx, all); err != nil {
		t.Fatalf("L7: WaitForDurabilityBatchContext(%d..%d), all durable: %v", first, last, err)
	}
	for _, s := range all {
		// L6: block until a sequence number is durable.
		if err := e.WaitForDurabilityContext(ctx, s); err != nil {
			t.Fatalf("L6: WaitForDurabilityContext(%d), durable: %v", s, err)
		}
		// L10: delivers nil on success.
		select {
		case err := <-e.DurabilityNotify(s):
			if err != nil {
				t.Errorf("L10: DurabilityNotify(%d), durable: %v", s, err)
			}
		case <-ctx.Done():
			t.Fatalf("L10: DurabilityNotify(%d) never fired for a durable sequence number", s)
		}
	}
	// L9: highest durable sequence number and first latched error.
	if s, err := e.DurableState(); s != last || err != nil {
		t.Errorf("L9: DurableState() = %d, %v; the highest durable sequence number is %d", s, err, last)
	}
	// L11: HighestDurableSeqNum.
	if s := e.DurabilityStats().HighestDurableSeqNum; s != last {
		t.Errorf("L11: HighestDurableSeqNum = %d; the highest durable sequence number is %d", s, last)
	}
	// L6 and L10: a sequence number that no commit has used is not durable.
	pending := e.DurabilityNotify(last + 1)
	short, stop := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer stop()
	if err := e.WaitForDurabilityContext(short, last+1); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("L6: WaitForDurabilityContext(%d), not durable, returned %v before its deadline", last+1, err)
	}
	select {
	case err := <-pending:
		t.Errorf("L10: DurabilityNotify(%d), not durable, delivered %v", last+1, err)
	default:
	}
}

// Every key of a batch has its own sequence number, and BatchDurableInfo tells
// callers how many there are (L3 SeqNum, KeyCount).
func TestEveryKeyOfBatchDurable(t *testing.T) {
	for _, listen := range []bool{false, true} { // L5: regardless of BatchDurable.
		t.Run(fmt.Sprintf("listener=%t", listen), func(t *testing.T) {
			e := openDB(t, listen, nil)
			defer e.close()

			b := e.NewBatch()
			for i := 0; i < 7; i++ {
				must(t, b.Set([]byte(fmt.Sprintf("row/%02d", i)), []byte("x"), nil))
			}
			must(t, e.Apply(b, pebble.Sync))
			checkKeysDurable(t, e, b.SeqNum(), 7)

			mixed := e.NewBatch()
			must(t, mixed.Set([]byte("row/10"), []byte("y"), nil))
			must(t, mixed.Delete([]byte("row/01"), nil))
			must(t, mixed.DeleteRange([]byte("row/02"), []byte("row/04"), nil))
			must(t, e.Apply(mixed, pebble.Sync))
			checkKeysDurable(t, e, mixed.SeqNum(), 3)
		})
	}
}

// L5: durability and close errors take precedence over context cancellation.
// The context is done before each call, and calls repeat so that a random
// choice between the two outcomes cannot pass.
func TestDurabilityErrorBeatsCancellation(t *testing.T) {
	const calls = 64
	e := openDB(t, true, nil)
	closed := false
	defer func() {
		if !closed {
			e.close()
		}
	}()

	must(t, e.Set([]byte("ok"), []byte("x"), syncWith(1)))
	e.event(t, 1)
	e.failSync.Store(true)
	b := e.NewBatch()
	must(t, b.Set([]byte("lost"), []byte("x"), nil))
	_ = e.Apply(b, syncWith(2))
	lost := e.event(t, 2)
	if lost.Err == nil {
		t.Fatal("L3: Err is nil for a failed WAL sync")
	}

	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	expired, stop := context.WithDeadline(context.Background(), time.Now().Add(-time.Hour))
	defer stop()

	check := func(state, name string, wait func(context.Context) error) {
		t.Helper()
		for _, ctx := range []context.Context{canceled, expired} {
			for i := 0; i < calls; i++ {
				err := wait(ctx)
				if err == nil {
					t.Errorf("L5: %s after %s returned nil", name, state)
					return
				}
				if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
					t.Errorf("L5: %s after %s returned the context error %q", name, state, err)
					return
				}
			}
		}
	}
	seq := lost.SeqNum
	bySeq := func(ctx context.Context) error { return e.WaitForDurabilityContext(ctx, seq) }
	byBatch := func(ctx context.Context) error {
		return e.WaitForDurabilityBatchContext(ctx, []base.SeqNum{seq, seq + 1})
	}
	byJob := func(ctx context.Context) error { return e.WaitForJobDurabilityContext(ctx, lost.JobID) }
	check("a failed WAL sync", "WaitForDurabilityContext", bySeq)
	check("a failed WAL sync", "WaitForDurabilityBatchContext", byBatch)
	check("a failed WAL sync", "WaitForJobDurabilityContext", byJob)

	// The instruction does not say whether a wait that starts on a closed DB
	// may panic, as other DB methods do, so a panic is accepted.
	closed = true
	e.close()
	orPanic := func(wait func(context.Context) error) func(context.Context) error {
		return func(ctx context.Context) (err error) {
			defer func() {
				if r := recover(); r != nil {
					err = pebble.ErrClosed
				}
			}()
			return wait(ctx)
		}
	}
	check("close", "WaitForDurabilityContext", orPanic(bySeq))
	check("close", "WaitForDurabilityBatchContext", orPanic(byBatch))
}

// L13: durations are "cumulative WAL sync phase time, not total commit time".
//
// A Sync commit is held in the queue for a commit slot, before it is sequenced
// or written to the WAL. No definition of its WAL sync phase includes that
// wait, but its total commit time does. The bound is relative to the non-queue
// time that Pebble itself reports for the commit, so a slow machine cannot
// fail a correct patch.
func TestSyncDurationExcludesCommitQueue(t *testing.T) {
	const hold = 2 * time.Second
	const target = 77

	var armed atomic.Bool
	blocked, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	cmp := *pebble.DefaultComparer
	cmp.Compare = func(a, b []byte) int {
		if armed.Load() && (bytes.HasPrefix(a, []byte("gate")) || bytes.HasPrefix(b, []byte("gate"))) {
			once.Do(func() { close(blocked) })
			<-release
		}
		return bytes.Compare(a, b)
	}
	e := openDB(t, true, &cmp)
	defer e.close()
	must(t, e.Set([]byte("a"), nil, pebble.NoSync))
	must(t, e.Set([]byte("z"), nil, pebble.NoSync))

	// One commit stalls while it is applied, and NoSync commits behind it take
	// all other commit slots. None of them is a Sync commit, so the target is
	// the only commit in the durability totals.
	armed.Store(true)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() { defer wg.Done(); _ = e.Set([]byte("gate"), nil, pebble.NoSync) }()
	<-blocked
	before := e.Metrics().WAL.BytesIn
	const fillers = record.SyncConcurrency - 2
	var size atomic.Int64
	for i := 0; i < fillers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			b := e.NewBatch()
			_ = b.LogData([]byte("filler"), nil)
			size.Store(int64(b.Len()))
			_ = e.Apply(b, pebble.NoSync)
		}()
	}
	for deadline := time.Now().Add(settle); ; time.Sleep(5 * time.Millisecond) {
		if n := size.Load(); n > 0 && e.Metrics().WAL.BytesIn-before >= uint64(n)*fillers {
			break
		}
		if time.Now().After(deadline) {
			close(release)
			t.Fatal("setup: the commit slots did not fill")
		}
	}

	b := e.NewBatch()
	must(t, b.Set([]byte("target"), []byte("x"), nil))
	wg.Add(1)
	go func() { defer wg.Done(); _ = e.Apply(b, syncWith(target)) }()
	time.Sleep(hold)
	close(release)
	wg.Wait()

	stats := b.CommitStats()
	if stats.SemaphoreWaitDuration < hold*3/4 {
		t.Fatalf("setup: the target waited %s for a commit slot, want about %s", stats.SemaphoreWaitDuration, hold)
	}
	info := e.event(t, target)
	limit := stats.TotalDuration - stats.SemaphoreWaitDuration + hold/2
	m, ds := e.Metrics(), e.DurabilityStats()
	if m.DurableCommitCount != 1 {
		t.Errorf("L13: DurableCommitCount = %d after one Sync commit", m.DurableCommitCount)
	}
	for _, d := range []struct {
		name string
		got  time.Duration
	}{
		{"L3: BatchDurableInfo.SyncDuration", info.SyncDuration},
		{"L13: Metrics.DurableCommitDuration", m.DurableCommitDuration},
		{"L11: DurabilityStats.CumulativeSyncDuration", ds.CumulativeSyncDuration},
		{"L11: DurabilityStats.MaxSyncDuration", ds.MaxSyncDuration},
	} {
		if d.got > limit {
			t.Errorf("%s = %s includes the %s that the commit waited before it reached the WAL (total %s)",
				d.name, d.got, stats.SemaphoreWaitDuration, stats.TotalDuration)
		}
	}
}

// L5 and L13: the same durations are measured, so they contain a slow WAL sync.
func TestSyncDurationIncludesWALSync(t *testing.T) {
	const delay = time.Second
	e := openDB(t, true, nil)
	defer e.close()
	e.syncDelay.Store(int64(delay))
	must(t, e.Set([]byte("k"), []byte("v"), syncWith(5)))
	info := e.event(t, 5)
	m, ds := e.Metrics(), e.DurabilityStats()
	for _, d := range []struct {
		name string
		got  time.Duration
	}{
		{"L5: BatchDurableInfo.SyncDuration", info.SyncDuration},
		{"L13: Metrics.DurableCommitDuration", m.DurableCommitDuration},
		{"L11: DurabilityStats.CumulativeSyncDuration", ds.CumulativeSyncDuration},
		{"L11: DurabilityStats.MaxSyncDuration", ds.MaxSyncDuration},
	} {
		if d.got < delay/2 {
			t.Errorf("%s = %s for a WAL sync that took at least %s", d.name, d.got, delay)
		}
	}
}
