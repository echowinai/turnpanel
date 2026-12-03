package protocol

import "encoding/json"

// Error is the structured error carried by a failed response. Handlers return
// it to choose the code the host sees; any other error becomes "internal".
type Error struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

// Error codes the agent uses.
const (
	CodeInvalidInput   = "invalid_input"
	CodeNotFound       = "not_found"
	CodeForbidden      = "forbidden"
	CodeNotImplemented = "not_implemented"
	CodeInternal       = "internal"
	CodeBusy           = "busy"
)

// Errf builds an Error with a formatted message. Messages say what happened
// and what the caller can do next.
func Errf(code, format string, args ...any) *Error {
	return &Error{Code: code, Message: sprintf(format, args...)}
}

// Control frames. Each carries its discriminator in "t".

type Auth struct {
	T        string `json:"t"`
	Token    string `json:"token"`
	Protocol int    `json:"protocol"`
}

type Req struct {
	T      string          `json:"t"`
	ID     uint64          `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params,omitempty"`
}

type Res struct {
	T      string `json:"t"`
	ID     uint64 `json:"id"`
	Result any    `json:"result,omitempty"`
	Error  *Error `json:"error,omitempty"`
}

type Evt struct {
	T     string `json:"t"`
	Event string `json:"event"`
	Data  any    `json:"data"`
}

type Ack struct {
	T      string `json:"t"`
	Stream uint32 `json:"stream"`
	Seq    uint64 `json:"seq"`
}

// Kind peeks at the discriminator of a control payload.
func Kind(control []byte) (string, error) {
	var head struct {
		T string `json:"t"`
	}
	if err := json.Unmarshal(control, &head); err != nil {
		return "", err
	}
	return head.T, nil
}
