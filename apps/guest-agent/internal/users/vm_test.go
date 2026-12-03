package users

import (
	"fmt"
	osuser "os/user"
	"strings"
	"testing"
)

func fakeVM(existing map[string]bool) (*VM, *[]string) {
	var calls []string
	return &VM{
		Run: func(name string, args ...string) ([]byte, error) {
			calls = append(calls, name+" "+strings.Join(args, " "))
			return nil, nil
		},
		LookupUser: func(n string) (*osuser.User, error) {
			if existing[n] {
				return &osuser.User{Uid: "2001", Gid: "2001", HomeDir: "/home/" + n}, nil
			}
			return nil, osuser.UnknownUserError(n)
		},
		LookupGroup: func(n string) (*osuser.Group, error) { return &osuser.Group{Name: n}, nil },
	}, &calls
}

func TestEnsureSkipsExistingUser(t *testing.T) {
	vm, calls := fakeVM(map[string]bool{"m-abc": true})
	if err := vm.Ensure("m-abc", 2001, "Ada"); err != nil {
		t.Fatal(err)
	}
	if len(*calls) != 0 {
		t.Fatalf("expected no commands, got %v", *calls)
	}
}

func TestRemoveUsesRemoveHomeUnlessKept(t *testing.T) {
	vm, calls := fakeVM(map[string]bool{"m-abc": true})
	_ = vm.Remove("m-abc", false)
	_ = vm.Remove("m-abc", true)
	want := []string{"deluser --remove-home m-abc", "deluser m-abc"}
	if fmt.Sprint(*calls) != fmt.Sprint(want) {
		t.Fatalf("got %v want %v", *calls, want)
	}
}

func TestValidateNameRefusesShellAndPathTricks(t *testing.T) {
	for _, bad := range []string{"", "root", "../x", "a b", "m-1;rm", "-rf", "A", "m/1"} {
		if ValidateName(bad) == nil {
			t.Errorf("%q should be refused", bad)
		}
	}
	for _, ok := range []string{"m-3kf9a2", "space-runner", "tp-browser"} {
		if err := ValidateName(ok); err != nil {
			t.Errorf("%q: %v", ok, err)
		}
	}
}

func TestLookupMapsUnknownUserToNotFound(t *testing.T) {
	vm, _ := fakeVM(nil)
	_, err := vm.Lookup("m-nobody")
	if err == nil || !strings.Contains(err.Error(), "not_found") {
		t.Fatalf("got %v", err)
	}
}
