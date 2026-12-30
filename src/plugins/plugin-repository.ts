import { spawnSync } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fetchContent } from "../repositories/getter.js";
import { formatGoUrl, parseGoUrl, type GoUrl } from "../compat/encoding/go-url.js";
import { compareVersions, parseConstraint, satisfiesConstraint, tryParseVersion, type Version } from "../compat/go-semver.js";
import { quoteGoString } from "../compat/go-quote.js";

/* Finds, clones and updates the source code repositories that plugins come from. */

export type RepositoryType = "git" | "hg" | "svn" | "bzr";

export interface PluginRepository {
  readonly type: RepositoryType;
  readonly url: string;
}

const maxPageBytes = 10 * 1024 * 1024;

/** Sites that Helm knows. A repository there must have the right path. */
const knownSites: readonly { readonly host: string; readonly type: RepositoryType; readonly path: RegExp }[] = [
  { host: "github.com", type: "git", path: /^\/[\w.-]+(?:\/[\w.-]+)+$/u },
  { host: "bitbucket.org", type: "git", path: /^\/[\w.-]+(?:\/[\w.-]+)+$/u },
  { host: "launchpad.net", type: "bzr", path: /^\/(?:[\w.-]+|~[\w.-]+\/(?:\+junk|[\w.-]+)\/[\w.-]+)(?:\/[\w.-]+)*$/u },
  { host: "git.launchpad.net", type: "git", path: /^\/(?:[\w.-]+|~[\w.-]+\/(?:\+git|[\w.-]+)\/[\w.-]+)$/u },
  { host: "hub.jazz.net", type: "git", path: /^\/git\/[a-z0-9]+(?:\/[\w.-]+)+$/u },
  { host: "go.googlesource.com", type: "git", path: /^\/[\w.-]+\/?$/u },
  { host: "git.openstack.org", type: "git", path: /^\/[\w.-]+\/[\w.-]+$/u },
  { host: "hg.code.sf.net", type: "hg", path: /^\/p\/[\w.-]+\/[\w.-]+$/u },
  { host: "git.code.sf.net", type: "git", path: /^\/p\/[\w.-]+\/[\w.-]+$/u },
  { host: "svn.code.sf.net", type: "svn", path: /^\/p\/[\w.-]+\/[\w.-]+$/u },
];
const schemeTypes: Readonly<Record<string, RepositoryType>> = { "git+ssh": "git", git: "git", "bzr+ssh": "bzr", "svn+ssh": "svn" };
const userTypes: Readonly<Record<string, RepositoryType>> = { git: "git", hg: "hg" };

export const unknownRepository = "Cannot detect VCS";

/** Finds out what kind of repository an address belongs to. This can ask the server, as the "go" command does. */
export async function findPluginRepository(address: string): Promise<PluginRepository> {
  const url = parseRepositoryUrl(address);
  const type = url.scheme === "file" ? await detectLocalRepository(url.path) : detectRepositoryType(url);
  if (type !== undefined) return { type, url: address };
  const linked = await findLinkedRepository(url);
  if (linked === undefined) throw new Error(unknownRepository);
  return linked;
}

/** Reads a URL or the short form of SSH addresses, such as "git@example.com:plugins/backup". */
function parseRepositoryUrl(address: string): GoUrl {
  const [, user, host, repositoryPath] = /^(\w+)@([a-zA-Z0-9._-]+):(.*)$/u.exec(address) ?? [];
  return parseGoUrl(host === undefined ? address : `ssh://${user}@${host}/${repositoryPath}`);
}

function detectRepositoryType({ scheme, host, path: urlPath, user }: GoUrl): RepositoryType | undefined {
  if (host === "") return undefined;
  if (Object.hasOwn(schemeTypes, scheme)) return schemeTypes[scheme];
  const site = knownSites.find((candidate) => candidate.host === host);
  if (site !== undefined) return site.path.test(urlPath) ? site.type : undefined;
  const extension = path.posix.extname(urlPath).slice(1);
  if (isRepositoryType(extension)) return extension;
  return user !== undefined && Object.hasOwn(userTypes, user.name) ? userTypes[user.name] : undefined;
}

function isRepositoryType(text: string | undefined): text is RepositoryType {
  return text === "git" || text === "hg" || text === "svn" || text === "bzr";
}

/** Looks for the hidden directory of a repository. Unlike Helm this also accepts a bare Git repository. */
async function detectLocalRepository(directory: string): Promise<RepositoryType | undefined> {
  const has = (name: string): Promise<boolean> => stat(path.join(directory, name)).then(() => true, () => false);
  for (const type of ["git", "svn", "hg", "bzr"] as const) if (await has(`.${type}`)) return type;
  return await has("HEAD") && await has("objects") ? "git" : undefined;
}

/** Reads the "go-import" line that some sites have in their pages, such as GitLab. */
async function findLinkedRepository(url: GoUrl): Promise<PluginRepository | undefined> {
  if (url.scheme !== "http" && url.scheme !== "https") return undefined;
  const { user: _user, ...page } = url;
  let content: string;
  try {
    content = (await fetchContent(formatGoUrl({ ...page, rawQuery: url.rawQuery === "" ? "go-get=1" : `${url.rawQuery}+go-get=1` }), { maxBytes: maxPageBytes })).toString("utf8");
  } catch {
    return undefined;
  }
  const [head = ""] = content.split(/<\/head|<body/iu, 1);
  for (const [tag] of head.matchAll(/<meta\s[^>]*>/giu)) {
    const attributes = Object.fromEntries(Array.from(
      tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gu),
      ([, name = "", quoted, singleQuoted, plain]) => [name.toLowerCase(), quoted ?? singleQuoted ?? plain ?? ""],
    ));
    const [prefix = "", type, repositoryUrl, ...rest] = (attributes.content ?? "").trim().split(/\s+/u);
    if (attributes.name !== "go-import" || repositoryUrl === undefined || rest.length > 0) continue;
    if (`${url.host}${url.path}`.startsWith(prefix)) return isRepositoryType(type) ? { type, url: repositoryUrl } : undefined;
  }
  return undefined;
}

/** Copies a repository into a new directory and switches to the wanted version, tag, branch or commit. */
export function clonePluginRepository({ type, url }: PluginRepository, directory: string, version = ""): void {
  if (type !== "git") throw new Error(`plugins from ${type} repositories are not supported, only Git repositories are`);
  runGit("Unable to get repository", ["clone", "--recursive", "--", url, directory]);
  if (version === "") return;
  runGit("Unable to update checked out version", ["checkout", chooseVersion(version, url, directory)], directory);
  updateSubmodules(directory);
}

function chooseVersion(version: string, url: string, directory: string): string {
  const isReference = !version.startsWith("-") &&
    [["rev-parse", "--verify", version], ["show-ref", version]].some((arguments_) => tryGit(arguments_, directory).status === 0);
  if (isReference) return version;

  const constraint = parseConstraint(version);
  const tags = runGit("Unable to retrieve tags", ["tag", "--list"], directory).split("\n");
  const versions = tags.map(tryParseVersion).filter((tag): tag is Version => tag !== undefined).sort((left, right) => compareVersions(right, left));
  const newest = versions.find((candidate) => satisfiesConstraint(candidate, constraint));
  if (newest === undefined) throw new Error(`requested version ${quoteGoString(version)} does not exist for plugin ${quoteGoString(url)}`);
  return newest.original;
}

function updateSubmodules(directory: string): void {
  runGit("Unexpected error while defensively updating submodules", ["submodule", "update", "--init", "--recursive"], directory);
}

/** Finds the address that a local repository was cloned from. The result is undefined when the directory is no repository. */
export async function findRepositoryOrigin(directory: string): Promise<string | undefined> {
  if (await detectLocalRepository(directory) !== "git") return undefined;
  return runGit("Unable to retrieve local repo information", ["config", "--get", "remote.origin.url"], directory).trim();
}

/**
 * Gets the newest commits of the current branch. Helm also deletes all files that Git does not track.
 * That could destroy work in a plugin that is being developed, so those files stay here.
 */
export function updateRepository(directory: string): void {
  const changes = tryGit(["diff"], directory);
  if (changes.status !== 0 || changes.stdout !== "") throw new Error("plugin repo was modified");
  const problem = "Unable to update repository";
  runGit(problem, ["fetch", "--tags", "--", "origin"], directory);
  if (tryGit(["symbolic-ref", "--quiet", "HEAD"], directory).status !== 0) return;
  runGit(problem, ["pull", "--ff-only"], directory);
  updateSubmodules(directory);
}

function runGit(problem: string, arguments_: readonly string[], directory?: string): string {
  const { status, stdout, stderr } = tryGit(arguments_, directory);
  if (status !== 0) throw new Error(`${problem}: ${`${stdout}${stderr}`.trim()}: exit status ${status ?? 1}`);
  return stdout;
}

function tryGit(arguments_: readonly string[], directory?: string): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const result = spawnSync("git", arguments_, { cwd: directory, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error("git is not installed", { cause: result.error });
  return result;
}
