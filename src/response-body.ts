import { mkdtemp, open, readFile, rm, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_RESPONSE_MEMORY_THRESHOLD_BYTES = 64 * 1024 * 1024;

export interface BoundedResponseOptions {
  readonly maxBytes: number;
  readonly declaredSize?: number;
  readonly memoryThresholdBytes?: number;
  readonly temporaryDirectoryPrefix: string;
  readonly createLimitError: () => Error;
  readonly onLimitExceeded?: () => void;
}

export async function readBoundedResponseBody(
  body: AsyncIterable<Uint8Array>,
  options: BoundedResponseOptions,
): Promise<Buffer> {
  const memoryThreshold = Math.max(
    0,
    Math.min(options.maxBytes, options.memoryThresholdBytes ?? DEFAULT_RESPONSE_MEMORY_THRESHOLD_BYTES),
  );
  const chunks: Buffer[] = [];
  let byteLength = 0;
  let temporaryDirectory: string | undefined;
  let temporaryFilePath: string | undefined;
  let output: FileHandle | undefined;
  let iterator: AsyncIterator<Uint8Array> | undefined;
  let iteratorClosed = false;

  const closeIterator = async (): Promise<void> => {
    if (iterator === undefined || iteratorClosed) return;
    iteratorClosed = true;
    try {
      await iterator.return?.();
    } catch {
      // Preserve the response error when cancellation itself fails.
    }
  };

  const exceedLimit = async (): Promise<never> => {
    try {
      options.onLimitExceeded?.();
    } catch {
      // Preserve the response-size error when cancellation itself fails.
    }
    await closeIterator();
    throw options.createLimitError();
  };

  const writeChunk = async (data: Buffer): Promise<void> => {
    if (output === undefined) throw new Error("response temporary file is not open");
    let offset = 0;
    while (offset < data.length) {
      const result = await output.write(data, offset, data.length - offset);
      if (result.bytesWritten <= 0) throw new Error("unable to write response to temporary storage");
      offset += result.bytesWritten;
    }
  };

  const startSpill = async (): Promise<void> => {
    if (output !== undefined) return;
    temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), options.temporaryDirectoryPrefix));
    temporaryFilePath = path.join(temporaryDirectory, "response");
    output = await open(temporaryFilePath, "wx", 0o600);
    for (const chunk of chunks) await writeChunk(chunk);
    chunks.length = 0;
  };

  try {
    iterator = body[Symbol.asyncIterator]();
    const declaredSize = options.declaredSize;
    if (declaredSize !== undefined && declaredSize > options.maxBytes) await exceedLimit();
    if (declaredSize !== undefined && Number.isSafeInteger(declaredSize) && declaredSize > memoryThreshold) await startSpill();

    while (true) {
      const item = await iterator.next();
      if (item.done) break;
      const data = Buffer.isBuffer(item.value) ? item.value : Buffer.from(item.value);
      if (byteLength + data.length > options.maxBytes) await exceedLimit();
      if (output === undefined && byteLength + data.length > memoryThreshold) await startSpill();
      if (output === undefined) chunks.push(data);
      else await writeChunk(data);
      byteLength += data.length;
    }

    if (output === undefined) return Buffer.concat(chunks, byteLength);
    const completedFile = output;
    output = undefined;
    await completedFile.close();
    if (temporaryFilePath === undefined) throw new Error("response temporary file was not created");
    return await readFile(temporaryFilePath);
  } catch (error) {
    await closeIterator();
    throw error;
  } finally {
    try {
      if (output !== undefined) await output.close();
    } finally {
      if (temporaryDirectory !== undefined) await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }
}
