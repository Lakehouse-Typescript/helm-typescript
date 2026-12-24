package main

import (
	_ "unsafe" // for go:linkname

	_ "helm.sh/helm/v4/pkg/action"

	"helm.sh/helm/v4/internal/plugin"
)

// Functions of Helm that other packages can't normally call.

//go:linkname annotateAndMerge helm.sh/helm/v4/pkg/action.annotateAndMerge
func annotateAndMerge(files map[string]string) (string, error)

//go:linkname splitAndDeannotate helm.sh/helm/v4/pkg/action.splitAndDeannotate
func splitAndDeannotate(stream, fallbackPrefix string) (map[string]string, error)

//go:linkname loadPluginMetadata helm.sh/helm/v4/internal/plugin.loadMetadata
func loadPluginMetadata(content []byte) (*plugin.Metadata, error)
