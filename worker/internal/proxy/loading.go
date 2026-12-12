package proxy

import (
	"crypto/rand"
	_ "embed"
	"encoding/base64"
	"html/template"
	"net/http"
)

//go:embed loading.html
var loadingPage string

var loadingTemplate = template.Must(template.New("loading").Parse(loadingPage))

func writeWaiting(w http.ResponseWriter, r *http.Request, handle string) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Retry-After", "2")
	if !isNavigation(r) {
		http.Error(w, "Application is temporarily unavailable", http.StatusServiceUnavailable)
		return
	}
	var random [18]byte
	if _, err := rand.Read(random[:]); err != nil {
		http.Error(w, "Application is temporarily unavailable", http.StatusServiceUnavailable)
		return
	}
	nonce := base64.RawStdEncoding.EncodeToString(random[:])
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'nonce-"+nonce+"'; script-src 'nonce-"+nonce+"'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
	w.WriteHeader(http.StatusServiceUnavailable)
	_ = loadingTemplate.Execute(w, struct{ Nonce, Handle string }{Nonce: nonce, Handle: handle})
}
