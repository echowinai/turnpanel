package fs

import (
	"github.com/echowinai/turnpanel/apps/guest-agent/internal/users"
	"testing"
)

func TestUploadDiskAndPublish(t *testing.T) {
	_, mapper := newRoot(t)
	svc := &Service{Paths: mapper, Users: &users.Host{HomeRoot: ""}}
	free, err := svc.Free("m-abc", "/work/new/data.bin")
	if err != nil || free == 0 {
		t.Fatalf("free: %d %v", free, err)
	}
	if err := svc.Write("m-abc", "/work/.upload-part", []byte("abc"), WriteOptions{Truncate: true}); err != nil {
		t.Fatal(err)
	}
	if err := svc.Write("m-abc", "/work/.upload-part", []byte("def"), WriteOptions{Offset: 3}); err != nil {
		t.Fatal(err)
	}
	if err := svc.Publish("m-abc", "/work/.upload-part", "/work/data.bin", true); err != nil {
		t.Fatal(err)
	}
	data, _, err := svc.Read("m-abc", "/work/data.bin", 0, 6)
	if err != nil || string(data) != "abcdef" {
		t.Fatalf("published: %q %v", data, err)
	}
	if err := svc.Write("m-abc", "/work/.second-part", []byte("other"), WriteOptions{Truncate: true}); err != nil {
		t.Fatal(err)
	}
	if err := svc.Publish("m-abc", "/work/.second-part", "/work/data.bin", true); err == nil {
		t.Fatal("exclusive publish overwrote the destination")
	}
	data, _, _ = svc.Read("m-abc", "/work/data.bin", 0, 6)
	if string(data) != "abcdef" {
		t.Fatal("destination changed after refused publish")
	}
}
