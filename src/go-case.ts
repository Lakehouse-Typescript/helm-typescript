import { hasInvalidBytes, replaceInvalidBytes } from "./go-string.js";
import {
  isGoUnicode17Decimal, isGoUnicode17Letter, isGoUnicode17Lowercase, isGoUnicode17Number, isGoUnicode17Punctuation, isGoUnicode17Space, isGoUnicode17Titlecase,
  isGoUnicode17Uppercase, lowerGoUnicode17, upperGoUnicode17,
} from "./go-unicode.js";

/* The functions that change the case of words. They follow Go's strings package, Masterminds/goutils and huandu/xstrings. */

const titleCaseLetters: Readonly<Record<string, string>> = { "Ǆ": "ǅ", "ǆ": "ǅ", "Ǉ": "ǈ", "ǉ": "ǈ", "Ǌ": "ǋ", "ǌ": "ǋ", "Ǳ": "ǲ", "ǳ": "ǲ" };

function toTitleCase(character: string): string {
  return isGoUnicode17Titlecase(character) ? character : titleCaseLetters[character] ?? upperGoUnicode17(character);
}

/** Begins every word with a capital, like strings.Title. */
export function capitalizeWords(text: string): string {
  let isWordStart = true;
  return Array.from(replaceInvalidBytes(text), (character) => {
    const result = isWordStart ? toTitleCase(character) : character;
    isWordStart = character < "\x80" ? /\W/u.test(character)
      : !isGoUnicode17Letter(character) && !isGoUnicode17Decimal(character) && isGoUnicode17Space(character);
    return result;
  }).join("");
}

export function uncapitalizeWords(text: string): string {
  let isWordStart = true;
  return Array.from(replaceInvalidBytes(text), (character) => {
    const result = isWordStart ? lowerGoUnicode17(character) : character;
    isWordStart = isGoUnicode17Space(character);
    return result;
  }).join("");
}

export function swapCase(text: string): string {
  let isWordStart = true;
  return Array.from(replaceInvalidBytes(text), (character) => {
    if (isGoUnicode17Uppercase(character) || isGoUnicode17Titlecase(character)) {
      isWordStart = false;
      return lowerGoUnicode17(character);
    }
    if (isGoUnicode17Lowercase(character)) {
      const result = isWordStart ? toTitleCase(character) : upperGoUnicode17(character);
      isWordStart = false;
      return result;
    }
    isWordStart = isGoUnicode17Space(character);
    return character;
  }).join("");
}

function isConnector(character: string): boolean {
  return character === "-" || character === "_" || isGoUnicode17Space(character);
}

function isAlphabet(character: string): boolean {
  return isGoUnicode17Letter(character) && !/^[\u{3400}-\u{4d85}\u{4e00}-\u{9fcc}\u{20000}-\u{2b81d}]/u.test(character);
}

/** Turns "http_server" into "HttpServer". */
export function toPascalCase(text: string): string {
  const characters = Array.from(replaceInvalidBytes(text));
  const start = characters.findIndex((character) => !isConnector(character));
  // The library writes the last character of such a text twice.
  if (start < 0) return characters.join("") + (characters.at(-1) ?? "");
  let output = characters.slice(0, start).join("");
  let current = characters[start] ?? "";
  let isInCapitals = isGoUnicode17Uppercase(current);
  current = upperGoUnicode17(current);
  for (const character of characters.slice(start + 1)) {
    const previous = current;
    current = character;
    if (isConnector(current) && isConnector(previous)) output += previous;
    else if (isConnector(previous)) {
      isInCapitals = isGoUnicode17Uppercase(current);
      current = upperGoUnicode17(current);
    } else {
      if (isInCapitals && isGoUnicode17Uppercase(current)) current = lowerGoUnicode17(current);
      else isInCapitals = false;
      output += previous;
    }
  }
  return output + current;
}

type WordType = "invalid" | "number" | "capital" | "alphabet" | "connector" | "punctuation" | "other";

interface Word {
  readonly type: WordType;
  readonly characters: readonly string[];
}

/** Splits text the way xstrings does: after connectors and punctuation, and where capitals or numbers begin or end. */
class WordReader {
  private position = 0;
  private readonly characters: readonly string[];

  constructor(text: string) {
    this.characters = Array.from(text);
  }

  get isAtEnd(): boolean {
    return this.position >= this.characters.length;
  }

  next(): Word {
    const { characters } = this;
    const start = this.position;
    if (this.isAtEnd) return { type: "invalid", characters: [] };
    const { character: first, end } = this.read(start, undefined);
    this.position = end;
    if (first === undefined) return { type: "invalid", characters: characters.slice(start) };
    let type: WordType;
    if (isConnector(first)) {
      type = "connector";
      this.readWhile(first, isConnector);
    } else if (isGoUnicode17Punctuation(first)) {
      type = "punctuation";
      this.readWhile(first, isGoUnicode17Punctuation);
    } else if (isGoUnicode17Uppercase(first)) {
      type = "capital";
      this.readCapitals(first);
    } else if (isAlphabet(first)) {
      type = "alphabet";
      this.readWhile(first, isSmallLetter);
    } else if (isGoUnicode17Number(first)) {
      type = "number";
      this.readWhile(first, isGoUnicode17Number);
    } else {
      type = "other";
      this.readWhile(first, (character) => !isConnector(character) && !isAlphabet(character) && !isGoUnicode17Number(character) && !isGoUnicode17Punctuation(character));
    }
    return { type, characters: characters.slice(start, this.position) };
  }

  /** Finds the next valid character, or the previous one if there is none. */
  private read(start: number, previous: string | undefined): { readonly character: string | undefined; readonly end: number } {
    for (let index = start; index < this.characters.length; index += 1) {
      const character = this.characters[index] ?? "";
      if (character !== "\ufffd" && !hasInvalidBytes(character)) return { character, end: index + 1 };
    }
    return { character: previous, end: this.characters.length };
  }

  private readWhile(first: string, matches: (character: string) => boolean): void {
    let previous = first;
    while (!this.isAtEnd) {
      const { character = previous, end } = this.read(this.position, previous);
      previous = character;
      if (!matches(character)) break;
      this.position = end;
    }
  }

  /** Reads "HTTPServer" as "HTTP" and then "Server". */
  private readCapitals(first: string): void {
    if (this.isAtEnd) return;
    const { character = first, end } = this.read(this.position, first);
    if (isGoUnicode17Uppercase(character)) {
      let previousEnd = this.position;
      let last = character;
      this.position = end;
      while (!this.isAtEnd) {
        const next = this.read(this.position, last);
        last = next.character ?? last;
        if (!isGoUnicode17Uppercase(last)) break;
        previousEnd = this.position;
        this.position = next.end;
      }
      if (!this.isAtEnd && isAlphabet(last)) this.position = previousEnd;
    } else if (isAlphabet(character)) {
      this.position = end;
      this.readWhile(character, isSmallLetter);
    }
  }
}

function isSmallLetter(character: string): boolean {
  return isAlphabet(character) && !isGoUnicode17Uppercase(character);
}

/** Turns "HTTPServer" into "http_server", or with another connector into "http-server". */
export function separateWords(text: string, connector: string): string {
  if (text === "") return "";
  let output = "";
  const write = ({ type, characters }: Word): void => {
    if (type !== "capital" && type !== "connector") output += characters.join("");
    else {
      for (const character of characters) {
        const valid = replaceInvalidBytes(character);
        output += isConnector(valid) ? connector : isGoUnicode17Uppercase(valid) ? lowerGoUnicode17(valid) : valid;
      }
    }
  };
  const isBreak = ({ type }: Word): boolean => type === "connector" || type === "punctuation";
  const reader = new WordReader(text);
  let word = reader.next();
  const writeLettersAndNumbers = (): void => {
    while (word.type === "alphabet" || word.type === "number") {
      write(word);
      word = reader.next();
    }
    if (word.type !== "invalid" && !isBreak(word)) output += connector;
  };

  while (!reader.isAtEnd) {
    if (word.type !== "connector") write(word);
    const previous = word;
    word = reader.next();
    if (previous.type === "number") writeLettersAndNumbers();
    else if (previous.type === "connector") write(previous);
    else if (previous.type === "punctuation") continue;
    else if (word.type !== "number") {
      if (!isBreak(word)) output += connector;
    } else if (!reader.isAtEnd) {
      const number = word;
      word = reader.next();
      if (word.type === "alphabet") {
        output += connector;
        write(number);
        writeLettersAndNumbers();
      } else {
        write(number);
        if (!isBreak(word)) output += connector;
      }
    }
  }
  write(word);
  return output;
}
