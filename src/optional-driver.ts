/** Report the matching install command only for a missing direct integration. */
export async function loadOptionalDriver<T>(name: string, feature: string, module: Promise<T>): Promise<T> {
  try {
    return await module;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ERR_MODULE_NOT_FOUND" &&
        error.message.includes(`package '${name}'`)) {
      throw new Error(`For ${feature}, run npm install ${name} alongside helm-typescript`, { cause: error });
    }
    throw error;
  }
}
