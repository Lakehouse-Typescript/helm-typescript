import { commandOutput, logWarning, printOutput, printWarning, type CommandRunners } from "./cli-context.js";
import { promptForPassword, promptForText, readPasswordFromStandardInput } from "./cli-input.js";
import { loginOciRegistry, logoutOciRegistry, pushOciChart } from "../registry/oci-registry.js";
import {
  addChartRepository,
  formatRepositoryList,
  indexChartRepository,
  listChartRepositories,
  removeChartRepositories,
  updateChartRepositories,
} from "../repositories/repositories.js";
import { defaultChartHubEndpoint, formatChartHubSearchResults, searchChartHub } from "../repositories/search-hub.js";
import { formatChartRepositorySearchResults, searchChartRepositories } from "../repositories/search.js";

type RepositoryCommand =
  | "push" | "registry login" | "registry logout"
  | "repo add" | "repo index" | "repo list" | "repo remove" | "repo update"
  | "search hub" | "search repo";

const defaultMaxColumnWidth = 50;

export const repositoryCommands: CommandRunners<RepositoryCommand> = {
  async push({ options, positionals: [chartPath = "", remote = ""] }) {
    await pushOciChart(chartPath, remote, { ...options, ...commandOutput });
  },

  async "registry login"({ options, positionals: [host = ""] }) {
    const { username, password } = await readRegistryCredentials(options);
    await loginOciRegistry(host, username, password, { ...options, ...commandOutput });
  },
  async "registry logout"({ positionals: [host = ""] }) {
    await logoutOciRegistry(host, commandOutput);
  },

  async "repo add"({ options, positionals: [name = "", url = ""] }) {
    const { passwordFromStdin = false } = options;
    await addChartRepository(name, url, {
      ...options,
      ...commandOutput,
      readPassword: () => passwordFromStdin ? readPasswordFromStandardInput() : promptForPassword("Password: "),
    });
  },
  async "repo index"({ options, positionals: [directory = ""] }) {
    await indexChartRepository({ ...options, directory, onWarning: printWarning });
  },
  async "repo list"({ options: { noHeaders = false, output = "table" } }) {
    const repositories = await listChartRepositories();
    if (repositories.length === 0 && output === "table") printWarning("no repositories to show\n");
    else printOutput(formatRepositoryList(repositories, { noHeaders, output }));
  },
  async "repo remove"({ positionals }) {
    await removeChartRepositories(positionals, commandOutput);
  },
  async "repo update"({ options, positionals }) {
    await updateChartRepositories(positionals, { ...options, ...commandOutput });
  },

  async "search hub"({ options, positionals }) {
    const { endpoint = defaultChartHubEndpoint } = options;
    const { maxColumnWidth = defaultMaxColumnWidth, listRepoUrl = false, failOnNoResult = false, output = "table" } = options;
    const results = await searchChartHub(positionals, { endpoint });
    printOutput(formatChartHubSearchResults(results, { output, maxColumnWidth, listRepoUrl, failOnNoResult }));
  },
  async "search repo"({ options, positionals }) {
    const { maxColumnWidth = defaultMaxColumnWidth, failOnNoResult = false, output = "table" } = options;
    const results = await searchChartRepositories(positionals, { ...options, onWarning: printWarning });
    printOutput(formatChartRepositorySearchResults(results, { output, maxColumnWidth, failOnNoResult }));
  },
};

async function readRegistryCredentials(options: {
  readonly username?: string;
  readonly password?: string;
  readonly passwordFromStdin?: boolean;
}): Promise<{ readonly username: string; readonly password: string }> {
  let { username = "", password = "" } = options;
  if (options.passwordFromStdin) return { username, password: await readPasswordFromStandardInput() };
  if (password !== "") {
    logWarning("using --password via the CLI is insecure. Use --password-stdin");
    return { username, password };
  }

  if (username === "") username = (await promptForText("Username: ")).trim();
  const kind = username === "" ? "token" : "password";
  password = await promptForPassword(username === "" ? "Token: " : "Password: ");
  if (password === "") throw new Error(`${kind} required`);
  return { username, password };
}
