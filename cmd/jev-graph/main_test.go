package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRunIncludesSingleCharacterExports(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "main.go"), []byte("package main\ntype T struct{}\nfunc F() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	if err := run([]string{"-root", root, "-quiet"}, &stdout, &stderr); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(stdout.String(), "main.go->T F") {
		t.Fatalf("output = %q", stdout.String())
	}
}

func TestRunRejectsInvalidRootAndOutput(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if err := run([]string{"-root", filepath.Join(t.TempDir(), "missing"), "-quiet"}, &stdout, &stderr); err == nil {
		t.Fatal("expected invalid root error")
	}

	root := t.TempDir()
	badParent := filepath.Join(root, "not-a-directory")
	if err := os.WriteFile(badParent, nil, 0644); err != nil {
		t.Fatal(err)
	}
	if err := run([]string{"-root", root, "-out", filepath.Join(badParent, "graph.txt"), "-quiet"}, &stdout, &stderr); err == nil {
		t.Fatal("expected output error")
	}
}

func TestRunSkipsNestedGitRepositories(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".git"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "app.go"), []byte("package main\nfunc MainApp() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "nested", ".git"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "nested", "leak.go"), []byte("package nested\nfunc Leaked() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	if err := run([]string{"-root", root, "-quiet"}, &stdout, &stderr); err != nil {
		t.Fatal(err)
	}
	out := stdout.String()
	if !strings.Contains(out, "app.go->MainApp") {
		t.Fatalf("expected MainApp in output, got %q", out)
	}
	if strings.Contains(out, "Leaked") {
		t.Fatalf("nested git repo leaked into output: %q", out)
	}
}

func TestRunSkipsPyvenvTestdataAndGeneratedGo(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "service.go"), []byte("package main\nfunc RealService() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "api.pb.go"), []byte("package main\nfunc ProtoGenerated() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "testdata"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "testdata", "fixture.go"), []byte("package testdata\nfunc FixtureOnly() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "custom_env"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "custom_env", "pyvenv.cfg"), []byte("home = /usr/bin\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "custom_env", "venv_pkg.go"), []byte("package env\nfunc VenvLeak() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	if err := run([]string{"-root", root, "-quiet"}, &stdout, &stderr); err != nil {
		t.Fatal(err)
	}
	out := stdout.String()
	if !strings.Contains(out, "service.go->RealService") {
		t.Fatalf("expected RealService in output, got %q", out)
	}
	for _, forbidden := range []string{"ProtoGenerated", "FixtureOnly", "VenvLeak"} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("unexpected symbol %s in output: %q", forbidden, out)
		}
	}
}
