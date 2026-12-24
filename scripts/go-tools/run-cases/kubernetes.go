package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	jsonpatch "github.com/evanphx/json-patch/v5"
	"github.com/fluxcd/cli-utils/pkg/kstatus/status"
	"helm.sh/helm/v4/pkg/cli"
	"helm.sh/helm/v4/pkg/kube"
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/duration"
	"k8s.io/apimachinery/pkg/util/jsonmergepatch"
	"k8s.io/apimachinery/pkg/util/mergepatch"
	"k8s.io/apimachinery/pkg/util/strategicpatch"
	"k8s.io/cli-runtime/pkg/resource"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/kubectl/pkg/cmd/get"
)

var nativeTypes = func() *runtime.Scheme {
	types := runtime.NewScheme()
	for _, add := range []func(*runtime.Scheme) error{scheme.AddToScheme, apiextensionsv1.AddToScheme} {
		if err := add(types); err != nil {
			panic(err)
		}
	}
	return types
}()

// createPatch creates the patch that Helm sends for a changed object, like createPatch in pkg/kube/client.go.
func createPatch(input struct {
	Previous, Target, Live json.RawMessage
	UsesLiveCustomResource bool
}) (any, error) {
	var head struct{ APIVersion, Kind string }
	if err := json.Unmarshal(input.Target, &head); err != nil {
		return nil, err
	}
	object, err := nativeTypes.New(schema.FromAPIVersionAndKind(head.APIVersion, head.Kind))
	var patch []byte
	switch {
	case err == nil:
		var types strategicpatch.PatchMetaFromStruct
		if types, err = strategicpatch.NewPatchMetaFromStruct(object); err != nil {
			return nil, err
		}
		patch, err = strategicpatch.CreateThreeWayMergePatch(input.Previous, input.Target, input.Live, types, true)
	case input.UsesLiveCustomResource:
		patch, err = jsonmergepatch.CreateThreeWayJSONMergePatch(input.Previous, input.Target, input.Live,
			mergepatch.RequireKeyUnchanged("apiVersion"), mergepatch.RequireKeyUnchanged("kind"), mergepatch.RequireMetadataKeyUnchanged("name"))
		if err != nil && mergepatch.IsPreconditionFailed(err) {
			err = fmt.Errorf("%w: at least one field was changed: apiVersion, kind or name", err)
		}
	default:
		patch, err = jsonpatch.CreateMergePatch(input.Previous, input.Target)
	}
	if err != nil {
		return nil, err
	}
	var value any
	if err := json.Unmarshal(patch, &value); err != nil {
		return nil, err
	}
	return value, nil
}

func computeStatus(input struct{ Object json.RawMessage }) (any, error) {
	object := &unstructured.Unstructured{}
	if err := object.UnmarshalJSON(input.Object); err != nil {
		return nil, err
	}
	answer, err := status.Compute(object)
	if err != nil {
		// Helm only cares that it doesn't know the status.
		return nil, fmt.Errorf("unknown")
	}
	return fmt.Sprintf("%s: %s", answer.Status, answer.Message), nil
}

// checkReadiness tells whether "--wait=legacy" stops waiting for an object. The others are the pods and ReplicaSets around it.
func checkReadiness(input struct {
	Object json.RawMessage
	Others []json.RawMessage
}) (any, error) {
	var objects []runtime.Object
	for _, text := range append([]json.RawMessage{input.Object}, input.Others...) {
		object, _, err := scheme.Codecs.UniversalDeserializer().Decode(text, nil, nil)
		if err != nil {
			return nil, err
		}
		objects = append(objects, object)
	}
	object := &unstructured.Unstructured{}
	if err := object.UnmarshalJSON(input.Object); err != nil {
		return nil, err
	}
	gvk := object.GroupVersionKind()
	mapping := &meta.RESTMapping{GroupVersionKind: gvk, Resource: gvk.GroupVersion().WithResource(strings.ToLower(gvk.Kind) + "s")}
	info := &resource.Info{Name: object.GetName(), Namespace: object.GetNamespace(), Object: object, Mapping: mapping}
	checker := kube.NewReadyChecker(fake.NewClientset(objects...), kube.PausedAsReady(true), kube.CheckJobs(true))
	ready, err := checker.IsReady(context.Background(), info)
	return fmt.Sprint(ready), err
}

func matchLabels(input struct {
	Selector string
	Labels   []labels.Set
}) (any, error) {
	selector, err := labels.Parse(input.Selector)
	if err != nil {
		return nil, err
	}
	matches := []bool{}
	for _, set := range input.Labels {
		matches = append(matches, selector.Matches(set))
	}
	return matches, nil
}

func printTables(input struct{ Objects []json.RawMessage }) (any, error) {
	delegate, err := get.NewHumanPrintFlags().ToPrinter("")
	if err != nil {
		return nil, err
	}
	printer := &get.TablePrinter{Delegate: delegate}
	var output bytes.Buffer
	for _, text := range input.Objects {
		object := &unstructured.Unstructured{}
		if err := object.UnmarshalJSON(text); err != nil {
			return nil, err
		}
		if err := printer.PrintObj(object, &output); err != nil {
			return nil, err
		}
	}
	return output.String(), nil
}

func formatAge(input struct{ Seconds float64 }) (any, error) {
	return duration.HumanDuration(time.Duration(input.Seconds * float64(time.Second))), nil
}

// loadKubeconfig returns how Helm connects to a cluster. In all texts, $DIR stands for the folder with the files.
func loadKubeconfig(input struct {
	Files      map[string]string
	Env        map[string]string
	KubeConfig string
}) (any, error) {
	directory, err := os.MkdirTemp("", "helm-kubeconfig-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(directory)
	expand := func(text string) string { return strings.ReplaceAll(text, "$DIR", directory) }
	for name, text := range input.Files {
		file := filepath.Join(directory, name)
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			return nil, err
		}
		if err := os.WriteFile(file, []byte(expand(text)), 0o600); err != nil {
			return nil, err
		}
	}
	for _, variable := range os.Environ() {
		if name, _, _ := strings.Cut(variable, "="); strings.HasPrefix(name, "HELM_") || strings.HasPrefix(name, "KUBE") {
			os.Unsetenv(name)
		}
	}
	for name, value := range input.Env {
		os.Setenv(name, expand(value))
	}
	// client-go reads this variable only once.
	clientcmd.ClusterDefaults.Server = "http://localhost:8080"
	if server := os.Getenv("KUBERNETES_MASTER"); server != "" {
		clientcmd.ClusterDefaults.Server = server
	}
	settings := cli.New()
	settings.KubeConfig = expand(input.KubeConfig)
	getter := settings.RESTClientGetter()

	answer := map[string]any{}
	if namespace, _, err := getter.ToRawKubeConfigLoader().Namespace(); err != nil {
		answer["namespaceError"] = err.Error()
	} else {
		answer["namespace"] = namespace
	}
	config, err := getter.ToRESTConfig()
	if err != nil {
		answer["error"] = err.Error()
	} else {
		data := func(file string, content []byte) []string {
			return []string{file, base64.StdEncoding.EncodeToString(content)}
		}
		list := func(texts []string) []string { return append([]string{}, texts...) }
		extra := map[string][]string{}
		for key, values := range config.Impersonate.Extra {
			extra[key] = list(values)
		}
		connection := map[string]any{
			"server": config.Host, "disableCompression": config.DisableCompression, "hasProxy": config.Proxy != nil,
			"ca": data(config.CAFile, config.CAData), "cert": data(config.CertFile, config.CertData), "key": data(config.KeyFile, config.KeyData),
			"serverName": config.ServerName, "insecure": config.Insecure, "token": config.BearerToken, "tokenFile": config.BearerTokenFile,
			"username": config.Username, "password": config.Password,
			"impersonation": map[string]any{"user": config.Impersonate.UserName, "uid": config.Impersonate.UID, "groups": list(config.Impersonate.Groups), "extra": extra},
		}
		if plugin := config.ExecProvider; plugin != nil {
			variables := []map[string]string{}
			for _, variable := range plugin.Env {
				variables = append(variables, map[string]string{"name": variable.Name, "value": variable.Value})
			}
			connection["exec"] = map[string]any{
				"command": plugin.Command, "args": list(plugin.Args), "env": variables, "apiVersion": plugin.APIVersion, "installHint": plugin.InstallHint,
				"provideClusterInfo": plugin.ProvideClusterInfo, "interactiveMode": string(plugin.InteractiveMode),
			}
			if plugin.Config != nil {
				connection["execClusterConfig"] = plugin.Config
			}
		}
		if provider := config.AuthProvider; provider != nil {
			connection["authProvider"] = map[string]any{"name": provider.Name, "config": provider.Config}
		}
		answer["connection"] = connection
	}
	text, err := json.Marshal(answer)
	return json.RawMessage(strings.ReplaceAll(string(text), directory, "$DIR")), err
}
