import assert from "node:assert/strict";
import { createPrivateKey, X509Certificate } from "node:crypto";
import test from "node:test";
import bcrypt from "bcryptjs";
import { createFiles } from "../src/charts/chart-context.js";
import { TemplateEngine, TemplateExecutionError, TemplateParseError } from "../src/templates/template-engine.js";

test("renders Go-style variable lookup, branches, ranges, functions, and named templates", () => {
  const engine = new TemplateEngine();
  engine.add("partials", `{{- define "item.name" -}}{{ .Release.Name }}-{{ .Values.name }}{{- end -}}`);
  engine.add("manifest", `{{- $fullName := include "item.name" . -}}
{{- if and .Values.enabled (gt .Values.count 1) }}
name: {{ $fullName | quote }}
{{- else }}
disabled: true
{{- end }}
{{- range $index, $item := .Values.items }}
- {{ printf "%d:%s:%s" $index $item.name $.Release.Name }}
{{- else }}
items: []
{{- end }}`);

  const rendered = engine.render("manifest", {
    Release: { Name: "sample" },
    Values: {
      enabled: true,
      count: 2,
      name: "api",
      items: [{ name: "first" }, { name: "second" }],
    },
  });

  assert.equal(rendered, '\nname: "sample-api"\n- 0:first:sample\n- 1:second:sample');
});

test("reports nil string arguments at the Helm template function call site", () => {
  const templateName = "chart-with-template-with-invalid-template-expr/templates/alpine-pod.yaml";
  const engine = new TemplateEngine();
  engine.add(templateName, [
    "apiVersion: v1",
    "kind: Pod",
    "metadata:",
    "  name: sample",
    "spec:",
    "  containers:",
    "  - name: {{ .Values.nonExistentKey | b64enc }}",
  ].join("\n"));

  assert.throws(() => engine.render(templateName, { Values: {} }), (error: unknown) => {
    assert.ok(error instanceof TemplateExecutionError);
    assert.equal(
      error.message,
      `${templateName}:7:38\n  executing "${templateName}" at <b64enc>:\n    invalid value; expected string`,
    );
    return true;
  });
});

test("formats recursive include guard errors with Helm's chained trace", () => {
  const engine = new TemplateEngine();
  engine.add("base", '{{ include "cycleA" . }}');
  engine.add("cycle-a", '{{ define "cycleA" }}{{ include "cycleB" . }}{{ end }}');
  engine.add("cycle-b", '{{ define "cycleB" }}{{ include "cycleA" . }}{{ end }}');
  assert.throws(() => engine.render("base", {}), (error: unknown) => {
    assert.ok(error instanceof TemplateExecutionError);
    const { templateName, line, column, operation, detail } = error;
    assert.deepEqual({ templateName, line, column, operation, detail }, {
      templateName: "cycle-b",
      line: 1,
      column: 24,
      operation: 'include "cycleA" .',
      detail: "rendering template has a nested reference name: cycleA: unable to execute template",
    });
    assert.ok(error.message.startsWith('template: base:1:3: executing "base" at <include "cycleA" .>: error calling include: template: cycle-a:1:24: executing "cycleA" at'));
    return true;
  });
});

test("ranges over integers with Go-compatible types and rejects unsupported values", async () => {
  const engine = new TemplateEngine();
  engine.add("integer-range", `{{ range 3 }}{{ . }},{{ else }}empty{{ end }}|{{ range $item := 2 }}{{$item}}{{ end }}|{{ range -1 }}bad{{ else }}empty{{ end }}`);
  assert.equal(engine.render("integer-range", {}), "0,1,2,|01|empty");
  assert.equal(await engine.renderAsync("integer-range", {}), "0,1,2,|01|empty");

  engine.add("two-integer-range-values", `{{ range $index, $item := 3 }}{{$index}}:{{$item}}{{ end }}`);
  assert.throws(() => engine.render("two-integer-range-values", {}), /can't use 3 to iterate over more than one variable/u);

  engine.add("float-range", "{{ range 3.0 }}x{{ else }}empty{{ end }}");
  assert.throws(() => engine.render("float-range", {}), /range can't iterate over 3/u);
  engine.add("string-range", '{{ range "abc" }}x{{ else }}empty{{ end }}');
  assert.throws(() => engine.render("string-range", {}), /range can't iterate over abc/u);

  const bounded = new TemplateEngine({ maxRangeIterations: 2 });
  bounded.add("large-integer-range", "{{ range 1000000000000000000 }}x{{ end }}");
  assert.throws(() => bounded.render("large-integer-range", {}), /template range exceeds 2 iterations/u);
});

test("initializes range variables and preserves range assignments in Helm scopes", async () => {
  const engine = new TemplateEngine();
  engine.add("empty-range-declarations", "{{ range $index, $item := .Values.items }}x{{ else }}{{$index}}|{{$item}}{{ end }}");
  const empty = { Values: { items: [] } };
  assert.equal(engine.render("empty-range-declarations", empty), "[]|[]");
  assert.equal(await engine.renderAsync("empty-range-declarations", empty), "[]|[]");

  engine.add("range-assignment", '{{ $item := "outer" }}{{ range $item = .Values.items }}{{$item}}{{ else }}empty={{$item}}{{ end }}|after={{$item}}');
  assert.equal(engine.render("range-assignment", empty), "empty=[]|after=[]");
  assert.equal(await engine.renderAsync("range-assignment", empty), "empty=[]|after=[]");

  const populated = { Values: { items: ["first", "second"] } };
  assert.equal(engine.render("range-assignment", populated), "firstsecond|after=second");
  assert.equal(await engine.renderAsync("range-assignment", populated), "firstsecond|after=second");
});

test("orders string-keyed maps by UTF-8 bytes", () => {
  const engine = new TemplateEngine();
  engine.add("map-order", '{{ range $key, $value := .Values.mapping }}{{$key}}:{{$value}} {{ end }}|{{ join "," (keys .Values.mapping) }}|{{ join "," (values .Values.mapping) }}');
  assert.equal(
    engine.render("map-order", { Values: { mapping: { "𐀀": "supplementary", "\ue000": "private" } } }),
    "\ue000:private 𐀀:supplementary |\ue000,𐀀|private,supplementary",
  );
});

test("allows nil as an argument and rejects it as a command", () => {
  const engine = new TemplateEngine();
  engine.add("nil-argument", '{{ printf "%v" nil }}|{{ if eq .Values.value nil }}equal{{ else }}different{{ end }}');
  assert.equal(engine.render("nil-argument", { Values: { value: null } }), "<nil>|equal");

  engine.add("nil-command", "{{ nil }}");
  assert.throws(() => engine.render("nil-command", {}), /nil is not a command/u);
  engine.add("nil-condition", "{{ if nil }}yes{{ else }}no{{ end }}");
  assert.throws(() => engine.render("nil-condition", {}), /nil is not a command/u);
  engine.add("nil-range", "{{ range nil }}x{{ else }}none{{ end }}");
  assert.throws(() => engine.render("nil-range", {}), /nil is not a command/u);
});

test("renders nil and missing values like Go template output", async () => {
  const engine = new TemplateEngine();
  engine.add("nil-output", '{{ .Values.missing }}|{{ .Values.nilValue }}|{{ index .Values.mapping "missing" }}|{{ printf "%v" .Values.nilValue }}');
  const data = { Values: { nilValue: null, mapping: {} } };
  assert.equal(engine.render("nil-output", data), "<no value>|<no value>|<no value>|<nil>");
  assert.equal(await engine.renderAsync("nil-output", data), "<no value>|<no value>|<no value>|<nil>");
});

test("formats printf with Go verbs, flags, precision, indexing, and argument diagnostics", () => {
  const engine = new TemplateEngine();
  engine.add("printf-go", '{{ printf "%v|%#v|%T|%08d|%.2f" "text" "quoted" 12 12 12.345 }}|{{ printf "%[2]s/%[1]s" "a" "b" }}|{{ printf "%x" "Hi" }}|{{ printf "%+q" "café" }}|{{ printf "%#q" "plain text" }}|{{ printf "%#U" 65 }}|{{ printf "% x" "AB" }}|{{ printf "%*s" -5 "x" }}|{{ printf "%.3g" 12.345 }}|{{ printf "%b" 1.5 }}|{{ printf "%x" 1.25 }}|{{ printf "%#x" 1.25 }}|{{ printf "%#O" 8 }}|{{ printf "%d" "x" }}|{{ printf "%s" "x" "y" }}|{{ printf "%s" }}');

  assert.equal(
    engine.render("printf-go", {}),
    'text|"quoted"|int|00000012|12.35|b/a|4869|"caf\\u00e9"|\`plain text\`|U+0041 \'A\'|41 42|x    |12.3|6755399441055744p-52|0x1.4p+00|0x1.4000p+00|0o010|%!d(string=x)|x%!(EXTRA string=y)|%!s(MISSING)',
  );

  engine.add("printf-float-type", '{{ printf "%T|%T|%T|%T|%s|%s|%s|%s" 0.0 1e308 (float64 0) (deepCopy (float64 0)) (toJson (float64 12)) (toYaml (float64 12)) (printf "%b" 0.0) (printf "%x" 0.0) }}');
  assert.equal(engine.render("printf-float-type", {}), "float64|float64|float64|float64|12|12|0p-1074|0x0p+00");

  engine.add("printf-float-parity", '{{ printf "%g|%#g|%g" (float64 1234567) (float64 0.0000123) (float64 1.23456789) }}|{{ printf "%X|%#X|%#.0x" (float64 1) (float64 1.25) (float64 1.999) }}');
  assert.equal(engine.render("printf-float-parity", {}), "1.234567e+06|1.23000e-05|1.23456789|0X1P+00|0X1.4P+00|0x1.p+01");

  engine.add("printf-float-special", '{{ printf "%f|%+f|% 10g|%010f|%b|%x" .Values.positive .Values.negative .Values.positive .Values.positive .Values.positive .Values.negative }}');
  assert.equal(engine.render("printf-float-special", { Values: { positive: Infinity, negative: -Infinity } }), "+Inf|-Inf|       Inf|      +Inf|+Inf|-Inf");

  engine.add("printf-dynamic-type-errors", '{{ printf "%*s|%.*f" (float64 2) "x" (float64 2) (float64 1.25) }}');
  assert.equal(engine.render("printf-dynamic-type-errors", {}), "%!(BADWIDTH)x|%!(BADPREC)1.250000");

  engine.add("printf-composites-and-runes", '{{ printf "%8v|%s|%q|%#v" (list "a" 1 true) (list "a" 1 true) (list "a" 1 true) (list "a" 1 true) }}|{{ printf "%s|%q|%#v|%08x|%#08x" .Values.bytes .Values.bytes .Values.bytes .Values.bytes .Values.bytes }}|{{ printf "%q|%c|%#U|%U|%.4s" -7 -7 65 -7 7 }}');
  assert.equal(
    engine.render("printf-composites-and-runes", { Values: { bytes: Buffer.from([0, 1, 15, 255]) } }),
    '[       a        1     true]|[a %!s(int=1) %!s(bool=true)]|["a" \'\\x01\' %!q(bool=true)]|[]interface {}{"a", 1, true}|\u0000\u0001\u000f\udcff|"\\x00\\x01\\x0f\\xff"|[]byte{0x0, 0x1, 0xf, 0xff}|00010fff|0x00010fff|\'�\'|�|U+0041 \'A\'|U+FFFFFFFFFFFFFFF9|%!s(int=0007)',
  );

  engine.add("printf-map-unicode-order", '{{ printf "%v|%#v" .Values.mapping .Values.mapping }}');
  assert.equal(
    engine.render("printf-map-unicode-order", { Values: { mapping: { "𐀀": "supplementary", "\ue000": "private" } } }),
    'map[\ue000:private 𐀀:supplementary]|map[string]interface {}{"\\ue000":"private", "𐀀":"supplementary"}',
  );
});

test("indexes strings and byte slices with Go uint8 semantics", () => {
  const engine = new TemplateEngine();
  engine.add("string-byte-index", '{{ printf "%T:%v:%#v:%d" (index "abc" 1) (index "abc" 1) (index "abc" 1) (index "abc" 1) }}|{{ printf "%T:%v:%#v|%T:%v" (index "é" 0) (index "é" 0) (index "é" 0) (index "é" 1) (index "é" 1) }}|{{ toJson (index .Values.bytes 1) }}|{{ toYaml (index .Values.bytes 1) }}|{{ if deepEqual (index "abc" 1) (index .Values.bytes 1) }}equal{{ else }}different{{ end }}');
  assert.equal(
    engine.render("string-byte-index", { Values: { bytes: Buffer.from([7, 98]) } }),
    "uint8:98:0x62:98|uint8:195:0xc3|uint8:169|98|98|equal",
  );

  engine.add("index-array", '{{ index (list "first" "second") 1 }}|{{ index .Values.mapping "key" }}');
  assert.equal(engine.render("index-array", { Values: { mapping: { key: "value" } } }), "second|value");
  engine.add("index-map-integer", "{{ index .Values.mapping 1 }}");
  assert.throws(() => engine.render("index-map-integer", { Values: { mapping: { key: "value" } } }), /value has type int; should be string/u);

  engine.add("index-float", '{{ index "abc" 1.0 }}');
  assert.throws(() => engine.render("index-float", {}), /cannot index slice\/array with type float64/u);
  engine.add("index-string-end", '{{ index "abc" 3 }}');
  assert.throws(() => engine.render("index-string-end", {}), /reflect: string index out of range/u);
  engine.add("index-negative", '{{ index (list "a") -1 }}');
  assert.throws(() => engine.render("index-negative", {}), /index out of range: -1/u);
  engine.add("index-nil", "{{ index nil 0 }}");
  assert.throws(() => engine.render("index-nil", {}), /index of untyped nil/u);
});

test("matches Sprig slice conversion, empty, and bounds behavior", () => {
  const engine = new TemplateEngine();
  engine.add("sprig-slice", '{{ join "," (slice (list "a" "b" "c") "1" "3" 99) }}|{{ join "," (slice (list "a" "b" "c") 1.8 3) }}|{{ join "," (mustSlice (list "a" "b" "c") true) }}|{{ join "," (slice (list "a" "b" "c") "08") }}|{{ printf "%T:%#v" (slice (list) 0) (slice (list "a" "b" "c") 3) }}');
  assert.equal(engine.render("sprig-slice", {}), "b,c|b,c|b,c|a,b,c|<nil>:[]interface {}{}");

  engine.add("slice-string", '{{ slice "abc" 1 }}');
  assert.throws(() => engine.render("slice-string", {}), /list should be type of slice or array but string/u);
  engine.add("slice-invalid-range", '{{ mustSlice (list "a" "b") -1 }}');
  assert.throws(() => engine.render("slice-invalid-range", {}), /reflect\.Value\.Slice: slice index out of bounds/u);
  engine.add("slice-nil", "{{ slice nil }}");
  assert.throws(() => engine.render("slice-nil", {}), /runtime error: invalid memory address or nil pointer dereference/u);
});

test("serializes byte slices as base64 JSON strings", () => {
  const engine = new TemplateEngine();
  engine.add("byte-json", '{{ toJson .Values.bytes }}|{{ toJson .Values.empty }}|{{ toJson (dict "bytes" .Values.bytes) }}|{{ toRawJson (dict "bytes" .Values.bytes) }}');
  assert.equal(
    engine.render("byte-json", { Values: { bytes: Buffer.from([0, 1, 98]), empty: Buffer.alloc(0) } }),
    '"AAFi"|""|{"bytes":"AAFi"}|{"bytes":"AAFi"}',
  );
});

test("matches Sprig UTF-8 byte slicing and abbreviation behavior", () => {
  const engine = new TemplateEngine();
  engine.add("sprig-byte-strings", '{{ trunc 2 "éclair" }}|{{ trunc -2 "éclair" }}|{{ printf "%x|%q" (substr 1 3 "éclair") (substr 1 3 "éclair") }}|{{ printf "%x" (wrapWith 1 "~" "éclair") }}|{{ replace "" "x" "😀" }}|{{ abbrev 3 "abcdef" }}|{{ abbrev 5 "éclair" }}|{{ abbrevboth 6 10 "Now is the time for all good men" }}');
  assert.equal(engine.render("sprig-byte-strings", {}), 'é|ir|a963|"\\xa9c"|c37ea97e637e6c7e617e697e72|x😀x|abcdef|é...|... the...');
});

test("matches Sprig word casing and initials behavior", () => {
  const engine = new TemplateEngine();
  engine.add("sprig-word-strings", '{{ snakecase "HTTP20xOK" }}|{{ snakecase "Duration2m3s" }}|{{ snakecase "Bld4Floor3rd" }}|{{ snakecase "hello.world" }}|{{ snakecase "foo---BAR" }}|{{ kebabcase "HTTP20xOK" }}|{{ kebabcase "Duration2m3s" }}|{{ kebabcase "hello.world" }}|{{ kebabcase "foo---BAR" }}|{{ camelcase "a_ǆ" }}|{{ title "foo.bar-baz" }}|{{ title "Ǆ" }}|{{ initials "John-Doe" }}|{{ initials "élan foo" }}|{{ initials "foo\\u00a0bar" }}');
  assert.equal(engine.render("sprig-word-strings", {}), "http_20x_ok|duration_2m3s|bld4_floor_3rd|hello.world|foo___bar|http-20x-ok|duration-2m3s|hello.world|foo---bar|AǄ|Foo.Bar-Baz|ǅ|J|Ãf|fb");
});

test("template identifiers and casing follow Go Unicode 17", () => {
  const engine = new TemplateEngine();
  const unicode17Letter = String.fromCodePoint(0x323b0);
  const unicode17Decimal = String.fromCodePoint(0x11de0);
  const greekSimpleUpper = String.fromCodePoint(0x1f80);
  const unicode17Upper = String.fromCodePoint(0xa7ce);
  const unicode17Lower = String.fromCodePoint(0xa7cf);
  engine.add(
    "unicode17",
    `{{ $${unicode17Letter} := "ok" }}{{ $${unicode17Letter} }}|{{ $${unicode17Decimal} := "decimal" }}{{ $${unicode17Decimal} }}|{{ $${unicode17Letter} := dict "value" "field" }}{{ $${unicode17Letter}.value }}|{{ upper "${greekSimpleUpper}" }}|{{ upper "${unicode17Lower}" }}|{{ lower "${unicode17Upper}" }}`,
  );

  assert.equal(
    engine.render("unicode17", {}),
    `ok|decimal|field|${String.fromCodePoint(0x1f88)}|${unicode17Upper}|${unicode17Lower}`,
  );

  engine.add("unicode17-range", `{{ range $${unicode17Letter} := list "range" }}{{ $${unicode17Letter} }}{{ end }}`);
  assert.equal(engine.render("unicode17-range", {}), "range");
  assert.throws(() => engine.add("undefined-unicode17-variable", `{{ $${unicode17Letter} }}`), /undefined variable.*\$/u);

  const unicodeNumber = String.fromCodePoint(0x2160);
  assert.throws(() => engine.add("unicode-number-is-not-a-template-digit", `{{ $${unicodeNumber} := "invalid" }}`), /bad character U\+2160/u);
});

test("allows Go template root variable declarations to shadow the initial root", () => {
  const engine = new TemplateEngine();
  engine.add("shadow-root", `{{ $ := dict "name" "bound" }}{{ $.name }}`);
  assert.equal(engine.render("shadow-root", { name: "root" }), "bound");
});

test("matches Sprig Unicode trimming and byte-oriented whitespace deletion", () => {
  const engine = new TemplateEngine();
  engine.add("sprig-whitespace", '{{ trim "\\u0085\\u00a0 x \\u0085" }}|{{ trim "\\ufeffx\\ufeff" }}|{{ trimAll "😀!" "😀😀x😀!!" }}|{{ trimSuffix "" "abc" }}|{{ nospace "\\u00a0x\\u0085" }}|{{ nospace "A \\t\\nB" }}|{{ nospace "\\u2000x\\u2000" }}');
  assert.equal(engine.render("sprig-whitespace", {}), "x|\ufeffx\ufeff|x|abc|ÂxÂ|AB|\u2000x\u2000");
});

test("enforces Sprig string and integer argument types", () => {
  const engine = new TemplateEngine();
  engine.add("typed-string-helpers", '{{ trunc 2 "abcde" }}|{{ repeat 2 "ab" }}|{{ upper "élan" }}');
  assert.equal(engine.render("typed-string-helpers", {}), "ab|abab|ÉLAN");

  engine.add("repeat-above-previous-limit", '{{ len (repeat 1000001 "x") }}');
  assert.equal(engine.render("repeat-above-previous-limit", {}), "1000001");

  engine.add(
    "sprig-counts-above-previous-limit",
    '{{ len (until 1000001) }}|{{ len (untilStep 0 1000001 1) }}|{{ len (seq 1 1000001) }}|{{ len (indent 1000001 "x") }}|{{ len (randAlpha -1) }}',
  );
  assert.equal(engine.render("sprig-counts-above-previous-limit", {}), "1000001|1000001|6888903|1000002|0");

  engine.add("typed-string-count", '{{ trunc "2" "abc" }}');
  assert.throws(() => engine.render("typed-string-count", {}), /expected integer; found "2"/u);
  engine.add("typed-string-float-count", '{{ trunc 2.5 "abc" }}');
  assert.throws(() => engine.render("typed-string-float-count", {}), /expected integer; found 2\.5/u);
  engine.add("typed-string-value", "{{ trim 65 }}");
  assert.throws(() => engine.render("typed-string-value", {}), /expected string; found 65/u);
  engine.add("typed-string-bool", '{{ upper true }}');
  assert.throws(() => engine.render("typed-string-bool", {}), /expected string; found true/u);
  engine.add("typed-regex-pattern", '{{ regexMatch 65 "65" }}');
  assert.throws(() => engine.render("typed-regex-pattern", {}), /expected string; found 65/u);
  engine.add("typed-regex-count", '{{ regexFindAll "x" "x" "1" }}');
  assert.throws(() => engine.render("typed-regex-count", {}), /expected integer; found "1"/u);
  engine.add("typed-path-value", "{{ base 65 }}");
  assert.throws(() => engine.render("typed-path-value", {}), /expected string; found 65/u);
  engine.add("typed-json-source", "{{ fromJson 65 }}");
  assert.throws(() => engine.render("typed-json-source", {}), /expected string; found 65/u);
  engine.add("typed-until-count", '{{ until "2" }}');
  assert.throws(() => engine.render("typed-until-count", {}), /expected integer; found "2"/u);
  engine.add("negative-until-count", "{{ until -1 }}");
  assert.equal(engine.render("negative-until-count", {}), "[0]");
  engine.add("typed-random-count", '{{ randAlphaNum "2" }}');
  assert.throws(() => engine.render("typed-random-count", {}), /expected integer; found "2"/u);

  engine.add("round-integral-constant", "{{ round 1.25 1.0 0.4 }}");
  assert.equal(engine.render("round-integral-constant", {}), "1.3");
  engine.add("round-float-precision", "{{ round 1.25 (float64 1) }}");
  assert.throws(() => engine.render("round-float-precision", {}), /wrong type for value; expected int; got float64/u);
  engine.add("round-string-threshold", '{{ round 1.25 1 "0.4" }}');
  assert.throws(() => engine.render("round-string-threshold", {}), /expected float; found "0.4"/u);
  engine.add("nospace-numeric-argument", "{{ nospace 65 }}");
  assert.throws(() => engine.render("nospace-numeric-argument", {}), /expected string; found 65/u);
  engine.add("shuffle-numeric-argument", "{{ shuffle 65 }}");
  assert.throws(() => engine.render("shuffle-numeric-argument", {}), /expected string; found 65/u);
  engine.add("map-argument-type", '{{ get 1 "key" }}');
  assert.throws(() => engine.render("map-argument-type", {}), /can't handle 1 for arg of type map\[string\]interface \{\}/u);
  engine.add("merge-argument-type", "{{ merge 1 }}");
  assert.throws(() => engine.render("merge-argument-type", {}), /can't handle 1 for arg of type map\[string\]interface \{\}/u);
  engine.add("ternary-bool-type", '{{ ternary "yes" "no" "true" }}');
  assert.throws(() => engine.render("ternary-bool-type", {}), /expected bool; found "true"/u);
  engine.add("unix-epoch-time-type", '{{ unixEpoch "2020-01-01" }}');
  assert.throws(() => engine.render("unix-epoch-time-type", {}), /can't handle "2020-01-01" for arg of type time\.Time/u);
  engine.add("nil-map-helpers", '{{ get nil "missing" }}|{{ keys nil }}|{{ values nil }}|{{ hasKey nil "missing" }}|{{ unset nil "missing" }}|{{ urlJoin nil }}');
  assert.equal(engine.render("nil-map-helpers", {}), "|[]|[]|false|map[]|");
  engine.add("map-preserves-nil-value", '{{ typeOf (get (dict "key" nil) "key") }}|{{ typeOf (get (dict) "missing") }}');
  assert.equal(engine.render("map-preserves-nil-value", {}), "<nil>|string");

  engine.add("derive-password-float-counter", '{{ derivePassword (float64 1) "long" "password" "user" "site" }}');
  assert.throws(() => engine.render("derive-password-float-counter", {}), /expected uint32; got float64/u);
  engine.add("derive-password-yaml-counter", '{{ derivePassword (index (fromYaml .Values.yaml) "counter") "long" "password" "user" "site" }}');
  assert.throws(() => engine.render("derive-password-yaml-counter", { Values: { yaml: "counter: 1\n" } }), /expected uint32; got float64/u);
  engine.add("derive-password-negative-counter", '{{ derivePassword -1 "long" "password" "user" "site" }}');
  assert.throws(() => engine.render("derive-password-negative-counter", {}), /expected unsigned integer; found -1/u);
  engine.add("derive-password-overflow-counter", '{{ derivePassword 4294967296 "long" "password" "user" "site" }}');
  engine.add("derive-password-zero-counter", '{{ derivePassword 0 "long" "password" "user" "site" }}');
  assert.equal(engine.render("derive-password-overflow-counter", {}), engine.render("derive-password-zero-counter", {}));
});

test("parses Go numeric, rune, and complex constants with exact types", () => {
  const engine = new TemplateEngine();
  engine.add("go-literals", '{{ printf "%[1]T:%[1]v|%[2]T:%[2]v|%[3]T:%[3]v|%[4]T:%[4]v|%[5]T:%[5]v|%[6]T:%[6]v|%[7]T:%[7]v|%[8]T:%[8]v|%[9]T:%[9]v|%[10]T:%[10]v|%[11]T:%[11]v|%[12]T:%[12]v|%[13]T:%[13]v|%[14]T:%[14]v|%[15]T:%[15]v" 0x10 0o10 0b10 010 1_000 -0x10 +0b10 .5 2. 1e3 0x1.8p+1 0x1p-1074 \'A\' \'\\u03bb\' \'\\U0001F600\' }}');
  assert.equal(
    engine.render("go-literals", {}),
    "int:16|int:8|int:2|int:8|int:1000|int:-16|int:2|float64:0.5|float64:2|float64:1000|float64:3|float64:5e-324|int:65|int:955|int:128512",
  );

  engine.add("go-complex-literals", '{{ printf "%[1]T:%[1]v|%[2]T:%[2]v|%[3]f|%[4]g|%[5]x" 1+2i -2.5i 1+2i 0x1p2+0x1p1i 1.5+2.25i }}');
  assert.equal(
    engine.render("go-complex-literals", {}),
    "complex128:(1+2i)|complex128:(0-2.5i)|(1.000000+2.000000i)|(4+2i)|(0x1.8p+00+0x1.2p+01i)",
  );

  engine.add("complex-truth-and-equality", '{{ if 0i }}bad{{ else }}zero{{ end }}|{{ if eq 1+2i 1+2i }}equal{{ else }}bad{{ end }}|{{ if 1i }}nonzero{{ end }}');
  assert.equal(engine.render("complex-truth-and-equality", {}), "zero|equal|nonzero");
});

test("keeps Go integer overflow timing for numeric constants", () => {
  const engine = new TemplateEngine();
  engine.add("uint64-range", '{{ printf "%T" 9223372036854775808 }}');
  assert.throws(() => engine.render("uint64-range", {}), /9223372036854775808 overflows int/u);

  engine.add("unexecuted-overflow", "{{ if false }}{{ 9223372036854775808 }}{{ end }}ok");
  assert.equal(engine.render("unexecuted-overflow", {}), "ok");

  assert.throws(() => engine.add("integer-parse-overflow", "{{ 18446744073709551616 }}"), /parse error at \(integer-parse-overflow:1\): "18446744073709551616"$/u);
  assert.throws(() => engine.add("bad-number", "{{ 1__2 }}"), /parse error at \(bad-number:1\): "1__2"$/u);
  assert.throws(() => engine.add("bad-rune", "{{ 'ab' }}"), /parse error at \(bad-rune:1\): 'ab'$/u);
  assert.throws(() => engine.add("bad-string-escape", '{{ "\\400" }}'), /invalid syntax/u);
});

test("decodes Go string escapes and preserves invalid UTF-8 bytes", () => {
  const engine = new TemplateEngine();
  engine.add("go-string-escapes", '{{ printf "%[1]T:%[1]q|%[2]x|%[3]q|%[4]x|%[5]q" "\\a\\b\\f\\v" "\\x41\\101" "\\u03bb\\U0001F600" "\\xff" `a\rb` }}');
  assert.equal(engine.render("go-string-escapes", {}), 'string:"\\a\\b\\f\\v"|4141|"λ😀"|ff|"ab"');

  engine.add("go-string-byte-helpers", '{{ len "😀" }}|{{ len "\\xff" }}|{{ printf "%#v" "\\xff" }}|{{ if eq "\\xff" "\\377" }}same{{ end }}');
  assert.equal(engine.render("go-string-byte-helpers", {}), '4|1|"\\xff"|same');

  engine.add("go-string-rune", '{{ printf "%[1]T:%[1]x:%[1]q" \'\\x41\' }}');
  assert.equal(engine.render("go-string-rune", {}), "int:41:'A'");
  assert.throws(() => engine.add("go-string-newline", '{{ "a\nb" }}'), /unterminated quoted string/u);
});

test("async template rendering awaits functions in pipelines, branches, includes, tpl, and ranges", async () => {
  const engine = new TemplateEngine();
  engine.add("partial", `{{ getHostByName .host }}`);
  engine.add("async", `{{- $host := getHostByName .Values.host -}}{{- if $host -}}{{ include "partial" (dict "host" $host) }}|{{ tpl .Values.dynamic . }}|{{ range .Values.hosts }}{{ getHostByName . }} {{ end }}{{- end -}}`);
  engine.add("sync", `{{ getHostByName .Values.host }}`);

  const result = await engine.renderAsync("async", {
    Values: {
      host: "example.test",
      dynamic: `{{ getHostByName .Values.host }}`,
      hosts: ["first.test", "second.test"],
    },
  }, {
    functions: {
      async getHostByName(host) {
        return `resolved:${String(host)}`;
      },
    },
  });

  assert.equal(result, "resolved:resolved:example.test|resolved:example.test|resolved:first.test resolved:second.test ");
  assert.equal(engine.render("sync", { Values: { host: "example.test" } }), "");
});

test("tracks template recursion independently across concurrent renders", async () => {
  const engine = new TemplateEngine();
  engine.add("plain", "ok");

  const rendered = await Promise.all(Array.from({ length: 1_005 }, () => engine.renderAsync("plain", {})));
  assert.equal(rendered.length, 1_005);
  assert.ok(rendered.every((value) => value === "ok"));
});

test("isolates tpl definitions across concurrent renders", async () => {
  const engine = new TemplateEngine();
  engine.add("render", "{{ tpl .Values.source . }}");

  const rendered = await Promise.all([
    engine.renderAsync("render", { Values: { source: '{{ define "shared" }}first{{ end }}{{ include "shared" . }}' } }),
    engine.renderAsync("render", { Values: { source: '{{ define "shared" }}second{{ end }}{{ include "shared" . }}' } }),
  ]);

  assert.deepEqual(rendered, ["first", "second"]);
});

test("matches Helm include recursion handling for repeated and recursive templates", async () => {
  const repeated = new TemplateEngine();
  const phrase = "All work and no play makes Jack a dull boy";
  repeated.add("overlook", `{{- define "overlook" -}}${phrase}\n{{- end -}}`);
  repeated.add("quote", Array.from({ length: 4_000 }, () => '{{- include "overlook" . -}}').join(""));
  assert.equal(await repeated.renderAsync("quote", {}), phrase.repeat(4_000));

  const syncRepeated = new TemplateEngine();
  syncRepeated.add("overlook", `{{- define "overlook" -}}${phrase}\n{{- end -}}`);
  syncRepeated.add("quote", Array.from({ length: 4_000 }, () => '{{- include "overlook" . -}}').join(""));
  assert.equal(syncRepeated.render("quote", {}), phrase.repeat(4_000));

  const recursive = new TemplateEngine();
  recursive.add("base", '{{ include "cycleA" . }}');
  recursive.add("cycle-a", '{{ define "cycleA" }}{{ include "cycleB" . }}{{ end }}');
  recursive.add("cycle-b", '{{ define "cycleB" }}{{ include "cycleA" . }}{{ end }}');
  await assert.rejects(
    () => recursive.renderAsync("base", {}),
    (error: unknown) => error instanceof TemplateExecutionError &&
      error.detail === "rendering template has a nested reference name: cycleA: unable to execute template",
  );

  const syncRecursive = new TemplateEngine();
  syncRecursive.add("base", '{{ include "cycleA" . }}');
  syncRecursive.add("cycle-a", '{{ define "cycleA" }}{{ include "cycleB" . }}{{ end }}');
  syncRecursive.add("cycle-b", '{{ define "cycleB" }}{{ include "cycleA" . }}{{ end }}');
  assert.throws(
    () => syncRecursive.render("base", {}),
    (error: unknown) => error instanceof TemplateExecutionError &&
      error.detail === "rendering template has a nested reference name: cycleA: unable to execute template",
  );

  const deepTemplate = new TemplateEngine();
  deepTemplate.add("entry", '{{ template "loop" . }}');
  deepTemplate.add("loop", '{{ define "loop" }}{{ template "loop" . }}{{ end }}');
  assert.throws(() => deepTemplate.render("entry", {}), /exceeded maximum template depth \(100000\)/u);
});

test("supports with scope, else-if and else-with branches, pipelines, and strict missing keys", () => {
  const engine = new TemplateEngine();
  engine.add("scope", `{{- if .Values.settings }}{{ with .Values.settings }}{{ .mode | upper }}{{ end }}{{ else if .Values.fallback }}fallback{{ else }}empty{{ end }}
{{- if .Values.items }}{{ len .Values.items }}{{ end }}`);

  assert.equal(engine.render("scope", { Values: { settings: { mode: "safe" }, items: [1, 2] } }), "SAFE2");
  assert.equal(engine.render("scope", { Values: { fallback: true, items: [] } }), "fallback");

  const alternatives = new TemplateEngine();
  alternatives.add(
    "else-with",
    "{{ with .Values.primary }}primary={{ . }}{{ else with .Values.secondary }}secondary={{ . }}{{ else }}empty{{ end }}",
  );
  assert.equal(alternatives.render("else-with", { Values: { primary: "first", secondary: "second" } }), "primary=first");
  assert.equal(alternatives.render("else-with", { Values: { secondary: "second" } }), "secondary=second");
  assert.equal(alternatives.render("else-with", { Values: {} }), "empty");

  const strict = new TemplateEngine({ strict: true });
  strict.add("missing", "{{ .Values.absent }}");
  assert.throws(() => strict.render("missing", { Values: {} }), /no entry for key/);

  const declared = new TemplateEngine();
  declared.add("declared", `{{- if $enabled := .Values.enabled }}on{{ else }}off{{ end }}`);
  assert.equal(declared.render("declared", { Values: { enabled: true } }), "on");
  assert.equal(declared.render("declared", { Values: { enabled: false } }), "off");
});

test("rejects template syntax that Helm rejects during parsing", () => {
  const invalidSources: readonly [string, RegExp][] = [
    ["{{ }}", /missing value for command/u],
    ["{{ if true; false }}{{ end }}", /bad character U\+003B/u],
    ["{{ if true }}x{{ end ignored }}", /unexpected "ignored" in end/u],
    ["{{ if false }}x{{ else ignored }}y{{ end }}", /unexpected "ignored" in else/u],
    ["{{ if false }}x{{ else with .Values.fallback }}y{{ end }}", /unexpected <with> in input/u],
    ["{{ with false }}x{{ else if true }}y{{ end }}", /unexpected <if> in input/u],
    ["{{ range list }}x{{ else if true }}y{{ end }}", /unexpected <if> in input/u],
    ["{{ range list }}{{ break }}{{ else }}{{ break }}{{ end }}", /\{\{break\}\} outside \{\{range\}\}/u],
    ["{{ if true }}{{ define \"nested\" }}x{{ end }}{{ end }}", /unexpected <define> in command/u],
    ["{{ if $first, $second := .Values }}x{{ end }}", /too many declarations in if/u],
    ["{{ with $first, $second := .Values }}x{{ end }}", /too many declarations in with/u],
    ["{{ range $first, $second, $third := .Values }}x{{ end }}", /too many declarations in range/u],
    ["{{ block \"name\" }}x{{ end }}", /missing value for block clause/u],
    ["{{ range list }}{{ break ignored }}{{ end }}", /unexpected "ignored" in \{\{break\}\}/u],
    ["{{ | \"x\" }}", /unexpected .* in command/u],
    ["{{ \"x\" || upper }}", /unexpected .* in command/u],
    ["{{ | }}", /unexpected .* in command/u],
    ["{{ print ) ignored }}", /unexpected right paren/u],
    ["{{ printf 3, 4 }}", /unexpected "," in operand/u],
    ["{{ printf (printf .). }}", /unexpected <\.> in operand/u],
    ["{{ printf 3`x` }}", /unexpected .* in operand/u],
    ["{{ printf `x`. }}", /unexpected <\.> in operand/u],
    ["{{ if .X }}a{{ else if .Y }}b{{ end }}{{ end }}", /unexpected \{\{end\}\}/u],
    ["{{ $value += 1 }}", /undefined variable.*\$value/u],
    ["{{ $value ! 2 }}", /undefined variable.*\$value/u],
    ["{{ $value % 3 }}", /undefined variable.*\$value/u],
    ["{{ $value := . }}{{ $value!2 }}", /bad character U\+0021/u],
    ["{{ $value := . }}{{ $value+2 }}", /bad character U\+002B/u],
    ["{{ 1.E }}", /"1\.E"/u],
    ["{{ 0.1.E }}", /unexpected \. after term/u],
    ["{{ true.E }}", /unexpected \. after term/u],
    ['{{ "hello".guys }}', /unexpected \. after term/u],
    ["{{ ..E }}", /unexpected \. after term/u],
    ["{{ nil.E }}", /unexpected \. after term/u],
    ["{{ 12 | . }}", /non executable command in pipeline stage 2/u],
    ["{{ . | 12 | printf }}", /non executable command in pipeline stage 2/u],
    ['{{ . | printf | "error" }}', /non executable command in pipeline stage 3/u],
    ["{{ 12 | printf | 'e' }}", /non executable command in pipeline stage 3/u],
    ["{{ . | true }}", /non executable command in pipeline stage 2/u],
    ["{{ 'c' | nil }}", /non executable command in pipeline stage 2/u],
    ['{{ printf "%d" ( ) }}', /missing value for parenthesized pipeline/u],
    ["{{ range $key, $value := }}{{ end }}", /missing value for range/u],
    ["{{ range $key, }}{{ end }}", /missing value for range/u],
    ["{{ range $key, . }}{{ end }}", /range can only initialize variables/u],
    ["{{ range $key, 123 := . }}{{ end }}", /range can only initialize variables/u],
  ];

  for (const [source, expected] of invalidSources) {
    assert.throws(() => new TemplateEngine().add("invalid", source), expected, source);
  }
});

test("requires printf format strings like Go templates", () => {
  const engine = new TemplateEngine();
  engine.add("invalid-printf-format", "{{ 1 | printf }}");
  assert.throws(() => engine.render("invalid-printf-format", {}), /wrong type for value; expected string; got int/u);
});

test("accepts trailing template pipes like Helm", () => {
  const engine = new TemplateEngine();
  engine.add("trailing-pipe", '{{ "x" | }}|{{ print (print "y" |) }}');
  assert.equal(engine.render("trailing-pipe", {}), "x|y");
});

test("validates template function names against the configured function map", () => {
  const engine = new TemplateEngine({ strictFunctionValidation: true });
  assert.throws(
    () => engine.add("unknown-function", "{{ if false }}{{ missingFunction }}{{ end }}"),
    (error: unknown) => error instanceof TemplateParseError && error.templateName === "unknown-function" && error.detail === 'function "missingFunction" not defined',
  );
  assert.throws(
    () => engine.add("unsupported-to-bool", '{{ toBool "false" }}'),
    (error: unknown) => error instanceof TemplateParseError && error.templateName === "unsupported-to-bool" && error.detail === 'function "toBool" not defined',
  );

  const custom = new TemplateEngine({ strictFunctionValidation: true, functions: { customFunction: () => "custom" } });
  custom.add("custom-function", "{{ customFunction }}");
  assert.equal(custom.render("custom-function", {}), "custom");
});

test("checks template variable references with Helm control-block scopes", () => {
  assert.throws(
    () => new TemplateEngine().add("dead-branch", "{{ if false }}{{$missing}}{{ end }}"),
    /undefined variable.*\$missing/u,
  );
  assert.throws(
    () => new TemplateEngine().add("outside-if", "{{ if true }}{{ $value := . }}{{ end }}{{ $value }}"),
    /undefined variable.*\$value/u,
  );
  assert.throws(
    () => new TemplateEngine().add("outside-range", "{{ range $value := .Values.items }}x{{ end }}{{ $value }}"),
    /undefined variable.*\$value/u,
  );

  const branchScope = new TemplateEngine();
  branchScope.add("branch-scope", '{{ if .Values.enabled }}{{ $value := "ready" }}ready{{ else }}{{$value}}{{ end }}');
  assert.equal(branchScope.render("branch-scope", { Values: { enabled: true } }), "ready");
  assert.throws(() => branchScope.render("branch-scope", { Values: { enabled: false } }), /undefined variable.*\$value/u);
});

test("evaluates if and with declaration pipelines once", async () => {
  const source = `{{ if $value := nextValue }}{{$value}}{{ end }}|{{ with $value := nextValue }}{{ . }}{{ end }}`;
  let syncCalls = 0;
  const sync = new TemplateEngine({ functions: { nextValue: () => ++syncCalls } });
  sync.add("declaration-once", source);
  assert.equal(sync.render("declaration-once", {}), "1|2");
  assert.equal(syncCalls, 2);

  let asyncCalls = 0;
  const asynchronous = new TemplateEngine();
  asynchronous.add("declaration-once", source);
  assert.equal(
    await asynchronous.renderAsync("declaration-once", {}, { functions: { nextValue: async () => ++asyncCalls } }),
    "1|2",
  );
  assert.equal(asyncCalls, 2);
});

test("looks up invoked templates before evaluating their data pipeline", async () => {
  let syncCalls = 0;
  const sync = new TemplateEngine({ functions: { nextValue: () => ++syncCalls } });
  sync.add("missing-template", `{{ template "missing" nextValue }}`);
  assert.throws(() => sync.render("missing-template", {}), /template "missing" not defined/u);
  assert.equal(syncCalls, 0);

  let asyncCalls = 0;
  const asynchronous = new TemplateEngine();
  asynchronous.add("missing-template", `{{ template "missing" nextValue }}`);
  await assert.rejects(
    asynchronous.renderAsync("missing-template", {}, { functions: { nextValue: async () => ++asyncCalls } }),
    /template "missing" not defined/u,
  );
  assert.equal(asyncCalls, 0);
});

test("calls function-valued template data synchronously and asynchronously", async () => {
  const engine = new TemplateEngine();
  engine.add("call", '{{ call .Values.callback "value" }}');
  assert.equal(engine.render("call", { Values: { callback: (value: unknown) => `called:${value}` } }), "called:value");
  assert.equal(
    await engine.renderAsync("call", { Values: { callback: async (value: unknown) => `async:${value}` } }),
    "async:value",
  );

  engine.add("invalid-call", '{{ call "value" }}');
  assert.throws(() => engine.render("invalid-call", {}), /non-function "value" of type string/u);
});

test("evaluates parenthesized expressions, file methods, and tpl", () => {
  const engine = new TemplateEngine();
  engine.add("methods", `{{ (first .Values.items).name }} {{ .Files.Get "config.txt" }} {{ tpl .Values.dynamic . }}`);

  const rendered = engine.render("methods", {
    Values: { items: [{ name: "first" }], dynamic: "{{ .Release.Name | upper }}" },
    Release: { Name: "sample" },
    Files: createFiles([["config.txt", Buffer.from("loaded")]]),
  });

  assert.equal(rendered, "first loaded SAMPLE");
});

test("restores outer template definitions after tpl execution", async () => {
  const engine = new TemplateEngine();
  engine.add("helpers", '{{- define "partial" -}}original{{- end -}}');
  engine.add("tpl-isolation", '{{- $before := include "partial" . -}}{{- $inside := tpl .Values.dynamic . -}}{{- $after := include "partial" . -}}{{ $before }}|{{ $inside }}|{{ $after }}');
  const data = {
    Values: { dynamic: '{{- define "partial" -}}redefined{{- end -}}tpl: {{ include "partial" . }}' },
  };

  assert.equal(engine.render("tpl-isolation", data), "original|tpl: redefined|original");
  assert.equal(await engine.renderAsync("tpl-isolation", data), "original|tpl: redefined|original");
});

test("renders empty range branches and stops invalid functions", () => {
  const engine = new TemplateEngine();
  engine.add("empty", `{{- range .Values.items }}{{ . }}{{ else }}none{{ end }}`);
  assert.equal(engine.render("empty", { Values: { items: [] } }), "none");

  engine.add("invalid", "{{ unknownFunction . }}");
  assert.throws(() => engine.render("invalid", {}), /"unknownFunction" is not a defined function/u);
});

test("serializes template YAML with Helm key ordering and sequence indentation", () => {
  const engine = new TemplateEngine();
  engine.add("yaml", "{{ toYaml .Values }}\n--pretty--\n{{ toYamlPretty .Values }}");

  assert.equal(engine.render("yaml", {
    Values: {
      items: [{ name: "beta", enabled: false }, { name: "alpha", enabled: true }],
      alpha: 1,
    },
  }), `alpha: 1
items:
- enabled: false
  name: beta
- enabled: true
  name: alpha
--pretty--
alpha: 1
items:
  - enabled: false
    name: beta
  - enabled: true
    name: alpha`);
});

test("uses bytewise string ordering for comparisons and sortAlpha", () => {
  const engine = new TemplateEngine();
  engine.add("ordering", "{{ index (sortAlpha (list \"b\" \"a\" \"A\")) 0 }} {{ lt \"A\" \"a\" }}");
  assert.equal(engine.render("ordering", {}), "A true");
});

test("matches Sprig scalar, nil, and byte-slice sorting behavior", () => {
  const engine = new TemplateEngine();
  engine.add("sprig-sort-scalars", '{{ toJson (sortAlpha 5) }}|{{ toJson (sortAlpha nil) }}|{{ toJson (sortAlpha (list nil "x")) }}|{{ has 1 nil }}|{{ join "," (reverse .Values.bytes) }}|{{ join "," (sortAlpha .Values.bytes) }}');

  assert.equal(
    engine.render("sprig-sort-scalars", { Values: { bytes: Buffer.from([10, 2]) } }),
    '["5"]|["\\u003cnil\\u003e"]|["x"]|false|2,10|10,2',
  );
});

test("matches Sprig quote and squote nil and apostrophe behavior", () => {
  const engine = new TemplateEngine();
  engine.add("sprig-quotes", '{{ quote nil "it\'s" }}|{{ squote nil "it\'s" }}');

  assert.equal(engine.render("sprig-quotes", {}), '"it\'s"|\'it\'s\'');
});

test("matches Sprig list-helper type and nil errors", () => {
  const cases = [
    ["first 1", "Cannot find first on type int"],
    ["mustLast 1", "Cannot find last on type int"],
    ["rest 1", "Cannot find rest on type int"],
    ["mustInitial 1", "Cannot find initial on type int"],
    ["append 1 2", "Cannot push on type int"],
    ["mustPrepend 1 2", "Cannot prepend on type int"],
    ["chunk 2 1", "Cannot chunk type int"],
    ["mustReverse 1", "Cannot find reverse on type int"],
    ["uniq 1", "Cannot find uniq on type int"],
    ["mustCompact 1", "Cannot compact on type int"],
    ["without 1 2", "Cannot find without on type int"],
    ["concat 1", "Cannot concat type int as list"],
    ["mustHas 1 2", "Cannot find has on type int"],
    ["first nil", "runtime error: invalid memory address or nil pointer dereference"],
  ] as const;

  for (const [expression, message] of cases) {
    const engine = new TemplateEngine();
    engine.add("invalid-list", `{{ ${expression} }}`);
    assert.throws(() => engine.render("invalid-list", {}), (error: unknown) => {
      assert.ok(error instanceof TemplateExecutionError);
      assert.ok(error.message.includes(message));
      return true;
    }, expression);
  }
});

test("supports Helm list, string-splitting, sequence, and nested lookup functions", () => {
  const engine = new TemplateEngine();
  engine.add("sprig-list", `{{ join "," (list "one" "two" "three") }}|{{ join "/" (splitList "," "a,b,c") }}|{{ index (split "|" "x|y") "_1" }}|{{ index (splitn ":" 2 "a:b:c") "_1" }}|{{ seq 3 }}|{{ seq 3 -1 1 }}|{{ join "," (slice (list "a" "b" "c") 1) }}|{{ toJson (without (list 1 2 3 2) 2) }}|{{ toJson (chunk 2 (list 1 2 3 4 5)) }}|{{ dig "service" "name" "missing" .Values }}`);

  assert.equal(engine.render("sprig-list", {
    Values: { service: { name: "api" } },
  }), "one,two,three|a/b/c|y|b:c|1 2 3|3 2 1|b,c|[1,3]|[[1,2],[3,4],[5]]|api");
});

test("matches Sprig merge mutation, zero-value, and nested-map behavior", () => {
  for (const [functionName, overwrite] of [
    ["merge", false],
    ["mustMerge", false],
    ["mergeOverwrite", true],
    ["mustMergeOverwrite", true],
  ] as const) {
    const engine = new TemplateEngine();
    engine.add("merge", `{{- $_ := ${functionName} .Values.destination .Values.source -}}{{- $_ := set .Values.destination.fromSource "mutated" true -}}{{ toJson .Values }}`);
    const destination = {
      nested: { kept: "destination" },
      emptyString: "",
      falseValue: false,
      zeroValue: 0,
      nilValue: null,
      emptyMap: {},
      emptyList: [],
      keep: "destination",
    };
    const source = {
      nested: { kept: "source", added: "source" },
      emptyString: "source",
      falseValue: true,
      zeroValue: 1,
      nilValue: "source",
      emptyMap: { added: "map" },
      emptyList: ["source"],
      keep: "source",
      fromSource: { original: true },
    };

    const original = structuredClone({ destination, source });
    const result = JSON.parse(engine.render("merge", { Values: { destination, source } })) as typeof original;
    assert.deepEqual({ destination, source }, original, "templates change a copy of the data");
    assert.deepEqual(result.destination, {
      nested: overwrite ? { kept: "source", added: "source" } : { kept: "destination", added: "source" },
      emptyString: "source",
      falseValue: true,
      zeroValue: 1,
      nilValue: "source",
      emptyMap: { added: "map" },
      emptyList: ["source"],
      keep: overwrite ? "source" : "destination",
      fromSource: { original: true, mutated: true },
    }, functionName);
    assert.deepEqual(result.source.fromSource, { original: true, mutated: true }, functionName);
    assert.deepEqual(result.source.nested, { kept: "source", added: "source" }, functionName);
  }
});

test("exposes Sprig empty and type inspection helpers", () => {
  const engine = new TemplateEngine();
  engine.add("sprig-reflect", `{{ empty 0 }}|{{ empty .Values.list }}|{{ typeOf .Values.flag }}|{{ kindOf .Values.list }}|{{ typeIs "string" .Values.name }}|{{ kindIs "map" .Values }}`);

  assert.equal(engine.render("sprig-reflect", {
    Values: { flag: true, list: [], name: "chart" },
  }), "true|true|bool|slice|true|true");
});

test("matches Go truthiness for NaN and byte slices", () => {
  const engine = new TemplateEngine();
  engine.add("go-truth", '{{ if (float64 "NaN") }}nan{{ else }}bad{{ end }}|{{ empty (float64 "NaN") }}|{{ if .Values.emptyBytes }}bad{{ else }}empty{{ end }}|{{ empty .Values.emptyBytes }}|{{ if .Values.bytes }}bytes{{ end }}');
  assert.equal(
    engine.render("go-truth", { Values: { emptyBytes: Buffer.alloc(0), bytes: Buffer.from([1]) } }),
    "nan|false|empty|true|bytes",
  );
});

test("matches Go HTML, JavaScript, and URL-query escaping helpers", () => {
  const engine = new TemplateEngine();
  engine.add("escaping", `{{ html "<a&\\\"'" }}|{{ js "a b/\\\"'&<>=" }}|{{ urlquery "a b+c&/!" }}|{{ js "a\\u00a0b\\u2000c" }}`);
  assert.equal(
    engine.render("escaping", {}),
    `&lt;a&amp;&#34;&#39;|a b/\\\"\\'\\u0026\\u003C\\u003E\\u003D|a+b%2Bc%26%2F%21|a\\u00A0b\\u2000c`,
  );
});

test("matches Go print spacing and nil formatting", () => {
  const engine = new TemplateEngine();
  engine.add("print-spacing", '{{ print "a" "b" }}|{{ print "a" 1 }}|{{ print 1 2 }}|{{ print nil nil }}|{{ println "a" "b" }}|{{ html "a" "b" }}|{{ urlquery "a" "b" }}');
  assert.equal(engine.render("print-spacing", {}), "ab|a1|1 2|<nil> <nil>|a b\n|ab|ab");
});

test("matches Go len byte counts and rejects unsupported values", () => {
  const engine = new TemplateEngine();
  engine.add("len-values", '{{ len "😀" }}|{{ len (dict "a" 1 "b" 2) }}|{{ len .Values.bytes }}');
  assert.equal(engine.render("len-values", { Values: { bytes: Buffer.from([1, 2, 3]) } }), "4|2|3");

  engine.add("len-number", "{{ len 3 }}");
  assert.throws(() => engine.render("len-number", {}), /len of type int/u);
  engine.add("len-missing", "{{ len .Values.missing }}");
  assert.throws(() => engine.render("len-missing", { Values: {} }), /len of nil pointer/u);
});

test("checks Go and Sprig function arity before evaluating arguments", () => {
  let calls = 0;
  const engine = new TemplateEngine({ functions: { nextValue: () => ++calls } });
  engine.add("len-extra-argument", '{{ len "value" nextValue }}');
  assert.throws(() => engine.render("len-extra-argument", {}), /wrong number of args for len: want 1 got 2/u);
  assert.equal(calls, 0);

  engine.add("not-extra-argument", "{{ not true false }}");
  assert.throws(() => engine.render("not-extra-argument", {}), /wrong number of args for not: want 1 got 2/u);
  engine.add("compare-missing-argument", "{{ lt 1 }}");
  assert.throws(() => engine.render("compare-missing-argument", {}), /wrong number of args for lt: want 2 got 1/u);
  engine.add("eq-missing-comparison", "{{ eq 1 }}");
  assert.throws(() => engine.render("eq-missing-comparison", {}), /missing argument for comparison/u);
  engine.add("printf-missing-format", "{{ printf }}");
  assert.throws(() => engine.render("printf-missing-format", {}), /wrong number of args for printf: want at least 1 got 0/u);
  engine.add("index-without-key", "{{ index (list 1) }}");
  assert.equal(engine.render("index-without-key", {}), "[1]");
  engine.add("trim-extra-argument", '{{ trim "value" "ignored" }}');
  assert.throws(() => engine.render("trim-extra-argument", {}), /wrong number of args for trim: want 1 got 2/u);
  engine.add("round-missing-precision", "{{ round 1.25 }}");
  assert.throws(() => engine.render("round-missing-precision", {}), /wrong number of args for round: want at least 2 got 1/u);
  engine.add("default-missing-value", "{{ default }}");
  assert.throws(() => engine.render("default-missing-value", {}), /wrong number of args for default: want at least 1 got 0/u);
  engine.add("no-argument-helper-extra-argument", "{{ hello true }}");
  assert.throws(() => engine.render("no-argument-helper-extra-argument", {}), /wrong number of args for hello: want 0 got 1/u);
});

test("exposes Helm regex, URL, date, and list helper aliases", () => {
  const engine = new TemplateEngine();
  engine.add("sprig-extra", `{{ hello }}|{{ join "," (regexFindAll "[a-z]+" "one Two three" -1) }}|{{ regexQuoteMeta "[a-z] $1" }}|{{ regexMatch "[" "value" }}|{{ regexFind "(a)" "ba" }}|{{ regexReplaceAllLiteral "a" "aba" "$1" }}|{{ toJson (mustPush (list 1 2) 3) }}|{{ deepEqual (list 1 2) (list 1 2) }}`);
  assert.equal(engine.render("sprig-extra", {}), "Hello!|one,wo,three|\\[a-z\\] \\$1|false|a|$1b$1|[1,2,3]|true");

  engine.add("sprig-url", `{{- $url := urlParse "https://user:pass@example.com:8443/a%20b?q=x#frag" -}}{{ $url.scheme }}|{{ $url.host }}|{{ $url.hostname }}|{{ $url.path }}|{{ $url.query }}|{{ $url.userinfo }}|{{ urlJoin $url }}`);
  assert.equal(engine.render("sprig-url", {}), "https|example.com:8443|example.com|/a b|q=x|user:pass|https://user:pass@example.com:8443/a%20b?q=x#frag");

  engine.add("sprig-date", `{{ date "2006-01-02 15:04" (date_modify "1h30m" (mustToDate "2006-01-02" "2020-02-01")) }}`);
  assert.equal(engine.render("sprig-date", {}), "2020-02-01 01:30");

  engine.add("invalid-must-regex", `{{ mustRegexMatch "[" "value" }}`);
  assert.throws(() => engine.render("invalid-must-regex", {}));
  engine.add("invalid-must-duration", `{{ mustDateModify "not-a-duration" (mustToDate "2006-01-02" "2020-02-01") }}`);
  assert.throws(() => engine.render("invalid-must-duration", {}), /invalid duration/);
  engine.add("invalid-date-time-type", '{{ date_modify "1h" "2020-02-01" }}');
  assert.throws(() => engine.render("invalid-date-time-type", {}), /can't handle "2020-02-01" for arg of type time\.Time/u);
});

test("matches Go RE2 syntax and replacement rules for Sprig regex helpers", () => {
  const engine = new TemplateEngine();
  engine.add("go-regex", '{{ regexMatch "(?=x)x" "x" }}|{{ join "," (regexFindAll "(?P<letter>[a-z])+" "one two" -1) }}|{{ regexReplaceAll "(?P<letter>[a-z])" "ab" "\${letter}-$0-$$" }}|{{ regexReplaceAllLiteral "(a)" "aba" "$1" }}|{{ join "/" (regexSplit ":" "a:b:" -1) }}|{{ len (regexSplit ":" "a:b" 0) }}');
  assert.equal(engine.render("go-regex", {}), "false|one,two|a-a-$b-b-$|$1b$1|a/b/|0");

  engine.add("invalid-go-regex", '{{ mustRegexMatch "(?=x)x" "x" }}');
  assert.throws(() => engine.render("invalid-go-regex", {}));
});

test("matches Helm duration conversion, formatting, and rounding helpers", () => {
  const engine = new TemplateEngine();
  engine.add("duration-helpers", `{{ duration "95" }}|{{ durationRound "2h10m5s" }}|{{ durationRound "2400h10m5s" }}|{{ durationSeconds "1m30s" }}|{{ durationSeconds "  2.5  " }}|{{ durationMilliseconds 1.5 }}|{{ durationMicroseconds 2 }}|{{ durationNanoseconds 2 }}|{{ durationMinutes "90s" }}|{{ durationRoundTo 93 60 }}|{{ durationTruncateTo 93 60 }}|{{ durationRoundTo "93s" "nope" }}|{{ durationRoundTo "-90s" "1m" }}|{{ mustToDuration "1m30s" }}`);
  assert.equal(engine.render("duration-helpers", {}), "1m35s|2h|3mo|90|2.5|1500|2000000|2000000000|1.5|2m0s|1m0s|1m33s|-2m0s|1m30s");

  engine.add("duration-types", `{{ typeOf (mustToDuration "1s") }}|{{ kindOf (mustToDuration "1s") }}|{{ empty (mustToDuration "0") }}|{{ toJson (mustToDuration "1s") }}|{{ toYaml (mustToDuration "1s") }}`);
  assert.equal(engine.render("duration-types", {}), "time.Duration|int64|true|1000000000|1000000000");
  engine.add("duration-int64-types", `{{ typeOf (durationMilliseconds 2) }}|{{ kindOf (durationMilliseconds 2) }}|{{ durationSeconds (durationMilliseconds 2) }}|{{ duration (durationMilliseconds 2) }}|{{ typeOf (deepCopy (durationMilliseconds 2)) }}`);
  assert.equal(engine.render("duration-int64-types", {}), "int64|int64|2000|33m20s|int64");
  engine.add("duration-int64", `{{ typeOf (durationNanoseconds "9223372036s") }}|{{ toJson (durationNanoseconds "9223372036s") }}|{{ toYaml (mustToDuration "9223372036s") }}`);
  assert.equal(engine.render("duration-int64", {}), "int64|9223372036000000000|9223372036000000000");
  engine.add("duration-printf", '{{ printf "%#v|%q|%d|%T" (mustToDuration "1s") (mustToDuration "1s") (mustToDuration "1s") (mustToDuration "1s") }}');
  assert.equal(engine.render("duration-printf", {}), '1000000000|"1s"|1000000000|time.Duration');

  engine.add("duration-invalid", `{{ mustToDuration "nope" }}`);
  assert.throws(() => engine.render("duration-invalid", {}), /could not parse duration/u);
  engine.add("duration-invalid-quiet", `{{ durationSeconds "nope" }}|{{ durationMilliseconds "nope" }}|{{ durationRoundTo "93s" "nope" }}`);
  assert.equal(engine.render("duration-invalid-quiet", {}), "0|0|1m33s");
});

test("matches Helm TOML helpers for nested tables, sorted keys, and parse errors", () => {
  const engine = new TemplateEngine();
  engine.add("toml-flat", `{{ toToml (dict "foo" "bar") }}`);
  assert.equal(engine.render("toml-flat", {}), `foo = "bar"\n`);

  engine.add("toml-nested", `{{ toToml (dict "mast" (dict "sail" "white")) }}`);
  assert.equal(engine.render("toml-nested", {}), `[mast]\n  sail = "white"\n`);

  engine.add("toml-sorted", `{{ toToml (dict "z" 1 "a" (list 1 2) "b" (dict "d" "x" "c" true)) }}`);
  assert.equal(engine.render("toml-sorted", {}), `a = [1, 2]\nz = 1\n\n[b]\n  c = true\n  d = "x"\n`);

  engine.add("toml-table-array", `{{ toToml (dict "tableArray" (list (dict "keyInElement0" "valueInElement0") (dict "keyInElement1" "valueInElement1")) "bracketText" (list "a [ b ]" "c")) }}`);
  assert.equal(engine.render("toml-table-array", {}), `bracketText = ["a [ b ]", "c"]\n\n[[tableArray]]\n  keyInElement0 = "valueInElement0"\n\n[[tableArray]]\n  keyInElement1 = "valueInElement1"\n`);

  engine.add("toml-parsed", `{{- $toml := fromToml .Values.doc -}}{{ get $toml "hello" }}|{{ get (get $toml "table") "keyInTable" }}|{{ len (get $toml "tableArray") }}`);
  assert.equal(engine.render("toml-parsed", { Values: { doc: `hello = "world"\n\n[table]\nkeyInTable = "value"\n\n[[tableArray]]\nkey = "one"\n\n[[tableArray]]\nkey = "two"\n` } }), "world|value|2");

  engine.add("toml-parse-error", `{{ (fromToml "one").Error }}`);
  assert.match(engine.render("toml-parse-error", {}), /^toml: line 1: /u);
  engine.add("toml-serialize-error", `{{ toToml (list 1 2) }}`);
  assert.equal(engine.render("toml-serialize-error", {}), "[1, 2]");
  engine.add("toml-must-serialize-error", `{{ mustToToml (list (dict "a" 1)) }}`);
  assert.throws(() => engine.render("toml-must-serialize-error", {}), /toml: top-level values must be Go maps or structs/u);
});

test("parses and formats Go time layouts with zones and zero-time fallbacks", () => {
  const engine = new TemplateEngine();
  engine.add("go-date-layouts", `{{- $parsed := mustToDate "2006-01-02T15:04:05Z07:00" "2020-02-01T12:30:45.123456789Z" -}}{{ dateInZone "Monday, January 2, 2006 at 3:04:05 PM.000000000" $parsed "UTC" }}|{{ dateInZone "2006-01-02 15:04:05 MST -0700" $parsed "America/New_York" }}|{{ dateInZone "2006-01-02 15:04:05 MST -07:00" $parsed "Invalid/Zone" }}|{{ dateInZone "2006-01-02T15:04:05Z07:00" (toDate "2006-01-02" "invalid") "UTC" }}|{{ dateInZone "MST" $parsed "Asia/Kolkata" }}`);
  assert.equal(engine.render("go-date-layouts", {}), "Saturday, February 1, 2020 at 12:30:45 PM.123456789|2020-02-01 07:30:45 EST -0500|2020-02-01 12:30:45 UTC +00:00|0001-01-01T00:00:00Z|IST");

  engine.add("go-date-offset", `{{ dateInZone "2006-01-02 15:04:05 -0700" (mustToDate "2006-01-02 15:04:05 -0700" "2020-02-01 12:30:45 +0530") "UTC" }}`);
  assert.equal(engine.render("go-date-offset", {}), "2020-02-01 07:00:45 +0000");

  engine.add("go-date-day-of-year", `{{ dateInZone "2006-01-02" (mustToDate "2006-__2" "2020-  2") "Local" }}|{{ dateInZone "2006-01-02" (mustToDate "2006-002" "2020-002") "Local" }}`);
  assert.equal(engine.render("go-date-day-of-year", {}), "2020-01-02|2020-01-02");

  engine.add("go-date-modify-fraction", `{{ dateInZone "15:04:05.999999999" (date_modify "500us" (mustToDate "2006-01-02T15:04:05Z07:00" "2020-02-01T12:30:45.123456789Z")) "UTC" }}`);
  assert.equal(engine.render("go-date-modify-fraction", {}), "12:30:45.123956789");

  engine.add("invalid-date-offset", `{{ mustToDate "2006-01-02T15:04:05Z07:00" "2020-02-01T12:30:45+9960" }}`);
  assert.throws(() => engine.render("invalid-date-offset", {}), /cannot parse "\+9960" as "Z07:00"$/u);
  engine.add("misformatted-date-offset", `{{ mustToDate "2006-01-02T15:04:05Z07:00" "2020-02-01T12:30:45+0530" }}`);
  assert.throws(() => engine.render("misformatted-date-offset", {}), /cannot parse "\+0530" as "Z07:00"$/u);

  engine.add("invalid-must-date", `{{ mustToDate "2006-01-02" "invalid" }}`);
  assert.throws(() => engine.render("invalid-must-date", {}), /parsing time "invalid" as "2006-01-02": cannot parse "invalid" as "2006"$/u);
});

test("supports Sprig password, random-byte, AES, and custom certificate helpers", () => {
  const engine = new TemplateEngine();
  engine.add("passwords", '{{ derivePassword 1 "long" "password" "user" "site" }}|{{ bcrypt "secret" }}|{{ htpasswd "helm" "secret" }}|{{ htpasswd "bad:name" "secret" }}');
  engine.add("aes", '{{ decryptAES "password" (encryptAES "password" "payload") }}');
  engine.add("random", "{{ randBytes 12 }}");
  engine.add("custom", '{{- $ca := genCA "Root CA" 365 -}}{{- $custom := buildCustomCert (b64enc $ca.Cert) (b64enc $ca.Key) -}}{{ typeOf $ca }}|{{ kindOf $ca }}|{{ typeOf $custom }}|{{ toJson $custom }}');

  const [derived, hash, htpasswd, invalidHtpasswd] = engine.render("passwords", {}).split("|");
  assert.equal(derived, "KenyRupa4#Nuxx");
  assert.ok(hash?.startsWith("$2a$10$"));
  assert.equal(bcrypt.compareSync("secret", hash ?? ""), true);
  assert.ok(htpasswd?.startsWith("helm:$2a$10$"));
  assert.equal(bcrypt.compareSync("secret", htpasswd?.slice("helm:".length) ?? ""), true);
  assert.equal(invalidHtpasswd, "invalid username: bad:name");
  assert.equal(engine.render("aes", {}), "payload");
  assert.equal(Buffer.from(engine.render("random", {}), "base64").length, 12);

  const [certificateType, certificateKind, customType, customJson] = engine.render("custom", {}).split("|");
  assert.equal(certificateType, "sprig.certificate");
  assert.equal(certificateKind, "struct");
  assert.equal(customType, "sprig.certificate");
  const custom = JSON.parse(customJson ?? "null") as { Cert: string; Key: string };
  assert.equal(new X509Certificate(custom.Cert).subject, "CN=Root CA");
  assert.equal(createPrivateKey(custom.Key).asymmetricKeyType, "rsa");
});

test("generates self-signed and CA-signed certificates with Helm-compatible keys", () => {
  const engine = new TemplateEngine();
  engine.add("rsa", '{{- $ca := genCA "Root CA" 365 -}}{{ toJson (dict "ca" $ca "leaf" (genSignedCert "leaf.example" (list "127.0.0.1" "2001:db8::1") (list "leaf.example") 365 $ca)) }}');
  engine.add("ecdsa", '{{- $key := genPrivateKey "ecdsa" -}}{{ toJson (genSelfSignedCertWithKey "ecdsa.example" (list) (list "ecdsa.example") 365 $key) }}');
  engine.add("ed25519", '{{- $key := genPrivateKey "ed25519" -}}{{ toJson (genSelfSignedCertWithKey "ed.example" (list) (list "ed.example") 365 $key) }}');
  engine.add("ecdsa-ca", '{{- $key := genPrivateKey "ecdsa" -}}{{ toJson (genCAWithKey "ECDSA Root" 365 $key) }}');
  engine.add("signed-with-key", '{{- $ca := genCA "Root CA" 365 -}}{{- $key := genPrivateKey "ecdsa" -}}{{ toJson (dict "ca" $ca "leaf" (genSignedCertWithKey "ecdsa-leaf" (list) (list "ecdsa-leaf") 365 $ca $key)) }}');
  engine.add("invalid-cert-type", '{{ genSignedCert "leaf" (list) (list) 1 (dict "Cert" "" "Key" "") }}');
  assert.throws(() => engine.render("invalid-cert-type", {}), /expected sprig\.certificate; got map\[string\]interface \{\}/u);
  engine.add("invalid-cert-addresses-type", '{{ genSelfSignedCert "leaf" "127.0.0.1" (list) 1 }}');
  assert.throws(() => engine.render("invalid-cert-addresses-type", {}), /can't handle "127\.0\.0\.1" for arg of type \[\]interface \{\}/u);
  engine.add("dsa", '{{ genPrivateKey "dsa" }}');

  const rsaPair = JSON.parse(engine.render("rsa", {})) as {
    ca: { Cert: string; Key: string };
    leaf: { Cert: string; Key: string };
  };
  const ca = new X509Certificate(rsaPair.ca.Cert);
  const leaf = new X509Certificate(rsaPair.leaf.Cert);
  assert.equal(ca.ca, true);
  assert.equal(leaf.verify(ca.publicKey), true);
  assert.match(leaf.subjectAltName ?? "", /127\.0\.0\.1/u);
  assert.match(leaf.subjectAltName ?? "", /leaf\.example/u);
  assert.equal(createPrivateKey(rsaPair.leaf.Key).asymmetricKeyType, "rsa");

  const ecdsa = JSON.parse(engine.render("ecdsa", {})) as { Cert: string; Key: string };
  assert.equal(new X509Certificate(ecdsa.Cert).verify(new X509Certificate(ecdsa.Cert).publicKey), true);
  assert.equal(createPrivateKey(ecdsa.Key).asymmetricKeyType, "ec");
  const ed25519 = JSON.parse(engine.render("ed25519", {})) as { Cert: string; Key: string };
  assert.equal(new X509Certificate(ed25519.Cert).verify(new X509Certificate(ed25519.Cert).publicKey), true);
  assert.equal(createPrivateKey(ed25519.Key).asymmetricKeyType, "ed25519");

  const ecdsaCa = JSON.parse(engine.render("ecdsa-ca", {})) as { Cert: string; Key: string };
  assert.equal(new X509Certificate(ecdsaCa.Cert).verify(new X509Certificate(ecdsaCa.Cert).publicKey), true);
  const signedWithKey = JSON.parse(engine.render("signed-with-key", {})) as {
    ca: { Cert: string; Key: string };
    leaf: { Cert: string; Key: string };
  };
  assert.equal(new X509Certificate(signedWithKey.leaf.Cert).verify(new X509Certificate(signedWithKey.ca.Cert).publicKey), true);
  assert.equal(createPrivateKey(signedWithKey.leaf.Key).asymmetricKeyType, "ec");
  assert.equal(createPrivateKey(engine.render("dsa", {})).asymmetricKeyType, "dsa");
});

test("semverCompare accepts Helm-coercible chart versions", () => {
  const engine = new TemplateEngine();
  engine.add("versions", '{{ semverCompare ">=1.2.0" .Chart.Version }}');
  assert.equal(engine.render("versions", { Chart: { Version: "1.2" } }), "true");
  assert.equal(engine.render("versions", { Chart: { Version: "1.1.9" } }), "false");
});

test("matches Helm JSON escaping and map-independent deep equality", () => {
  const engine = new TemplateEngine();
  engine.add("json", `{{ toJson .Values.text }}|{{ toRawJson .Values.text }}|{{ toJson (fromJson "{\\\"ok\\\":true}") }}|{{ join "," (uniq (list (dict "b" 2 "a" 1) (dict "a" 1 "b" 2))) }}`);

  assert.equal(engine.render("json", { Values: { text: "<&>" } }), `"\\u003c\\u0026\\u003e"|"<&>"|{"ok":true}|map[a:1 b:2]`);

  engine.add("invalid-json", `{{ first (fromJsonArray "not-json") }}`);
  assert.equal(engine.render("invalid-json", {}), "invalid character 'o' in literal null (expecting 'u')");
  engine.add("must-invalid-json", `{{ mustFromJson "not-json" }}`);
  assert.throws(() => engine.render("must-invalid-json", {}));

  engine.add("json-root-types", `{{ typeOf (fromJson "null") }}|{{ (fromJson "1").Error }}|{{ len (fromJsonArray "null") }}|{{ first (fromJsonArray "{}") }}`);
  assert.equal(engine.render("json-root-types", {}), "map[string]interface {}|json: cannot unmarshal number into Go value of type map[string]interface {}|0|json: cannot unmarshal object into Go value of type []interface {}");
});

test("preserves prototype-shaped keys in template maps without polluting objects", () => {
  const engine = new TemplateEngine();
  engine.add("prototype-shaped-maps", '{{- $source := dict "__proto__" (dict "polluted" true) -}}{{- $value := dict -}}{{- $_ := set $value "__proto__" (get $source "__proto__") -}}{{- $copy := deepCopy $value -}}{{- $merged := mergeOverwrite (dict) $copy -}}{{ toJson $merged }}');
  try {
    assert.equal(engine.render("prototype-shaped-maps", {}), '{"__proto__":{"polluted":true}}');
    assert.equal(Object.hasOwn(Object.prototype, "polluted"), false);
  } finally {
    Reflect.deleteProperty(Object.prototype, "polluted");
  }
});

test("sorts JSON map keys by Go string order, including numeric and Unicode keys", () => {
  const engine = new TemplateEngine();
  engine.add("json-key-order", '{{ toJson (dict "z" 1 "é" 2 "🙂" 3 "10" "ten" "2" "two" "a" 4 "nested" (dict "z" 2 "a" 1)) }}');

  assert.equal(
    engine.render("json-key-order", {}),
    '{"10":"ten","2":"two","a":4,"nested":{"a":1,"z":2},"z":1,"é":2,"🙂":3}',
  );
});

test("preserves Helm YAML and JSON float64 types through template helpers", () => {
  const engine = new TemplateEngine();
  engine.add("numeric-values", `{{- $yaml := fromYaml .Values.yaml -}}{{- $json := fromJson .Values.json -}}{{ typeOf (index $yaml "integer") }}|{{ typeOf (index $yaml "decimal") }}|{{ typeOf (index $json "integer") }}|{{ typeOf (deepCopy (index $yaml "integer")) }}|{{ printf "%T:%v" (index $yaml "integer") (index $yaml "integer") }}|{{ deepEqual (index $yaml "integer") (index $json "integer") }}|{{ toJson $yaml }}`);
  assert.equal(engine.render("numeric-values", {
    Values: {
      yaml: "integer: 1\ndecimal: 1.25\n",
      json: "{\"integer\":1}",
    },
  }), "float64|float64|float64|float64|float64:1|true|{\"decimal\":1.25,\"integer\":1}");

  engine.add("chunk-yaml-number", `{{ chunk (index (fromYaml .Values.yaml) "integer") (list "a" "b") }}`);
  assert.throws(() => engine.render("chunk-yaml-number", { Values: { yaml: "integer: 1\n" } }), /wrong type for value; expected int; got float64/u);
  engine.add("chunk-integer-constant", `{{ toJson (chunk 1.0 (list "a" "b")) }}`);
  assert.equal(engine.render("chunk-integer-constant", {}), "[[\"a\"],[\"b\"]]");
});

test("preserves TOML int64 and float64 values with exact large integers", () => {
  const engine = new TemplateEngine();
  engine.add("toml-number-types", `{{- $toml := fromToml .Values.doc -}}{{ typeOf (index $toml "integer") }}|{{ typeOf (index $toml "float") }}|{{ typeOf (index $toml "large") }}|{{ printf "%v|%v" (index $toml "integer") (index $toml "float") }}|{{ toJson $toml }}`);
  assert.equal(engine.render("toml-number-types", {
    Values: { doc: "integer = 1\nfloat = 1.0\nlarge = 9223372036854775807\n" },
  }), "int64|float64|int64|1|1|{\"float\":1,\"integer\":1,\"large\":9223372036854775807}");

  engine.add("toml-int64-overflow", `{{ (fromToml .Values.doc).Error }}`);
  assert.equal(engine.render("toml-int64-overflow", { Values: { doc: "value = 9223372036854775808\n" } }), "toml: 9223372036854775808 is out of range for int64");
});

test("matches Go template numeric comparison type rules", () => {
  const engine = new TemplateEngine();
  engine.add("integer-comparisons", `{{ eq .Values.integer 2 }}|{{ ne .Values.integer 3 }}|{{ lt .Values.integer 3 }}|{{ le .Values.integer 2 }}|{{ gt .Values.integer 1 }}|{{ ge .Values.integer 2 }}`);
  assert.equal(engine.render("integer-comparisons", { Values: { integer: 2n } }), "true|true|true|true|true|true");

  engine.add("float-comparisons", `{{ eq .Values.float 2.0 }}|{{ lt .Values.float 3.0 }}|{{ le .Values.float 2.0 }}|{{ gt .Values.float 1.0 }}|{{ ge .Values.float 2.0 }}`);
  assert.equal(engine.render("float-comparisons", { Values: { float: new Number(2) } }), "true|true|true|true|true");

  engine.add("incompatible-comparison", `{{ eq .Values.float 2 }}`);
  assert.throws(() => engine.render("incompatible-comparison", { Values: { float: new Number(2) } }), /incompatible types for comparison: float64 and int/u);
});

test("matches Go reflect.DeepEqual numeric type and NaN semantics", () => {
  const engine = new TemplateEngine();
  engine.add("reflect-number-types", `{{ deepEqual 1 1 }}|{{ deepEqual 1 1.0 }}|{{ deepEqual (float64 1) 1 }}|{{ deepEqual (list 1) (list 1) }}`);
  assert.equal(engine.render("reflect-number-types", {}), "true|false|false|true");
  engine.add("reflect-nan", `{{ deepEqual .Values.first .Values.second }}`);
  assert.equal(engine.render("reflect-nan", { Values: { first: new Number(Number.NaN), second: new Number(Number.NaN) } }), "false");
});

test("preserves Sprig integer and int64 arithmetic and conversion results", () => {
  const engine = new TemplateEngine();
  engine.add("sprig-int64", `{{ typeOf (add .Values.large 1) }}|{{ printf "%v" (add .Values.large 1) }}|{{ typeOf (div .Values.large 3) }}|{{ printf "%v" (div .Values.large 3) }}|{{ printf "%v" (div .Values.smallest -1) }}|{{ typeOf (max .Values.large 1) }}|{{ typeOf (int "9223372036854775807") }}|{{ printf "%v|%#v" (int "9223372036854775807") (int "9223372036854775807") }}|{{ toJson (int "9223372036854775807") }}|{{ toYaml (int "9223372036854775807") }}|{{ typeOf (atoi "9223372036854775807") }}|{{ int64 "9223372036854775807" }}|{{ toDecimal "077" }}`);
  assert.equal(engine.render("sprig-int64", { Values: { large: 9_223_372_036_854_775_807n, smallest: -(1n << 63n) } }), "int64|-9223372036854775808|int64|3074457345618258602|-9223372036854775808|int64|int|9223372036854775807|9223372036854775807|9223372036854775807|9223372036854775807|int|9223372036854775807|63");
});

test("uses Sprig decimal arithmetic for float helpers", () => {
  const engine = new TemplateEngine();
  engine.add("sprig-float", `{{ printf "%v|%v|%v|%v|%v|%v|%v|%v|%v|%v|%v|%v" (addf 0.1 0.2) (subf 0.3 0.1) (mulf 0.1 0.2) (divf 1 3) (divf 2 3) (round -1.4 0) (round 149 -1) (round -149 -1) (round 1.49 1 0.4) (addf "bad" 1) (ceil "bad") (float64 "bad") }}`);
  assert.equal(engine.render("sprig-float", {}), "0.3|0.2|0.02|0.3333333333333333|0.6666666666666667|-2|150|-150|1.5|1|0|0");
});

test("requires mapping and array roots for Helm YAML conversion helpers", () => {
  const engine = new TemplateEngine();
  engine.add("yaml-root-types", `{{- $mapping := fromYaml "name: sample" -}}{{- $mappingError := fromYaml "sample" -}}{{- $arrayError := fromYamlArray "sample" -}}{{- $nonFinite := fromYaml "value: .nan" -}}{{ typeOf $mapping }}|{{ typeOf $mappingError }}|{{ $mappingError.Error }}|{{ len $arrayError }}|{{ typeOf (index $nonFinite "value") }}`);
  assert.equal(engine.render("yaml-root-types", {}), "map[string]interface {}|map[string]interface {}|error unmarshaling JSON: while decoding JSON: json: cannot unmarshal string into Go value of type map[string]interface {}|1|<nil>");
});

test("implements common Sprig string, path, encoding, and checksum helpers", () => {
  const engine = new TemplateEngine();
  engine.add("strings", `{{ initials "John Doe Foo" }}|{{ wrap 6 "alpha beta gamma" }}|{{ wrapWith 6 "~" "alpha beta gamma" }}|{{ base "a/b/file.tar.gz" }}|{{ dir "a/b/file.tar.gz" }}|{{ ext ".hidden" }}|{{ clean "a/../b/" }}|{{ isAbs "/etc/hosts" }}|{{ b32enc "foo" }}|{{ b32dec "MZXW6===" }}|{{ adler32sum "Wikipedia" }}|{{ len (randAlphaNum 16) }}`);

  assert.equal(engine.render("strings", {}), "JDF|alpha\nbeta\ngamma|alpha~beta~gamma|file.tar.gz|a/b|.hidden|b|true|MZXW6===|foo|300286872|16");
  engine.add("base64-bytes", '{{ b64enc "\\xff" }}|{{ printf "%x" (b64dec "/w==") }}|{{ b64dec "Zg" }}');
  assert.equal(engine.render("base64-bytes", {}), "/w==|ff|illegal base64 data at input byte 0");
  engine.add("base64-errors", '{{ b64dec "Zg===" }}|{{ b64dec "Zg=!" }}|{{ b64dec "YWJj\\n" }}');
  assert.equal(engine.render("base64-errors", {}), "illegal base64 data at input byte 4|illegal base64 data at input byte 2|abc");
});

test("serializes a missing template value as Helm YAML null", () => {
  const engine = new TemplateEngine();
  engine.add("missing-yaml", "{{ toYaml .Values.missing }}");
  assert.equal(engine.render("missing-yaml", { Values: {} }), "null");
});

test("matches Helm serializer behavior for cyclic template values", () => {
  const engine = new TemplateEngine();
  const cyclicTemplate = (functionName: string): string => `{{- $value := dict -}}{{- $_ := set $value "self" $value -}}{{ ${functionName} $value }}`;

  for (const functionName of ["toYaml", "toYamlPretty", "toJson", "toPrettyJson"]) {
    engine.add(`cycle-${functionName}`, cyclicTemplate(functionName));
    assert.equal(engine.render(`cycle-${functionName}`, {}), "", functionName);
  }

  const jsonCycleError = /json: unsupported value: encountered a cycle via map\[string\]interface \{\}/u;
  for (const functionName of ["mustToYaml", "mustToJson", "mustToPrettyJson", "toRawJson", "mustToRawJson"]) {
    engine.add(`cycle-${functionName}`, cyclicTemplate(functionName));
    assert.throws(() => engine.render(`cycle-${functionName}`, {}), jsonCycleError, functionName);
  }

  engine.add("cycle-toToml", cyclicTemplate("toToml"));
  assert.equal(engine.render("cycle-toToml", {}), "toml: cannot encode a value that contains itself");
  engine.add("cycle-mustToToml", cyclicTemplate("mustToToml"));
  assert.throws(() => engine.render("cycle-mustToToml", {}), /toml: cannot encode a value that contains itself/u);

  engine.add("shared-json-value", '{{- $child := dict "name" "sample" -}}{{- $value := dict "first" $child "second" $child -}}{{ toJson $value }}');
  assert.equal(engine.render("shared-json-value", {}), '{"first":{"name":"sample"},"second":{"name":"sample"}}');
});

test("sortAlpha sorts large string slices in place and leaves generic lists intact", async () => {
  const engine = new TemplateEngine();
  engine.add("strings", '{{ $words := splitList "," .words }}{{ $sorted := sortAlpha $words }}{{ len $sorted }}|{{ first $words }}|{{ last $words }}');
  const data = { words: "z," + "m,".repeat(150_000) + "a" };
  assert.equal(engine.render("strings", data), "150002|a|z");
  assert.equal(await engine.renderAsync("strings", data), "150002|a|z");
  engine.add("generic", '{{ $items := list "z" "a" }}{{ join "," (sortAlpha $items) }}|{{ join "," $items }}');
  assert.equal(engine.render("generic", {}), "a,z|z,a");
});

test("uniq and mustUniq keep the first occurrence of each Go value and type", async () => {
  const engine = new TemplateEngine();
  for (const helper of ["uniq", "mustUniq"]) {
    engine.add(helper, '{{ $n := .nan }}{{ $byte := index "a" 0 }}{{ $items := list 1 (int64 1) 1.0 true "1" 1 (int64 1) 1.0 true "1" $n $n nil nil $byte 97 $byte (dict "a" 1) (dict "a" 1) (list 1) (list 1) }}{{ range ' + helper + ' $items }}{{ typeOf . }}={{ . }}|{{ end }}');
    const data = { nan: new Number(Number.NaN) };
    const expected = "int=1|int64=1|float64=1|bool=true|string=1|float64=NaN|float64=NaN|<nil>=<no value>|uint8=97|int=97|map[string]interface {}=map[a:1]|[]interface {}=[1]|";
    assert.equal(engine.render(helper, data), expected);
    assert.equal(await engine.renderAsync(helper, data), expected);
  }
  engine.add("range", "{{ len (uniq (concat (until 10000) (until 10000))) }}");
  assert.equal(engine.render("range", {}), "10000");
});
