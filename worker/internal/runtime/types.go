package runtime

import "regexp"

// Platform-independent protocol types. The journal and admission socket need
// Linux, but the coordinator and job executor do not, so they are tested on any OS.

var (
	uuidPattern      = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	containerPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

type Action string

const (
	Sleep Action = "sleep"
	Wake  Action = "wake"
)

// Operation is accepted over the authenticated control channel. The local
// session and attempt bind that authority to a worker admission decision.
type Operation struct {
	ID         string   `json:"id"`
	Generation string   `json:"generation"`
	Session    string   `json:"session"`
	Attempt    string   `json:"attempt"`
	Revision   int64    `json:"revision"`
	Action     Action   `json:"action"`
	Members    []string `json:"members"`
}

// AdmissionRequest and AdmissionResponse are the local proxy protocol.
type AdmissionRequest struct {
	Type       string `json:"type"`
	Session    string `json:"session"`
	Generation string `json:"generation"`
	Route      string `json:"route"`
	Handle     string `json:"handle,omitempty"`
}

type AdmissionResponse struct {
	Phase  string `json:"phase"`
	Handle string `json:"handle,omitempty"`
	Error  string `json:"error,omitempty"`
}

// Outcome is the terminal result of one job. A failure is either unchanged
// (nothing was mutated, or every touched member was rolled back) or uncertain
// (members may be in mixed states and the receipt fences further work).
type Outcome struct {
	Succeeded  []string `json:"succeeded,omitempty"`
	Failed     string   `json:"failed,omitempty"`
	Uncertain  bool     `json:"uncertain,omitempty"`
	RolledBack bool     `json:"rolledBack,omitempty"`
}

// Unchanged reports a failed job that left every member as it found them.
func (o Outcome) Unchanged() bool {
	return o.Failed != "" && !o.Uncertain
}

func validMembers(members []string) bool {
	if len(members) == 0 || len(members) > 512 {
		return false
	}
	seen := make(map[string]bool, len(members))
	for _, member := range members {
		if !containerPattern.MatchString(member) || seen[member] {
			return false
		}
		seen[member] = true
	}
	return true
}
