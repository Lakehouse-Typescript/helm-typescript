// Runs cases with Helm's own code and prints what it answers. scripts/record-go-results.mjs uses it.
//
// Every line of the input is a JSON object with the "area" that a case belongs to and its "input". For every line, the
// output has an object with either the "output", a text or a structure, or the "error".
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"log"
	"log/slog"
	"os"
)

type (
	success struct {
		Output any `json:"output"`
	}
	failure struct {
		Error string `json:"error"`
	}
)

var areas = map[string]func(input json.RawMessage) (any, error){
	"chart-rendering":     area(renderChart),
	"file-globs":          area(matchGlob),
	"kubeconfigs":         area(loadKubeconfig),
	"label-selectors":     area(matchLabels),
	"manifest-sorting":    area(sortManifests),
	"object-ages":         area(formatAge),
	"object-readiness":    area(checkReadiness),
	"object-status":       area(computeStatus),
	"object-tables":       area(printTables),
	"patches":             area(createPatch),
	"plugin-files":        area(loadPluginFile),
	"post-rendering":      area(postRender),
	"release-templates":   area(renderRelease),
	"repository-files":    area(loadRepositoryFile),
	"repository-indexes":  area(loadIndex),
	"schemas":             area(validateSchema),
	"set-values":          area(setValues),
	"template-functions":  area(renderTemplate),
	"template-syntax":     area(renderTemplate),
	"toml":                area(renderTemplate),
	"version-constraints": area(checkConstraint),
	"versions":            area(parseVersions),
	"yaml-comments":       area(rewriteYaml),
	"yaml-reading":        area(readYaml),
	"yaml-writing":        area(writeYaml),
}

func area[Input any](run func(Input) (any, error)) func(json.RawMessage) (any, error) {
	return func(raw json.RawMessage) (any, error) {
		var input Input
		if err := json.Unmarshal(raw, &input); err != nil {
			log.Fatalf("%v in %s", err, raw)
		}
		return run(input)
	}
}

func main() {
	// Cases that need the log ask for it.
	slog.SetDefault(slog.New(slog.DiscardHandler))
	log.SetFlags(0)
	input := bufio.NewReader(os.Stdin)
	output := bufio.NewWriter(os.Stdout)
	defer output.Flush()
	encoder := json.NewEncoder(output)
	encoder.SetEscapeHTML(false)
	decoder := json.NewDecoder(input)
	for decoder.More() {
		var line struct {
			Area  string
			Input json.RawMessage
		}
		if err := decoder.Decode(&line); err != nil {
			log.Fatal(err)
		}
		run, ok := areas[line.Area]
		if !ok {
			log.Fatalf("unknown area %q", line.Area)
		}
		if err := encoder.Encode(runCase(run, line.Input)); err != nil {
			log.Fatal(err)
		}
	}
}

func runCase(run func(json.RawMessage) (any, error), input json.RawMessage) (result any) {
	defer func() {
		if problem := recover(); problem != nil {
			result = failure{fmt.Sprint("panic: ", problem)}
		}
	}()
	output, err := run(input)
	if err != nil {
		return failure{err.Error()}
	}
	return success{output}
}
