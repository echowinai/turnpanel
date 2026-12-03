//go:build !unix

package vmsetup

import "io/fs"

func groupOf(fs.FileInfo) (int, bool) { return 0, false }
