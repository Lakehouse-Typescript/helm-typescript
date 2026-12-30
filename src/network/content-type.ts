type Signature = readonly [pattern: RegExp, contentType: string];

const signatures: readonly Signature[] = [
  [/^[\t\n\f\r ]*<(?:!DOCTYPE HTML|HTML|HEAD|SCRIPT|IFRAME|H1|DIV|FONT|TABLE|A|STYLE|TITLE|B|BODY|BR|P|!--)[ >]/iu, "text/html; charset=utf-8"],
  [/^[\t\n\f\r ]*<\?xml/u, "text/xml; charset=utf-8"],
  [/^%PDF-/u, "application/pdf"],
  [/^%!PS-Adobe-/u, "application/postscript"],
  [/^\xfe\xff[^]{2}/u, "text/plain; charset=utf-16be"],
  [/^\xff\xfe[^]{2}/u, "text/plain; charset=utf-16le"],
  [/^\xef\xbb\xbf[^]/u, "text/plain; charset=utf-8"],
  [/^\0\0[\x01\x02]\0/u, "image/x-icon"],
  [/^BM/u, "image/bmp"],
  [/^GIF8[79]a/u, "image/gif"],
  [/^RIFF[^]{4}WEBPVP/u, "image/webp"],
  [/^\x89PNG\r\n\x1a\n/u, "image/png"],
  [/^\xff\xd8\xff/u, "image/jpeg"],
  [/^FORM[^]{4}AIFF/u, "audio/aiff"],
  [/^ID3/u, "audio/mpeg"],
  [/^OggS\0/u, "application/ogg"],
  [/^MThd\0\0\0\x06/u, "audio/midi"],
  [/^RIFF[^]{4}AVI /u, "video/avi"],
  [/^RIFF[^]{4}WAVE/u, "audio/wave"],
  [/^[^]{4}ftypmp4/u, "video/mp4"],
  [/^\x1a\x45\xdf\xa3/u, "video/webm"],
  [/^[^]{34}LP/u, "application/vnd.ms-fontobject"],
  [/^\0\x01\0\0/u, "font/ttf"],
  [/^OTTO/u, "font/otf"],
  [/^ttcf/u, "font/collection"],
  [/^wOFF/u, "font/woff"],
  [/^wOF2/u, "font/woff2"],
  [/^\x1f\x8b\x08/u, "application/x-gzip"],
  [/^PK\x03\x04/u, "application/zip"],
  [/^Rar!\x1a\x07(?:\0|\x01\0)/u, "application/x-rar-compressed"],
  [/^\0asm/u, "application/wasm"],
  [/^[^\x00-\x08\x0b\x0e-\x1a\x1c-\x1f]*$/u, "text/plain; charset=utf-8"],
];

/** Guesses the type of a file from its first 512 bytes, like Go's http.DetectContentType. */
export function detectContentType(start: Buffer): string {
  const text = start.toString("latin1", 0, 512);
  return signatures.find(([pattern]) => pattern.test(text))?.[1] ?? "application/octet-stream";
}
