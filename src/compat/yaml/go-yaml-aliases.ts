import { GoYamlError } from "./go-yaml-scanner.js";
import type { YamlNode } from "./go-yaml-parser.js";

/** Follows YAML aliases and refuses documents that use them to become endless or huge, like go-yaml. */
export class AliasTracker {
  private readonly active = new Set<YamlNode>();
  private decodeCount = 0;
  private aliasCount = 0;

  /** Must be called for every node that is decoded. */
  count(): void {
    this.decodeCount += 1;
    if (this.active.size > 0) this.aliasCount += 1;
    if (this.aliasCount <= 100 || this.decodeCount <= 1000) return;
    const scaled = (this.decodeCount - 400_000) / 3_600_000;
    const allowed = 0.99 - 0.89 * Math.min(1, Math.max(0, scaled));
    if (this.aliasCount / this.decodeCount > allowed) throw new GoYamlError("document contains excessive aliasing");
  }

  follow<T>(node: YamlNode, action: (target: YamlNode) => T): T {
    if (this.active.has(node)) throw new GoYamlError(`anchor '${node.value}' value contains itself`);
    this.active.add(node);
    try {
      return action(node.target ?? node);
    } finally {
      this.active.delete(node);
    }
  }
}
