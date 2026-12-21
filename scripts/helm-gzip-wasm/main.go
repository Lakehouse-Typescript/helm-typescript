//go:build js && wasm

package main

import (
	"bytes"
	"compress/gzip"
	"syscall/js"
)

const gzipExtra = "rr\x28\x00aHR0cHM6Ly95b3V0dS5iZS96OVV6MWljandyTQo="

func compress(_ js.Value, args []js.Value) any {
	input := args[0]
	data := make([]byte, input.Get("byteLength").Int())
	js.CopyBytesToGo(data, input)

	var output bytes.Buffer
	writer := gzip.NewWriter(&output)
	writer.Extra = []byte(gzipExtra)
	writer.Comment = "Helm"
	if _, err := writer.Write(data); err != nil {
		panic(err)
	}
	if err := writer.Close(); err != nil {
		panic(err)
	}

	result := js.Global().Get("Uint8Array").New(output.Len())
	js.CopyBytesToJS(result, output.Bytes())
	return result
}

func main() {
	js.Global().Set("helmTypescriptGzip", js.FuncOf(compress))
	select {}
}
