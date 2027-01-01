package agent

import (
	"slices"
	"testing"
)

func TestPackageOwnershipAndLastRemoval(t *testing.T) {
	st, err := inventory([]byte("P:git\nV:2\n\nP:tree\nV:1\n\nP:.turnpanel-env\nV:3\nD:tree git\n"))
	if err != nil || st.Installed["tree"] != "1" || len(st.Installed) != 2 {
		t.Fatal(st, err)
	}
	for _, tc := range []struct {
		names []string
		plan  []string
	}{
		{[]string{"tree", "git"}, nil},
		{[]string{"git"}, []string{"add", "--virtual", ".turnpanel-env=4", "git"}},
		{nil, []string{"del", ".turnpanel-env"}},
	} {
		got, err := packagePlan(packageRequest{Action: "sync", Packages: tc.names, Offline: true}, st)
		if err != nil {
			t.Fatal(err)
		}
		if tc.plan != nil {
			tc.plan = append([]string{"--cache-dir", "/var/cache/apk", "--no-network"}, tc.plan...)
		}
		if !slices.Equal(got, tc.plan) {
			t.Errorf("%q, want %q", got, tc.plan)
		}
	}
}

func TestPackageArguments(t *testing.T) {
	for _, p := range []packageRequest{{Action: "sync", Packages: []string{"--help"}}, {Action: "search", Query: "../*"}, {Action: "remove"}} {
		if _, err := packagePlan(p, packageState{}); err == nil {
			t.Fatalf("accepted %+v", p)
		}
	}
}

func TestPartialPackageInstallCannotPassVerification(t *testing.T) {
	st, err := inventory([]byte("P:.turnpanel-env\nV:1\nD:tree\n"))
	if err != nil || st.verified() {
		t.Fatal(st, err)
	}
	args, err := packagePlan(packageRequest{Action: "sync", Packages: []string{"tree"}}, st)
	if err != nil || len(args) == 0 {
		t.Fatal("retry skipped", err)
	}
}
