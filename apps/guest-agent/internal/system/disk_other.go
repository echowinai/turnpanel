//go:build !unix

package system

func readDisk(string) Used { return Used{} }

func separateWorkDisk(path string) *Used { return nil }
