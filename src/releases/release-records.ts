import { ReleaseNotFoundError } from "../error-definitions.js";
import { errorMessage } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import type { HelmLog } from "../helm-log.js";
import { getUserLabels, helmReleaseStorageKey, type HelmReleaseStorageRecord, type HelmStoredRelease } from "./release-record.js";
import { type HelmReleaseStorageOptions, type ReleaseLabels, type ReleaseStorage, type WritableReleaseStorage } from "./release-storage.js";

/** A release that an action works on. The steps of the action change its status, hooks and texts. */
export type ActiveRelease = { -readonly [Field in keyof HelmStoredRelease]: HelmStoredRelease[Field] };

/** Finds the revisions of releases. */
export class ReleaseReader<Storage extends ReleaseStorage = ReleaseStorage> {
  constructor(protected readonly storage: Storage, protected readonly options: HelmReleaseStorageOptions, protected readonly log: HelmLog) {}

  /** Returns all revisions of a release, the oldest first. */
  async getHistory(name: string): Promise<HelmStoredRelease[]> {
    this.log.debug("getting release history", ["name", name]);
    const releases = await this.query({ name, owner: "helm" });
    if (releases.length === 0) throw new ReleaseNotFoundError();
    return releases.sort((left, right) => left.revision - right.revision);
  }

  async getLast(name: string): Promise<HelmStoredRelease> {
    this.log.debug("getting last revision", ["name", name]);
    const last = (await this.getHistory(name)).at(-1);
    if (last === undefined) throw new ReleaseNotFoundError();
    return last;
  }

  /** Returns the given revision, or the last one. */
  async get(name: string, revision = 0): Promise<HelmStoredRelease> {
    if (revision <= 0) return this.getLast(name);
    this.log.debug("getting release", ["key", helmReleaseStorageKey(name, revision)]);
    const release = this.storage.get === undefined
      ? (await this.query({ name, owner: "helm" })).find((candidate) => candidate.revision === revision)
      : await this.storage.get(name, revision, this.options);
    if (release === undefined) throw new ReleaseNotFoundError();
    return { ...release, labels: getUserLabels(release.labels) };
  }

  /** Returns the revisions that are deployed, the newest first. Usually this is one. */
  async getDeployed(name: string): Promise<HelmStoredRelease[]> {
    this.log.debug("getting deployed releases", ["name", name]);
    const releases = await this.query({ name, owner: "helm", status: "deployed" });
    return releases.sort((left, right) => right.revision - left.revision);
  }

  private async query(labels: ReleaseLabels): Promise<HelmStoredRelease[]> {
    if (this.storage.query !== undefined) return [...await this.storage.query(labels, this.options)];
    const { name, status } = labels;
    const { namespace } = this.options;
    return (await this.storage.list(this.options)).filter((release) =>
      release.name === name && (namespace === undefined || release.namespace === namespace) &&
      (status === undefined || release.status === status));
  }
}

/** Finds and changes the revisions of releases. */
export class ReleaseRecords extends ReleaseReader<WritableReleaseStorage> {
  /** Stores a new revision. With a maximum, the oldest ones are deleted first, but never the deployed one. */
  async create(release: HelmReleaseStorageRecord, maxHistory = 0): Promise<void> {
    this.log.debug("creating release", ["key", helmReleaseStorageKey(release.name, release.revision)]);
    if (maxHistory > 0) await this.deleteOldest(release.name, maxHistory - 1);
    await this.storage.create(release, this.options);
  }

  async update(release: HelmReleaseStorageRecord): Promise<void> {
    this.log.debug("updating release", ["key", helmReleaseStorageKey(release.name, release.revision)]);
    await this.storage.update(release, this.options);
  }

  /** Stores the state of a release. A failure is only logged, because the action has more important things to report. */
  async record(release: HelmReleaseStorageRecord): Promise<void> {
    try {
      await this.update(release);
    } catch (error) {
      this.log.warn("failed to update release", ["name", release.name], ["revision", release.revision], ["error", errorMessage(error)]);
    }
  }

  async delete({ name, revision }: HelmStoredRelease): Promise<void> {
    this.log.debug("deleting release", ["key", helmReleaseStorageKey(name, revision)]);
    await this.storage.delete(name, revision, this.options);
  }

  private async deleteOldest(name: string, maximum: number): Promise<void> {
    let history: HelmStoredRelease[];
    try {
      history = await this.getHistory(name);
    } catch (error) {
      if (error instanceof ReleaseNotFoundError) return;
      throw error;
    }
    if (history.length <= maximum) return;
    const deployed = history.findLast(({ status }) => status === "deployed");
    const surplus = history.filter((release) => release !== deployed).slice(0, history.length - maximum);
    const problems: unknown[] = [];
    for (const release of surplus) {
      try {
        await this.delete(release);
      } catch (error) {
        this.log.debug("error pruning release", ["key", helmReleaseStorageKey(name, release.revision)], ["error", errorMessage(error)]);
        problems.push(error);
      }
    }
    this.log.debug("pruned records", ["count", surplus.length], ["release", name], ["errors", problems.length]);
    if (problems.length === 1) throw problems[0];
    if (problems.length > 1) throw new Error(`encountered ${problems.length} deletion errors. First is: ${errorMessage(problems[0])}`, { cause: problems[0] });
  }
}

export const createNoDeployedReleasesError = (name: string): Error => new Error(`${quoteGoString(name)} has no deployed releases`);
