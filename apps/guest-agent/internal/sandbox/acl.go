package sandbox

import "encoding/binary"

// The default ACL on a container's space folder (space-runtime.md section 9.3): whoever makes a file in
// it inside the container, the service account outside keeps reading and writing it, so the server
// reaches TurnPanel's files as it does in a VM.

// ACLXattr is the extended attribute that holds a folder's default ACL.
const ACLXattr = "system.posix_acl_default"

const (
	aclUserObj  = 0x01
	aclUser     = 0x02
	aclGroupObj = 0x04
	aclMask     = 0x10
	aclOther    = 0x20
	aclNoID     = 0xffffffff
)

// DefaultACL is the xattr value (posix_acl_xattr format, version 2): the owner, the service account and the
// group may read, write and enter; others may read and enter.
func DefaultACL(uid uint32) []byte {
	entries := []struct {
		tag, perm uint16
		id        uint32
	}{
		{aclUserObj, 7, aclNoID},
		{aclUser, 7, uid},
		{aclGroupObj, 7, aclNoID},
		{aclMask, 7, aclNoID},
		{aclOther, 5, aclNoID},
	}
	b := make([]byte, 4, 4+8*len(entries))
	binary.LittleEndian.PutUint32(b, 2)
	for _, e := range entries {
		b = binary.LittleEndian.AppendUint16(b, e.tag)
		b = binary.LittleEndian.AppendUint16(b, e.perm)
		b = binary.LittleEndian.AppendUint32(b, e.id)
	}
	return b
}
