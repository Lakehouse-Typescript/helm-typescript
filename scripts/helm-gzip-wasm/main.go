//go:build js && wasm

package main

import (
	"bytes"
	"compress/gzip"
	"errors"
	"syscall/js"
)

const gzipExtra = "rr\x28\x00aHR0cHM6Ly95b3V0dS5iZS96OVV6MWljandyTQo="

type gzipOutputWriter struct {
	callback js.Value
}

func (writer gzipOutputWriter) Write(data []byte) (int, error) {
	chunk := js.Global().Get("Uint8Array").New(len(data))
	js.CopyBytesToJS(chunk, data)
	if !writer.callback.Invoke(chunk).Bool() {
		return 0, errors.New("gzip output write failed")
	}
	return len(data), nil
}

var streamWriter *gzip.Writer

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

func startStream(_ js.Value, args []js.Value) any {
	if streamWriter != nil {
		return "gzip writer is already active"
	}
	if len(args) == 0 || args[0].Type() != js.TypeFunction {
		return "gzip output callback is required"
	}
	writer := gzip.NewWriter(gzipOutputWriter{callback: args[0]})
	writer.Extra = []byte(gzipExtra)
	writer.Comment = "Helm"
	streamWriter = writer
	return ""
}

func writeStream(_ js.Value, args []js.Value) any {
	if streamWriter == nil {
		return "gzip writer is not active"
	}
	if len(args) == 0 || args[0].Type() != js.TypeObject {
		return "gzip input must be a byte array"
	}
	input := args[0]
	data := make([]byte, input.Get("byteLength").Int())
	js.CopyBytesToGo(data, input)
	if _, err := streamWriter.Write(data); err != nil {
		return err.Error()
	}
	return ""
}

func finishStream(_ js.Value, _ []js.Value) any {
	if streamWriter == nil {
		return "gzip writer is not active"
	}
	writer := streamWriter
	streamWriter = nil
	if err := writer.Close(); err != nil {
		return err.Error()
	}
	return ""
}

func abortStream(_ js.Value, _ []js.Value) any {
	streamWriter = nil
	return nil
}

func main() {
	js.Global().Set("helmTypescriptGzip", js.FuncOf(compress))
	js.Global().Set("helmTypescriptGzipStart", js.FuncOf(startStream))
	js.Global().Set("helmTypescriptGzipWrite", js.FuncOf(writeStream))
	js.Global().Set("helmTypescriptGzipFinish", js.FuncOf(finishStream))
	js.Global().Set("helmTypescriptGzipAbort", js.FuncOf(abortStream))
	select {}
}
