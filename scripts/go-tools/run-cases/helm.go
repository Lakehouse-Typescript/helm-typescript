package main

import (
	"bytes"
	"errors"
	"fmt"
	"log"
	"log/slog"
	"maps"
	"os"
	"slices"
	"strings"
	"text/template"

	"github.com/Masterminds/semver/v3"
	"github.com/gobwas/glob"
	goyaml "go.yaml.in/yaml/v3"
	"helm.sh/helm/v4/pkg/chart/common"
	"helm.sh/helm/v4/pkg/chart/common/util"
	"helm.sh/helm/v4/pkg/chart/loader/archive"
	chart "helm.sh/helm/v4/pkg/chart/v2"
	"helm.sh/helm/v4/pkg/chart/v2/loader"
	chartutil "helm.sh/helm/v4/pkg/chart/v2/util"
	"helm.sh/helm/v4/pkg/engine"
	release "helm.sh/helm/v4/pkg/release/v1"
	releaseutil "helm.sh/helm/v4/pkg/release/v1/util"
	"helm.sh/helm/v4/pkg/repo/v1"
	"helm.sh/helm/v4/pkg/strvals"
	"sigs.k8s.io/yaml"
)

var releaseOptions = common.ReleaseOptions{Name: "r", Namespace: "ns", Revision: 1, IsInstall: true}

// renderTemplate renders a template of a small chart. The values are YAML.
func renderTemplate(input struct{ Template, Values string }) (any, error) {
	values := map[string]any{}
	if err := yaml.Unmarshal([]byte(input.Values), &values); err != nil {
		return nil, err
	}
	sample := &chart.Chart{
		Metadata:  &chart.Metadata{Name: "c", Version: "0.1.0", APIVersion: "v2", AppVersion: "1.0"},
		Values:    values,
		Templates: []*common.File{{Name: "templates/t.yaml", Data: []byte(input.Template)}},
	}
	renderValues, err := util.ToRenderValues(sample, map[string]any{}, releaseOptions, common.DefaultCapabilities)
	if err != nil {
		return nil, err
	}
	files, err := engine.Render(sample, renderValues)
	return files["c/templates/t.yaml"], err
}

// renderChart does what "helm template" does with the files of a chart. The answer has the log lines, sorted.
func renderChart(input struct {
	Files  map[string]string
	Values string
}) (any, error) {
	var logged bytes.Buffer
	hideTime := func(_ []string, attribute slog.Attr) slog.Attr {
		if attribute.Key == slog.TimeKey {
			return slog.Attr{}
		}
		return attribute
	}
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, &slog.HandlerOptions{ReplaceAttr: hideTime})))
	log.SetFlags(0)
	defer slog.SetDefault(previous)

	answer := map[string]any{}
	if files, err := renderChartFiles(input.Files, input.Values); err != nil {
		answer["error"] = err.Error()
	} else {
		answer["files"] = files
	}
	lines := strings.FieldsFunc(logged.String(), func(character rune) bool { return character == '\n' })
	slices.Sort(lines)
	answer["log"] = append([]string{}, lines...)
	return answer, nil
}

func renderChartFiles(texts map[string]string, valuesText string) (map[string]string, error) {
	files := []*archive.BufferedFile{}
	for _, name := range slices.Sorted(maps.Keys(texts)) {
		files = append(files, &archive.BufferedFile{Name: name, Data: []byte(texts[name])})
	}
	loaded, err := loader.LoadFiles(files)
	if err != nil {
		return nil, err
	}
	values, err := loader.LoadValues(strings.NewReader(valuesText))
	if err != nil {
		return nil, err
	}
	if err := chartutil.ProcessDependencies(loaded, values); err != nil {
		return nil, err
	}
	renderValues, err := util.ToRenderValues(loaded, values, releaseOptions, common.DefaultCapabilities)
	if err != nil {
		return nil, err
	}
	return engine.Render(loaded, renderValues)
}

// renderRelease does what "helm get all --template" does. The release is the JSON that Helm stores.
func renderRelease(input struct {
	Release  *release.Release
	Template string
}) (any, error) {
	input.Release.Labels = map[string]string{"a": "b"}
	parsed, err := template.New("_").Parse(input.Template)
	if err != nil {
		return nil, err
	}
	var output bytes.Buffer
	err = parsed.Execute(&output, map[string]any{"Release": input.Release})
	return output.String(), err
}

func sortManifests(input struct{ Files map[string]string }) (any, error) {
	hooks, manifests, err := releaseutil.SortManifests(input.Files, nil, releaseutil.InstallOrder)
	if err != nil {
		return nil, err
	}
	type entry struct {
		Source  string `json:"source"`
		Content string `json:"content"`
	}
	documents := []entry{}
	for _, manifest := range manifests {
		documents = append(documents, entry{manifest.Name, manifest.Content})
	}
	return map[string]any{"hooks": append([]*release.Hook{}, hooks...), "manifests": documents}, nil
}

func validateSchema(input struct{ Schema, Values string }) (any, error) {
	values := map[string]any{}
	if err := yaml.Unmarshal([]byte(input.Values), &values); err != nil {
		return nil, err
	}
	return "valid", util.ValidateAgainstSingleSchema(values, []byte(input.Schema))
}

func setValues(input struct{ Mode, Text string }) (any, error) {
	values := map[string]any{}
	var err error
	switch input.Mode {
	case "string":
		err = strvals.ParseIntoString(input.Text, values)
	case "json":
		err = strvals.ParseJSON(input.Text, values)
	case "literal":
		err = strvals.ParseLiteralInto(input.Text, values)
	default:
		err = strvals.ParseInto(input.Text, values)
	}
	if err != nil {
		return nil, err
	}
	return values, nil
}

func parseVersions(input struct{ Version, Other string }) (any, error) {
	answer := []string{}
	add := func(version *semver.Version, err error) *semver.Version {
		if err != nil {
			answer = append(answer, "error: "+err.Error())
			return nil
		}
		answer = append(answer, fmt.Sprintf("%s, %q, %q, %q", version, version.Prerelease(), version.Metadata(), version.Original()))
		return version
	}
	add(semver.StrictNewVersion(input.Version))
	version := add(semver.NewVersion(input.Version))
	other := add(semver.NewVersion(input.Other))
	if version != nil && other != nil {
		answer = append(answer, fmt.Sprint(version.Compare(other)))
	}
	return answer, nil
}

func checkConstraint(input struct{ Constraint, Version string }) (any, error) {
	constraint, err := semver.NewConstraint(input.Constraint)
	if err != nil {
		return nil, err
	}
	version, err := semver.NewVersion(input.Version)
	if err != nil {
		return nil, err
	}
	return fmt.Sprint(constraint.Check(version)), nil
}

func matchGlob(input struct {
	Pattern string
	Names   []string
}) (any, error) {
	pattern, err := glob.Compile(input.Pattern, '/')
	if err != nil {
		// Like Files.Glob in pkg/engine/files.go.
		pattern = glob.MustCompile("**")
	}
	matches := []bool{}
	for _, name := range input.Names {
		matches = append(matches, pattern.Match(name))
	}
	return matches, nil
}

func loadIndex(input struct{ Text string }) (any, error) {
	return withFile(input.Text, func(file string) (string, error) {
		index, err := repo.LoadIndexFile(file)
		if err != nil {
			return "", err
		}
		index.ServerInfo, index.PublicKeys, index.Annotations = nil, nil, nil
		text, err := yaml.Marshal(index)
		return string(text), err
	})
}

func loadRepositoryFile(input struct{ Text string }) (any, error) {
	return withFile(input.Text, func(file string) (string, error) {
		content, err := repo.LoadFile(file)
		if err != nil {
			return "", err
		}
		text, err := yaml.Marshal(content)
		return string(text), err
	})
}

// withFile gives an action a file with some text. In errors, the file is called FILE.
func withFile(text string, action func(file string) (string, error)) (any, error) {
	file, err := os.CreateTemp("", "helm-case-")
	if err != nil {
		return nil, err
	}
	defer os.Remove(file.Name())
	if _, err := file.WriteString(text); err != nil {
		return nil, err
	}
	if err := file.Close(); err != nil {
		return nil, err
	}
	output, err := action(file.Name())
	if err != nil {
		return nil, errors.New(strings.ReplaceAll(err.Error(), file.Name(), "FILE"))
	}
	return output, nil
}

func loadPluginFile(input struct{ Text string }) (any, error) {
	metadata, err := loadPluginMetadata([]byte(input.Text))
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"apiVersion": metadata.APIVersion, "name": metadata.Name, "version": metadata.Version, "type": metadata.Type, "runtime": metadata.Runtime,
		"sourceURL": metadata.SourceURL, "config": withoutZeros(metadata.Config), "runtimeConfig": withoutZeros(metadata.RuntimeConfig),
	}, nil
}

// withoutZeros returns the fields of a configuration that say something, with their names in a plugin.yaml file.
func withoutZeros(config any) map[string]any {
	text, err := goyaml.Marshal(config)
	if err != nil {
		panic(err)
	}
	fields := map[string]any{}
	if err := goyaml.Unmarshal(text, &fields); err != nil {
		panic(err)
	}
	dropZeros(fields)
	return fields
}

func dropZeros(value any) (isZero bool) {
	switch value := value.(type) {
	case map[string]any:
		for key, field := range value {
			if dropZeros(field) {
				delete(value, key)
			}
		}
		return len(value) == 0
	case []any:
		for _, item := range value {
			dropZeros(item)
		}
		return len(value) == 0
	}
	return value == nil || value == "" || value == 0 || value == false
}
