import { readFile } from "../compat/go-errors.js";

const interruptKey = "\u0003";
const backspaceKeys = ["\u007f", "\b"];

/** Reads everything that is left on standard input. A second call gets nothing, as in Helm. */
export async function readStandardInput(): Promise<Buffer> {
  if (process.stdin.readableEnded) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks);
}

/** Reads a password from standard input and drops one line ending. */
export async function readPasswordFromStandardInput(): Promise<string> {
  return (await readStandardInput()).toString("utf8").replace(/\n$/u, "").replace(/\r$/u, "");
}

/** Reads the whole file, or standard input for "-". */
export async function readPassphraseFile(filePath: string): Promise<string> {
  if (filePath !== "-") return (await readFile(filePath)).toString("utf8");
  if (process.stdin.isTTY) throw new Error("specified reading passphrase from stdin, without input on stdin");
  return (await readStandardInput()).toString("utf8");
}

/** Asks for one line of text. Without a terminal it takes the first line of standard input. */
export async function promptForText(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  if (process.stdin.isTTY) return readTerminalLine((character) => process.stdout.write(character));
  const input = (await readStandardInput()).toString("utf8");
  if (input === "") throw new Error("EOF");
  return (input.split("\n", 1)[0] ?? "").replace(/\r$/u, "");
}

/** Asks for a password without showing it. */
export async function promptForPassword(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  if (!process.stdin.isTTY) {
    process.stdout.write("\n");
    throw new Error("cannot ask for a password because standard input is not a terminal");
  }
  return readTerminalLine(() => undefined);
}

/** Reads the keys of one line itself, because Node.js cannot turn off the echo of the terminal. */
function readTerminalLine(onCharacter: (character: string) => void): Promise<string> {
  const { stdin, stdout } = process;
  const wasRaw = stdin.isRaw;
  stdin.setEncoding("utf8");
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve, reject) => {
    let line = "";
    const finish = (error?: Error): void => {
      stdin.off("data", onData);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      stdout.write("\n");
      if (error) reject(error);
      else resolve(line);
    };
    const onData = (text: string | Buffer): void => {
      for (const character of text.toString()) {
        if (character === interruptKey) return finish(new Error("interrupted"));
        if (character === "\r" || character === "\n") return finish();
        if (backspaceKeys.includes(character)) line = line.slice(0, -1);
        else if (character >= " ") {
          line += character;
          onCharacter(character);
        }
      }
    };
    stdin.on("data", onData);
  });
}
