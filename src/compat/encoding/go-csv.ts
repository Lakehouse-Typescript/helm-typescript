/** Reads the first record of comma-separated text like Go's "encoding/csv" does. */
export function readGoCsvRecord(source: string): string[] {
  const lines = splitLines(source);
  let lineIndex = lines.findIndex((line) => line !== "" && line !== "\n");
  if (lineIndex < 0) throw new Error("EOF");

  const startLine = lineIndex + 1;
  const fields: string[] = [];
  let line = lines[lineIndex] ?? "";
  let lineNumber = startLine;
  let column = 1;
  const createError = (reason: string, errorColumn: number): Error => {
    const record = startLine === lineNumber ? "" : `record on line ${startLine}; `;
    return new Error(`${record}parse error on line ${lineNumber}, column ${errorColumn}: ${reason}`);
  };

  for (;;) {
    if (!line.startsWith('"')) {
      const comma = line.indexOf(",");
      const field = comma < 0 ? line.replace(/\n$/u, "") : line.slice(0, comma);
      const quote = field.indexOf('"');
      if (quote >= 0) throw createError('bare " in non-quoted field', column + Buffer.byteLength(field.slice(0, quote)));
      fields.push(field);
      if (comma < 0) return fields;
      line = line.slice(comma + 1);
      column += Buffer.byteLength(field) + 1;
      continue;
    }

    let field = "";
    let isClosed = false;
    line = line.slice(1);
    column += 1;
    while (!isClosed) {
      const quote = line.indexOf('"');
      if (quote >= 0) {
        field += line.slice(0, quote);
        column += Buffer.byteLength(line.slice(0, quote)) + 1;
        line = line.slice(quote + 1);
        if (line.startsWith('"')) {
          field += '"';
          line = line.slice(1);
          column += 1;
        } else if (line.startsWith(",")) {
          line = line.slice(1);
          column += 1;
          isClosed = true;
        } else if (line === "" || line === "\n") {
          return [...fields, field];
        } else {
          throw createError('extraneous or missing " in quoted-field', column - 1);
        }
      } else if (line !== "") {
        field += line;
        column += Buffer.byteLength(line);
        lineIndex += 1;
        line = lines[lineIndex] ?? "";
        if (line !== "") {
          lineNumber += 1;
          column = 1;
        }
      } else {
        throw createError('extraneous or missing " in quoted-field', column);
      }
    }
    fields.push(field);
  }
}

/** Splits text into lines that keep their "\n", with "\r\n" turned into "\n". */
function splitLines(source: string): string[] {
  const lines = source.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  return lines.map((line) => line.endsWith("\n") ? line.replace(/\r\n$/u, "\n") : line.replace(/\r$/u, ""));
}
