package sandbox

import (
	"reflect"
	"testing"
)

func TestUsernsReadsBindsAFolderAndTheProgram(t *testing.T) {
	spec, argv, err := ParseUserns([]string{
		"--bind", "/srv/data/backup-staging/t1/copies/cluster.db:/srv/data/backup-staging/t1/view/org/cluster.db",
		"--bind", "/srv/data/spaces/spc_1/folder/:/srv/data/backup-staging/t1/view/spaces/spc_1/space",
		"--chdir", "/srv/data/backup-staging/t1/view",
		"--", "/opt/turnpanel/bin/restic", "backup", "--json", "org", "spaces",
	})
	if err != nil {
		t.Fatal(err)
	}
	want := UsernsSpec{
		Binds: []Bind{
			{Source: "/srv/data/backup-staging/t1/copies/cluster.db", Target: "/srv/data/backup-staging/t1/view/org/cluster.db"},
			{Source: "/srv/data/spaces/spc_1/folder", Target: "/srv/data/backup-staging/t1/view/spaces/spc_1/space"},
		},
		Dir: "/srv/data/backup-staging/t1/view",
	}
	if !reflect.DeepEqual(spec, want) {
		t.Fatalf("spec = %+v", spec)
	}
	if !reflect.DeepEqual(argv, []string{"/opt/turnpanel/bin/restic", "backup", "--json", "org", "spaces"}) {
		t.Fatalf("argv = %v", argv)
	}
	back, err := decodeUserns(spec.encode())
	if err != nil || !reflect.DeepEqual(back, spec) {
		t.Fatalf("the spec doesn't survive the trip to the namespaced stage: %+v %v", back, err)
	}
}

func TestUsernsRefusesWhatItCantDoSafely(t *testing.T) {
	for _, args := range [][]string{
		{},
		{"--"},
		{"restic", "backup"},
		{"--bind", "relative:/abs", "--", "true"},
		{"--bind", "/abs", "--", "true"},
		{"--bind", "/src:/", "--", "true"},
		{"--chdir", "here", "--", "true"},
		{"--chdir"},
		{"--bogus", "--", "true"},
	} {
		if _, _, err := ParseUserns(args); err == nil {
			t.Errorf("%q was accepted", args)
		}
	}
}
