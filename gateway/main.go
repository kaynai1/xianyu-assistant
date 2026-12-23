// fishagent-gateway: tiny local companion for the portable FishAgent app.
//  - Web gateway (default 127.0.0.1:18080): serves apps/web/dist and reverse-proxies /api (incl. WebSocket) to the API.
//  - Local S3-compatible object store (default 127.0.0.1:19000): path-style GET/PUT/DELETE/list for FishAgent's S3 adapter.
package main

import (
	"crypto/md5"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func env(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func main() {
	webPort := env("GATEWAY_WEB_PORT", "18080")
	webRoot := env("GATEWAY_WEB_ROOT", "web")
	apiTarget := env("GATEWAY_API_TARGET", "http://127.0.0.1:18081")
	s3Port := env("GATEWAY_S3_PORT", "19000")
	s3Root := env("GATEWAY_S3_ROOT", "objects")

	target, err := url.Parse(apiTarget)
	if err != nil {
		log.Fatalf("bad GATEWAY_API_TARGET: %v", err)
	}
	proxy := httputil.NewSingleHostReverseProxy(target)
	proxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		log.Printf("proxy error %s %s: %v", r.Method, r.URL.Path, err)
		http.Error(w, "API unavailable", http.StatusBadGateway)
	}
	proxy.FlushInterval = -1

	webMux := http.NewServeMux()
	webMux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		proxy.ServeHTTP(w, r)
	})
	webMux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		serveStatic(w, r, webRoot)
	})

	go func() {
		log.Printf("s3 listening on 127.0.0.1:%s root=%s", s3Port, s3Root)
		if err := http.ListenAndServe("127.0.0.1:"+s3Port, s3Handler{s3Root: s3Root}); err != nil {
			log.Fatalf("s3 server: %v", err)
		}
	}()

	log.Printf("gateway listening on 127.0.0.1:%s root=%s api=%s", webPort, webRoot, apiTarget)
	if err := http.ListenAndServe("127.0.0.1:"+webPort, webMux); err != nil {
		log.Fatalf("gateway server: %v", err)
	}
}

func serveStatic(w http.ResponseWriter, r *http.Request, root string) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	clean := filepath.Clean("/" + r.URL.Path)
	full := filepath.Join(root, filepath.FromSlash(clean))
	if !strings.HasPrefix(full, filepath.Clean(root)) {
		http.NotFound(w, r)
		return
	}
	info, err := os.Stat(full)
	if err != nil || info.IsDir() {
		// SPA fallback
		http.ServeFile(w, r, filepath.Join(root, "index.html"))
		return
	}
	if ctype := mime.TypeByExtension(filepath.Ext(full)); ctype != "" {
		w.Header().Set("Content-Type", ctype)
	}
	http.ServeFile(w, r, full)
}

type s3Handler struct{ s3Root string }

func (h s3Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, PUT, HEAD, DELETE, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "*")
	w.Header().Set("Access-Control-Expose-Headers", "ETag, Content-Type, Content-Length")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusOK)
		return
	}
	raw := strings.TrimPrefix(r.URL.Path, "/")
	parts := strings.SplitN(raw, "/", 2)
	bucket := parts[0]
	if bucket == "" {
		http.Error(w, "missing bucket", http.StatusBadRequest)
		return
	}
	bucketDir := filepath.Join(h.s3Root, bucket)
	if strings.Contains(bucket, "..") {
		http.Error(w, "bad bucket", http.StatusBadRequest)
		return
	}
	key := ""
	hasKey := false
	if len(parts) == 2 && parts[1] != "" {
		key = parts[1]
		hasKey = true
	}

	// Bucket-level operations.
	if !hasKey {
		switch r.Method {
		case http.MethodHead:
			if st, err := os.Stat(bucketDir); err == nil && st.IsDir() {
				w.WriteHeader(http.StatusOK)
			} else {
				w.WriteHeader(http.StatusNotFound)
			}
		case http.MethodPut:
			if err := os.MkdirAll(bucketDir, 0o755); err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			h.list(w, r, bucket, bucketDir)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
		return
	}

	// Object-level operations.
	target := filepath.Join(bucketDir, filepath.FromSlash(key))
	if !strings.HasPrefix(filepath.Clean(target), filepath.Clean(h.s3Root)+string(os.PathSeparator)) || strings.Contains(key, "..") {
		http.Error(w, "bad key", http.StatusBadRequest)
		return
	}
	switch r.Method {
	case http.MethodPut:
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		if err := os.WriteFile(target, body, 0o644); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		ctype := r.Header.Get("Content-Type")
		if ctype == "" {
			ctype = "application/octet-stream"
		}
		_ = os.WriteFile(target+".fmeta", []byte(ctype), 0o644)
		sum := md5.Sum(body)
		w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
		w.WriteHeader(http.StatusOK)
	case http.MethodGet, http.MethodHead:
		st, err := os.Stat(target)
		if err != nil || st.IsDir() {
			http.Error(w, "<Error><Code>NoSuchKey</Code></Error>", http.StatusNotFound)
			return
		}
		ctype := ""
		if b, err := os.ReadFile(target + ".fmeta"); err == nil {
			ctype = strings.TrimSpace(string(b))
		}
		if ctype == "" {
			ctype = mime.TypeByExtension(filepath.Ext(target))
		}
		if ctype == "" {
			ctype = "application/octet-stream"
		}
		w.Header().Set("Content-Type", ctype)
		http.ServeFile(w, r, target)
	case http.MethodDelete:
		if err := os.Remove(target); err != nil && !os.IsNotExist(err) {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		_ = os.Remove(target + ".fmeta")
		w.WriteHeader(http.StatusNoContent)
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

type listResult struct {
	XMLName     xml.Name   `xml:"ListBucketResult"`
	Xmlns       string     `xml:"xmlns,attr"`
	Name        string     `xml:"Name"`
	Prefix      string     `xml:"Prefix"`
	KeyCount    int        `xml:"KeyCount"`
	MaxKeys     int        `xml:"MaxKeys"`
	IsTruncated bool       `xml:"IsTruncated"`
	Contents    []listItem `xml:"Contents"`
}

type listItem struct {
	Key          string `xml:"Key"`
	LastModified string `xml:"LastModified"`
	ETag         string `xml:"ETag"`
	Size         int64  `xml:"Size"`
	StorageClass string `xml:"StorageClass"`
}

func (h s3Handler) list(w http.ResponseWriter, r *http.Request, bucket, bucketDir string) {
	prefix := r.URL.Query().Get("prefix")
	enc := r.URL.Query().Get("encoding-type") == "url"
	res := listResult{Xmlns: "http://s3.amazonaws.com/doc/2006-03-01/", Name: bucket, Prefix: prefix, MaxKeys: 1000}
	_ = filepath.Walk(bucketDir, func(path string, info os.FileInfo, err error) error {
		if err != nil || info == nil || info.IsDir() {
			return nil
		}
		if strings.HasSuffix(path, ".fmeta") {
			return nil
		}
		rel, err := filepath.Rel(bucketDir, path)
		if err != nil {
			return nil
		}
		key := filepath.ToSlash(rel)
		if !strings.HasPrefix(key, prefix) {
			return nil
		}
		outKey := key
		if enc {
			outKey = uriEncode(key)
		}
		sum := ""
		if b, err := os.ReadFile(path); err == nil {
			m := md5.Sum(b)
			sum = `"` + hex.EncodeToString(m[:]) + `"`
		}
		res.Contents = append(res.Contents, listItem{Key: outKey, LastModified: info.ModTime().UTC().Format(time.RFC3339), ETag: sum, Size: info.Size(), StorageClass: "STANDARD"})
		return nil
	})
	res.KeyCount = len(res.Contents)
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprint(w, xml.Header)
	_ = xml.NewEncoder(w).Encode(res)
}

func uriEncode(s string) string {
	u := url.URL{Path: s}
	return u.EscapedPath()
}
