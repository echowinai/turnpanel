package freeze

import (
	"errors"
	"reflect"
	"testing"
	"time"
)

type fakeOps struct{ calls []string }

func (o *fakeOps) Sync()                 { o.calls = append(o.calls, "sync") }
func (o *fakeOps) Freeze(p string) error { o.calls = append(o.calls, "freeze "+p); return nil }
func (o *fakeOps) Thaw(p string) error   { o.calls = append(o.calls, "thaw "+p); return nil }

func TestAFreezeSyncsFirstAndItsWatchdogThawsIt(t *testing.T) {
	ops := &fakeOps{}
	f := New(ops)
	var fire func()
	var waited time.Duration
	f.after = func(d time.Duration, fn func()) *time.Timer {
		waited, fire = d, fn
		return time.NewTimer(time.Hour)
	}
	if _, err := f.Freeze("/data", 20); err != nil {
		t.Fatal(err)
	}
	if waited != 20*time.Second {
		t.Fatalf("watchdog %v", waited)
	}
	if !reflect.DeepEqual(f.Frozen(), []string{"/data"}) {
		t.Fatalf("frozen %v", f.Frozen())
	}
	// The caller went away: the watchdog thaws.
	fire()
	if !reflect.DeepEqual(ops.calls, []string{"sync", "freeze /data", "thaw /data"}) {
		t.Fatalf("calls %v", ops.calls)
	}
	if len(f.Frozen()) != 0 {
		t.Fatal("still frozen")
	}
	// A thaw after that is harmless.
	if err := f.Thaw("/data"); err != nil || len(ops.calls) != 3 {
		t.Fatalf("second thaw: %v %v", err, ops.calls)
	}
}

func TestAThawFromTheCallerStopsTheWatchdog(t *testing.T) {
	ops := &fakeOps{}
	f := New(ops)
	if _, err := f.Freeze("/data/", 5); err != nil {
		t.Fatal(err)
	}
	if err := f.Thaw("/data"); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(ops.calls, []string{"sync", "freeze /data", "thaw /data"}) {
		t.Fatalf("calls %v", ops.calls)
	}
}

func TestAFreezeIsBoundedAndAbsolute(t *testing.T) {
	f := New(&fakeOps{})
	for _, c := range []struct {
		path    string
		seconds int
	}{{"data", 5}, {"/data", 0}, {"/data", MaxSeconds + 1}} {
		if _, err := f.Freeze(c.path, c.seconds); err == nil {
			t.Errorf("%q for %d seconds was accepted", c.path, c.seconds)
		}
	}
}

type failingOps struct{ fakeOps }

func (o *failingOps) Freeze(string) error { return errors.New("not a mount point") }

func TestAFailedFreezeLeavesNothingFrozen(t *testing.T) {
	f := New(&failingOps{})
	if _, err := f.Freeze("/data", 5); err == nil {
		t.Fatal("no error")
	}
	if len(f.Frozen()) != 0 {
		t.Fatal("frozen after a failure")
	}
}
