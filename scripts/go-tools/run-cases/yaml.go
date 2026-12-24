package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"

	goyaml "go.yaml.in/yaml/v3"
	"sigs.k8s.io/yaml"
)

type yamlText struct {
	Text string
	// Base64 stands for Text when that is no valid Unicode.
	Base64 string
	Strict bool
}

func (input yamlText) bytes() ([]byte, error) {
	if input.Base64 != "" {
		return base64.StdEncoding.DecodeString(input.Base64)
	}
	return []byte(input.Text), nil
}

func readYaml(input yamlText) (any, error) {
	text, err := input.bytes()
	if err != nil {
		return nil, err
	}
	convert := yaml.YAMLToJSON
	if input.Strict {
		convert = yaml.YAMLToJSONStrict
	}
	converted, err := convert(text)
	if err != nil {
		return nil, err
	}
	var value any
	if err := json.Unmarshal(converted, &value); err != nil {
		return nil, err
	}
	return value, nil
}

func writeYaml(input struct {
	Value  any
	Pretty bool
}) (any, error) {
	if !input.Pretty {
		text, err := yaml.Marshal(input.Value)
		return string(text), err
	}
	var text bytes.Buffer
	encoder := goyaml.NewEncoder(&text)
	encoder.SetIndent(2)
	err := encoder.Encode(input.Value)
	return text.String(), err
}

// rewriteYaml reads the nodes of a document with their comments and writes them again, like the tools for post-renderers do.
func rewriteYaml(input yamlText) (any, error) {
	text, err := input.bytes()
	if err != nil {
		return nil, err
	}
	var document goyaml.Node
	if err := goyaml.Unmarshal(text, &document); err != nil || document.Kind == 0 {
		return "", err
	}
	var output bytes.Buffer
	encoder := goyaml.NewEncoder(&output)
	encoder.SetIndent(2)
	encoder.CompactSeqIndent()
	err = encoder.Encode(&document)
	return output.String(), err
}

func postRender(input struct{ Files map[string]string }) (any, error) {
	merged, err := annotateAndMerge(input.Files)
	if err != nil {
		return nil, err
	}
	files, err := splitAndDeannotate(merged, "")
	if err != nil {
		return nil, err
	}
	return map[string]any{"files": files, "merged": merged}, nil
}
