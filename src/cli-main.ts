#!/usr/bin/env node
import { HelmKubernetesObjectApi } from "./kubernetes-object-api.js";
import { KubernetesObjectApi, VersionApi } from "@kubernetes/client-node";
import { isMissingChartMetadataError, loadChart, type HelmChart } from "./chart.js";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import os from "node:os";
import path from "node:path";
import { parseGoFloat32 } from "./go-float.js";
import { coalesceChartValues, formatRenderedChart, renderChart, renderNameTemplateAsync, selectRenderedManifestOutput, selectRenderedTemplates, writeRenderedChart } from "./render.js";
import { formatTemplateExecutionError, TemplateEngine, TemplateExecutionError, TemplateParseError } from "./template-engine.js";
import { formatHelmYamlParserError, parseHelmYamlDocuments, parseYamlValues, stringifyChartMetadata, yamlDocumentValue, type Values } from "./yaml.js";
import { formatLintResult, lintChart } from "./lint.js";
import { validateChartSchemas } from "./schema.js";
import { packageChart } from "./package.js";
import { formatChartDependencyList, listChartDependencies } from "./dependencies.js";
import { renderJsonPathTemplateBytes } from "./jsonpath.js";
import { defaultChartHubEndpoint, formatChartHubSearchResults, searchChartHub } from "./search-hub.js";
import { createChart } from "./create.js";
import { completionHelpText, generateCompletionScript, getCompletionResponseAsync, isKnownCompletionRootCommand, isKnownCompletionRootCommandAsync, type CompletionShell } from "./completion.js";
import { colorModeDefault, getCommandHelpSnapshot } from "./command-help-snapshots.js";
import { parseHelmDocumentationArguments, writeHelmDocumentation } from "./docs.js";
import { createPostRendererPlugin, formatPluginList, installPlugin, packagePlugin, runInstalledPluginCommand, uninstallPlugins, updatePlugins, verifyPlugin } from "./plugins.js";
import { buildChartDependencies, updateChartDependencies } from "./dependency-management.js";
import {
  addChartRepository,
  downloadRepositoryContent,
  formatRepositoryList,
  indexChartRepository,
  listChartRepositories,
  removeChartRepositories,
  updateChartRepositories,
} from "./repositories.js";
import { formatChartRepositorySearchResults, searchChartRepositories } from "./search.js";
import { pullChart, type PullChartOptions } from "./pull.js";
import { loginOciRegistry, logoutOciRegistry, pushOciChart } from "./oci-registry.js";
import { defaultKeyringPath, signProvenanceBytes, verifyChart } from "./provenance.js";
import { getHelmEnvironment, type HelmEnvironmentOptions } from "./environment.js";
import { parseStrvalsInto, type StrvalsMode } from "./strvals.js";
import { parseHelmVersion } from "./helm-version.js";
import { formatToolVersion, TOOL_VERSION_INFO } from "./package-version.js";
import { createKubernetesLookup, getReleaseNameValidationError, installChart, parseResources, validateInstallResources, type HelmWaitSetting, type InstallChartOptions } from "./release-install.js";
import { upgradeRelease, type UpgradeChartOptions } from "./release-upgrade.js";
import { rollbackRelease, type RollbackReleaseOptions } from "./release-rollback.js";
import { runWithReleaseSignals } from "./release-signals.js";
import { uninstallRelease, type UninstallReleaseOptions } from "./release-uninstall.js";
import { runReleaseTests, type ReleaseTestOptions } from "./release-testing.js";
import { formatReleaseList, listReleases, type ListReleasesOptions } from "./release-list.js";
import { formatReleaseHistory, listReleaseHistory, type ReleaseHistoryOptions } from "./release-history.js";
import { formatReleaseStatus, getReleaseStatus, type ReleaseStatusOptions } from "./release-status.js";
import {
  formatReleaseHooks,
  formatReleaseAll,
  formatReleaseAllTemplate,
  formatReleaseMetadata,
  formatReleaseManifest,
  formatReleaseNotes,
  formatReleaseValues,
  getRelease,
  getReleaseMetadata,
  getReleaseValues,
  type GetReleaseOptions,
} from "./release-get.js";
import {
  createHelmKubeConfig,
  checkKubernetesClusterReachability,
  getKubernetesExecPluginStderr,
  getHelmKubeApiVersions,
  getKubernetesServerVersion,
  getHelmKubeGroups,
  getHelmKubeRateLimitOptions,
  installHelmKubeTransport,
  KubernetesReleaseStorage,
  type HelmReleaseStorageOptions,
} from "./release-storage.js";

const args = process.argv.slice(2);
let standardInput: Promise<Buffer> | undefined;
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});
function writeHookLog(message: string): void {
  process.stderr.write(message);
}

try {
  const parsedRootArguments = parseRootArguments(args);
  const command = parsedRootArguments.command;
  const commandArgs = parsedRootArguments.commandArgs;
  if (command !== "__complete" && command !== "__completeNoDesc" && (command === "help" || command === "--help" || command === "-h" ||
    (command !== undefined && isKnownCompletionRootCommand(command) && (commandArgs.includes("--help") || commandArgs.includes("-h"))))) {
    const helpCommand = command === "help" ? commandArgs[0] : command;
    const helpArguments = command === "help" ? commandArgs.slice(1) : commandArgs;
    const helpOfHelp = command === "help" && ["help", "--help", "-h"].includes(helpCommand ?? "");
    process.stdout.write(helpOfHelp
      ? commandHelpText("help", [])
      : helpCommand === undefined || helpCommand === "--help" || helpCommand === "-h"
        ? helpText()
        : commandHelpText(helpCommand, helpArguments));
  } else if (["dependency", "get", "plugin", "registry", "repo", "search", "show", "inspect"].includes(command ?? "") && commandArgs[0]?.startsWith("-")) {
    throw new Error(`unknown flag: ${commandArgs[0]}`);
  } else if ((command === "show" || command === "inspect") && commandArgs.length === 0) {
    process.stdout.write(commandHelpText("show", []));
  } else if (command === "completion" && commandArgs.length === 0) {
    process.stdout.write(commandHelpText("completion", []));
  } else if (command === "completion") {
    process.stdout.write(runCompletionCommand(commandArgs));
  } else if (command === "__complete" || command === "__completeNoDesc") {
    const invalidColorMode = invalidCompletionColorMode(commandArgs);
    if (invalidColorMode !== undefined) {
      const message = `invalid color mode ${JSON.stringify(invalidColorMode)}: must be one of: never, auto, always`;
      process.stderr.write(`level=WARN msg="command failed" error=${JSON.stringify(message)}\n`);
      process.exitCode = 1;
    } else {
      const completion = await getCompletionResponseAsync(commandArgs, command === "__completeNoDesc");
      process.stdout.write(completion.output);
      if (completion.debugError !== undefined) process.stderr.write(`[Debug] [Error] ${completion.debugError}\n`);
      const completionRoot = commandArgs[0] ?? "";
      if (commandArgs.length > 1 && completionRoot !== "" && !completionRoot.startsWith("-") && !await isKnownCompletionRootCommandAsync(completionRoot)) {
        process.stderr.write(`[Debug] [Error] unable to find a command for arguments: [${completionRoot}]\n`);
      }
      process.stderr.write(`Completion ended with directive: ${completion.directiveName}\n`);
    }
  } else if (command === "docs") {
    const options = parseHelmDocumentationArguments(commandArgs);
    await writeHelmDocumentation({ ...options, commands: helmDocumentationCommands() });
  } else if (command === "plugin" && commandArgs.includes("--help")) {
    process.stdout.write(helpWithGlobalFlags(pluginHelpText(commandArgs[0])));
  } else if (command === "plugin" && commandArgs.includes("-h")) {
    process.stdout.write(helpWithGlobalFlags(pluginHelpText(commandArgs[0])));
  } else if (command === "plugin") {
    process.stdout.write(await runPluginCommand(commandArgs));
  } else if (command === "env" && (commandArgs.includes("--help") || commandArgs.includes("-h"))) {
    process.stdout.write(envHelpText());
  } else if ((command === "list" || command === "ls") && (commandArgs.includes("--help") || commandArgs.includes("-h"))) {
    process.stdout.write(listHelpText());
  } else if ((command === "history" || command === "hist") && (commandArgs.includes("--help") || commandArgs.includes("-h"))) {
    process.stdout.write(historyHelpText());
  } else if (command === "status" && (commandArgs.includes("--help") || commandArgs.includes("-h"))) {
    process.stdout.write(statusHelpText());
  } else if (command === "install" && (commandArgs.includes("--help") || commandArgs.includes("-h"))) {
    process.stdout.write(installHelpText());
  } else if (command === "upgrade" && (commandArgs.includes("--help") || commandArgs.includes("-h"))) {
    process.stdout.write(upgradeHelpText());
  } else if (command === "rollback" && (commandArgs.includes("--help") || commandArgs.includes("-h"))) {
    process.stdout.write(rollbackHelpText());
  } else if (["uninstall", "un", "remove", "rm"].includes(command ?? "") && (commandArgs.includes("--help") || commandArgs.includes("-h"))) {
    process.stdout.write(uninstallHelpText());
  } else if (command === "test" && (commandArgs.includes("--help") || commandArgs.includes("-h"))) {
    process.stdout.write(releaseTestHelpText());
  } else if (command === "get" && (commandArgs.includes("--help") || commandArgs.includes("-h"))) {
    const subcommand = commandArgs[0];
    process.stdout.write(subcommand && ["all", "values", "manifest", "notes", "hooks", "metadata"].includes(subcommand) ? getSubcommandHelpText(subcommand) : getHelpText());
  } else if (command === "search" && (commandArgs.includes("--help") || commandArgs.includes("-h"))) {
    process.stdout.write(commandArgs[0] === "hub" ? searchHubHelpText() : searchHelpText());
  } else if (command === "help" && ["list", "ls"].includes(commandArgs[0] ?? "")) {
    process.stdout.write(listHelpText());
  } else if (command === "help" && ["history", "hist"].includes(commandArgs[0] ?? "")) {
    process.stdout.write(historyHelpText());
  } else if (command === "help" && commandArgs[0] === "status") {
    process.stdout.write(statusHelpText());
  } else if (command === "help" && commandArgs[0] === "completion") {
    process.stdout.write(commandHelpText("completion", commandArgs.slice(1)));
  } else if (command === "help" && commandArgs[0] === "plugin") {
    process.stdout.write(pluginHelpText(commandArgs[1]));
  } else if (command === "help" && commandArgs[0] === "install") {
    process.stdout.write(installHelpText());
  } else if (command === "help" && commandArgs[0] === "upgrade") {
    process.stdout.write(upgradeHelpText());
  } else if (command === "help" && commandArgs[0] === "rollback") {
    process.stdout.write(rollbackHelpText());
  } else if (command === "help" && ["uninstall", "un", "remove", "rm"].includes(commandArgs[0] ?? "")) {
    process.stdout.write(uninstallHelpText());
  } else if (command === "help" && commandArgs[0] === "test") {
    process.stdout.write(releaseTestHelpText());
  } else if (command === "help" && commandArgs[0] === "get") {
    const subcommand = commandArgs[1];
    process.stdout.write(subcommand && ["all", "values", "manifest", "notes", "hooks", "metadata"].includes(subcommand) ? getSubcommandHelpText(subcommand) : getHelpText());
  } else if (command === "help" && commandArgs[0] === "search") {
    process.stdout.write(commandArgs[1] === "hub" ? searchHubHelpText() : searchHelpText());
  } else if (command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(helpText());
  } else if (command === "env") {
    const parsed = parseEnvironmentArguments(commandArgs);
    const environment = getHelmEnvironment({
      ...(parsedRootArguments.kubeConfig === undefined ? {} : { kubeConfig: parsedRootArguments.kubeConfig }),
      ...parsed.options,
    });
    if (parsed.key !== undefined) process.stdout.write(`${environment[parsed.key] ?? ""}\n`);
    else process.stdout.write(`${Object.keys(environment).sort().map((key) => `${key}="${environment[key]}"`).join("\n")}\n`);
  } else if (command === "list" || command === "ls") {
    const options = withRootKubeConfig(parseListArguments(commandArgs), parsedRootArguments.kubeConfig);
    await checkKubernetesClusterReachability(options);
    const releases = await listReleases(options);
    process.stdout.write(formatReleaseList(releases, options));
  } else if (command === "history" || command === "hist") {
    const options = withRootKubeConfig(parseHistoryArguments(commandArgs), parsedRootArguments.kubeConfig);
    await checkKubernetesClusterReachability(options);
    const releases = await listReleaseHistory(options);
    process.stdout.write(formatReleaseHistory(releases, options));
  } else if (command === "status") {
    const options = withRootKubeConfig(parseStatusArguments(commandArgs), parsedRootArguments.kubeConfig);
    const result = await getReleaseStatus(options);
    process.stdout.write(formatReleaseStatus(result.release, result.resources, options.output, options.colorMode));
  } else if (command === "install") {
    const options = withRootKubeConfig(await parseInstallArguments(commandArgs), parsedRootArguments.kubeConfig);
    try {
      const chart = await loadInstallChart(options);
      const postRenderer = options.postRendererPlugin === undefined
        ? undefined
        : await createPostRendererPlugin(options.postRendererPlugin, { args: options.postRendererArgs ?? [] });
      const result = await runWithReleaseSignals((signal) => installChart(chart, {
        ...options,
        signal,
        onHookLog: writeHookLog,
        chartReference: options.chartPath,
        ...(postRenderer === undefined ? {} : { postRenderer }),
      }));
      process.stdout.write(result.output);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`INSTALLATION FAILED: ${detail}`, { cause: error });
    }
  } else if (command === "upgrade") {
    const options = withRootKubeConfig(await parseUpgradeArguments(commandArgs), parsedRootArguments.kubeConfig);
    if (options.installIfMissing && process.env.HELM_DRIVER !== "memory") await checkKubernetesClusterReachability(options);
    const chart = await loadInstallChart({ ...options, serverSideApply: options.serverSideApply !== false });
    const postRenderer = options.postRendererPlugin === undefined
      ? undefined
      : await createPostRendererPlugin(options.postRendererPlugin, { args: options.postRendererArgs ?? [] });
    const storage = new KubernetesReleaseStorage();
    const namespace = options.namespace ?? getHelmEnvironment(options).HELM_NAMESPACE ?? "default";
    const history = options.installIfMissing ? (await storage.list({ ...options, namespace }))
      .filter((release) => release.name === options.releaseName && release.namespace === namespace)
      .sort((left, right) => right.revision - left.revision) : [];
    const latest = history[0];
    if (options.installIfMissing && (!latest || latest.status === "uninstalled")) {
      const result = await runWithReleaseSignals((signal) => installChart(chart, {
        ...options,
        signal,
        onHookLog: writeHookLog,
        releaseName: options.releaseName,
        replace: latest?.status === "uninstalled",
        serverSideApply: options.serverSideApply !== false,
        chartReference: options.chartPath,
        ...(postRenderer === undefined ? {} : { postRenderer }),
      }, storage));
      const prefix = (options.dryRun === "none" || options.dryRun === undefined) && options.output === "table"
        ? `Release "${options.releaseName}" does not exist. Installing it now.\n`
        : "";
      const output = result.output;
      process.stdout.write(`${prefix}${output}`);
    } else {
      let result;
      try {
        result = await runWithReleaseSignals((signal) => upgradeRelease(chart, {
          ...options,
          signal,
          onHookLog: writeHookLog,
          chartReference: options.chartPath,
          ...(postRenderer === undefined ? {} : { postRenderer }),
        }, storage));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`UPGRADE FAILED: ${detail}`, { cause: error });
      }
      process.stdout.write(result.output);
    }
  } else if (command === "rollback") {
    const options = withRootKubeConfig(parseRollbackArguments(commandArgs), parsedRootArguments.kubeConfig);
    const result = await runWithReleaseSignals((signal) => rollbackRelease({ ...options, signal, onHookLog: writeHookLog }));
    process.stdout.write(result.output);
  } else if (["uninstall", "un", "remove", "rm"].includes(command ?? "")) {
    const options = withRootKubeConfig(parseUninstallArguments(commandArgs), parsedRootArguments.kubeConfig);
    for (const releaseName of options.releaseNames) {
      const result = await uninstallRelease({ ...options, releaseName, onHookLog: writeHookLog });
      process.stdout.write(result.output);
    }
  } else if (command === "test") {
    const result = await runReleaseTests({ ...withRootKubeConfig(parseReleaseTestArguments(commandArgs), parsedRootArguments.kubeConfig), onHookLog: writeHookLog });
    process.stdout.write(result.output);
  } else if (command === "get") {
    const subcommand = commandArgs[0] ?? "";
    if (subcommand === "") {
      process.stdout.write(commandHelpText("get", []));
    } else {
      if (!["all", "values", "manifest", "notes", "hooks", "metadata"].includes(subcommand)) throw new Error("get requires the all, values, manifest, notes, hooks, or metadata subcommand");
      const options = withRootKubeConfig(parseGetArguments(commandArgs.slice(1), subcommand as GetSubcommand), parsedRootArguments.kubeConfig);
      await checkKubernetesClusterReachability(options);
      const release = await getRelease(options);
      if (subcommand === "all") {
        process.stdout.write(options.template ? formatReleaseAllTemplate(release, options.template) : formatReleaseAll(release));
      } else if (subcommand === "values") {
        const values = getReleaseValues(release, options.allValues);
        process.stdout.write(formatReleaseValues(values, options));
      } else if (subcommand === "manifest") {
        process.stdout.write(formatReleaseManifest(release));
      } else if (subcommand === "notes") {
        process.stdout.write(formatReleaseNotes(release));
      } else if (subcommand === "hooks") {
        process.stdout.write(formatReleaseHooks(release));
      } else {
        process.stdout.write(formatReleaseMetadata(getReleaseMetadata(release), options.output));
      }
    }
  } else if (command === "lint") {
    const options = await parseLintArguments(commandArgs);
    const lintResults = await Promise.all(options.chartPaths.map((chartPath) => lintChart(chartPath, {
      strict: options.strict,
      skipSchemaValidation: options.skipSchemaValidation,
      withSubcharts: options.withSubcharts,
      values: options.values,
      ...(options.namespace === undefined ? {} : { namespace: options.namespace }),
      ...(options.kubeVersion === undefined ? {} : { kubeVersion: options.kubeVersion }),
    })));
    const result = {
      chartPath: options.chartPaths[0] ?? "",
      messages: lintResults.flatMap((lintResult) => lintResult.messages),
      totalChartsLinted: lintResults.reduce((total, lintResult) => total + lintResult.totalChartsLinted, 0),
      totalChartsFailed: lintResults.reduce((total, lintResult) => total + lintResult.totalChartsFailed, 0),
      chartReports: lintResults.flatMap((lintResult) => lintResult.chartReports ?? []),
    };
    process.stdout.write(formatLintResult(result, { quiet: options.quiet }));
    if (result.totalChartsFailed > 0) {
      const totalChartsRequested = result.chartReports?.length ?? result.totalChartsLinted;
      process.stderr.write(`Error: ${totalChartsRequested} chart(s) linted, ${result.totalChartsFailed} chart(s) failed\n`);
      process.exitCode = 1;
    }
  } else if (command === "create") {
    const options = parseCreateArguments(commandArgs);
    process.stdout.write(`Creating ${options.chartPath}\n`);
    if (options.chartApiVersion !== "v2" && options.chartApiVersion !== "v3") {
      throw new Error(`unsupported chart API version: ${options.chartApiVersion} (supported: v2, v3)`);
    }
    await createChart(options.chartPath, {
      chartApiVersion: options.chartApiVersion,
      ...(options.starter === undefined ? {} : { starter: options.starter }),
      onOverwrite: (absolutePath) => process.stdout.write(`WARNING: File "${absolutePath}" already exists. Overwriting.\n`),
    });
  } else if (command === "package") {
    const options = parsePackageArguments(commandArgs);
    if (options.sign && options.key === undefined) throw new Error("--key is required for signing a package");
    let signingPassphrase: string | undefined;
    if (options.sign && options.passphraseFile !== undefined) {
      signingPassphrase = await readPassphraseFile(options.passphraseFile);
    }
    let hasSigningPassphrase = signingPassphrase !== undefined;
    if (options.dependencyUpdate) warnDependencyCommandCredentials(options);
    for (const chartPath of options.chartPaths) {
      if (!await chartPathExists(chartPath)) {
        throw new Error(`stat ${chartPath}: no such file or directory`);
      }
      if (options.dependencyUpdate) {
        await updateChartDependencies(chartPath, {
          ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
          ...(options.repositoryCache === undefined ? {} : { repositoryCache: options.repositoryCache }),
          ...(options.registryConfig === undefined ? {} : { registryConfig: options.registryConfig }),
          ...(options.plainHttp === undefined ? {} : { plainHttp: options.plainHttp }),
          ...(options.username === undefined ? {} : { username: options.username }),
          ...(options.password === undefined ? {} : { password: options.password }),
          ...(options.certFile === undefined ? {} : { certFile: options.certFile }),
          ...(options.keyFile === undefined ? {} : { keyFile: options.keyFile }),
          ...(options.caFile === undefined ? {} : { caFile: options.caFile }),
          ...(options.insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify: options.insecureSkipTlsVerify }),
          ...(options.passCredentialsAll === undefined ? {} : { passCredentialsAll: options.passCredentialsAll }),
          keyringPath: options.keyringPath ?? defaultKeyringPath(),
        });
      }
      const archivePath = await packageChart(chartPath, {
        ...(options.destination === undefined ? {} : { destination: options.destination }),
        ...(options.version === undefined ? {} : { version: options.version }),
        ...(options.appVersion === undefined ? {} : { appVersion: options.appVersion }),
      });
      if (options.sign) {
        const chart = await loadChart(archivePath);
        const metadataYaml = chart.raw.get("Chart.yaml")?.toString("utf8");
        if (metadataYaml === undefined) throw new Error(`failed to load chart metadata for signing: ${archivePath}`);
        const passphraseFetcher = async (keyName: string): Promise<string> => {
          if (!hasSigningPassphrase) {
            signingPassphrase = options.passphraseFile === undefined
              ? await promptRegistryLine(`Password for key "${keyName}" >  `, true)
              : await readPassphraseFile(options.passphraseFile);
            hasSigningPassphrase = true;
          }
          return signingPassphrase ?? "";
        };
        const provenance = await signProvenanceBytes(
          await readFile(archivePath),
          path.basename(archivePath),
          metadataYaml,
          {
            keyringPath: options.keyringPath ?? defaultKeyringPath(),
            key: options.key ?? "",
            passphraseFetcher,
          },
        );
        await writeFile(`${archivePath}.prov`, provenance, { mode: 0o644 });
      }
      process.stdout.write(`Successfully packaged chart and saved it to: ${archivePath}\n`);
    }
  } else if (["dependency", "dependencies", "dep"].includes(command ?? "")) {
    const dependencyCommand = commandArgs[0] ?? "";
    if (dependencyCommand === "") {
      process.stdout.write(commandHelpText("dependency", []));
    } else if (dependencyCommand === "list" || dependencyCommand === "ls") {
      const options = parseDependencyListArguments(commandArgs);
      const result = await listChartDependencies(options.chartPath);
      process.stdout.write(formatChartDependencyList(options.chartPath, result, { maxColumnWidth: options.maxColumnWidth }));
    } else if (["build", "update", "up"].includes(dependencyCommand)) {
      const operationCommand = dependencyCommand === "build" ? "build" : "update";
      const options = parseDependencyOperationArguments(commandArgs.slice(1), operationCommand);
      warnDependencyCommandCredentials(options);
      const operation = dependencyCommand === "build" ? buildChartDependencies : updateChartDependencies;
      await operation(options.chartPath, {
        debug: options.debug || getHelmEnvironment().HELM_DEBUG === "true",
        skipRefresh: options.skipRefresh,
        ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
        ...(options.repositoryCache === undefined ? {} : { repositoryCache: options.repositoryCache }),
        ...(options.registryConfig === undefined ? {} : { registryConfig: options.registryConfig }),
        ...(options.plainHttp === undefined ? {} : { plainHttp: options.plainHttp }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.username === undefined ? {} : { username: options.username }),
        ...(options.password === undefined ? {} : { password: options.password }),
        ...(options.certFile === undefined ? {} : { certFile: options.certFile }),
        ...(options.keyFile === undefined ? {} : { keyFile: options.keyFile }),
        ...(options.caFile === undefined ? {} : { caFile: options.caFile }),
        ...(options.insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify: options.insecureSkipTlsVerify }),
        ...(options.passCredentialsAll === undefined ? {} : { passCredentialsAll: options.passCredentialsAll }),
        ...(options.verify === undefined ? {} : { verify: options.verify }),
        ...(options.keyringPath === undefined ? {} : { keyringPath: options.keyringPath }),
        onMessage: (message) => process.stdout.write(message),
      });
    } else throw new Error("dependency requires the build, list, or update subcommand");
  } else if (command === "repo") {
    const repositoryCommand = commandArgs[0] ?? "";
    const repositoryArgs = commandArgs.slice(1);
    if (repositoryCommand === "") {
      process.stdout.write(commandHelpText("repo", []));
    } else if (repositoryCommand === "add") {
      const options = await parseRepositoryAddArguments(repositoryArgs);
      await addChartRepository(options.name, options.url, {
        ...(options.username === undefined ? {} : { username: options.username }),
        ...(options.password === undefined ? {} : { password: options.password }),
        ...(options.certFile === undefined ? {} : { certFile: options.certFile }),
        ...(options.keyFile === undefined ? {} : { keyFile: options.keyFile }),
        ...(options.caFile === undefined ? {} : { caFile: options.caFile }),
        ...(options.insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify: options.insecureSkipTlsVerify }),
        ...(options.passCredentialsAll === undefined ? {} : { passCredentialsAll: options.passCredentialsAll }),
        ...(options.forceUpdate === undefined ? {} : { forceUpdate: options.forceUpdate }),
        ...(options.allowDeprecatedRepos === undefined ? {} : { allowDeprecatedRepos: options.allowDeprecatedRepos }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
        ...(options.repositoryCache === undefined ? {} : { repositoryCache: options.repositoryCache }),
        onMessage: (message) => process.stdout.write(message),
        onWarning: (message) => process.stderr.write(message),
      });
    } else if (repositoryCommand === "list" || repositoryCommand === "ls") {
      const options = parseRepositoryListArguments(repositoryArgs);
      const repositories = await listChartRepositories(options);
      if (repositories.length === 0 && options.output === "table") process.stderr.write("no repositories to show\n");
      else process.stdout.write(formatRepositoryList(repositories, options));
    } else if (repositoryCommand === "remove" || repositoryCommand === "rm") {
      const options = parseRepositoryNameArguments(repositoryArgs, "remove", true);
      await removeChartRepositories(options.names, {
        ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
        ...(options.repositoryCache === undefined ? {} : { repositoryCache: options.repositoryCache }),
        onMessage: (message) => process.stdout.write(message),
      });
    } else if (repositoryCommand === "update" || repositoryCommand === "up") {
      const options = parseRepositoryNameArguments(repositoryArgs, "update", false);
      await updateChartRepositories(options.names, {
        ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
        ...(options.repositoryCache === undefined ? {} : { repositoryCache: options.repositoryCache }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        onMessage: (message) => process.stdout.write(message),
        onWarning: (message) => process.stderr.write(message),
      });
    } else if (repositoryCommand === "index") {
      const options = parseRepositoryIndexArguments(repositoryArgs);
      await indexChartRepository({
        ...options,
        onWarning: (message) => process.stderr.write(message),
      });
    } else throw new Error("repo requires the add, index, list, remove, or update subcommand");
  } else if (command === "search") {
    const searchCommand = commandArgs[0] ?? "";
    if (searchCommand === "") {
      process.stdout.write(commandHelpText("search", []));
    } else if (searchCommand === "repo") {
      const options = parseRepositorySearchArguments(commandArgs.slice(1));
      const results = await searchChartRepositories(options.terms, {
        ...options,
        onWarning: (message) => process.stderr.write(message),
      });
      process.stdout.write(formatChartRepositorySearchResults(results, {
        output: options.output,
        maxColumnWidth: options.maxColumnWidth,
        failOnNoResult: options.failOnNoResult,
      }));
    } else if (searchCommand === "hub") {
      const options = parseHubSearchArguments(commandArgs.slice(1));
      const results = await searchChartHub(options.terms, { endpoint: options.endpoint });
      process.stdout.write(formatChartHubSearchResults(results, {
        output: options.output,
        maxColumnWidth: options.maxColumnWidth,
        listRepoUrl: options.listRepoUrl,
        failOnNoResult: options.failOnNoResult,
      }));
    } else throw new Error("search requires the repo or hub subcommand");
  } else if (command === "registry") {
    const registryCommand = commandArgs[0] ?? "";
    const registryArgs = commandArgs.slice(1);
    if (registryCommand === "") {
      process.stdout.write(commandHelpText("registry", []));
    } else if (registryCommand === "login") {
      const options = await parseRegistryLoginArguments(registryArgs);
      await loginOciRegistry(options.host, options.username, options.password, {
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        ...(options.plainHttp === undefined ? {} : { plainHttp: options.plainHttp }),
        ...(options.registryConfig === undefined ? {} : { registryConfig: options.registryConfig }),
        ...(options.certFile === undefined ? {} : { certFile: options.certFile }),
        ...(options.keyFile === undefined ? {} : { keyFile: options.keyFile }),
        ...(options.caFile === undefined ? {} : { caFile: options.caFile }),
        ...(options.insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify: options.insecureSkipTlsVerify }),
        onMessage: (message) => process.stdout.write(message),
      });
    } else if (registryCommand === "logout") {
      const options = parseRegistryLogoutArguments(registryArgs);
      await logoutOciRegistry(options.host, {
        ...(options.registryConfig === undefined ? {} : { registryConfig: options.registryConfig }),
        onMessage: (message) => process.stdout.write(message),
      });
    } else throw new Error("registry requires the login or logout subcommand");
  } else if (command === "push") {
    const options = await parsePushArguments(commandArgs);
    await pushOciChart(options.chartPath, options.remote, {
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.registryConfig === undefined ? {} : { registryConfig: options.registryConfig }),
      ...(options.username === undefined ? {} : { username: options.username }),
      ...(options.password === undefined ? {} : { password: options.password }),
      ...(options.certFile === undefined ? {} : { certFile: options.certFile }),
      ...(options.keyFile === undefined ? {} : { keyFile: options.keyFile }),
      ...(options.caFile === undefined ? {} : { caFile: options.caFile }),
      ...(options.insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify: options.insecureSkipTlsVerify }),
      ...(options.plainHttp === undefined ? {} : { plainHttp: options.plainHttp }),
      onMessage: (message) => process.stdout.write(message),
    });
  } else if (command === "pull" || command === "fetch") {
    const options = await parsePullArguments(commandArgs);
    for (const chartReference of options.chartReferences) {
      await pullChart(chartReference, {
        contentCacheMode: "read",
        ...(options.destination === undefined ? {} : { destination: options.destination }),
        ...(options.untar === undefined ? {} : { untar: options.untar }),
        ...(options.untarDirectory === undefined ? {} : { untarDirectory: options.untarDirectory }),
        ...(options.version === undefined ? {} : { version: options.version }),
        ...(options.devel === undefined ? {} : { devel: options.devel }),
        ...(options.repositoryUrl === undefined ? {} : { repositoryUrl: options.repositoryUrl }),
        ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
        ...(options.repositoryCache === undefined ? {} : { repositoryCache: options.repositoryCache }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        onWarning: (message) => process.stderr.write(message),
        ...(options.username === undefined ? {} : { username: options.username }),
        ...(options.password === undefined ? {} : { password: options.password }),
        ...(options.certFile === undefined ? {} : { certFile: options.certFile }),
        ...(options.keyFile === undefined ? {} : { keyFile: options.keyFile }),
        ...(options.caFile === undefined ? {} : { caFile: options.caFile }),
        ...(options.insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify: options.insecureSkipTlsVerify }),
        ...(options.passCredentialsAll === undefined ? {} : { passCredentialsAll: options.passCredentialsAll }),
        ...(options.plainHttp === undefined ? {} : { plainHttp: options.plainHttp }),
        ...(options.registryConfig === undefined ? {} : { registryConfig: options.registryConfig }),
        ...(options.provenance === undefined ? {} : { provenance: options.provenance }),
        ...(options.verify === undefined ? {} : { verify: options.verify }),
        ...(options.keyringPath === undefined ? {} : { keyringPath: options.keyringPath }),
        onMessage: (message) => process.stdout.write(message),
      });
    }
  } else if (command === "verify") {
    const options = parseVerifyArguments(commandArgs);
    const result = await verifyChart(options.chartPath, { keyringPath: options.keyringPath });
    for (const identity of result.signedBy) process.stdout.write(`Signed by: ${identity}\n`);
    process.stdout.write(`Using Key With Fingerprint: ${result.fingerprint}\n`);
    process.stdout.write(`Chart Hash Verified: ${result.fileHash}\n`);
  } else if (command === "template") {
    const options = await parseTemplateArguments(commandArgs, false, true);
    const debugEnabled = options.debug || getHelmEnvironment().HELM_DEBUG === "true";
    const postRenderer = options.postRendererPlugin === undefined
      ? undefined
      : await createPostRendererPlugin(options.postRendererPlugin, { args: options.postRendererArgs });
    if (debugEnabled) {
      writeHelmDebugLog("Original chart version", [["version", options.version ?? ""]]);
      if (!options.version && options.devel) writeHelmDebugLog("setting version to >0.0.0-0", []);
    }
    const templatedReleaseName = options.nameTemplate
      ? await renderNameTemplateAsync(options.nameTemplate)
      : undefined;
    const chart = await loadChartReference(options, "template");
    if (debugEnabled) writeHelmDebugLog("Chart path", [["path", chart.path]]);
    if (chart.metadata.deprecated === true) process.stderr.write('level=WARN msg="this chart is deprecated"\n');
    const missingDependencies = findMissingDependencies(chart);
    if (missingDependencies.length > 0) {
      process.stderr.write(`Error: an error occurred while checking for chart dependencies. You may need to run 'helm dependency build' to fetch missing dependencies: found in Chart.yaml, but missing in charts/ directory: ${missingDependencies.join(", ")}\n`);
      process.exitCode = 1;
    } else {
      const releaseName = options.name ?? templatedReleaseName ?? "release-name";
      const releaseNameError = getReleaseNameValidationError(releaseName);
      if (releaseNameError !== undefined) {
        throw new Error(`release name check failed: release name ${JSON.stringify(releaseName)}: ${releaseNameError}`);
      }
      const coalescedValues = coalesceChartValues(chart, options.values);
      if (debugEnabled && !options.skipSchemaValidation) writeChartSchemaDebugLogs(chart, coalescedValues);
      const schemaError = options.skipSchemaValidation ? undefined : validateChartSchemas(chart, coalescedValues);
      if (schemaError) {
        process.stderr.write(`Error: ${schemaError}\n`);
        process.exitCode = 1;
      } else {
        let rendered: Map<string, string> | undefined;
        let serverObjectApi: KubernetesObjectApi | undefined;
        const templateNamespace = options.namespace ?? getHelmEnvironment().HELM_NAMESPACE ?? "default";
        try {
          let lookupFunction: ReturnType<typeof createKubernetesLookup> | undefined;
          let clusterKubeVersion: string | undefined;
          let clusterApiVersions: readonly string[] | undefined;
          if (options.dryRun === "server") {
            const kubeConfig = createHelmKubeConfig({
              namespace: templateNamespace,
              ...(parsedRootArguments.kubeConfig === undefined ? {} : { kubeConfig: parsedRootArguments.kubeConfig }),
            });
            const versionApi = kubeConfig.makeApiClient(VersionApi);
            installHelmKubeTransport(versionApi, { groups: getHelmKubeGroups(), ...getHelmKubeRateLimitOptions() });
            try {
              clusterKubeVersion = await getKubernetesServerVersion(versionApi, kubeConfig);
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              throw new Error(`cluster reachability check failed: ${detail}`, { cause: error });
            }
            clusterApiVersions = await getHelmKubeApiVersions(kubeConfig, {
              groups: getHelmKubeGroups(),
              ...getHelmKubeRateLimitOptions(),
            });
            const objectApi = HelmKubernetesObjectApi.makeApiClient(kubeConfig);
            installHelmKubeTransport(objectApi, { groups: getHelmKubeGroups(), ...getHelmKubeRateLimitOptions() });
            serverObjectApi = objectApi;
            lookupFunction = createKubernetesLookup(objectApi);
          }
          const kubeVersion = options.kubeVersion ?? clusterKubeVersion;
          const renderOptions = {
            name: releaseName,
            namespace: templateNamespace,
            ...(kubeVersion === undefined ? {} : { kubeVersion }),
            isInstall: !options.isUpgrade,
            isUpgrade: options.isUpgrade,
            apiVersions: options.apiVersions,
            ...(clusterApiVersions === undefined ? {} : { serverApiVersions: clusterApiVersions }),
            includeCrds: options.includeCrds,
            values: options.values,
            strict: options.strict,
          };
          rendered = await renderChart(chart, {
            ...renderOptions,
            ...(options.enableDNS ? { enableDNS: true } : {}),
            ...(lookupFunction ? { lookup: lookupFunction } : {}),
          });
        } catch (error) {
          if (!(error instanceof TemplateExecutionError) && !(error instanceof TemplateParseError)) throw error;
          const details = error instanceof TemplateParseError
            ? formatHelmTemplateParseError(error)
            : formatHelmTemplateExecutionError(error);
          process.stderr.write(`Error: ${details}${debugEnabled ? "" : "\n\nUse --debug flag to render out invalid YAML"}\n`);
          process.exitCode = 1;
        }
        if (rendered) {
          const outputOptions = {
            skipHooks: options.noHooks,
            skipTests: options.skipTests,
            ...(options.showOnly.length === 0 ? {} : { showOnly: options.showOnly }),
          };
          const renderedOutput = formatRenderedChart(rendered, outputOptions);
          const validationError = validateRenderedYaml(rendered);
          const validateServerManifest = async (manifest: string): Promise<void> => {
            if (!serverObjectApi) return;
            await validateInstallResources(serverObjectApi, parseResources(manifest), {
              namespace: templateNamespace,
              releaseName,
              disableOpenApiValidation: options.disableOpenApiValidation,
              takeOwnership: options.takeOwnership,
              isUpgrade: options.isUpgrade,
            });
          };
          if (postRenderer) {
            const postRenderedOutput = (await postRenderer.run(Buffer.from(renderedOutput, "utf8"))).toString("utf8");
            const postRendererValidationError = validateRenderedYaml(new Map([["post-rendered.yaml", postRenderedOutput]]));
            if (postRendererValidationError) {
              process.stderr.write("Error: " + postRendererValidationError + "\n");
              process.exitCode = 1;
            } else {
              await validateServerManifest(postRenderedOutput);
              const fullPostRenderedOutput = postRenderedOutput;
              const selection = options.showOnly.length > 0
                ? selectRenderedManifestOutput(fullPostRenderedOutput, options.showOnly)
                : { output: fullPostRenderedOutput, missingPatterns: [] };
              if (selection.missingPatterns.length > 0) {
                process.stderr.write(`Error: could not find template ${selection.missingPatterns[0]} in chart\n`);
                process.exitCode = 1;
              } else if (options.outputDir) {
                const outputPath = path.join(options.outputDir, "post-rendered.yaml");
                await mkdir(options.outputDir, { recursive: true });
                await writeFile(outputPath, selection.output);
                process.stdout.write("wrote " + outputPath + "\n\n");
              } else {
                process.stdout.write(selection.output);
              }
            }
          } else if (validationError) {
            if (debugEnabled && !options.outputDir) process.stdout.write(renderedOutput);
            process.stderr.write(`Error: ${validationError}${debugEnabled ? "" : "\n\nUse --debug flag to render out invalid YAML"}\n`);
            process.exitCode = 1;
          } else if (options.outputDir) {
            await validateServerManifest(formatRenderedChart(rendered, { skipHooks: true, skipTests: true }));
            const outputPaths = await writeRenderedChart(rendered, {
              outputDir: options.outputDir,
              releaseName,
              useReleaseName: options.useReleaseName,
              skipHooks: options.noHooks,
              skipTests: options.skipTests,
            });
            for (const outputPath of outputPaths) process.stdout.write(`wrote ${outputPath}\n`);
            if (options.showOnly.length > 0) {
              process.stderr.write(`Error: could not find template ${options.showOnly[0]} in chart\n`);
              process.exitCode = 1;
            } else process.stdout.write("\n");
          } else {
            await validateServerManifest(formatRenderedChart(rendered, { skipHooks: true, skipTests: true }));
            const selection = options.showOnly.length > 0
              ? selectRenderedTemplates(rendered, options.showOnly, { skipHooks: options.noHooks, skipTests: options.skipTests })
              : { rendered, missingPatterns: [] };
            if (selection.missingPatterns.length > 0) {
              process.stderr.write(`Error: could not find template ${selection.missingPatterns[0]} in chart\n`);
              process.exitCode = 1;
            } else {
              process.stdout.write(renderedOutput);
            }
          }
        }
      }
    }
  } else if ((command === "show" || command === "inspect") &&
    ["all", "chart", "crds", "readme", "values"].includes(commandArgs[0] ?? "")) {
    const showCommand = commandArgs[0] ?? "";
    const options = parseShowArguments(showCommand, commandArgs.slice(1));
    const chart = await loadChartReference(options, "show");
    switch (showCommand) {
      case "all":
        process.stdout.write(formatShowAll(chart));
        break;
      case "chart":
        process.stdout.write(formatChartMetadata(chart));
        break;
      case "crds":
        process.stdout.write(formatChartCrds(chart));
        break;
      case "readme": {
        const readme = findChartReadme(chart);
        if (readme) process.stdout.write(`${readme.data.toString("utf8")}\n`);
        break;
      }
      case "values": {
        const values = chart.raw.get("values.yaml");
        if (options.jsonPath && values) process.stdout.write(renderJsonPathTemplateBytes(options.jsonPath, chart.values));
        else if (values) process.stdout.write(Buffer.concat([values, Buffer.from("\n")]));
        break;
      }
    }
  } else if (command === "version") {
    const options = parseVersionArguments(commandArgs);
    if (options.template) {
      const engine = new TemplateEngine({ strictFunctionValidation: true });
      engine.add("version", options.template);
      process.stdout.write(engine.render("version", TOOL_VERSION_INFO));
    } else if (options.short) {
      process.stdout.write(`${TOOL_VERSION_INFO.Version}\n`);
    } else {
      process.stdout.write(formatToolVersion());
    }
  } else if (command === "--version" || command === "-v") {
    process.stdout.write(formatToolVersion());
  } else if (command === undefined) {
    process.stdout.write(helpText());
  } else {
    const pluginExitCode = await runInstalledPluginCommand(command, commandArgs);
    if (pluginExitCode === undefined) {
      process.stderr.write(`Error: unknown command ${JSON.stringify(command)} for "helm"\nRun 'helm --help' for usage.\n`);
      process.exitCode = 1;
    } else {
      process.exitCode = pluginExitCode;
    }
  }
} catch (error) {
  const kubernetesExecPluginStderr = getKubernetesExecPluginStderr(error);
  if (kubernetesExecPluginStderr !== undefined) process.stderr.write(kubernetesExecPluginStderr);
  const message = error instanceof Error ? error.message : String(error);
  const helmMessage = error instanceof TemplateParseError
    ? formatHelmTemplateParseError(error)
    : message.startsWith("chart.metadata.") ? `validation: ${message}` : message;
  const reachabilityMessage = helmMessage.startsWith("INSTALLATION FAILED: cluster reachability check failed:")
    ? helmMessage.slice("INSTALLATION FAILED: ".length)
    : helmMessage;
  if (reachabilityMessage.startsWith("cluster reachability check failed:")) {
    process.stderr.write(`level=ERROR msg=${JSON.stringify(reachabilityMessage)}\n`);
  }
  const releaseNameFailure = /(?:^|: )release name check failed: (.*)$/u.exec(helmMessage);
  if (releaseNameFailure) {
    process.stderr.write(`level=ERROR msg="release name check failed" error=${JSON.stringify(releaseNameFailure[1] ?? "")}\n`);
  }
  if (helmMessage.startsWith("invalid color mode ")) {
    process.stderr.write(`level=WARN msg="command failed" error=${JSON.stringify(helmMessage)}\n`);
  } else {
    process.stderr.write(`Error: ${helmMessage}\n`);
  }
  process.exitCode = 1;
}

function formatHelmTemplateParseError(error: TemplateParseError): string {
  return `parse error at (${error.templateName}:${error.line}): ${error.detail}`;
}

function formatHelmTemplateExecutionError(error: TemplateExecutionError): string {
  if (error.functionName === "fail" || error.functionName === "required") {
    const location = error.templateFrames[0] ?? {
      templateName: error.templateName,
      line: error.line,
      column: error.column,
    };
    const detail = error.cliDetail ?? error.detail;
    return `execution error at (${location.templateName}:${location.line}:${location.column}): ${detail}`;
  }
  if (error.functionName === "include" && error.detail.startsWith("rendering template has a nested reference name:")) {
    return formatTemplateExecutionError(error);
  }
  const current = formatHelmTemplateExecutionErrorCurrent(error);
  const outerFrames = error.templateFrames.map((frame) =>
    `${frame.templateName}:${frame.line}:${frame.column}\n  executing "${frame.executionName}" at <${frame.operation}>:\n    error calling ${frame.functionName}:`,
  );
  return outerFrames.length === 0 ? current : `${outerFrames.join("\n")}\n${current}`;
}

function formatHelmTemplateExecutionErrorCurrent(error: TemplateExecutionError): string {
  const detail = error.cliDetail ?? error.detail;
  if (error.functionName === "fail" || error.functionName === "required") {
    return `execution error at (${error.templateName}:${error.line}:${error.column}): ${detail}`;
  }
  if (error.functionName === "include" || error.functionName === "tpl") {
    const causeDetail = error.cause instanceof Error ? error.cause.message : detail;
    if (error.functionName === "tpl" && causeDetail.startsWith("cannot parse template ")) {
      return `template: ${error.templateName}:${error.line}:${error.column}: executing "${error.executionName ?? error.templateName}" at <${error.operation}>: error calling tpl: ${causeDetail}`;
    }
    const templateDetail = causeDetail.startsWith("no template ")
      ? `template: ${causeDetail.replace(" associated with this template", ' associated with template "gotpl"')}`
      : causeDetail;
    return `${error.templateName}:${error.line}:${error.column}\n  executing "${error.executionName ?? error.templateName}" at <${error.operation}>:\n    error calling ${error.functionName}:\n${templateDetail}`;
  }
  if (error.functionName !== undefined) {
    return `template: ${error.templateName}:${error.line}:${error.column}: executing "${error.executionName ?? error.templateName}" at <${error.operation}>: error calling ${error.functionName}: ${detail}`;
  }
  if (error.cliDetail !== undefined) {
    return `${error.templateName}:${error.line}:${error.column}\n  executing "${error.executionName ?? error.templateName}" at <${error.operation}>:\n    ${detail}`;
  }
  return `${error.templateName}:${error.line}:${error.column}\n  executing "${error.executionName ?? error.templateName}" at <${error.operation}>:\n    ${detail}`;
}

function rootHelpLongDescription(): string {
  return String.raw`The Kubernetes package manager

Common actions for Helm:

- helm search:    search for charts
- helm pull:      download a chart to your local directory to view
- helm install:   upload the chart to Kubernetes
- helm list:      list releases of charts

Environment variables:

| Name                               | Description                                                                                                |
|------------------------------------|------------------------------------------------------------------------------------------------------------|
| $HELM_CACHE_HOME                   | set an alternative location for storing cached files.                                                      |
| $HELM_CONFIG_HOME                  | set an alternative location for storing Helm configuration.                                                |
| $HELM_DATA_HOME                    | set an alternative location for storing Helm data.                                                         |
| $HELM_DEBUG                        | indicate whether or not Helm is running in Debug mode                                                      |
| $HELM_DRIVER                       | set the backend storage driver. Values are: configmap, secret, memory, sql.                                |
| $HELM_DRIVER_SQL_CONNECTION_STRING | set the connection string the SQL storage driver should use.                                               |
| $HELM_MAX_HISTORY                  | set the maximum number of helm release history.                                                            |
| $HELM_NAMESPACE                    | set the namespace used for the helm operations.                                                            |
| $HELM_NO_PLUGINS                   | disable plugins. Set HELM_NO_PLUGINS=1 to disable plugins.                                                 |
| $HELM_PLUGINS                      | set the path to the plugins directory                                                                      |
| $HELM_REGISTRY_CONFIG              | set the path to the registry config file.                                                                  |
| $HELM_REPOSITORY_CACHE             | set the path to the repository cache directory                                                             |
| $HELM_REPOSITORY_CONFIG            | set the path to the repositories file.                                                                     |
| $KUBECONFIG                        | set an alternative Kubernetes configuration file (default "~/.kube/config")                                |
| $HELM_KUBEAPISERVER                | set the Kubernetes API Server Endpoint for authentication                                                  |
| $HELM_KUBECAFILE                   | set the Kubernetes certificate authority file.                                                             |
| $HELM_KUBEASGROUPS                 | set the Groups to use for impersonation using a comma-separated list.                                      |
| $HELM_KUBEASUSER                   | set the Username to impersonate for the operation.                                                         |
| $HELM_KUBECONTEXT                  | set the name of the kubeconfig context.                                                                    |
| $HELM_KUBETOKEN                    | set the Bearer KubeToken used for authentication.                                                          |
| $HELM_KUBEINSECURE_SKIP_TLS_VERIFY | indicate if the Kubernetes API server's certificate validation should be skipped (insecure)                |
| $HELM_KUBETLS_SERVER_NAME          | set the server name used to validate the Kubernetes API server certificate                                 |
| $HELM_BURST_LIMIT                  | set the default burst limit in the case the server contains many CRDs (default 100, -1 to disable)         |
| $HELM_QPS                          | set the Queries Per Second in cases where a high number of calls exceed the option for higher burst values |
| $HELM_COLOR                        | set color output mode. Allowed values: never, always, auto (default: auto)                                 |
| $NO_COLOR                          | set to any non-empty value to disable all colored output (overrides $HELM_COLOR)                           |
| $SOURCE_DATE_EPOCH                 | set a Unix timestamp for reproducible chart archives                                                       |

Helm stores cache, configuration, and data based on the following configuration order:

- If a HELM_*_HOME environment variable is set, it will be used
- Otherwise, on systems supporting the XDG base directory specification, the XDG variables will be used
- When no other location is set a default location will be used based on the operating system

By default, the default directories depend on the Operating System. The defaults are listed below:

| Operating System | Cache Path                | Configuration Path             | Data Path               |
|------------------|---------------------------|--------------------------------|-------------------------|
| Linux            | $HOME/.cache/helm         | $HOME/.config/helm             | $HOME/.local/share/helm |
| macOS            | $HOME/Library/Caches/helm | $HOME/Library/Preferences/helm | $HOME/Library/helm      |
| Windows          | %TEMP%\helm               | %APPDATA%\helm                 | %APPDATA%\helm          |
`;
}

function helpText(): string {
  const environment = getHelmEnvironment();
  const colorMode = colorModeDefault();
  return `${rootHelpLongDescription()}
Usage:
  helm [command]

Available Commands:
  completion  generate autocompletion scripts for the specified shell
  create      create a new chart with the given name
  dependency  manage a chart's dependencies
  env         helm client environment information
  get         download extended information of a named release
  help        Help about any command
  history     fetch release history
  install     install a chart
  lint        examine a chart for possible issues
  list        list releases
  package     package a chart directory into a chart archive
  plugin      install, list, or uninstall Helm plugins
  pull        download a chart from a repository and (optionally) unpack it in local directory
  push        push a chart to remote
  registry    login to or logout from a registry
  repo        add, list, remove, update, and index chart repositories
  rollback    roll back a release to a previous revision
  search      search for a keyword in charts
  show        show information of a chart
  status      display the status of the named release
  template    locally render templates
  test        run tests for a release
  uninstall   uninstall a release
  upgrade     upgrade a release
  verify      verify that a chart at the given path has been signed and is valid
  version     print the helm version information

Flags:
      --burst-limit int                 client-side default throttling limit (default ${environment.HELM_BURST_LIMIT})
      --color string                    use colored output (never, auto, always) (default ${JSON.stringify(colorMode)})
      --colour string                   use colored output (never, auto, always) (default ${JSON.stringify(colorMode)})
      --content-cache string            path to the directory containing cached content (e.g. charts) (default ${JSON.stringify(environment.HELM_CONTENT_CACHE)})
      --debug                           enable verbose output
  -h, --help                            help for helm
      --kube-apiserver string           the address and the port for the Kubernetes API server
      --kube-as-group stringArray       group to impersonate for the operation, this flag can be repeated to specify multiple groups.
      --kube-as-user string             username to impersonate for the operation
      --kube-ca-file string             the certificate authority file for the Kubernetes API server connection
      --kube-context string             name of the kubeconfig context to use
      --kube-insecure-skip-tls-verify   if true, the Kubernetes API server's certificate will not be checked for validity. This will make your HTTPS connections insecure
      --kube-tls-server-name string     server name to use for Kubernetes API server certificate validation. If it is not provided, the hostname used to contact the server is used
      --kube-token string               bearer token used for authentication
      --kubeconfig string               path to the kubeconfig file
  -n, --namespace string                namespace scope for this request
      --qps float32                     queries per second used when communicating with the Kubernetes API, not including bursting
      --registry-config string          path to the registry config file (default ${JSON.stringify(environment.HELM_REGISTRY_CONFIG)})
      --repository-cache string         path to the directory containing cached repository indexes (default ${JSON.stringify(environment.HELM_REPOSITORY_CACHE)})
      --repository-config string        path to the file containing repository names and URLs (default ${JSON.stringify(environment.HELM_REPOSITORY_CONFIG)})

Use "helm [command] --help" for more information about a command.
`;
}

type CommandHelpFlag = readonly [string, string];

function commandHelpText(commandName: string, arguments_: readonly string[]): string {
  const snapshot = getCommandHelpSnapshot(commandName, arguments_);
  if (snapshot !== undefined) return snapshot;
  return helpWithGlobalFlags(commandHelpContent(commandName, arguments_));
}

function helpWithGlobalFlags(help: string): string {
  if (help.startsWith("The Kubernetes package manager") || help.includes("\nGlobal Flags:\n")) return help;
  const groupCommand = /Usage:\n  helm ([a-z]+) \[command\]/u.exec(help)?.[1];
  if (groupCommand !== undefined) {
    return `${help}${globalFlagsHelpText()}\nUse "helm ${groupCommand} [command] --help" for more information about a command.\n`;
  }
  return `${help}${globalFlagsHelpText()}`;
}

function commandHelpContent(commandName: string, arguments_: readonly string[]): string {
  const subcommand = arguments_[0] ?? "";
  if (commandName === "docs") return docsHelpText();
  if (commandName === "completion") {
    return ["bash", "fish", "powershell", "zsh"].includes(subcommand)
      ? completionShellHelpText(subcommand)
      : completionHelpText();
  }
  if (commandName === "plugin") return pluginHelpText(subcommand || undefined);
  if (commandName === "env") return envHelpText();
  if (commandName === "list" || commandName === "ls") return listHelpText();
  if (commandName === "history" || commandName === "hist") return historyHelpText();
  if (commandName === "status") return statusHelpText();
  if (commandName === "install") return installHelpText();
  if (commandName === "upgrade") return upgradeHelpText();
  if (commandName === "rollback") return rollbackHelpText();
  if (["uninstall", "un", "remove", "rm"].includes(commandName)) return uninstallHelpText();
  if (commandName === "test") return releaseTestHelpText();
  if (commandName === "get") return subcommand && ["all", "values", "manifest", "notes", "hooks", "metadata"].includes(subcommand) ? getSubcommandHelpText(subcommand) : getHelpText();
  if (commandName === "create") return formatCommandHelp("Create a chart scaffold with starter templates and default files.", "helm create NAME [flags]", "create", [
    ["-p, --starter PATH", "use a starter chart directory"],
    ["--chart-api-version VERSION", "set the chart API version to v2 or experimental v3"],
  ]);
  if (commandName === "package") return `${formatCommandHelp("Package chart directories into versioned archives and optionally sign them.", "helm package CHART... [flags]", "package", [
    ["-d, --destination PATH", "write archives to this directory"],
    ["--version VERSION", "set the chart version"],
    ["--app-version VERSION", "set the application version"],
    ["-u, --dependency-update", "update dependencies before packaging"],
    ["--sign", "sign each chart archive with a PGP private key"],
    ["--key NAME", "select the private key used for signing"],
    ["--keyring PATH", `select the keyring used for signing (default ${defaultKeyringPath()})`],
    ["--passphrase-file PATH", "read the signing key passphrase from a file or stdin with -"],
    ["--username USERNAME", "set the chart repository username for dependency downloads"],
    ["--password PASSWORD", "set the chart repository password for dependency downloads"],
    ["--cert-file PATH", "set the HTTPS client certificate"],
    ["--key-file PATH", "set the HTTPS client key"],
    ["--ca-file PATH", "set the HTTPS certificate authority bundle"],
    ["--insecure-skip-tls-verify", "allow dependency downloads with custom TLS certificate handling"],
    ["--plain-http", "use HTTP for dependency repository requests"],
    ["--pass-credentials-all", "forward supplied credentials across dependency sources"],
  ])}${globalFlagsHelpText()}`;
  if (["dependency", "dependencies", "dep"].includes(commandName)) return dependencyHelpText(subcommand);
  if (commandName === "repo") return repositoryHelpText(subcommand);
  if (commandName === "registry") return registryHelpText(subcommand);
  if (commandName === "push") return formatCommandHelp("Upload a chart archive and its provenance to an OCI registry.", "helm push CHART OCI-URL [flags]", "push", [
    ["--registry-config PATH", "use this registry credentials file"],
    ["--timeout DURATION", "set the time to wait for registry operations"],
    ["--username USERNAME", "set the registry username"],
    ["--password PASSWORD", "set the registry password"],
    ["--password-stdin", "read the password from standard input"],
    ["--cert-file PATH", "set the registry client certificate"],
    ["--key-file PATH", "set the registry client key"],
    ["--ca-file PATH", "set the registry CA bundle"],
    ["--insecure-skip-tls-verify", "skip registry certificate verification"],
    ["--plain-http", "use HTTP for registry requests"],
  ]);
  if (commandName === "pull" || commandName === "fetch") return formatCommandHelp("Download chart archives from repositories, URLs, and OCI registries.", "helm pull CHART... [flags]", "pull", [
    ["-d, --destination PATH", "write downloads to this directory"],
    ["--version VERSION", "select a chart version or constraint"],
    ["--devel", "include development versions"],
    ["--repo URL", "select a chart repository URL"],
    ["--repository-config PATH", "use this repository configuration file"],
    ["--repository-cache PATH", "use this repository cache directory"],
    ["--registry-config PATH", "use this registry credentials file"],
    ["--timeout DURATION", "set the time to wait for downloads"],
    ["--untar", "extract each downloaded chart"],
    ["--untardir PATH", "set the chart extraction directory"],
    ["--prov", "download chart provenance files"],
    ["--verify", "verify chart provenance"],
    ["--keyring PATH", "set the public keyring for verification"],
    ["--username USERNAME", "set the repository or registry username"],
    ["--password PASSWORD", "set the repository or registry password"],
    ["--password-stdin", "read the password from standard input"],
    ["--cert-file PATH", "set the client certificate"],
    ["--key-file PATH", "set the client key"],
    ["--ca-file PATH", "set the CA bundle"],
    ["--insecure-skip-tls-verify", "skip certificate verification"],
    ["--pass-credentials-all, --pass-credentials", "send credentials to all registries and repositories"],
    ["--plain-http", "use HTTP for registry requests"],
  ], ["fetch"]);
  if (commandName === "verify") return formatCommandHelp("Verify a chart archive using its provenance file.", "helm verify CHART [flags]", "verify", [
    ["--keyring PATH", "set the public keyring used for verification"],
  ]);
  if (commandName === "template") return `${formatCommandHelp("Render chart templates locally and print the generated manifests.", "helm template [NAME] [CHART] [flags]", "template", [
    ["-n, --namespace NAMESPACE", "set the release namespace"],
    ["--create-namespace", "create the release namespace when needed"],
    ["--dependency-update", "update chart dependencies before rendering"],
    ["--description DESCRIPTION", "set a release description"],
    ["--dry-run[=MODE]", "render locally with client or server dry-run behavior"],
    ["--force-conflicts", "force changes against server-side apply conflicts"],
    ["--force-replace", "force resource updates by replacement"],
    ["-g, --generate-name", "generate the release name and omit NAME"],
    ["-l, --labels KEY=VALUE", "set release metadata labels"],
    ["--name-template TEMPLATE", "render a release name with template functions"],
    ["--output-dir PATH", "write rendered manifests to files"],
    ["--post-renderer NAME", "apply an installed post-renderer plugin"],
    ["--post-renderer-plugin NAME", "alias for --post-renderer"],
    ["--post-renderer-args ARG", "pass an argument to the post-renderer"],
    ["--release-name", "include the release name in output paths"],
    ["--kube-version VERSION", "set Kubernetes capabilities version"],
    ["-a, --api-versions VERSION", "add an API version to chart capabilities"],
    ["-s, --show-only PATH", "render selected template paths"],
    ["--include-crds", "include CRDs in rendered output"],
    ["--skip-tests", "skip chart test hooks"],
    ["--no-hooks", "exclude hook manifests"],
    ["--enable-dns", "enable DNS lookups during rendering"],
    ["--is-upgrade", "set the release upgrade state"],
    ["-f, --values FILE", "provide values from a YAML file"],
    ["--set VALUES", "set values on the command line"],
    ["--set-string VALUES", "set string values on the command line"],
    ["--set-json VALUES", "set JSON values on the command line"],
    ["--set-file VALUES", "set values from files"],
    ["--set-literal VALUES", "set literal string values"],
    ["--strict", "enable strict template evaluation"],
    ["--skip-schema-validation", "skip chart values schema validation"],
    ["--skip-crds", "skip chart CRDs during installation"],
    ["--disable-openapi-validation", "skip Kubernetes OpenAPI validation"],
    ["--replace", "reuse a name retained in release history"],
    ["--rollback-on-failure", "uninstall the release when installation fails"],
    ["--server-side", "select server-side resource updates"],
    ["--take-ownership", "take ownership of existing resources"],
    ["--wait[=STRATEGY]", "select a resource readiness strategy"],
    ["--wait-for-jobs", "wait for chart Jobs when readiness waiting is enabled"],
    ["--debug", "show rendered YAML when validation reports an error"],
    ...showChartPathHelpFlags(),
  ])}${globalFlagsHelpText()}`;
  if (commandName === "lint") return formatCommandHelp("Check chart metadata, values, templates, and CRDs.", "helm lint CHART... [flags]", "lint", [
    ["--quiet", "print charts with warnings or errors"],
    ["--strict", "return an error when a chart has warnings"],
    ["--with-subcharts", "lint dependent charts"],
    ["--skip-schema-validation", "skip values schema validation"],
    ["-n, --namespace NAMESPACE", "set the release namespace for template checks"],
    ["--kube-version VERSION", "check API deprecations for a Kubernetes version"],
    ["-f, --values FILE", "provide values from a YAML file"],
    ["--set VALUES", "set values on the command line"],
    ["--set-string VALUES", "set string values on the command line"],
    ["--set-json VALUES", "set JSON values on the command line"],
    ["--set-file VALUES", "set values from files"],
    ["--set-literal VALUES", "set literal string values"],
  ]);
  if (commandName === "show" || commandName === "inspect") return showHelpText(subcommand);
  if (commandName === "search") return searchCommandHelpText(subcommand);
  if (commandName === "version") return formatCommandHelp("Print the chart tooling version and supported Helm baseline.", "helm version [flags]", "version", [
    ["--short", "print the project release version"],
    ["--template TEMPLATE", "format version details with a template"],
  ]);
  return helpText();
}

function formatCommandHelp(description: string, usage: string, helpName: string, flags: readonly CommandHelpFlag[], aliases: readonly string[] = []): string {
  const lines = [description, "", "Usage:", `  ${usage}`];
  if (aliases.length > 0) lines.push("", "Aliases:", `  ${aliases.join(", ")}`);
  lines.push("", "Flags:", `  ${"-h, --help".padEnd(34)}help for ${helpName}`);
  const flagColumnWidth = Math.max(34, ...flags.map(([flag]) => flag.length + 2));
  for (const [flag, details] of flags) lines.push(`  ${flag.padEnd(flagColumnWidth)}${details}`);
  return `${lines.join("\n")}\n`;
}

function formatCommandGroupHelp(description: string, usage: string, helpName: string, commands: readonly CommandHelpFlag[], aliases: readonly string[] = []): string {
  const lines = [`\n${description.trim()}`, "", "Usage:", `  ${usage}`];
  if (aliases.length > 0) lines.push("", "Aliases:", `  ${aliases.join(", ")}`);
  lines.push("", "Available Commands:");
  for (const [name, details] of commands) lines.push(`  ${name.padEnd(12)}${details}`);
  lines.push("", "Flags:", `  ${"-h, --help".padEnd(13)}help for ${helpName}`);
  return `${lines.join("\n")}\n`;
}

function dependencyHelpText(subcommand: string): string {
  if (["build", "update", "up"].includes(subcommand)) {
    const command = subcommand === "up" ? "update" : subcommand;
    const description = command === "build"
      ? "Build out the charts/ directory from Chart.lock.\n\nBuild reconstructs dependencies at the versions recorded in Chart.lock. When no lock file is present, it resolves dependencies and writes one."
      : "Update the on-disk dependencies to mirror Chart.yaml.\n\nUpdate resolves dependencies to the latest versions that satisfy their constraints, packages them under charts/, and writes Chart.lock.";
    const aliases = command === "update" ? "\n\nAliases:\n  update, up" : "";
    const keyring = JSON.stringify(defaultKeyringPath());
    const flags = [
      ["      --ca-file string", "verify certificates of HTTPS-enabled servers using this CA bundle"],
      ["      --cert-file string", "identify HTTPS client using this SSL certificate file"],
      [`  -h, --help${" ".repeat(22)}`, `help for ${command}`],
      ["      --insecure-skip-tls-verify", "allow chart downloads with custom TLS certificate handling"],
      ["      --key-file string", "identify HTTPS client using this SSL key file"],
      ["      --keyring string", `keyring containing public keys (default ${keyring})`],
      ["      --pass-credentials-all", "pass --username/--password credentials across all registries"],
      ["      --password string", "chart repository password where to locate the requested chart"],
      ["      --plain-http", "use insecure HTTP connections for the chart download"],
      ["      --skip-refresh", "use cached repository indexes"],
      ["      --timeout DURATION", "set the time to wait for dependency downloads"],
      ["      --username string", "chart repository username where to locate the requested chart"],
      ["      --verify", "verify the packages against signatures"],
    ] as const;
    const flagLines = flags.map(([flag, details]) => `${flag.padEnd(33)}${details}`);
    return `${description}\n\nUsage:\n  helm dependency ${command} CHART [flags]${aliases}\n\nFlags:\n${flagLines.join("\n")}\n${globalFlagsHelpText()}`;
  }
  if (subcommand === "list" || subcommand === "ls") {
    return `${formatCommandHelp("List declared and bundled chart dependencies.", "helm dependency list [CHART] [flags]", "list", [
      ["--max-col-width WIDTH", "set the maximum displayed column width"],
    ], ["list", "ls"])}${globalFlagsHelpText()}`;
  }
  return formatCommandGroupHelp(`Manage the dependencies of a chart.

Helm charts store their dependencies in 'charts/'. For chart developers, it is
often easier to manage dependencies in 'Chart.yaml' which declares all
dependencies.

The dependency commands operate on that file, making it easy to synchronize
between the desired dependencies and the actual dependencies stored in the
'charts/' directory.

For example, this Chart.yaml declares two dependencies:

    # Chart.yaml
    dependencies:
    - name: nginx
      version: "1.2.3"
      repository: "https://example.com/charts"
    - name: memcached
      version: "3.2.1"
      repository: "https://another.example.com/charts"


The 'name' should be the name of a chart, where that name must match the name
in that chart's 'Chart.yaml' file.

The 'version' field should contain a semantic version or version range.

The 'repository' URL should point to a Chart Repository. Helm expects that by
appending '/index.yaml' to the URL, it should be able to retrieve the chart
repository's index. Note: 'repository' can be an alias. The alias must start
with 'alias:' or '@'.

Starting from 2.2.0, repository can be defined as the path to the directory of
the dependency charts stored locally. The path should start with a prefix of
"file://". For example,

    # Chart.yaml
    dependencies:
    - name: nginx
      version: "1.2.3"
      repository: "file://../dependency_chart/nginx"

If the dependency chart is retrieved locally, it is not required to have the
repository added to helm by "helm add repo". Version matching is also supported
for this case.`, "helm dependency [command]", "dependency", [
    ["build", "rebuild the charts/ directory based on the Chart.lock file"],
    ["list", "list the dependencies for the given chart"],
    ["update", "update charts/ based on the contents of Chart.yaml"],
  ], ["dependency", "dep", "dependencies"]);
}

function globalFlagsHelpText(): string {
  const environment = getHelmEnvironment();
  const configuredColor = process.env.HELM_COLOR?.toLowerCase();
  const colorMode = process.env.NO_COLOR ? "never" : ["never", "auto", "always"].includes(configuredColor ?? "") ? configuredColor : "never";
  return `\nGlobal Flags:\n      --burst-limit int                 client-side default throttling limit (default ${environment.HELM_BURST_LIMIT})\n      --color string                    use colored output (never, auto, always) (default ${JSON.stringify(colorMode)})\n      --colour string                   use colored output (never, auto, always) (default ${JSON.stringify(colorMode)})\n      --content-cache string            path to the directory containing cached content (e.g. charts) (default ${JSON.stringify(environment.HELM_CONTENT_CACHE)})\n      --debug                           enable verbose output\n      --kube-apiserver string           the address and the port for the Kubernetes API server\n      --kube-as-group stringArray       group to impersonate for the operation, this flag can be repeated to specify multiple groups.\n      --kube-as-user string             username to impersonate for the operation\n      --kube-ca-file string             the certificate authority file for the Kubernetes API server connection\n      --kube-context string             name of the kubeconfig context to use\n      --kube-insecure-skip-tls-verify   if true, the Kubernetes API server's certificate will not be checked for validity. This will make your HTTPS connections insecure\n      --kube-tls-server-name string     server name to use for Kubernetes API server certificate validation. If it is not provided, the hostname used to contact the server is used\n      --kube-token string               bearer token used for authentication\n      --kubeconfig string               path to the kubeconfig file\n  -n, --namespace string                namespace scope for this request\n      --qps float32                     queries per second used when communicating with the Kubernetes API, not including bursting\n      --registry-config string          path to the registry config file (default ${JSON.stringify(environment.HELM_REGISTRY_CONFIG)})\n      --repository-cache string         path to the directory containing cached repository indexes (default ${JSON.stringify(environment.HELM_REPOSITORY_CACHE)})\n      --repository-config string        path to the file containing repository names and URLs (default ${JSON.stringify(environment.HELM_REPOSITORY_CONFIG)})\n`;
}

function repositoryHelpText(subcommand: string): string {
  if (subcommand === "add") return formatCommandHelp("Add a chart repository to the local configuration.", "helm repo add NAME URL [flags]", "add", [
    ["--username USERNAME", "set the repository username"],
    ["--password PASSWORD", "set the repository password"],
    ["--password-stdin", "read the password from standard input"],
    ["--cert-file PATH", "set the client certificate"],
    ["--key-file PATH", "set the client key"],
    ["--ca-file PATH", "set the CA bundle"],
    ["--insecure-skip-tls-verify", "skip certificate verification"],
    ["--pass-credentials-all, --pass-credentials", "send credentials to all repositories"],
    ["--force-update", "replace an existing repository entry"],
    ["--allow-deprecated-repos", "allow repositories marked deprecated"],
    ["--timeout DURATION", "set the time to wait for repository requests"],
    ["--repository-config PATH", "set the repository configuration file"],
    ["--repository-cache PATH", "set the repository cache directory"],
  ]);
  if (subcommand === "index") return formatCommandHelp("Generate an index file for packaged charts in a directory.", "helm repo index [DIR] [flags]", "index", [
    ["--url URL", "set the base URL for chart downloads"],
    ["--merge FILE", "merge an existing index file"],
    ["--json", "write the index in JSON format"],
  ]);
  if (subcommand === "list" || subcommand === "ls") return formatCommandHelp("List configured chart repositories.", "helm repo list [flags]", "list", [
    ["--no-headers", "omit table headers"],
    ["-o, --output FORMAT", "print table, json, or yaml output"],
    ["--repository-config PATH", "set the repository configuration file"],
  ], ["list", "ls"]);
  if (subcommand === "remove" || subcommand === "rm") return formatCommandHelp("Remove configured chart repositories.", "helm repo remove NAME... [flags]", "remove", [
    ["--repository-config PATH", "set the repository configuration file"],
    ["--repository-cache PATH", "set the repository cache directory"],
  ], ["remove", "rm"]);
  if (subcommand === "update" || subcommand === "up") return formatCommandHelp("Refresh chart repository indexes.", "helm repo update [NAME...] [flags]", "update", [
    ["--repository-config PATH", "set the repository configuration file"],
    ["--repository-cache PATH", "set the repository cache directory"],
    ["--timeout DURATION", "set the time to wait for repository requests"],
  ], ["update", "up"]);
  return formatCommandGroupHelp("This command consists of multiple subcommands to interact with chart repositories.\n\nIt can be used to add, remove, list, and index chart repositories.", "helm repo [command]", "repo", [
    ["add", "add a chart repository"],
    ["index", "generate an index file given a directory containing packaged charts"],
    ["list", "list chart repositories"],
    ["remove", "remove one or more chart repositories"],
    ["update", "update information of available charts locally from chart repositories"],
  ]);
}

function registryHelpText(subcommand: string): string {
  if (subcommand === "login") return formatCommandHelp("Authenticate to an OCI registry.", "helm registry login HOST [flags]", "login", [
    ["-u, --username USERNAME", "set the registry username"],
    ["-p, --password PASSWORD", "set the registry password"],
    ["--password-stdin", "read the password from standard input"],
    ["--registry-config PATH", "set the registry credentials file"],
    ["--timeout DURATION", "set the time to wait for registry requests"],
    ["--cert-file PATH", "set the client certificate"],
    ["--key-file PATH", "set the client key"],
    ["--ca-file PATH", "set the CA bundle"],
    ["--insecure", "skip registry certificate verification"],
    ["--plain-http", "use HTTP for registry requests"],
  ]);
  if (subcommand === "logout") return formatCommandHelp("Remove saved credentials for an OCI registry.", "helm registry logout HOST [flags]", "logout", [
    ["--registry-config PATH", "set the registry credentials file"],
  ]);
  return formatCommandGroupHelp("This command consists of multiple subcommands to interact with registries.", "helm registry [command]", "registry", [
    ["login", "login to a registry"],
    ["logout", "logout from a registry"],
  ]);
}

function searchCommandHelpText(subcommand: string): string {
  if (subcommand === "repo") return formatCommandHelp("Search configured chart repository indexes.", "helm search repo [KEYWORD] [flags]", "repo", [
    ["--devel", "include development versions"],
    ["-l, --versions", "show every matching chart version"],
    ["-r, --regexp", "interpret the keyword as a regular expression"],
    ["--version CONSTRAINT", "filter chart versions"],
    ["-o, --output FORMAT", "print table, json, or yaml output"],
    ["--max-col-width WIDTH", "set the maximum displayed column width"],
    ["--fail-on-no-result", "return an error when no charts match"],
    ["--repository-config PATH", "set the repository configuration file"],
    ["--repository-cache PATH", "set the repository cache directory"],
  ]);
  if (subcommand === "hub") return formatCommandHelp("Search Artifact Hub or a compatible chart hub.", "helm search hub [KEYWORD] [flags]", "hub", [
    ["--endpoint URL", `set the chart hub API endpoint (default: ${defaultChartHubEndpoint})`],
    ["--max-col-width WIDTH", "set the maximum displayed column width"],
    ["--list-repo-url", "show repository URLs in results"],
    ["--fail-on-no-result", "return an error when no charts match"],
    ["-o, --output FORMAT", "print table, json, or yaml output"],
  ]);
  return formatCommandGroupHelp("Search provides the ability to search for Helm charts in the various places\nthey can be stored including the Artifact Hub and repositories you have added.\nUse search subcommands to search different locations for charts.", "helm search [command]", "search", [
    ["hub", "search for charts in the Artifact Hub or your own hub instance"],
    ["repo", "search repositories for a keyword in charts"],
  ]);
}

function showHelpText(subcommand: string): string {
  if (["all", "chart", "crds", "readme"].includes(subcommand)) {
    const description = subcommand === "all" ? "Print chart metadata, values, README, and CRDs."
      : subcommand === "chart" ? "Print chart metadata."
        : subcommand === "crds" ? "Print chart CustomResourceDefinitions."
          : "Print the chart README.";
    return `${formatCommandHelp(description, `helm show ${subcommand} CHART [flags]`, subcommand, showChartPathHelpFlags())}${globalFlagsHelpText()}`;
  }
  if (subcommand === "values") return `${formatCommandHelp("Print chart default values and optionally select fields.", "helm show values CHART [flags]", "values", [
    ["--jsonpath TEMPLATE", "select values with a JSONPath template"],
    ...showChartPathHelpFlags(),
  ])}${globalFlagsHelpText()}`;
  return formatCommandGroupHelp("This command consists of multiple subcommands to display information about a chart", "helm show [command]", "show", [
    ["all", "show all information of the chart"],
    ["chart", "show the chart's definition"],
    ["crds", "show the chart's CRDs"],
    ["readme", "show the chart's README"],
    ["values", "show the chart's values"],
  ], ["show", "inspect"]);
}

function showChartPathHelpFlags(): readonly CommandHelpFlag[] {
  return [
    ["--devel", "include development versions"],
    ["--repo URL", "select the chart repository URL"],
    ["--version CONSTRAINT", "select a chart version or version range"],
    ["--username USERNAME", "set the chart repository username"],
    ["--password PASSWORD", "set the chart repository password"],
    ["--cert-file PATH", "set the HTTPS client certificate"],
    ["--key-file PATH", "set the HTTPS client key"],
    ["--ca-file PATH", "set the HTTPS certificate authority bundle"],
    ["--insecure-skip-tls-verify", "allow chart downloads with custom TLS certificate handling"],
    ["--plain-http", "use HTTP for chart repository requests"],
    ["--verify", "verify the chart package signature"],
    ["--keyring PATH", `select public keys used for verification (default ${defaultKeyringPath()})`],
    ["--pass-credentials-all, --pass-credentials", "forward credentials across repositories and registries"],
    ["--timeout DURATION", "set the time to wait for downloads"],
  ];
}

function runCompletionCommand(args: readonly string[]): string {
  const shells: readonly CompletionShell[] = ["bash", "fish", "powershell", "zsh"];
  const shell = args.find((argument) => !argument.startsWith("-"));
  if (shell === undefined) throw new Error("completion requires a shell name");
  if (!shells.includes(shell as CompletionShell)) throw new Error(`unknown completion shell ${JSON.stringify(shell)}`);
  const unexpected = args.find((argument) => argument !== shell && argument !== "--no-descriptions");
  if (unexpected !== undefined) {
    throw new Error(unexpected.startsWith("-") ? `unknown flag: ${unexpected}` : `unknown flag or argument ${JSON.stringify(unexpected)}`);
  }
  const configuredBinary = process.env.HELM_BIN;
  const invokedBinary = configuredBinary === undefined ? process.argv[1] : undefined;
  const invokedBinaryName = invokedBinary === undefined ? undefined : path.basename(invokedBinary);
  const invokedScript = invokedBinaryName !== undefined && !/\.(?:cjs|mjs|js|cts|mts|ts|tsx)$/iu.test(invokedBinaryName)
    ? invokedBinary
    : undefined;
  return generateCompletionScript(
    shell as CompletionShell,
    configuredBinary ?? "helm-typescript",
    args.includes("--no-descriptions"),
    invokedScript,
  );
}

function docsHelpText(): string {
  return `Generate documentation files for Helm.

This command can generate documentation for Helm in the following formats:

- Markdown
- Man pages

It can also generate bash autocompletions.

Usage:
  helm docs [flags]

Flags:
      --dir string         directory to which documentation is written (default "./")
      --generate-headers   generate standard headers for markdown files
  -h, --help               help for docs
      --type string        the type of documentation to generate (markdown, man, bash) (default "markdown")
`;
}

function completionShellHelpText(shell: string): string {
  return formatCommandHelp(
    `Generate the autocompletion script for Helm for the ${shell} shell.`,
    `helm completion ${shell} [flags]`,
    shell,
    [["--no-descriptions", "disable completion descriptions"]],
  );
}

function helmDocumentationCommands() {
  const commandPaths: readonly (readonly string[])[] = [
    [],
    ["completion"],
    ["completion", "bash"],
    ["completion", "fish"],
    ["completion", "powershell"],
    ["completion", "zsh"],
    ["create"],
    ["dependency"],
    ["dependency", "build"],
    ["dependency", "list"],
    ["dependency", "update"],
    ["env"],
    ["get"],
    ["get", "all"],
    ["get", "hooks"],
    ["get", "manifest"],
    ["get", "metadata"],
    ["get", "notes"],
    ["get", "values"],
    ["history"],
    ["install"],
    ["lint"],
    ["list"],
    ["package"],
    ["plugin"],
    ["plugin", "install"],
    ["plugin", "list"],
    ["plugin", "package"],
    ["plugin", "uninstall"],
    ["plugin", "update"],
    ["plugin", "verify"],
    ["pull"],
    ["push"],
    ["registry"],
    ["registry", "login"],
    ["registry", "logout"],
    ["repo"],
    ["repo", "add"],
    ["repo", "index"],
    ["repo", "list"],
    ["repo", "remove"],
    ["repo", "update"],
    ["rollback"],
    ["search"],
    ["search", "hub"],
    ["search", "repo"],
    ["show"],
    ["show", "all"],
    ["show", "chart"],
    ["show", "crds"],
    ["show", "readme"],
    ["show", "values"],
    ["status"],
    ["template"],
    ["test"],
    ["uninstall"],
    ["upgrade"],
    ["verify"],
    ["version"],
  ];
  return commandPaths.map((commandPath) => ({
    path: commandPath,
    help: commandPath.length === 0 ? helpText() : commandHelpText(commandPath[0] ?? "", commandPath.slice(1)),
  }));
}

async function runPluginCommand(args: readonly string[]): Promise<string> {
  const [subcommand, ...subcommandArgs] = args;
  if (subcommand === undefined) return commandHelpText("plugin", []);
  if (subcommand === "list" || subcommand === "ls") {
    let type: string | undefined;
    for (let index = 0; index < subcommandArgs.length; index += 1) {
      const argument = subcommandArgs[index] ?? "";
      if (argument === "--type") {
        type = subcommandArgs[index + 1];
        if (type === undefined || type.startsWith("-")) throw new Error("flag needs an argument: --type");
        index += 1;
      } else if (argument.startsWith("--type=")) type = argument.slice("--type=".length);
      else throw new Error(argument.startsWith("-") ? `unknown flag: ${argument}` : `unknown flag or argument ${JSON.stringify(argument)}`);
    }
    return formatPluginList(type === undefined ? {} : { type });
  }
  if (subcommand === "install" || subcommand === "add") {
    const sources: string[] = [];
    let version: string | undefined;
    let keyringPath: string | undefined;
    let verify: boolean | undefined;
    let registryConfig: string | undefined;
    let username: string | undefined;
    let password: string | undefined;
    let plainHttp: boolean | undefined;
    let insecureSkipTlsVerify: boolean | undefined;
    let caFile: string | undefined;
    let certFile: string | undefined;
    let keyFile: string | undefined;
    for (let index = 0; index < subcommandArgs.length; index += 1) {
      const argument = subcommandArgs[index] ?? "";
      const equalsIndex = argument.startsWith("--") ? argument.indexOf("=") : -1;
      const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
      const inlineValue = equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
      const takeValue = (): string => {
        if (inlineValue !== undefined) return inlineValue;
        index += 1;
        const value = subcommandArgs[index];
        if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
        return value;
      };
      if (flag === "--version") version = takeValue();
      else if (flag === "--keyring") keyringPath = takeValue();
      else if (flag === "--verify") verify = parseBooleanFlag(flag, inlineValue);
      else if (flag === "--registry-config") registryConfig = takeValue();
      else if (flag === "--username") username = takeValue();
      else if (flag === "--password") password = takeValue();
      else if (flag === "--plain-http") plainHttp = parseBooleanFlag(flag, inlineValue);
      else if (flag === "--insecure-skip-tls-verify") insecureSkipTlsVerify = parseBooleanFlag(flag, inlineValue);
      else if (flag === "--ca-file") caFile = takeValue();
      else if (flag === "--cert-file") certFile = takeValue();
      else if (flag === "--key-file") keyFile = takeValue();
      else if (argument.startsWith("-")) throw new Error(`unknown flag: ${flag}`);
      else sources.push(argument);
    }
    requireCommandArgumentCount(sources.length, "helm plugin install", "helm plugin install [options] <path|url> [flags]", 1);
    const source = sources[0] ?? "";
    return installPlugin(source, {
      ...(version === undefined ? {} : { version }),
      ...(keyringPath === undefined ? {} : { keyringPath }),
      ...(verify === undefined ? {} : { verify }),
      ...(registryConfig === undefined ? {} : { registryConfig }),
      ...(username === undefined ? {} : { username }),
      ...(password === undefined ? {} : { password }),
      ...(plainHttp === undefined ? {} : { plainHttp }),
      ...(insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify }),
      ...(caFile === undefined ? {} : { caFile }),
      ...(certFile === undefined ? {} : { certFile }),
      ...(keyFile === undefined ? {} : { keyFile }),
    });
  }
  if (subcommand === "package") {
    const pluginDirectories: string[] = [];
    let destination: string | undefined;
    let keyringPath: string | undefined;
    let key: string | undefined;
    let passphraseFile: string | undefined;
    let sign = true;
    for (let index = 0; index < subcommandArgs.length; index += 1) {
      const argument = subcommandArgs[index] ?? "";
      const equalsIndex = argument.startsWith("--") ? argument.indexOf("=") : -1;
      const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
      const inlineValue = equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
      const takeValue = (): string => {
        if (inlineValue !== undefined) return inlineValue;
        index += 1;
        const value = subcommandArgs[index];
        if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
        return value;
      };
      if (flag === "--destination" || flag === "-d") destination = takeValue();
      else if (flag === "--keyring") keyringPath = takeValue();
      else if (flag === "--key") key = takeValue();
      else if (flag === "--passphrase-file") passphraseFile = takeValue();
      else if (flag === "--sign") sign = parseBooleanFlag(flag, inlineValue);
      else if (argument.startsWith("-")) throw new Error(`unknown flag: ${flag}`);
      else pluginDirectories.push(argument);
    }
    requireCommandArgumentCount(pluginDirectories.length, "helm plugin package", "helm plugin package [PATH] [flags]", 1);
    const pluginDirectory = pluginDirectories[0] ?? "";
    const passphrase = passphraseFile === undefined ? undefined : await readPluginPassphrase(passphraseFile);
    return packagePlugin(pluginDirectory, {
      sign,
      ...(destination === undefined ? {} : { destination }),
      ...(keyringPath === undefined ? {} : { keyringPath }),
      ...(key === undefined ? {} : { key }),
      ...(passphrase === undefined ? {} : { passphrase }),
      ...(passphraseFile === undefined ? { passphraseFetcher: promptPluginPassphrase } : {}),
    });
  }
  if (subcommand === "verify") {
    const pluginPaths: string[] = [];
    let keyringPath: string | undefined;
    for (let index = 0; index < subcommandArgs.length; index += 1) {
      const argument = subcommandArgs[index] ?? "";
      if (argument === "--keyring") {
        keyringPath = subcommandArgs[index + 1];
        if (keyringPath === undefined || keyringPath.startsWith("-")) throw new Error("flag needs an argument: --keyring");
        index += 1;
      } else if (argument.startsWith("--keyring=")) keyringPath = argument.slice("--keyring=".length);
      else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
      else pluginPaths.push(argument);
    }
    requireCommandArgumentCount(pluginPaths.length, "helm plugin verify", "helm plugin verify [PATH] [flags]", 1);
    const pluginPath = pluginPaths[0] ?? "";
    return verifyPlugin(pluginPath, keyringPath === undefined ? {} : { keyringPath });
  }
  if (subcommand === "update" || subcommand === "up") {
    const unexpectedFlag = subcommandArgs.find((argument) => argument.startsWith("-"));
    if (unexpectedFlag !== undefined) throw new Error(`unknown flag: ${unexpectedFlag}`);
    return updatePlugins(subcommandArgs);
  }
  if (["uninstall", "rm", "remove"].includes(subcommand)) {
    const names = subcommandArgs.filter((argument) => !argument.startsWith("-"));
    const unexpectedFlag = subcommandArgs.find((argument) => argument.startsWith("-"));
    if (unexpectedFlag !== undefined) throw new Error(`unknown flag: ${unexpectedFlag}`);
    return uninstallPlugins(names);
  }
  throw new Error(`unknown plugin command ${JSON.stringify(subcommand)}`);
}

function pluginHelpText(subcommand?: string): string {
  if (subcommand === "list" || subcommand === "ls") {
    return `List installed client-side plugins.\n\nUsage:\n  helm-typescript plugin list [flags]\n\nFlags:\n      --type string   filter plugins by type\n  -h, --help          help for list\n`;
  }
  if (subcommand === "install" || subcommand === "add") {
    return `Install a client-side plugin from a path, URL, VCS repository, or OCI reference.\n\nUsage:\n  helm-typescript plugin install [options] <path|url>\n\nFlags:\n      --ca-file string                  verify HTTPS registry connections using this CA bundle\n      --cert-file string                identify a registry client using this SSL certificate\n      --insecure-skip-tls-verify        skip TLS certificate checks for the download\n      --key-file string                 identify a registry client using this SSL key\n      --keyring string                  public keyring used for plugin verification\n      --password string                 registry password\n      --plain-http                      use insecure HTTP registry connections\n      --registry-config string          path to the registry config file\n      --username string                 registry username\n      --verify                          verify plugin archive signatures (default true)\n      --version string                  select a plugin version when using a source repository\n  -h, --help                            help for install\n`;
  }
  if (subcommand === "package") {
    return `Package a plugin directory into a plugin archive.\n\nUsage:\n  helm-typescript plugin package [PATH] [flags]\n\nFlags:\n  -d, --destination string       location to write the plugin tarball (default ".")\n      --key string               name of the key to use when signing\n      --keyring string           keyring containing the signing key\n      --passphrase-file string   file containing the passphrase, or - to read from stdin\n      --sign                     use an OpenPGP private key to sign this plugin (default true)\n  -h, --help                     help for package\n`;
  }
  if (subcommand === "verify") {
    return `Verify that a plugin archive has a valid provenance file.\n\nUsage:\n  helm-typescript plugin verify [PATH] [flags]\n\nFlags:\n      --keyring string   keyring containing public keys\n  -h, --help             help for verify\n`;
  }
  if (subcommand === "update" || subcommand === "up") {
    return `Update one or more installed plugins.\n\nUsage:\n  helm-typescript plugin update <plugin>... [flags]\n\nAliases:\n  update, up\n\nFlags:\n  -h, --help   help for update\n`;
  }
  if (["uninstall", "rm", "remove"].includes(subcommand ?? "")) {
    return `Uninstall one or more client-side plugins.\n\nUsage:\n  helm-typescript plugin uninstall <plugin>... [flags]\n\nAliases:\n  uninstall, rm, remove\n\nFlags:\n  -h, --help   help for uninstall\n`;
  }
  return `Manage client-side Helm plugins.\n\nUsage:\n  helm plugin [command]\n\nAvailable Commands:\n  install     install a Helm plugin\n  list        list installed Helm plugins\n  package     package a plugin directory into a plugin archive\n  uninstall   uninstall one or more Helm plugins\n  update      update one or more Helm plugins\n  verify      verify a signed plugin archive\n\nFlags:\n  -h, --help   help for plugin\n\nUse "helm plugin [command] --help" for more information about a command.\n`;
}

async function readPluginPassphrase(filePath: string): Promise<string> {
  if (filePath === "-" && process.stdin.isTTY) {
    throw new Error("specified reading passphrase from stdin, without input on stdin");
  }
  const data = filePath === "-" ? await readStdinBytes() : await readFile(filePath);
  return data.toString("utf8").replace(/[\r\n]+$/u, "");
}

async function readStdinBytes(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function promptPluginPassphrase(keyName: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    throw new Error("encrypted private key requires --passphrase-file in non-interactive sessions");
  }
  process.stdout.write(`Password for key ${JSON.stringify(keyName)} >  `);
  return new Promise<string>((resolve, reject) => {
    let passphrase = "";
    const previousRawMode = input.isRaw;
    const finish = (error?: Error): void => {
      input.removeListener("data", onData);
      input.setRawMode(previousRawMode ?? false);
      input.pause();
      process.stdout.write("\n");
      if (error) reject(error);
      else resolve(passphrase);
    };
    const onData = (chunk: Buffer | string): void => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
      for (const character of text) {
        if (character === "\u0003") {
          finish(new Error("passphrase entry cancelled"));
          return;
        }
        if (character === "\r" || character === "\n") {
          finish();
          return;
        }
        if (character === "\u007f" || character === "\b") passphrase = passphrase.slice(0, -1);
        else passphrase += character;
      }
    };
    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
  });
}

type MutableEnvironmentOptions = { -readonly [Key in keyof HelmEnvironmentOptions]?: HelmEnvironmentOptions[Key] };

function withRootKubeConfig<T extends { readonly kubeConfig?: string }>(
  options: T,
  rootKubeConfig: string | undefined,
): T & { readonly kubeConfig?: string } {
  if (options.kubeConfig !== undefined || rootKubeConfig === undefined) return options;
  return { ...options, kubeConfig: rootKubeConfig };
}

function invalidCompletionColorMode(args: readonly string[]): string | undefined {
  let colorMode = process.env.HELM_COLOR ?? "never";
  const completed = args.slice(0, -1);
  const current = args.at(-1) ?? "";
  for (let index = 0; index < completed.length; index += 1) {
    const argument = completed[index] ?? "";
    if (argument === "--") break;
    const equalsIndex = argument.indexOf("=");
    const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    if (flag !== "--color" && flag !== "--colour") continue;
    if (equalsIndex >= 0) {
      colorMode = argument.slice(equalsIndex + 1);
    } else if (completed[index + 1] !== undefined) {
      colorMode = completed[index + 1] ?? "";
      index += 1;
    } else {
      colorMode = current;
    }
  }
  if (current.startsWith("--color=")) colorMode = current.slice("--color=".length);
  if (current.startsWith("--colour=")) colorMode = current.slice("--colour=".length);
  return ["never", "auto", "always"].includes(colorMode) ? undefined : colorMode;
}

function parseRootArguments(args: readonly string[]): { readonly command?: string; readonly commandArgs: string[]; readonly kubeConfig?: string } {
  const stringEnvironmentFlags: Readonly<Record<string, string>> = {
    "--namespace": "HELM_NAMESPACE",
    "-n": "HELM_NAMESPACE",
    "--kubeconfig": "KUBECONFIG",
    "--kube-context": "HELM_KUBECONTEXT",
    "--kube-token": "HELM_KUBETOKEN",
    "--kube-as-user": "HELM_KUBEASUSER",
    "--kube-apiserver": "HELM_KUBEAPISERVER",
    "--kube-ca-file": "HELM_KUBECAFILE",
    "--kube-tls-server-name": "HELM_KUBETLS_SERVER_NAME",
    "--registry-config": "HELM_REGISTRY_CONFIG",
    "--repository-config": "HELM_REPOSITORY_CONFIG",
    "--repository-cache": "HELM_REPOSITORY_CACHE",
    "--content-cache": "HELM_CONTENT_CACHE",
    "--color": "HELM_COLOR",
    "--colour": "HELM_COLOR",
    "--qps": "HELM_QPS",
    "--burst-limit": "HELM_BURST_LIMIT",
  };
  const booleanEnvironmentFlags: Readonly<Record<string, string>> = {
    "--debug": "HELM_DEBUG",
    "--kube-insecure-skip-tls-verify": "HELM_KUBEINSECURE_SKIP_TLS_VERIFY",
  };
  const kubeAsGroups: string[] = [];
  let kubeConfig: string | undefined;
  let index = 0;
  while (index < args.length) {
    const argument = args[index] ?? "";
    if (argument === "--help" || argument === "-h" || argument === "--version" || argument === "-v" || argument === "--" || !argument.startsWith("-")) break;
    const equalsIndex = argument.indexOf("=");
    const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    const inlineValue = equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
    const stringEnvironmentFlag = stringEnvironmentFlags[flag];
    if (stringEnvironmentFlag !== undefined) {
      const value = inlineValue ?? args[index + 1];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      let normalizedValue = value;
      if (flag === "--color" || flag === "--colour") {
        if (!["never", "auto", "always"].includes(value)) throw new Error(`invalid color mode ${JSON.stringify(value)}: must be one of: never, auto, always`);
      } else if (flag === "--burst-limit") {
        normalizedValue = formatGoIntegerFlagValue(value, flag);
      } else if (flag === "--qps") {
        normalizedValue = String(parseGoFloat32Flag(value, flag));
      }
      process.env[stringEnvironmentFlag] = normalizedValue;
      if (flag === "--kubeconfig") kubeConfig = value;
      if (inlineValue === undefined) index += 1;
      index += 1;
      continue;
    }
    if (flag === "--kube-as-group") {
      const value = inlineValue ?? args[index + 1];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      kubeAsGroups.push(value);
      if (inlineValue === undefined) index += 1;
      index += 1;
      continue;
    }
    const booleanEnvironmentFlag = booleanEnvironmentFlags[flag];
    if (booleanEnvironmentFlag !== undefined) {
      const value = inlineValue === undefined ? true : parseEnvironmentBooleanFlag(inlineValue, flag);
      process.env[booleanEnvironmentFlag] = value ? "true" : "false";
      index += 1;
      continue;
    }
    if (argument.startsWith("-")) throw new Error(`unknown flag: ${flag}`);
    break;
  }
  if (kubeAsGroups.length > 0) {
    const groupsForEnvironment = args[index] === "env" ? [...kubeAsGroups, ...kubeAsGroups] : kubeAsGroups;
    process.env.HELM_KUBEASGROUPS = groupsForEnvironment.join(",");
  }
  const commandArgument = args[index] === "--" ? undefined : args[index];
  const completionCommand = commandArgument;
  if (completionCommand === "__complete" || completionCommand === "__completeNoDesc") {
    return { command: completionCommand, commandArgs: args.slice(index + 1), ...(kubeConfig === undefined ? {} : { kubeConfig }) };
  }
  const trailingArguments = commandArgument === undefined
    ? { commandArgs: [] }
    : applyTrailingGlobalFlags(args.slice(index + 1), commandArgument, commandArgument === "env" ? kubeAsGroups : []);
  const selectedKubeConfig = trailingArguments.kubeConfig ?? kubeConfig;
  return {
    ...(commandArgument === undefined ? {} : { command: commandArgument }),
    commandArgs: trailingArguments.commandArgs,
    ...(selectedKubeConfig === undefined ? {} : { kubeConfig: selectedKubeConfig }),
  };
}

function applyTrailingGlobalFlags(
  args: readonly string[],
  command: string | undefined,
  rootKubeAsGroups: readonly string[] = [],
): { readonly commandArgs: string[]; readonly kubeConfig?: string } {
  const stringEnvironmentFlags: Readonly<Record<string, string>> = {
    "--namespace": "HELM_NAMESPACE",
    "-n": "HELM_NAMESPACE",
    "--kubeconfig": "KUBECONFIG",
    "--kube-context": "HELM_KUBECONTEXT",
    "--kube-token": "HELM_KUBETOKEN",
    "--kube-as-user": "HELM_KUBEASUSER",
    "--kube-apiserver": "HELM_KUBEAPISERVER",
    "--kube-ca-file": "HELM_KUBECAFILE",
    "--kube-tls-server-name": "HELM_KUBETLS_SERVER_NAME",
    "--registry-config": "HELM_REGISTRY_CONFIG",
    "--repository-config": "HELM_REPOSITORY_CONFIG",
    "--repository-cache": "HELM_REPOSITORY_CACHE",
    "--content-cache": "HELM_CONTENT_CACHE",
    "--color": "HELM_COLOR",
    "--colour": "HELM_COLOR",
    "--qps": "HELM_QPS",
    "--burst-limit": "HELM_BURST_LIMIT",
  };
  const booleanEnvironmentFlags: Readonly<Record<string, string>> = {
    "--debug": "HELM_DEBUG",
    "--kube-insecure-skip-tls-verify": "HELM_KUBEINSECURE_SKIP_TLS_VERIFY",
  };
  const commandValueFlags = new Set([
    "--type",
    "--version",
    "--app-version",
    "--keyring",
    "--key",
    "--passphrase-file",
    "--destination",
    "-d",
    "--starter",
    "-p",
    "--chart-api-version",
    "--description",
    "--timeout",
    "--repo",
    "--username",
    "-u",
    "--password",
    "--cert-file",
    "--key-file",
    "--ca-file",
    "--output",
    "-o",
    "--labels",
    "-l",
    "--history-max",
    "--server-side",
    "--cascade",
    "--filter",
    "-f",
    "--selector",
    "--time-format",
    "--max",
    "-m",
    "--offset",
    "--revision",
    "--template",
    "--jsonpath",
    "--max-col-width",
    "--url",
    "--merge",
    "--endpoint",
    "--untardir",
    "--values",
    "--set",
    "--set-string",
    "--set-json",
    "--set-file",
    "--set-literal",
    "--name-template",
    "--output-dir",
    "--post-renderer",
    "--post-renderer-plugin",
    "--post-renderer-args",
    "--kube-version",
    "--api-versions",
    "-a",
    "--show-only",
    "-s",
    "--dir",
  ]);
  const retained: string[] = [];
  const kubeAsGroups = (process.env.HELM_KUBEASGROUPS ?? "").split(",").filter(Boolean);
  const envKubeAsGroups = [...rootKubeAsGroups];
  let hasKubeAsGroupFlag = false;
  let hasEnvKubeAsGroupFlag = false;
  let kubeConfig: string | undefined;
  let positionalOnly = false;
  let commandValueIsNext = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (commandValueIsNext) {
      retained.push(argument);
      commandValueIsNext = false;
      continue;
    }
    if (argument === "--") {
      positionalOnly = true;
      if (index < args.length - 1) retained.push(argument);
      continue;
    }
    if (positionalOnly) {
      retained.push(argument);
      continue;
    }
    const equalsIndex = argument.indexOf("=");
    const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    const inlineValue = equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
    const stringEnvironmentFlag = stringEnvironmentFlags[flag];
    if (stringEnvironmentFlag !== undefined) {
      const value = inlineValue ?? args[index + 1];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      if ((flag === "--color" || flag === "--colour") && !["never", "auto", "always"].includes(value)) {
        throw new Error(`invalid color mode ${JSON.stringify(value)}: must be one of: never, auto, always`);
      }
      let normalizedValue = value;
      if (flag === "--burst-limit") normalizedValue = formatGoIntegerFlagValue(value, flag);
      if (flag === "--qps") normalizedValue = String(parseGoFloat32Flag(value, flag));
      process.env[stringEnvironmentFlag] = normalizedValue;
      if (flag === "--kubeconfig") kubeConfig = value;
      if (inlineValue === undefined) index += 1;
      continue;
    }
    if (flag === "--kube-as-group") {
      const value = inlineValue ?? args[index + 1];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      if (command === "env") {
        envKubeAsGroups.push(value);
        hasEnvKubeAsGroupFlag = true;
        if (inlineValue === undefined) index += 1;
        continue;
      }
      kubeAsGroups.push(value);
      hasKubeAsGroupFlag = true;
      if (inlineValue === undefined) index += 1;
      continue;
    }
    const booleanEnvironmentFlag = booleanEnvironmentFlags[flag];
    if (booleanEnvironmentFlag !== undefined) {
      const value = inlineValue === undefined ? true : parseEnvironmentBooleanFlag(inlineValue, flag);
      process.env[booleanEnvironmentFlag] = value ? "true" : "false";
      continue;
    }
    retained.push(argument);
    commandValueIsNext = inlineValue === undefined && commandValueFlags.has(flag) &&
      (flag !== "--server-side" || command === "upgrade" || command === "rollback");
  }
  if (hasKubeAsGroupFlag) process.env.HELM_KUBEASGROUPS = kubeAsGroups.join(",");
  if (hasEnvKubeAsGroupFlag) process.env.HELM_KUBEASGROUPS = [...envKubeAsGroups, ...envKubeAsGroups].join(",");
  return { commandArgs: retained, ...(kubeConfig === undefined ? {} : { kubeConfig }) };
}

function parseGoFloat32Flag(value: string, flag: string): number {
  try {
    return parseGoFloat32(value);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("strconv.ParseFloat: parsing ")) throw error;
    throw new Error(`invalid argument ${JSON.stringify(value)} for ${JSON.stringify(flag)} flag: ${error.message}`);
  }
}

function parseVersionArguments(args: readonly string[]): { readonly short: boolean; readonly template?: string } {
  let short = false;
  let template: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (argument === "--" && index === args.length - 1) break;
    else if (argument === "--") throw new Error('"helm version" accepts no arguments\n\nUsage:  helm version [flags]');
    else if (argument === "--short") short = true;
    else if (argument === "--template") {
      template = args[index + 1];
      if (template === undefined) throw new Error("flag needs an argument: --template");
      index += 1;
    } else if (argument.startsWith("--template=")) template = argument.slice("--template=".length);
    else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else throw new Error('"helm version" accepts no arguments\n\nUsage:  helm version [flags]');
  }
  return { short, ...(template === undefined ? {} : { template }) };
}

function parseEnvironmentArguments(args: readonly string[]): { key?: string; options: HelmEnvironmentOptions } {
  const options: MutableEnvironmentOptions = {};
  const keys: string[] = [];
  const kubeAsGroupFlags: string[] = [];
  const stringFlags: Readonly<Record<string, keyof HelmEnvironmentOptions>> = {
    "--namespace": "namespace",
    "-n": "namespace",
    "--kubeconfig": "kubeConfig",
    "--kube-context": "kubeContext",
    "--kube-token": "kubeToken",
    "--kube-as-user": "kubeAsUser",
    "--kube-apiserver": "kubeApiServer",
    "--kube-ca-file": "kubeCaFile",
    "--kube-tls-server-name": "kubeTlsServerName",
    "--registry-config": "registryConfig",
    "--repository-config": "repositoryConfig",
    "--repository-cache": "repositoryCache",
    "--content-cache": "contentCache",
  };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (!argument.startsWith("-")) {
      keys.push(argument);
      continue;
    }

    const equalsIndex = argument.indexOf("=");
    const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    const inlineValue = equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const value = args[index + 1];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      index += 1;
      return value;
    };

    const optionName = stringFlags[flag];
    if (optionName !== undefined) {
      const value = takeValue();
      (options as Record<string, string>)[optionName] = value;
    } else if (flag === "--kube-as-group") {
      const value = takeValue();
      kubeAsGroupFlags.push(value);
    } else if (flag === "--debug" || flag === "--kube-insecure-skip-tls-verify") {
      const value = inlineValue === undefined ? true : parseEnvironmentBooleanFlag(inlineValue, flag);
      if (flag === "--debug") options.debug = value;
      else options.kubeInsecureSkipTlsVerify = value;
    } else if (flag === "--burst-limit" || flag === "--qps") {
      const value = takeValue();
      if (flag === "--burst-limit") options.burstLimit = parseGoIntegerFlag(value, flag);
      else options.qps = parseGoFloat32Flag(value, flag);
    } else if (flag === "--color" || flag === "--colour") {
      takeValue();
    } else {
      throw new Error(`unknown flag: ${flag}`);
    }
  }
  if (kubeAsGroupFlags.length > 0) options.kubeAsGroups = [...kubeAsGroupFlags, ...kubeAsGroupFlags];
  if (keys.length > 1) throw new Error('"helm env" accepts at most 1 argument\n\nUsage:  helm env [flags]');
  const key = keys[0];
  return key === undefined ? { options } : { key, options };
}

function parseEnvironmentBooleanFlag(value: string, flag: string): boolean {
  if (["1", "t", "T", "TRUE", "true", "True"].includes(value)) return true;
  if (["0", "f", "F", "FALSE", "false", "False"].includes(value)) return false;
  throw new Error(`invalid argument ${JSON.stringify(value)} for ${JSON.stringify(flag)} flag: strconv.ParseBool: parsing ${JSON.stringify(value)}: invalid syntax`);
}

function envHelpText(): string {
  const environment = getHelmEnvironment();
  return `
Env prints out all the environment information in use by Helm.

Usage:
  helm env [flags]

Flags:
  -h, --help   help for env

Global Flags:
      --burst-limit int                 client-side default throttling limit (default ${environment.HELM_BURST_LIMIT})
      --color string                    use colored output (never, auto, always) (default "never")
      --colour string                   use colored output (never, auto, always) (default "never")
      --content-cache string            path to the directory containing cached content (e.g. charts) (default ${JSON.stringify(environment.HELM_CONTENT_CACHE)})
      --debug                           enable verbose output
      --kube-apiserver string           the address and the port for the Kubernetes API server
      --kube-as-group stringArray       group to impersonate for the operation, this flag can be repeated to specify multiple groups.
      --kube-as-user string             username to impersonate for the operation
      --kube-ca-file string             the certificate authority file for the Kubernetes API server connection
      --kube-context string             name of the kubeconfig context to use
      --kube-insecure-skip-tls-verify   if true, the Kubernetes API server's certificate will not be checked for validity. This will make your HTTPS connections insecure
      --kube-tls-server-name string     server name to use for Kubernetes API server certificate validation. If it is not provided, the hostname used to contact the server is used
      --kube-token string               bearer token used for authentication
      --kubeconfig string               path to the kubeconfig file
  -n, --namespace string                namespace scope for this request
      --qps float32                     queries per second used when communicating with the Kubernetes API, not including bursting
      --registry-config string          path to the registry config file (default ${JSON.stringify(environment.HELM_REGISTRY_CONFIG)})
      --repository-cache string         path to the directory containing cached repository indexes (default ${JSON.stringify(environment.HELM_REPOSITORY_CACHE)})
      --repository-config string        path to the file containing repository names and URLs (default ${JSON.stringify(environment.HELM_REPOSITORY_CONFIG)})
`;
}

type MutableListReleasesOptions = { -readonly [Key in keyof ListReleasesOptions]?: ListReleasesOptions[Key] };

function parseListArguments(args: readonly string[]): ListReleasesOptions {
  const options: MutableListReleasesOptions = {};
  const positionals: string[] = [];
  const kubeAsGroups: string[] = [];
  const environmentOnlyStringFlags = new Set(["--registry-config", "--repository-config", "--repository-cache", "--content-cache"]);
  const stringFlags: Readonly<Record<string, keyof ListReleasesOptions>> = {
    "--namespace": "namespace",
    "-n": "namespace",
    "--kubeconfig": "kubeConfig",
    "--kube-context": "kubeContext",
    "--kube-apiserver": "kubeApiServer",
    "--kube-token": "kubeToken",
    "--kube-as-user": "kubeAsUser",
    "--kube-ca-file": "kubeCaFile",
    "--kube-tls-server-name": "kubeTlsServerName",
    "--filter": "filter",
    "-f": "filter",
    "--selector": "selector",
    "-l": "selector",
    "--output": "output",
    "-o": "output",
    "--time-format": "timeFormat",
  };
  const booleanFlags: Readonly<Record<string, keyof ListReleasesOptions>> = {
    "--all-namespaces": "allNamespaces",
    "-A": "allNamespaces",
    "--date": "byDate",
    "-d": "byDate",
    "--reverse": "reverse",
    "-r": "reverse",
    "--uninstalled": "uninstalled",
    "--superseded": "superseded",
    "--uninstalling": "uninstalling",
    "--deployed": "deployed",
    "--failed": "failed",
    "--pending": "pending",
    "--short": "short",
    "-q": "short",
    "--no-headers": "noHeaders",
    "--kube-insecure-skip-tls-verify": "kubeInsecureSkipTlsVerify",
  };

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (!argument.startsWith("-")) {
      positionals.push(argument);
      continue;
    }
    const equalsIndex = argument.indexOf("=");
    const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    const inlineValue = equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const value = args[index + 1];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      index += 1;
      return value;
    };

    const stringOption = stringFlags[flag];
    if (stringOption !== undefined) {
      (options as Record<string, string>)[stringOption] = takeValue();
      continue;
    }
    if (environmentOnlyStringFlags.has(flag)) {
      takeValue();
      continue;
    }
    const booleanOption = booleanFlags[flag];
    if (booleanOption !== undefined) {
      const value = inlineValue === undefined ? true : parseEnvironmentBooleanFlag(inlineValue, flag);
      (options as Record<string, boolean>)[booleanOption] = value;
      continue;
    }
    if (flag === "--max" || flag === "-m" || flag === "--offset") {
      const value = takeValue();
      if (!/^[+-]?\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(`invalid argument ${JSON.stringify(value)} for ${JSON.stringify(flag)} flag`);
      if (flag === "--offset") options.offset = Number(value);
      else options.max = Number(value);
      continue;
    }
    if (flag === "--kube-as-group") {
      kubeAsGroups.push(takeValue());
      continue;
    }
    if (flag === "--color" || flag === "--colour") {
      const value = takeValue();
      if (!["never", "auto", "always"].includes(value)) throw new Error(`invalid color mode ${JSON.stringify(value)}: must be one of: never, auto, always`);
      options.colorMode = value as "never" | "auto" | "always";
      continue;
    }
    if (flag === "--burst-limit" || flag === "--qps") {
      const value = takeValue();
      if (flag === "--burst-limit") parseGoIntegerFlag(value, flag);
      else parseGoFloat32Flag(value, flag);
      continue;
    }
    if (flag === "--debug") {
      if (inlineValue !== undefined) parseEnvironmentBooleanFlag(inlineValue, flag);
      continue;
    }
    throw new Error(`unknown flag: ${flag}`);
  }
  if (kubeAsGroups.length > 0) options.kubeAsGroups = kubeAsGroups;
  if (positionals.length > 0) throw new Error('"helm list" accepts no arguments');
  if (options.output !== undefined && !["table", "json", "yaml"].includes(options.output)) {
    throw new Error(`invalid argument ${JSON.stringify(options.output)} for "-o, --output" flag: invalid format type`);
  }
  return options;
}

function listHelpText(): string {
  const environment = getHelmEnvironment();
  const colorMode = process.env.NO_COLOR ? "never" : ["never", "auto", "always"].includes(process.env.HELM_COLOR?.toLowerCase() ?? "") ? process.env.HELM_COLOR?.toLowerCase() : "auto";
  return `This command lists all of the releases for a specified namespace (uses current namespace context if namespace not specified).

By default, it lists all releases in any status. Individual status filters such as '--deployed', '--failed', '--pending', '--uninstalled', '--superseded', and '--uninstalling' can be combined to show selected states.

By default, items are sorted alphabetically. Use the '-d' flag to sort by release date.

The '--filter' flag accepts a Perl-compatible regular expression applied to release names.

When no releases match, table output includes headers. Use '--short' or '--no-headers' for compact output.

By default, up to 256 items may be returned. Set '--max' to 0 or a negative value to return all results. Pair '--max' with '--offset' to page through the sorted list.

Usage:
  helm list [flags]

Aliases:
  list, ls

Flags:
  -A, --all-namespaces       list releases across all namespaces
  -d, --date                 sort by release date
      --deployed             show deployed releases
      --failed               show failed releases
  -f, --filter string        a regular expression (Perl compatible). Matching release names are included in the results
  -h, --help                 help for list
  -m, --max int              maximum number of releases to fetch (default 256)
      --no-headers           don't print headers when using the default output format
      --offset int           next release index in the list, used to offset from start value
  -o, --output format        prints the output in the specified format. Allowed values: table, json, yaml (default table)
      --pending              show pending releases
  -r, --reverse              reverse the sort order
  -l, --selector string      selector (label query) to filter releases. Works with secret and configmap storage backends
  -q, --short                output short (quiet) listing format
      --superseded           show superseded releases
      --time-format string   format time using a Go time layout, for example "2006-01-02 15:04:05Z0700"
      --uninstalled          show uninstalled releases (if 'helm uninstall --keep-history' was used)
      --uninstalling         show releases that are being uninstalled

Global Flags:
      --burst-limit int                 client-side default throttling limit (default ${environment.HELM_BURST_LIMIT})
      --color string                    use colored output (never, auto, always) (default ${JSON.stringify(colorMode)})
      --colour string                   use colored output (never, auto, always) (default ${JSON.stringify(colorMode)})
      --content-cache string            path to the directory containing cached content (e.g. charts) (default ${JSON.stringify(environment.HELM_CONTENT_CACHE)})
      --debug                           enable verbose output
      --kube-apiserver string           the address and the port for the Kubernetes API server
      --kube-as-group stringArray       group to impersonate for the operation, this flag can be repeated to specify multiple groups
      --kube-as-user string             username to impersonate for the operation
      --kube-ca-file string             the certificate authority file for the Kubernetes API server connection
      --kube-context string             name of the kubeconfig context to use
      --kube-insecure-skip-tls-verify   if true, the Kubernetes API server's certificate will not be checked for validity. This makes the connection insecure
      --kube-tls-server-name string     server name to use for Kubernetes API server certificate validation. If not provided, the contacted server hostname is used
      --kube-token string               bearer token used for authentication
      --kubeconfig string               path to the kubeconfig file
  -n, --namespace string                namespace scope for this request
      --qps float32                     queries per second used when communicating with the Kubernetes API, not including bursting
      --registry-config string          path to the registry config file (default ${JSON.stringify(environment.HELM_REGISTRY_CONFIG)})
      --repository-cache string         path to the directory containing cached repository indexes (default ${JSON.stringify(environment.HELM_REPOSITORY_CACHE)})
      --repository-config string        path to the file containing repository names and URLs (default ${JSON.stringify(environment.HELM_REPOSITORY_CONFIG)})
`;
}

interface ReleaseCommandOptions extends HelmReleaseStorageOptions {
  readonly releaseName: string;
  readonly max?: number;
  readonly revision?: number;
  readonly showRollbackRevision?: boolean;
  readonly allValues?: boolean;
  readonly template?: string;
  readonly output?: "table" | "json" | "yaml";
  readonly colorMode?: "never" | "auto" | "always";
}

type MutableReleaseCommandOptions = { -readonly [Key in keyof ReleaseCommandOptions]?: ReleaseCommandOptions[Key] };

interface ReleaseCommandCapabilities {
  readonly max?: boolean;
  readonly revision?: boolean;
  readonly showRollbackRevision?: boolean;
  readonly allValues?: boolean;
  readonly template?: boolean;
  readonly output?: boolean;
}

type GetSubcommand = "all" | "values" | "manifest" | "notes" | "hooks" | "metadata";

interface GetCommandOptions extends GetReleaseOptions, Pick<ReleaseCommandOptions, "allValues" | "template" | "output"> {}

function parseHistoryArguments(args: readonly string[]): ReleaseHistoryOptions {
  return parseReleaseCommandArguments(args, { max: true, showRollbackRevision: true, output: true }, {
    command: "helm history",
    usage: "helm history RELEASE_NAME [flags]",
    count: 1,
  }) as ReleaseHistoryOptions;
}

function parseStatusArguments(args: readonly string[]): ReleaseStatusOptions {
  return parseReleaseCommandArguments(args, { revision: true, output: true }, {
    command: "helm status",
    usage: "helm status RELEASE_NAME [flags]",
    count: 1,
  }) as ReleaseStatusOptions;
}

interface InstallCommandOptions extends InstallChartOptions {
  readonly chartPath: string;
  readonly postRendererPlugin?: string;
  readonly postRendererArgs?: readonly string[];
  readonly repositoryUrl?: string;
  readonly repositoryConfig?: string;
  readonly repositoryCache?: string;
  readonly registryConfig?: string;
  readonly version?: string;
  readonly devel?: boolean;
  readonly username?: string;
  readonly password?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly passCredentialsAll?: boolean;
  readonly plainHttp?: boolean;
  readonly verify?: boolean;
  readonly keyringPath?: string;
  readonly dependencyUpdate?: boolean;
}

interface UpgradeCommandOptions extends Omit<InstallCommandOptions, "releaseName" | "serverSideApply"> {
  readonly releaseName: string;
  readonly serverSideApply: boolean | "auto";
  readonly installIfMissing: boolean;
  readonly reuseValues: boolean;
  readonly resetValues: boolean;
  readonly resetThenReuseValues: boolean;
  readonly cleanupOnFail: boolean;
  readonly forceReplace: boolean;
  readonly historyMax: number;
  readonly output: "table" | "json" | "yaml";
}

interface UninstallCommandOptions extends Omit<UninstallReleaseOptions, "releaseName"> {
  readonly releaseNames: readonly string[];
}

async function parseInstallArguments(args: readonly string[], command: "install" | "upgrade" = "install"): Promise<InstallCommandOptions> {
  const templateArguments: string[] = [];
  const kubeAsGroups: string[] = [];
  const options: { -readonly [Key in keyof Omit<InstallCommandOptions, "chartPath">]?: InstallCommandOptions[Key] } = { serverSideApply: true };
  let generateName = false;
  let dryRunSpecified = false;
  let dryRunValue: string | undefined;
  let positionalOnly = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (positionalOnly) {
      templateArguments.push(argument);
      continue;
    }
    if (argument === "--") {
      positionalOnly = true;
      templateArguments.push(argument);
      continue;
    }
    const equalsIndex = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    const inlineValue = equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = args[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };

    if (flag === "--generate-name" || flag === "-g") generateName = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--dry-run") {
      dryRunSpecified = true;
      dryRunValue = inlineValue;
    }
    else if (flag === "--server-side") options.serverSideApply = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--force-replace" || flag === "--force") options.forceReplace = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--force-conflicts") options.forceConflicts = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--take-ownership") options.takeOwnership = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--replace") options.replace = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--create-namespace") options.createNamespace = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--skip-crds") options.skipCrds = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--skip-schema-validation") options.skipSchemaValidation = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--disable-openapi-validation") options.disableOpenApiValidation = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--hide-secret") options.hideSecret = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--hide-notes") options.hideNotes = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--rollback-on-failure") options.rollbackOnFailure = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--dependency-update") options.dependencyUpdate = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--no-hooks") options.disableHooks = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--wait") options.wait = parseHelmWaitSetting(flag, inlineValue);
    else if (flag === "--wait-for-jobs") options.waitForJobs = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--description") options.description = takeValue();
    else if (flag === "--timeout") options.timeoutMs = parseGoDuration(takeValue(), flag);
    else if (flag === "--repo") options.repositoryUrl = takeValue();
    else if (flag === "--repository-config") options.repositoryConfig = takeValue();
    else if (flag === "--repository-cache") options.repositoryCache = takeValue();
    else if (flag === "--registry-config") options.registryConfig = takeValue();
    else if (flag === "--version") options.version = takeValue();
    else if (flag === "--devel") options.devel = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--username" || flag === "-u") options.username = takeValue();
    else if (flag === "--password" || flag === "-p") options.password = takeValue();
    else if (flag === "--cert-file") options.certFile = takeValue();
    else if (flag === "--key-file") options.keyFile = takeValue();
    else if (flag === "--ca-file") options.caFile = takeValue();
    else if (flag === "--insecure-skip-tls-verify") options.insecureSkipTlsVerify = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--pass-credentials-all" || flag === "--pass-credentials") options.passCredentialsAll = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--output" || flag === "-o") {
      options.output = parseHelmOutputFormat(takeValue());
    }
    else if (flag === "--plain-http") options.plainHttp = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--verify") options.verify = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--keyring") options.keyringPath = takeValue();
    else if (flag === "--labels" || flag === "-l") options.labels = { ...(options.labels ?? {}), ...parseReleaseLabels(takeValue()) };
    else if (flag === "--kubeconfig") options.kubeConfig = takeValue();
    else if (flag === "--kube-context") options.kubeContext = takeValue();
    else if (flag === "--kube-apiserver") options.kubeApiServer = takeValue();
    else if (flag === "--kube-token") options.kubeToken = takeValue();
    else if (flag === "--kube-as-user") options.kubeAsUser = takeValue();
    else if (flag === "--kube-as-group") kubeAsGroups.push(takeValue());
    else if (flag === "--kube-ca-file") options.kubeCaFile = takeValue();
    else if (flag === "--kube-insecure-skip-tls-verify") options.kubeInsecureSkipTlsVerify = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--kube-tls-server-name") options.kubeTlsServerName = takeValue();
    else if (flag === "--color" || flag === "--colour") options.colorMode = parseColorMode(takeValue());
    else templateArguments.push(argument);
  }

  const template = await parseTemplateArguments(templateArguments, true);
  if (command === "upgrade") {
    requireCommandArgumentCount(template.positionals.length, "helm upgrade", "helm upgrade [RELEASE] [CHART] [flags]", 2);
  } else {
    requireCommandArgumentCount(template.positionals.length, "helm install", "helm install [NAME] [CHART] [flags]", 1, true);
  }
  if (command === "install" && template.positionals.length > 2) {
    throw new Error(`INSTALLATION FAILED: expected at most two arguments, unexpected arguments: ${template.positionals.slice(2).join(", ")}`);
  }
  if (template.positionals.length === 2 && (generateName || template.nameTemplate)) {
    throw new Error(`INSTALLATION FAILED: ${generateName ? "cannot set --generate-name and also specify a name" : "cannot set --name-template and also specify a name"}`);
  }
  if (template.positionals.length === 1 && !generateName && !template.nameTemplate) {
    throw new Error("INSTALLATION FAILED: must either provide a name or specify --generate-name");
  }
  if (options.forceReplace && options.forceConflicts) throw new Error("INSTALLATION FAILED: cannot use --force-replace and --force-conflicts together");
  if (dryRunSpecified) options.dryRun = parseDryRunValue(dryRunValue);
  return {
    ...options,
    ...(template.positionals.length === 2 ? { releaseName: template.positionals[0] } : {}),
    ...(template.nameTemplate === undefined ? {} : { nameTemplate: template.nameTemplate }),
    generateName,
    chartPath: template.positionals.length === 2 ? template.positionals[1] ?? "" : template.positionals[0] ?? "",
    ...(template.namespace === undefined ? {} : { namespace: template.namespace }),
    ...(template.kubeVersion === undefined ? {} : { kubeVersion: template.kubeVersion }),
    values: template.values,
    enableDNS: template.enableDNS,
    ...(template.postRendererPlugin === undefined ? {} : { postRendererPlugin: template.postRendererPlugin }),
    postRendererArgs: template.postRendererArgs,
    renderSubchartNotes: template.renderSubchartNotes,
    ...(kubeAsGroups.length === 0 ? {} : { kubeAsGroups }),
    disableHooks: options.disableHooks ?? template.noHooks,
  };
}

async function parseUpgradeArguments(args: readonly string[]): Promise<UpgradeCommandOptions> {
  const installArguments: string[] = [];
  let installIfMissing = false;
  let reuseValues = false;
  let resetValues = false;
  let resetThenReuseValues = false;
  let cleanupOnFail = false;
  let rollbackOnFailure = false;
  let forceReplace = false;
  let historyMax = Number(getHelmEnvironment().HELM_MAX_HISTORY ?? "10");
  let output: "table" | "json" | "yaml" = "table";
  let serverSideApply: boolean | "auto" = "auto";
  let positionalOnly = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (positionalOnly) {
      installArguments.push(argument);
      continue;
    }
    if (argument === "--") {
      positionalOnly = true;
      installArguments.push(argument);
      continue;
    }
    const equalsIndex = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    const inlineValue = equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = args[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };
    if (flag === "--install" || flag === "-i") installIfMissing = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--reuse-values") reuseValues = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--reset-values") resetValues = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--reset-then-reuse-values") resetThenReuseValues = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--cleanup-on-fail") cleanupOnFail = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--rollback-on-failure" || flag === "--atomic") rollbackOnFailure = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--force-replace" || flag === "--force") forceReplace = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--history-max") historyMax = parseGoIntegerFlag(takeValue(), flag);
    else if (flag === "--server-side") {
      const value = takeValue();
      if (value !== "true" && value !== "false" && value !== "auto") throw new Error(`invalid value ${JSON.stringify(value)} for --server-side. Use true, false, or auto`);
      serverSideApply = value === "auto" ? "auto" : value === "true";
    } else if (flag === "--output" || flag === "-o") {
      output = parseHelmOutputFormat(takeValue());
    } else installArguments.push(argument);
  }
  const parsed = await parseInstallArguments(installArguments, "upgrade");
  if (parsed.releaseName === undefined) throw new Error("upgrade requires a release name and chart path");
  if (parsed.generateName || parsed.nameTemplate) throw new Error("upgrade requires an explicit release name");
  return {
    ...parsed,
    releaseName: parsed.releaseName,
    serverSideApply,
    installIfMissing,
    reuseValues,
    resetValues,
    resetThenReuseValues,
    cleanupOnFail,
    rollbackOnFailure,
    forceReplace,
    historyMax,
    output,
  };
}

function parseRollbackArguments(args: readonly string[]): RollbackReleaseOptions {
  const positionals: string[] = [];
  const globalArguments: string[] = [];
  const globalValueFlags = new Set([
    "--namespace", "-n", "--kubeconfig", "--kube-context", "--kube-apiserver", "--kube-token", "--kube-as-user",
    "--kube-as-group", "--kube-ca-file", "--kube-tls-server-name", "--registry-config", "--repository-config",
    "--repository-cache", "--content-cache", "--burst-limit", "--qps", "--color", "--colour",
  ]);
  let description: string | undefined;
  let dryRunValue: string | undefined;
  let dryRunSpecified = false;
  let disableHooks = false;
  let wait: HelmWaitSetting | undefined;
  let waitForJobs = false;
  let cleanupOnFail = false;
  let forceReplace = false;
  let forceConflicts = false;
  let historyMax = Number(getHelmEnvironment().HELM_MAX_HISTORY ?? "10");
  let timeoutMs: number | undefined;
  let serverSideApply: boolean | "auto" = "auto";
  let positionalOnly = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (positionalOnly) {
      positionals.push(argument);
      continue;
    }
    if (argument === "--") {
      positionalOnly = true;
      continue;
    }
    if (!argument.startsWith("-") || /^-\d+$/u.test(argument)) {
      positionals.push(argument);
      continue;
    }
    const equalsIndex = argument.indexOf("=");
    const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    const inlineValue = equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = args[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };
    if (flag === "--description") description = takeValue();
    else if (flag === "--dry-run") {
      dryRunSpecified = true;
      dryRunValue = inlineValue;
    }
    else if (flag === "--no-hooks") disableHooks = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--wait") wait = parseHelmWaitSetting(flag, inlineValue);
    else if (flag === "--wait-for-jobs") waitForJobs = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--cleanup-on-fail") cleanupOnFail = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--force-replace" || flag === "--force") forceReplace = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--force-conflicts") forceConflicts = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--history-max") {
      const value = Number(takeValue());
      if (!Number.isSafeInteger(value) || value < 0) throw new Error("history maximum must be a non-negative integer");
      historyMax = value;
    } else if (flag === "--timeout") timeoutMs = parseGoDuration(takeValue(), flag);
    else if (flag === "--server-side") {
      const value = takeValue();
      if (value !== "true" && value !== "false" && value !== "auto") throw new Error(`invalid value ${JSON.stringify(value)} for --server-side. Use true, false, or auto`);
      serverSideApply = value === "auto" ? "auto" : value === "true";
    } else if (globalValueFlags.has(flag)) {
      globalArguments.push(argument);
      if (inlineValue === undefined) globalArguments.push(takeValue());
    } else if (flag === "--kube-insecure-skip-tls-verify" || flag === "--debug") globalArguments.push(argument);
    else throw new Error(`unknown flag: ${flag}`);
  }
  requireCommandArgumentCount(positionals.length, "helm rollback", "helm rollback <RELEASE> [REVISION] [flags]", 1, true);
  const revisionText = positionals[1];
  if (revisionText !== undefined && !/^[+-]?\d+$/u.test(revisionText)) {
    throw new Error(`could not convert revision to a number: ${JSON.stringify(revisionText)}`);
  }
  const dryRun = dryRunSpecified ? parseDryRunValue(dryRunValue) : undefined;
  const globalOptions = parseReleaseCommandArguments([positionals[0] ?? "", ...globalArguments], {});
  return {
    ...globalOptions,
    ...(revisionText === undefined ? {} : { revision: Number(revisionText) }),
    ...(description === undefined ? {} : { description }),
    ...(dryRun === undefined ? {} : { dryRun }),
    disableHooks,
    ...(wait === undefined ? {} : { wait }),
    waitForJobs,
    cleanupOnFail,
    forceReplace,
    forceConflicts,
    historyMax,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    serverSideApply,
  };
}

function parseUninstallArguments(args: readonly string[]): UninstallCommandOptions {
  const releaseNames: string[] = [];
  const kubeAsGroups: string[] = [];
  const options: { -readonly [Key in keyof Omit<UninstallCommandOptions, "releaseNames">]?: UninstallCommandOptions[Key] } = {
    cascade: "background",
  };
  let positionalOnly = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (positionalOnly) {
      releaseNames.push(argument);
      continue;
    }
    if (argument === "--") {
      positionalOnly = true;
      continue;
    }
    const equalsIndex = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    const inlineValue = equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = args[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };

    if (flag === "--dry-run") options.dryRun = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--no-hooks") options.disableHooks = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--ignore-not-found") options.ignoreNotFound = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--keep-history") options.keepHistory = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--wait") options.wait = parseHelmWaitSetting(flag, inlineValue);
    else if (flag === "--timeout") options.timeoutMs = parseGoDuration(takeValue(), flag);
    else if (flag === "--description") options.description = takeValue();
    else if (flag === "--cascade") options.cascade = takeValue() as NonNullable<UninstallReleaseOptions["cascade"]>;
    else if (flag === "--namespace" || flag === "-n") options.namespace = takeValue();
    else if (flag === "--kubeconfig") options.kubeConfig = takeValue();
    else if (flag === "--kube-context") options.kubeContext = takeValue();
    else if (flag === "--kube-apiserver") options.kubeApiServer = takeValue();
    else if (flag === "--kube-token") options.kubeToken = takeValue();
    else if (flag === "--kube-as-user") options.kubeAsUser = takeValue();
    else if (flag === "--kube-as-group") kubeAsGroups.push(takeValue());
    else if (flag === "--kube-ca-file") options.kubeCaFile = takeValue();
    else if (flag === "--kube-insecure-skip-tls-verify") options.kubeInsecureSkipTlsVerify = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--kube-tls-server-name") options.kubeTlsServerName = takeValue();
    else if (flag.startsWith("-")) throw new Error(`unknown flag: ${flag}`);
    else releaseNames.push(argument);
  }

  requireCommandArgumentCount(releaseNames.length, "helm uninstall", "helm uninstall RELEASE_NAME [...] [flags]", 1, true);
  if (options.cascade !== "background" && options.cascade !== "foreground" && options.cascade !== "orphan") {
    throw new Error(`invalid cascade value (${options.cascade}). Must be "background", "foreground", or "orphan"`);
  }
  return { ...options, releaseNames, ...(kubeAsGroups.length === 0 ? {} : { kubeAsGroups }) };
}

function parseReleaseTestArguments(args: readonly string[]): ReleaseTestOptions {
  const positionals: string[] = [];
  const filters: string[] = [];
  const kubeAsGroups: string[] = [];
  const options: { -readonly [Key in keyof ReleaseTestOptions]?: ReleaseTestOptions[Key] } = {};
  let positionalOnly = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (positionalOnly) {
      positionals.push(argument);
      continue;
    }
    if (argument === "--") {
      positionalOnly = true;
      continue;
    }
    const equalsIndex = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    const inlineValue = equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = args[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };

    if (flag === "--timeout") options.timeoutMs = parseGoDuration(takeValue(), flag);
    else if (flag === "--logs") options.logs = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--filter") filters.push(...takeValue().split(",").map((entry) => entry.trim()).filter(Boolean));
    else if (flag === "--namespace" || flag === "-n") options.namespace = takeValue();
    else if (flag === "--kubeconfig") options.kubeConfig = takeValue();
    else if (flag === "--kube-context") options.kubeContext = takeValue();
    else if (flag === "--kube-apiserver") options.kubeApiServer = takeValue();
    else if (flag === "--kube-token") options.kubeToken = takeValue();
    else if (flag === "--kube-as-user") options.kubeAsUser = takeValue();
    else if (flag === "--kube-as-group") kubeAsGroups.push(takeValue());
    else if (flag === "--kube-ca-file") options.kubeCaFile = takeValue();
    else if (flag === "--kube-insecure-skip-tls-verify") options.kubeInsecureSkipTlsVerify = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--kube-tls-server-name") options.kubeTlsServerName = takeValue();
    else if (flag.startsWith("-")) throw new Error(`unknown flag: ${flag}`);
    else positionals.push(argument);
  }

  requireCommandArgumentCount(positionals.length, "helm test", "helm test [RELEASE] [flags]", 1);
  const includeHookNames: string[] = [];
  const excludeHookNames: string[] = [];
  for (const filter of filters) {
    const excluding = filter.startsWith("!");
    const expression = excluding ? filter.slice(1) : filter;
    const separator = expression.indexOf("=");
    if (separator <= 0 || expression.slice(0, separator) !== "name") continue;
    const name = expression.slice(separator + 1);
    if (name !== "") (excluding ? excludeHookNames : includeHookNames).push(name);
  }
  return {
    ...options,
    releaseName: positionals[0] ?? "",
    ...(includeHookNames.length === 0 ? {} : { includeHookNames }),
    ...(excludeHookNames.length === 0 ? {} : { excludeHookNames }),
    ...(kubeAsGroups.length === 0 ? {} : { kubeAsGroups }),
  };
}

async function loadInstallChart(options: InstallCommandOptions): Promise<HelmChart> {
  if (await chartPathExists(options.chartPath)) {
    if (options.verify) await verifyChart(options.chartPath, { keyringPath: options.keyringPath ?? defaultKeyringPath() });
    const chart = await loadChart(options.chartPath);
    if (!options.dependencyUpdate || !hasMissingInstallDependencies(chart)) return chart;
    const stats = await lstat(options.chartPath);
    if (stats.isDirectory()) {
      await updateChartDependencies(options.chartPath, installDependencyOptions(options));
      return loadChart(options.chartPath);
    }
    const destination = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-install-dependencies-"));
    try {
      return await updateMaterializedInstallDependencies(chart, destination, options);
    } finally {
      await rm(destination, { recursive: true, force: true });
    }
  }
  if (options.repositoryUrl === undefined && isLocalChartPath(options.chartPath)) {
    throw missingChartPathError(options.chartPath);
  }
  const destination = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-install-chart-"));
  try {
    const archivePath = await pullChart(options.chartPath, {
      contentCacheMode: "read-write",
      destination,
      ...(options.version === undefined ? {} : { version: options.version }),
      ...(options.devel === undefined ? {} : { devel: options.devel }),
      ...(options.repositoryUrl === undefined ? {} : { repositoryUrl: options.repositoryUrl }),
      ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
      ...(options.repositoryCache === undefined ? {} : { repositoryCache: options.repositoryCache }),
      ...(options.registryConfig === undefined ? {} : { registryConfig: options.registryConfig }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.username === undefined ? {} : { username: options.username }),
      ...(options.password === undefined ? {} : { password: options.password }),
      ...(options.certFile === undefined ? {} : { certFile: options.certFile }),
      ...(options.keyFile === undefined ? {} : { keyFile: options.keyFile }),
      ...(options.caFile === undefined ? {} : { caFile: options.caFile }),
      ...(options.insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify: options.insecureSkipTlsVerify }),
      ...(options.passCredentialsAll === undefined ? {} : { passCredentialsAll: options.passCredentialsAll }),
      ...(options.plainHttp === undefined ? {} : { plainHttp: options.plainHttp }),
      ...(options.verify === undefined ? {} : { verify: options.verify }),
      ...(options.keyringPath === undefined ? {} : { keyringPath: options.keyringPath }),
      onMessage: (message) => process.stdout.write(message),
      onWarning: (message) => process.stderr.write(message),
    });
    const chart = await loadChart(archivePath);
    if (!options.dependencyUpdate || !hasMissingInstallDependencies(chart)) return chart;
    return await updateMaterializedInstallDependencies(chart, destination, options);
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
}

function hasMissingInstallDependencies(chart: HelmChart): boolean {
  const declared = Array.isArray(chart.metadata.dependencies) ? chart.metadata.dependencies : [];
  return declared.some((dependency) => {
    if (!dependency || typeof dependency.name !== "string") return false;
    return !chart.dependencies.some((child) => child.metadata.name === dependency.name || child.metadata.name === dependency.alias);
  });
}

function installDependencyOptions(options: ChartReferenceArguments): Parameters<typeof updateChartDependencies>[1] {
  return {
    ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
    ...(options.repositoryCache === undefined ? {} : { repositoryCache: options.repositoryCache }),
    ...(options.registryConfig === undefined ? {} : { registryConfig: options.registryConfig }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.plainHttp === undefined ? {} : { plainHttp: options.plainHttp }),
    ...(options.username === undefined ? {} : { username: options.username }),
    ...(options.password === undefined ? {} : { password: options.password }),
    ...(options.certFile === undefined ? {} : { certFile: options.certFile }),
    ...(options.keyFile === undefined ? {} : { keyFile: options.keyFile }),
    ...(options.caFile === undefined ? {} : { caFile: options.caFile }),
    ...(options.insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify: options.insecureSkipTlsVerify }),
    ...(options.verify === undefined ? {} : { verify: options.verify }),
    ...(options.keyringPath === undefined ? {} : { keyringPath: options.keyringPath }),
    onMessage: (message) => process.stdout.write(message),
  };
}

async function updateMaterializedInstallDependencies(
  chart: HelmChart,
  destination: string,
  options: ChartReferenceArguments,
): Promise<HelmChart> {
  const chartDirectory = path.resolve(destination, "install-chart");
  await mkdir(chartDirectory, { recursive: true });
  for (const [fileName, contents] of chart.raw) {
    const target = path.resolve(chartDirectory, ...fileName.split("/"));
    const relative = path.relative(chartDirectory, target);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`chart file path ${JSON.stringify(fileName)} escapes its install directory`);
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
  await updateChartDependencies(chartDirectory, installDependencyOptions(options));
  return loadChart(chartDirectory);
}

async function chartPathExists(chartPath: string): Promise<boolean> {
  try {
    await lstat(chartPath);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return false;
    throw error;
  }
}

function parseDryRunValue(value: string | undefined, isTemplate = false): "none" | "client" | "server" {
  if (value === undefined) {
    process.stderr.write("level=WARN msg=\"--dry-run is deprecated and should be replaced with '--dry-run=client'\"\n");
    return "client";
  }
  if (value === "client") return "client";
  if (value === "server") return "server";
  if (value === "none") {
    if (isTemplate) throw new Error(`invalid dry-run value (${JSON.stringify(value)}). Must be "server" or "client"`);
    return "none";
  }
  const legacyBoolean = parseHelmBooleanString(value);
  if (legacyBoolean === undefined) {
    throw new Error(`invalid dry-run value (${JSON.stringify(value)}). Must be "none", "server", or "client"`);
  }
  if (isTemplate && !legacyBoolean) {
    throw new Error(`invalid dry-run value (${JSON.stringify(value)}). Must be "server" or "client"`);
  }
  const mode = legacyBoolean ? "client" : "none";
  process.stderr.write(`level=WARN msg=\"boolean '--dry-run=${value}' flag is deprecated and must be replaced with '--dry-run=${mode}'\"\n`);
  return mode;
}

function parseColorMode(value: string): "never" | "auto" | "always" {
  if (value !== "never" && value !== "auto" && value !== "always") {
    throw new Error(`invalid color mode ${JSON.stringify(value)}: must be one of: never, auto, always`);
  }
  return value;
}

function parseHelmOutputFormat(value: string): "table" | "json" | "yaml" {
  if (value !== "table" && value !== "json" && value !== "yaml") {
    throw new Error(`invalid argument ${JSON.stringify(value)} for "-o, --output" flag: invalid format type`);
  }
  return value;
}

function requireCommandArgumentCount(
  actualCount: number,
  command: string,
  usage: string,
  expectedCount: number,
  minimum = false,
): void {
  if (minimum ? actualCount >= expectedCount : actualCount === expectedCount) return;
  const requirement = minimum ? `at least ${expectedCount}` : String(expectedCount);
  const noun = expectedCount === 1 ? "argument" : "arguments";
  throw new Error(`"${command}" requires ${requirement} ${noun}\n\nUsage:  ${usage}`);
}

function requireAtMostCommandArgumentCount(actualCount: number, command: string, usage: string, maximumCount: number): void {
  if (actualCount <= maximumCount) return;
  const noun = maximumCount === 1 ? "argument" : "arguments";
  throw new Error(`"${command}" accepts at most ${maximumCount} ${noun}\n\nUsage:  ${usage}`);
}

function parseReleaseLabels(value: string): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const entry of value.split(",")) {
    const separator = entry.indexOf("=");
    if (separator <= 0) throw new Error(`invalid label value: ${JSON.stringify(entry)}`);
    labels[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return labels;
}

function parseGetArguments(args: readonly string[], subcommand: GetSubcommand): GetCommandOptions {
  const valueOptions = subcommand === "values";
  return parseReleaseCommandArguments(args, {
    revision: true,
    ...(valueOptions ? { allValues: true } : {}),
    ...(subcommand === "all" ? { template: true } : {}),
    ...(valueOptions || subcommand === "metadata" ? { output: true } : {}),
  }, {
    command: `helm get ${subcommand}`,
    usage: `helm get ${subcommand} RELEASE_NAME [flags]`,
    count: 1,
  }) as GetCommandOptions;
}

interface CommandArgumentRequirement {
  readonly command: string;
  readonly usage: string;
  readonly count: number;
  readonly minimum?: boolean;
}

function parseReleaseCommandArguments(
  args: readonly string[],
  capabilities: ReleaseCommandCapabilities,
  argumentRequirement?: CommandArgumentRequirement,
): ReleaseCommandOptions {
  const options: MutableReleaseCommandOptions = {};
  const positionals: string[] = [];
  const kubeAsGroups: string[] = [];
  const environmentOnlyStringFlags = new Set(["--registry-config", "--repository-config", "--repository-cache", "--content-cache"]);
  const stringFlags: Readonly<Record<string, keyof ReleaseCommandOptions>> = {
    "--namespace": "namespace",
    "-n": "namespace",
    "--kubeconfig": "kubeConfig",
    "--kube-context": "kubeContext",
    "--kube-apiserver": "kubeApiServer",
    "--kube-token": "kubeToken",
    "--kube-as-user": "kubeAsUser",
    "--kube-ca-file": "kubeCaFile",
    "--kube-tls-server-name": "kubeTlsServerName",
    ...(capabilities.output ? { "--output": "output", "-o": "output" } : {}),
    ...(capabilities.template ? { "--template": "template" } : {}),
  };

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (!argument.startsWith("-")) {
      positionals.push(argument);
      continue;
    }
    const equalsIndex = argument.indexOf("=");
    const flag = equalsIndex < 0 ? argument : argument.slice(0, equalsIndex);
    const inlineValue = equalsIndex < 0 ? undefined : argument.slice(equalsIndex + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const value = args[index + 1];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      index += 1;
      return value;
    };

    const stringOption = stringFlags[flag];
    if (stringOption !== undefined) {
      (options as Record<string, string>)[stringOption] = takeValue();
      continue;
    }
    if (environmentOnlyStringFlags.has(flag)) {
      takeValue();
      continue;
    }
    if (flag === "--max" && capabilities.max) {
      const value = takeValue();
      options.max = parseGoIntegerFlag(value, flag);
      continue;
    }
    if (flag === "--revision" && capabilities.revision) {
      const value = takeValue();
      options.revision = parseGoIntegerFlag(value, flag);
      continue;
    }
    if (flag === "--kube-as-group") {
      kubeAsGroups.push(takeValue());
      continue;
    }
    if (flag === "--show-rollback-revision" && capabilities.showRollbackRevision) {
      options.showRollbackRevision = inlineValue === undefined ? true : parseEnvironmentBooleanFlag(inlineValue, flag);
      continue;
    }
    if ((flag === "--all" || flag === "-a") && capabilities.allValues) {
      options.allValues = inlineValue === undefined ? true : parseEnvironmentBooleanFlag(inlineValue, flag);
      continue;
    }
    if (flag === "--kube-insecure-skip-tls-verify") {
      options.kubeInsecureSkipTlsVerify = inlineValue === undefined ? true : parseEnvironmentBooleanFlag(inlineValue, flag);
      continue;
    }
    if (flag === "--color" || flag === "--colour") {
      const value = takeValue();
      if (!["never", "auto", "always"].includes(value)) throw new Error(`invalid color mode ${JSON.stringify(value)}: must be one of: never, auto, always`);
      options.colorMode = value as "never" | "auto" | "always";
      continue;
    }
    if (flag === "--burst-limit" || flag === "--qps") {
      const value = takeValue();
      if (flag === "--burst-limit") parseGoIntegerFlag(value, flag);
      else parseGoFloat32Flag(value, flag);
      continue;
    }
    if (flag === "--debug") {
      if (inlineValue !== undefined) parseEnvironmentBooleanFlag(inlineValue, flag);
      continue;
    }
    throw new Error(`unknown flag: ${flag}`);
  }

  if (kubeAsGroups.length > 0) options.kubeAsGroups = kubeAsGroups;
  if (argumentRequirement) {
    requireCommandArgumentCount(positionals.length, argumentRequirement.command, argumentRequirement.usage, argumentRequirement.count, argumentRequirement.minimum);
  } else if (positionals.length !== 1) {
    throw new Error(`accepts 1 arg(s), received ${positionals.length}`);
  }
  if (options.output !== undefined) options.output = parseHelmOutputFormat(options.output);
  return { ...options, releaseName: positionals[0] ?? "" };
}

function historyHelpText(): string {
  const environment = getHelmEnvironment();
  return `History prints historical revisions for a given release.

A default maximum of 256 revisions will be returned. Setting '--max' configures the maximum length of the revision list returned.

Use '--show-rollback-revision' to include a column showing the revision that was rolled back to.

Usage:
  helm history RELEASE_NAME [flags]

Aliases:
  history, hist

Flags:
      --max int                       maximum number of revisions to include in history (default 256)
  -o, --output format                 prints the output in the specified format. Allowed values: table, json, yaml (default table)
      --show-rollback-revision        show the rollback revision column in table output
  -h, --help                          help for history

Global Flags:
      --burst-limit int                 client-side default throttling limit (default ${environment.HELM_BURST_LIMIT})
      --color string                    use colored output (never, auto, always) (default "never")
      --colour string                   use colored output (never, auto, always) (default "never")
      --content-cache string            path to the directory containing cached content (e.g. charts) (default ${JSON.stringify(environment.HELM_CONTENT_CACHE)})
      --debug                           enable verbose output
      --kube-apiserver string           the address and the port for the Kubernetes API server
      --kube-as-group stringArray       group to impersonate for the operation, this flag can be repeated to specify multiple groups.
      --kube-as-user string             username to impersonate for the operation
      --kube-ca-file string             the certificate authority file for the Kubernetes API server connection
      --kube-context string             name of the kubeconfig context to use
      --kube-insecure-skip-tls-verify   if true, the Kubernetes API server's certificate will not be checked for validity. This will make your HTTPS connections insecure
      --kube-tls-server-name string     server name to use for Kubernetes API server certificate validation
      --kube-token string               bearer token used for authentication
      --kubeconfig string               path to the kubeconfig file
  -n, --namespace string                namespace scope for this request
      --qps float32                     queries per second used when communicating with the Kubernetes API, not including bursting
      --registry-config string          path to the registry config file (default ${JSON.stringify(environment.HELM_REGISTRY_CONFIG)})
      --repository-cache string         path to the directory containing cached repository indexes (default ${JSON.stringify(environment.HELM_REPOSITORY_CACHE)})
      --repository-config string        path to the file containing repository names and URLs (default ${JSON.stringify(environment.HELM_REPOSITORY_CONFIG)})
`;
}

function statusHelpText(): string {
  const historyHelp = historyHelpText();
  const globalFlags = historyHelp.slice(historyHelp.indexOf("Global Flags:"));
  return `This command shows the status of a named release.
The status consists of:
- last deployment time
- k8s namespace in which the release lives
- state of the release (can be: unknown, deployed, uninstalled, superseded, failed, uninstalling, pending-install, pending-upgrade or pending-rollback)
- revision of the release
- description of the release (can be completion message or error message)
- list of resources that this release consists of
- details on last test suite run, if applicable
- additional notes provided by the chart

Usage:
  helm status RELEASE_NAME [flags]

Flags:
  -h, --help           help for status
  -o, --output format  prints the output in the specified format. Allowed values: table, json, yaml (default table)
      --revision int   if set, display the status of the named release with revision

${globalFlags}`;
}

function installHelpText(): string {
  const historyHelp = historyHelpText();
  const globalFlags = historyHelp.slice(historyHelp.indexOf("Global Flags:"));
  return `Install a chart from a directory, archive, repository, or OCI reference.

Usage:
  helm install [NAME] CHART [flags]

Flags:
      --ca-file string          verify HTTPS chart sources with this CA bundle
      --cert-file string        identify the chart source client using this certificate
      --create-namespace       create the release namespace if it is missing
      --description string     add a custom release description
      --dependency-update      update dependencies when chart dependencies are missing
      --devel                  use development versions when selecting from a repository
      --disable-openapi-validation skip Kubernetes OpenAPI preflight validation
      --dry-run string         simulate the operation using client or server mode (default none)
      --enable-dns             enable DNS lookups when rendering templates
      --force-replace          replace existing resources during install
      --insecure-skip-tls-verify skip TLS certificate checks for chart sources
      --key-file string        identify the chart source client using this key
  -o, --output format          print table, json, or yaml output (default table)
      --rollback-on-failure    if set, Helm will rollback (uninstall) the installation upon failure. The --wait flag will be default to "watcher" if --rollback-on-failure is set
  -g, --generate-name          generate the release name from the chart path
  -l, --labels stringToString  add labels to release metadata
      --hide-notes             omit rendered chart notes from install output
      --name-template string   render the release name from a template
      --no-hooks               skip chart hook execution
      --pass-credentials-all   forward chart credentials across repositories
      --post-renderer string          run an installed postrenderer plugin
      --post-renderer-args string     pass an argument to the postrenderer plugin (can specify multiple)
      --post-renderer-plugin string   alias for --post-renderer
      --render-subchart-notes         render notes from enabled subcharts
      --hide-secret            suppress rendered Secret manifests during dry runs
      --repo string            chart repository URL for this request
      --replace                reuse a name held by a failed or uninstalled release
      --server-side            apply objects through server-side apply (default true)
      --skip-crds              skip CRDs in the chart crds directory
      --skip-schema-validation skip values.schema.json validation
      --take-ownership         take ownership of matching existing resources
      --force-conflicts        overwrite server-side apply field conflicts
      --timeout duration       time to wait for individual Kubernetes operations (default 5m)
      --wait WaitStrategy[=watcher] wait until resources are ready (up to --timeout). Use '--wait' alone for 'watcher' strategy, or specify one of: 'watcher', 'hookOnly', 'legacy'. Default when flag is omitted: 'hookOnly'. (default hookOnly)
      --wait-for-jobs          if set and --wait enabled, wait until all Jobs have completed before marking the release successful. Waits for up to --timeout
      --username string        chart repository username
      --password string        chart repository password
      --plain-http             use HTTP for chart sources
      --version string         chart version constraint
      --verify                 verify the chart with its provenance file
      --keyring string         public keyring used for chart verification
  -f, --values stringArray     specify values in a YAML file
      --set string             set values on the command line
      --set-json string        set JSON values on the command line
      --set-string string      set string values on the command line
      --set-file string        set values from files
      --set-literal string     set literal string values on the command line
  -h, --help                   help for install

${globalFlags}`;
}

function upgradeHelpText(): string {
  const historyHelp = historyHelpText();
  const globalFlags = historyHelp.slice(historyHelp.indexOf("Global Flags:"));
  return `Upgrade a release to a new chart version.

Usage:
  helm upgrade [RELEASE] [CHART] [flags]

Flags:
      --ca-file string              verify HTTPS chart sources with this CA bundle
      --cert-file string            identify the chart source client using this certificate
      --cleanup-on-fail           delete newly created resources if the upgrade fails
      --create-namespace          create the release namespace when installing a missing release
      --description string        add a custom release description
      --dependency-update         update dependencies when chart dependencies are missing
      --devel                     use development versions when selecting from a repository
      --disable-openapi-validation skip Kubernetes OpenAPI preflight validation
      --dry-run string            simulate the operation using client or server mode (default none)
      --enable-dns                enable DNS lookups when rendering templates
  -i, --install                   install the release if it does not exist
      --rollback-on-failure       if set, Helm will rollback the upgrade to previous success release upon failure. The --wait flag will be defaulted to "watcher" if --rollback-on-failure is set
      --atomic                    deprecated, use --rollback-on-failure
      --force-conflicts           overwrite server-side apply field conflicts
      --force-replace             replace resources during the upgrade
      --insecure-skip-tls-verify   skip TLS certificate checks for chart sources
      --key-file string           identify the chart source client using this key
      --keyring string            public keyring used for chart verification
  -o, --output format             print table, json, or yaml output (default table)
  -l, --labels stringToString     merge labels into release metadata
      --hide-notes                omit rendered chart notes from upgrade output
      --hide-secret               suppress rendered Secret manifests during dry runs
      --history-max int           limit stored revisions (default 10, 0 keeps all)
      --no-hooks                  skip chart hook execution
      --post-renderer string          run an installed postrenderer plugin
      --post-renderer-args string     pass an argument to the postrenderer plugin (can specify multiple)
      --post-renderer-plugin string   alias for --post-renderer
      --render-subchart-notes         render notes from enabled subcharts
      --pass-credentials-all          forward chart credentials across repositories
      --repo string               chart repository URL for this request
      --reset-values              use the new chart defaults and supplied values
      --reset-then-reuse-values   apply previous values over the new chart defaults
      --reuse-values              reuse previous values with supplied overrides
      --server-side string        select true, false, or auto from the previous revision (default auto)
      --skip-crds                 skip CRDs when an upgrade installs a missing release
      --skip-schema-validation    skip values.schema.json validation
      --take-ownership            take ownership of matching existing resources
      --timeout duration          time to wait for individual Kubernetes operations (default 5m)
      --wait WaitStrategy[=watcher] wait until resources are ready (up to --timeout). Use '--wait' alone for 'watcher' strategy, or specify one of: 'watcher', 'hookOnly', 'legacy'. Default when flag is omitted: 'hookOnly'. (default hookOnly)
      --wait-for-jobs             if set and --wait enabled, wait until all Jobs have completed before marking the release successful. Waits for up to --timeout
      --username string           chart repository username
      --password string           chart repository password
      --plain-http                use HTTP for chart sources
      --verify                    verify the chart with its provenance file
      --version string            chart version constraint
  -f, --values stringArray        specify values in a YAML file
      --set string                set values on the command line
      --set-json string           set JSON values on the command line
      --set-string string         set string values on the command line
      --set-file string           set values from files
      --set-literal string        set literal string values on the command line
  -h, --help                      help for upgrade

${globalFlags}`;
}

function rollbackHelpText(): string {
  const historyHelp = historyHelpText();
  const globalFlags = historyHelp.slice(historyHelp.indexOf("Global Flags:"));
  return `Roll back a release to a stored revision.

Usage:
  helm rollback RELEASE [REVISION] [flags]

The revision can be omitted or set to 0 to select the immediately previous stored revision.

Flags:
      --cleanup-on-fail       delete newly created resources if rollback fails
      --description string    add a custom description (up to 256 characters)
      --dry-run string        simulate the rollback using client or server mode
      --force-conflicts       overwrite server-side apply field conflicts
      --force-replace         replace resources during the rollback
      --history-max int       limit stored revisions (default 10, 0 keeps all)
      --no-hooks              skip chart hook execution
      --server-side string    select true, false, or auto from the target revision (default auto)
      --timeout duration      time to wait for individual Kubernetes operations (default 5m)
      --wait WaitStrategy[=watcher] wait until resources are ready (up to --timeout). Use '--wait' alone for 'watcher' strategy, or specify one of: 'watcher', 'hookOnly', 'legacy'. Default when flag is omitted: 'hookOnly'. (default hookOnly)
      --wait-for-jobs         include Jobs in legacy waits
  -h, --help                  help for rollback

${globalFlags}`;
}

function uninstallHelpText(): string {
  const historyHelp = historyHelpText();
  const globalFlags = historyHelp.slice(historyHelp.indexOf("Global Flags:"));
  return `Uninstall one or more releases from a Kubernetes cluster.

Usage:
  helm uninstall RELEASE_NAME [...] [flags]

Flags:
      --cascade string       deletion propagation policy (background, foreground, or orphan; default background)
      --description string   add a custom description to the release
      --dry-run              show the release uninstall result without changing cluster state
      --ignore-not-found     treat a release that is not found as successfully uninstalled
      --keep-history         retain release history after uninstall
      --no-hooks             skip chart hooks during uninstall
      --timeout duration     time to wait for Kubernetes operations (default 5m)
      --wait                 wait for deleted resources to disappear
  -h, --help                 help for uninstall

${globalFlags}`;
}

function releaseTestHelpText(): string {
  const historyHelp = historyHelpText();
  const globalFlags = historyHelp.slice(historyHelp.indexOf("Global Flags:"));
  return `Run the tests defined by a deployed chart release.

Usage:
  helm test RELEASE_NAME [flags]

Flags:
      --filter stringArray  select tests by name with name=VALUE or !name=VALUE
      --logs                print test Pod logs after tests complete
      --timeout duration    time to wait for test pods and Jobs (default 5m)
  -h, --help                help for test

${globalFlags}`;
}

function getHelpText(): string {
  return `This command consists of multiple subcommands that provide extended information for a release.

Usage:
  helm get [command]

Available Commands:
  all         download all information for a named release
  hooks       download all hooks for a named release
  manifest    download the manifest for a named release
  metadata    print release metadata
  notes       download the notes for a named release
  values      download the values file for a named release

Flags:
  -h, --help   help for get

Use "helm get [command] --help" for more information about a command.
`;
}

function getSubcommandHelpText(subcommand: string): string {
  const common = `Usage:\n  helm get ${subcommand} RELEASE_NAME [flags]\n\nFlags:\n      --revision int   get the named release with revision\n  -h, --help           help for ${subcommand}\n`;
  if (subcommand === "all") return `Print a human-readable collection of release notes, hooks, values, and the generated manifest.\n\n${common}      --template string  Go template for formatting the output\n\n`;
  if (subcommand === "values") {
    return `Download a values file for a named release.\n\n${common}  -a, --all            dump all computed values\n  -o, --output format  prints the output in the specified format. Allowed values: table, json, yaml (default table)\n\n`;
  }
  const descriptions: Readonly<Record<string, string>> = {
    manifest: "Fetch the generated manifest for a named release.",
    notes: "Show notes provided by the chart for a named release.",
    hooks: "Download hooks for a named release as YAML documents.",
    metadata: "Fetch metadata for a named release.",
  };
  if (subcommand === "metadata") return `${descriptions[subcommand]}\n\n${common}  -o, --output format  prints the output in the specified format. Allowed values: table, json, yaml (default table)\n\n`;
  return `${descriptions[subcommand] ?? "Read details for a named release."}\n\n${common}\n`;
}

function searchHelpText(): string {
  return `Search for charts in repositories or a chart hub.

Usage
  helm-typescript search COMMAND [KEYWORD]

Available commands
  hub     Search Artifact Hub or a compatible hub instance
  repo    Search configured chart repositories

Use 'helm-typescript search COMMAND --help' for details about a command.
`;
}

function searchHubHelpText(): string {
  return `Search for charts in Artifact Hub or a compatible hub instance.

Usage
  helm-typescript search hub [KEYWORD] [flags]

Flags
      --endpoint string       Hub instance to query (default "https://hub.helm.sh")
      --fail-on-no-result     Fail when no results are found
      --list-repo-url         Print charts repository URLs
      --max-col-width uint    Maximum column width for table output (default 50)
  -o, --output format         table, json, or yaml (default table)
  -h, --help                  Help for search hub
`;
}

interface ChartReferenceArguments {
  readonly chartPath: string;
  readonly dependencyUpdate?: boolean;
  readonly version?: string;
  readonly devel?: boolean;
  readonly repositoryUrl?: string;
  readonly repositoryConfig?: string;
  readonly repositoryCache?: string;
  readonly registryConfig?: string;
  readonly timeoutMs?: number;
  readonly username?: string;
  readonly password?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly passCredentialsAll?: boolean;
  readonly plainHttp?: boolean;
  readonly verify?: boolean;
  readonly keyringPath?: string;
}

interface TemplateArguments extends ChartReferenceArguments {
  readonly name?: string;
  readonly nameTemplate?: string;
  readonly positionalCount: number;
  readonly positionals: readonly string[];
  readonly namespace?: string;
  readonly kubeVersion?: string;
  readonly dryRun: "client" | "server";
  readonly dryRunSpecified: boolean;
  readonly validate: boolean;
  readonly validateSpecified: boolean;
  readonly outputDir?: string;
  readonly apiVersions: string[];
  readonly values: Values;
  readonly strict: boolean;
  readonly debug: boolean;
  readonly skipSchemaValidation: boolean;
  readonly disableOpenApiValidation: boolean;
  readonly includeCrds: boolean;
  readonly skipTests: boolean;
  readonly noHooks: boolean;
  readonly takeOwnership: boolean;
  readonly renderSubchartNotes: boolean;
  readonly enableDNS: boolean;
  readonly isUpgrade: boolean;
  readonly useReleaseName: boolean;
  readonly showOnly: string[];
  readonly postRendererPlugin?: string;
  readonly postRendererArgs: readonly string[];
}

interface LintArguments {
  readonly chartPaths: readonly string[];
  readonly strict: boolean;
  readonly skipSchemaValidation: boolean;
  readonly withSubcharts: boolean;
  readonly quiet: boolean;
  readonly values: Values;
  readonly namespace?: string;
  readonly kubeVersion?: string;
}

interface PackageArguments {
  readonly chartPaths: readonly string[];
  readonly destination?: string;
  readonly version?: string;
  readonly appVersion?: string;
  readonly sign: boolean;
  readonly key?: string;
  readonly keyringPath?: string;
  readonly passphraseFile?: string;
  readonly dependencyUpdate: boolean;
  readonly repositoryConfig?: string;
  readonly repositoryCache?: string;
  readonly registryConfig?: string;
  readonly username?: string;
  readonly password?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly plainHttp?: boolean;
  readonly passCredentialsAll?: boolean;
}

interface CreateArguments {
  readonly chartPath: string;
  readonly starter?: string;
  readonly chartApiVersion: string;
}

function parseCreateArguments(arguments_: readonly string[]): CreateArguments {
  const chartPaths: string[] = [];
  let starter: string | undefined;
  let chartApiVersion = "v2";
  let positionalOnly = false;

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    if (positionalOnly) {
      chartPaths.push(argument);
      continue;
    }
    if (argument === "--") {
      positionalOnly = true;
      continue;
    }
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    if (flag === "--starter" || flag === "-p") {
      if (equals >= 0) starter = argument.slice(equals + 1);
      else {
        index += 1;
        const value = arguments_[index];
        if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
        starter = value;
      }
    } else if (flag === "--chart-api-version") {
      if (equals >= 0) chartApiVersion = argument.slice(equals + 1);
      else {
        index += 1;
        const value = arguments_[index];
        if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
        chartApiVersion = value;
      }
    } else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else chartPaths.push(argument);
  }

  requireCommandArgumentCount(chartPaths.length, "helm create", "helm create NAME [flags]", 1);
  return {
    chartPath: chartPaths[0] ?? "",
    ...(starter === undefined ? {} : { starter }),
    chartApiVersion,
  };
}

interface ShowArguments extends ChartReferenceArguments {
  readonly jsonPath?: string;
}

function parseShowArguments(subcommand: string, arguments_: readonly string[]): ShowArguments {
  const chartPaths: string[] = [];
  let jsonPath: string | undefined;
  let version: string | undefined;
  let devel: boolean | undefined;
  let repositoryUrl: string | undefined;
  let repositoryConfig: string | undefined;
  let repositoryCache: string | undefined;
  let registryConfig: string | undefined;
  let timeoutMs: number | undefined;
  let username: string | undefined;
  let password: string | undefined;
  let certFile: string | undefined;
  let keyFile: string | undefined;
  let caFile: string | undefined;
  let insecureSkipTlsVerify: boolean | undefined;
  let passCredentialsAll: boolean | undefined;
  let plainHttp: boolean | undefined;
  let verify: boolean | undefined;
  let keyringPath: string | undefined;
  let positionalOnly = false;

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    if (positionalOnly) {
      chartPaths.push(argument);
      continue;
    }
    if (argument === "--") {
      positionalOnly = true;
      continue;
    }
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    const inlineValue = equals < 0 ? undefined : argument.slice(equals + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = arguments_[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };
    if (flag === "--jsonpath") {
      if (subcommand !== "values") throw new Error("option --jsonpath is only available for show values");
      jsonPath = takeValue();
    } else if (flag === "--devel") devel = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--insecure-skip-tls-verify") insecureSkipTlsVerify = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--pass-credentials-all" || flag === "--pass-credentials") passCredentialsAll = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--plain-http") plainHttp = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--verify") verify = parseBooleanFlag(flag, inlineValue);
    else if (["--repo", "--version", "--repository-config", "--repository-cache", "--registry-config", "--timeout", "--username", "--password", "--cert-file", "--key-file", "--ca-file", "--keyring"].includes(flag)) {
      const value = takeValue();
      if (flag === "--repo") repositoryUrl = value;
      else if (flag === "--version") version = value;
      else if (flag === "--repository-config") repositoryConfig = value;
      else if (flag === "--repository-cache") repositoryCache = value;
      else if (flag === "--registry-config") registryConfig = value;
      else if (flag === "--timeout") timeoutMs = parseGoDuration(value, flag);
      else if (flag === "--username") username = value;
      else if (flag === "--password") password = value;
      else if (flag === "--cert-file") certFile = value;
      else if (flag === "--key-file") keyFile = value;
      else if (flag === "--ca-file") caFile = value;
      else keyringPath = value;
    } else if (["--namespace", "-n", "--kubeconfig", "--kube-context", "--kube-token", "--kube-as-user", "--kube-apiserver", "--kube-ca-file", "--kube-tls-server-name", "--content-cache", "--color", "--colour"].includes(flag)) {
      const value = takeValue();
      if (flag === "--color" || flag === "--colour") parseColorMode(value);
    } else if (flag === "--kube-as-group") takeValue();
    else if (flag === "--debug" || flag === "--kube-insecure-skip-tls-verify") parseBooleanFlag(flag, inlineValue);
    else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else chartPaths.push(argument);
  }

  requireCommandArgumentCount(chartPaths.length, `helm show ${subcommand}`, `helm show ${subcommand} [CHART] [flags]`, 1);
  return {
    chartPath: chartPaths[0] ?? "",
    ...(jsonPath === undefined ? {} : { jsonPath }),
    ...(version === undefined ? {} : { version }),
    ...(devel === undefined ? {} : { devel }),
    ...(repositoryUrl === undefined ? {} : { repositoryUrl }),
    ...(repositoryConfig === undefined ? {} : { repositoryConfig }),
    ...(repositoryCache === undefined ? {} : { repositoryCache }),
    ...(registryConfig === undefined ? {} : { registryConfig }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
    ...(certFile === undefined ? {} : { certFile }),
    ...(keyFile === undefined ? {} : { keyFile }),
    ...(caFile === undefined ? {} : { caFile }),
    ...(insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify }),
    ...(passCredentialsAll === undefined ? {} : { passCredentialsAll }),
    ...(plainHttp === undefined ? {} : { plainHttp }),
    ...(verify === undefined ? {} : { verify }),
    ...(keyringPath === undefined ? {} : { keyringPath }),
  };
}

async function loadChartReference(options: ChartReferenceArguments, command: "show" | "template"): Promise<HelmChart> {
  try {
    return await loadChartReferenceFromSource(options);
  } catch (error) {
    if (command === "show" && isMissingChartMetadataError(error)) throw new Error("Chart.yaml file is missing", { cause: error });
    throw error;
  }
}

async function loadChartReferenceFromSource(options: ChartReferenceArguments): Promise<HelmChart> {
  if (options.repositoryUrl === undefined) {
    let localChartExists = false;
    try {
      await stat(options.chartPath);
      localChartExists = true;
    } catch (error) {
      if (!isMissingShowChartPath(error)) throw error;
      if (isLocalChartPath(options.chartPath)) throw missingChartPathError(options.chartPath);
    }
    if (localChartExists) {
      if (options.verify) await verifyChart(options.chartPath, { keyringPath: options.keyringPath ?? defaultKeyringPath() });
      const chart = await loadChart(options.chartPath);
      if (!options.dependencyUpdate || !hasMissingInstallDependencies(chart)) return chart;
      const sourceStats = await stat(options.chartPath);
      if (sourceStats.isDirectory()) {
        await updateChartDependencies(options.chartPath, installDependencyOptions(options));
        return loadChart(options.chartPath);
      }
      const dependencyDirectory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-template-dependencies-"));
      try {
        return await updateMaterializedInstallDependencies(chart, dependencyDirectory, options);
      } finally {
        await rm(dependencyDirectory, { recursive: true, force: true });
      }
    }
  }

  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-show-"));
  try {
    const pullOptions: PullChartOptions = {
      contentCacheMode: "read-write",
      destination: temporaryDirectory,
      ...(options.version === undefined ? {} : { version: options.version }),
      ...(options.devel === undefined ? {} : { devel: options.devel }),
      ...(options.repositoryUrl === undefined ? {} : { repositoryUrl: options.repositoryUrl }),
      ...(options.repositoryConfig === undefined ? {} : { repositoryConfig: options.repositoryConfig }),
      ...(options.repositoryCache === undefined ? {} : { repositoryCache: options.repositoryCache }),
      ...(options.registryConfig === undefined ? {} : { registryConfig: options.registryConfig }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.username === undefined ? {} : { username: options.username }),
      ...(options.password === undefined ? {} : { password: options.password }),
      ...(options.certFile === undefined ? {} : { certFile: options.certFile }),
      ...(options.keyFile === undefined ? {} : { keyFile: options.keyFile }),
      ...(options.caFile === undefined ? {} : { caFile: options.caFile }),
      ...(options.insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify: options.insecureSkipTlsVerify }),
      ...(options.passCredentialsAll === undefined ? {} : { passCredentialsAll: options.passCredentialsAll }),
      ...(options.plainHttp === undefined ? {} : { plainHttp: options.plainHttp }),
      ...(options.verify === undefined ? {} : { verify: options.verify }),
      ...(options.keyringPath === undefined ? {} : { keyringPath: options.keyringPath }),
      onWarning: (message) => process.stderr.write(message),
    };
    const archivePath = await pullChart(options.chartPath, pullOptions);
    const chart = await loadChart(archivePath);
    if (!options.dependencyUpdate || !hasMissingInstallDependencies(chart)) return chart;
    return updateMaterializedInstallDependencies(chart, temporaryDirectory, options);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

function isMissingShowChartPath(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

function isLocalChartPath(chartPath: string): boolean {
  return path.isAbsolute(chartPath) || chartPath.startsWith(".");
}

function missingChartPathError(chartPath: string): Error {
  return new Error(`path ${JSON.stringify(chartPath)} not found`);
}

interface DependencyListArguments {
  readonly chartPath: string;
  readonly maxColumnWidth: number;
}

interface DependencyOperationArguments {
  readonly chartPath: string;
  readonly debug: boolean;
  readonly skipRefresh: boolean;
  readonly repositoryConfig?: string;
  readonly repositoryCache?: string;
  readonly registryConfig?: string;
  readonly plainHttp?: boolean;
  readonly timeoutMs?: number;
  readonly username?: string;
  readonly password?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly passCredentialsAll?: boolean;
  readonly verify?: boolean;
  readonly keyringPath?: string;
}

function parseDependencyOperationArguments(arguments_: readonly string[], command: "build" | "update"): DependencyOperationArguments {
  const chartPaths: string[] = [];
  let debug = false;
  let skipRefresh = false;
  let repositoryConfig: string | undefined;
  let repositoryCache: string | undefined;
  let registryConfig: string | undefined;
  let plainHttp: boolean | undefined;
  let timeoutMs: number | undefined;
  let username: string | undefined;
  let password: string | undefined;
  let certFile: string | undefined;
  let keyFile: string | undefined;
  let caFile: string | undefined;
  let insecureSkipTlsVerify: boolean | undefined;
  let passCredentialsAll: boolean | undefined;
  let verify: boolean | undefined;
  let keyringPath: string | undefined;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    if (flag === "--debug") debug = parseBooleanFlag(flag, equals < 0 ? undefined : argument.slice(equals + 1));
    else if (flag === "--skip-refresh") skipRefresh = parseBooleanFlag(flag, equals < 0 ? undefined : argument.slice(equals + 1));
    else if (flag === "--plain-http") plainHttp = parseBooleanFlag(flag, equals < 0 ? undefined : argument.slice(equals + 1));
    else if (flag === "--insecure-skip-tls-verify") insecureSkipTlsVerify = parseBooleanFlag(flag, equals < 0 ? undefined : argument.slice(equals + 1));
    else if (flag === "--verify") verify = parseBooleanFlag(flag, equals < 0 ? undefined : argument.slice(equals + 1));
    else if (flag === "--pass-credentials-all") passCredentialsAll = parseBooleanFlag(flag, equals < 0 ? undefined : argument.slice(equals + 1));
    else if (["--repository-config", "--repository-cache", "--registry-config", "--username", "--password", "--cert-file", "--key-file", "--ca-file", "--timeout", "--keyring"].includes(flag)) {
      let value = equals < 0 ? undefined : argument.slice(equals + 1);
      if (value === undefined) {
        index += 1;
        value = arguments_[index];
      }
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      if (flag === "--repository-config") repositoryConfig = value;
      else if (flag === "--repository-cache") repositoryCache = value;
      else if (flag === "--registry-config") registryConfig = value;
      else if (flag === "--username") username = value;
      else if (flag === "--password") password = value;
      else if (flag === "--cert-file") certFile = value;
      else if (flag === "--key-file") keyFile = value;
      else if (flag === "--ca-file") caFile = value;
      else if (flag === "--keyring") keyringPath = value;
      else timeoutMs = parseGoDuration(value, flag);
    }
    else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else chartPaths.push(argument);
  }
  requireAtMostCommandArgumentCount(chartPaths.length, `helm dependency ${command}`, `helm dependency ${command} CHART [flags]`, 1);
  return {
    chartPath: chartPaths[0] ?? ".",
    debug,
    skipRefresh,
    ...(repositoryConfig === undefined ? {} : { repositoryConfig }),
    ...(repositoryCache === undefined ? {} : { repositoryCache }),
    ...(registryConfig === undefined ? {} : { registryConfig }),
    ...(plainHttp === undefined ? {} : { plainHttp }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
    ...(certFile === undefined ? {} : { certFile }),
    ...(keyFile === undefined ? {} : { keyFile }),
    ...(caFile === undefined ? {} : { caFile }),
    ...(insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify }),
    ...(passCredentialsAll === undefined ? {} : { passCredentialsAll }),
    ...(verify === undefined ? {} : { verify }),
    ...(keyringPath === undefined ? {} : { keyringPath }),
  };
}

function warnDependencyCommandCredentials(options: Pick<DependencyOperationArguments, "username" | "password" | "passCredentialsAll">): void {
  if (!options.username && !options.password) return;
  if (options.passCredentialsAll) {
    process.stderr.write("WARNING: --pass-credentials-all sends --username/--password credentials to every registry named by the chart's dependencies. Use it with trusted charts and prefer registry or repository configuration for authentication.\n");
    return;
  }
  process.stderr.write("WARNING: --username/--password are ignored for chart dependencies. Authenticate through registry or repository configuration. --pass-credentials-all explicitly sends these credentials to every dependency registry.\n");
}

interface RepositoryAddArguments {
  readonly name: string;
  readonly url: string;
  readonly username?: string;
  readonly password?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly passCredentialsAll?: boolean;
  readonly forceUpdate?: boolean;
  readonly allowDeprecatedRepos?: boolean;
  readonly timeoutMs?: number;
  readonly repositoryConfig?: string;
  readonly repositoryCache?: string;
}

async function parseRepositoryAddArguments(arguments_: readonly string[]): Promise<RepositoryAddArguments> {
  const positional: string[] = [];
  const options: { -readonly [Key in keyof Omit<RepositoryAddArguments, "name" | "url">]?: RepositoryAddArguments[Key] } = {};
  let passwordFromStdin = false;
  let positionalOnly = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    if (positionalOnly) {
      positional.push(argument);
      continue;
    }
    if (argument === "--") {
      positionalOnly = true;
      continue;
    }
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    const inlineValue = equals < 0 ? undefined : argument.slice(equals + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = arguments_[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };
    if (flag === "--username") options.username = takeValue();
    else if (flag === "--password") options.password = takeValue();
    else if (flag === "--cert-file") options.certFile = takeValue();
    else if (flag === "--key-file") options.keyFile = takeValue();
    else if (flag === "--ca-file") options.caFile = takeValue();
    else if (flag === "--timeout") options.timeoutMs = parseGoDuration(takeValue(), flag);
    else if (flag === "--repository-config") options.repositoryConfig = takeValue();
    else if (flag === "--repository-cache") options.repositoryCache = takeValue();
    else if (flag === "--password-stdin") passwordFromStdin = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--force-update") options.forceUpdate = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--allow-deprecated-repos") options.allowDeprecatedRepos = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--insecure-skip-tls-verify") options.insecureSkipTlsVerify = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--pass-credentials-all" || flag === "--pass-credentials") options.passCredentialsAll = parseBooleanFlag(flag, inlineValue);
    else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else positional.push(argument);
  }
  requireCommandArgumentCount(positional.length, "helm repo add", "helm repo add [NAME] [URL] [flags]", 2);
  if (passwordFromStdin) options.password = (await readStandardInput()).replace(/\r?\n$/u, "");
  return { name: positional[0] ?? "", url: positional[1] ?? "", ...options };
}

interface RepositoryListArguments {
  readonly noHeaders: boolean;
  readonly output: "table" | "json" | "yaml";
  readonly repositoryConfig?: string;
}

function parseRepositoryListArguments(arguments_: readonly string[]): RepositoryListArguments {
  let noHeaders = false;
  let output: "table" | "json" | "yaml" = "table";
  let repositoryConfig: string | undefined;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    const takeValue = (): string => {
      if (equals >= 0) return argument.slice(equals + 1);
      index += 1;
      const value = arguments_[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };
    if (flag === "--no-headers") noHeaders = parseBooleanFlag(flag, equals < 0 ? undefined : argument.slice(equals + 1));
    else if (flag === "--repository-config") repositoryConfig = takeValue();
    else if (flag === "--output" || flag === "-o") {
      output = parseHelmOutputFormat(takeValue());
    } else throw new Error(`unknown flag: ${argument}`);
  }
  return { noHeaders, output, ...(repositoryConfig === undefined ? {} : { repositoryConfig }) };
}

interface RepositoryNameArguments {
  readonly names: readonly string[];
  readonly repositoryConfig?: string;
  readonly repositoryCache?: string;
  readonly timeoutMs?: number;
}

function parseRepositoryNameArguments(arguments_: readonly string[], command: "remove" | "update", requireNames: boolean): RepositoryNameArguments {
  const names: string[] = [];
  let repositoryConfig: string | undefined;
  let repositoryCache: string | undefined;
  let timeoutMs: number | undefined;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    const takeValue = (): string => {
      if (equals >= 0) return argument.slice(equals + 1);
      index += 1;
      const value = arguments_[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };
    if (flag === "--repository-config") repositoryConfig = takeValue();
    else if (flag === "--repository-cache") repositoryCache = takeValue();
    else if (flag === "--timeout" && command === "update") timeoutMs = parseGoDuration(takeValue(), flag);
    else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else names.push(argument);
  }
  if (requireNames) {
    requireCommandArgumentCount(names.length, "helm repo remove", "helm repo remove [REPO1 [REPO2 ...]] [flags]", 1, true);
  }
  return {
    names,
    ...(repositoryConfig === undefined ? {} : { repositoryConfig }),
    ...(repositoryCache === undefined ? {} : { repositoryCache }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}

function parseRepositoryIndexArguments(arguments_: readonly string[]): {
  readonly directory: string;
  readonly url?: string;
  readonly merge?: string;
  readonly json?: boolean;
} {
  const positional: string[] = [];
  let url: string | undefined;
  let merge: string | undefined;
  let json = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    const takeValue = (): string => {
      if (equals >= 0) return argument.slice(equals + 1);
      index += 1;
      const value = arguments_[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };
    if (flag === "--url") url = takeValue();
    else if (flag === "--merge") merge = takeValue();
    else if (flag === "--json") json = parseBooleanFlag(flag, equals < 0 ? undefined : argument.slice(equals + 1));
    else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else positional.push(argument);
  }
  requireCommandArgumentCount(positional.length, "helm repo index", "helm repo index [DIR] [flags]", 1);
  return {
    directory: positional[0] as string,
    ...(url === undefined ? {} : { url }),
    ...(merge === undefined ? {} : { merge }),
    ...(json ? { json: true } : {}),
  };
}

function parseGoDuration(value: string, flag: string): number {
  const duration = parseGoDurationNanoseconds(value);
  if (typeof duration === "string") {
    throw new Error(`invalid argument ${JSON.stringify(value)} for ${JSON.stringify(flag)} flag: ${duration}`);
  }
  return Math.ceil(Number(duration) / 1_000_000);
}

function parseGoDurationNanoseconds(value: string): bigint | string {
  if (value === "0") return 0n;
  if (value === "") return `time: invalid duration ${JSON.stringify(value)}`;

  const negative = value.startsWith("-");
  let offset = value.startsWith("-") || value.startsWith("+") ? 1 : 0;
  if (offset === value.length) return `time: invalid duration ${JSON.stringify(value)}`;

  const units: readonly { readonly suffix: string; readonly nanoseconds: bigint }[] = [
    { suffix: "ns", nanoseconds: 1n },
    { suffix: "us", nanoseconds: 1_000n },
    { suffix: "µs", nanoseconds: 1_000n },
    { suffix: "μs", nanoseconds: 1_000n },
    { suffix: "ms", nanoseconds: 1_000_000n },
    { suffix: "s", nanoseconds: 1_000_000_000n },
    { suffix: "m", nanoseconds: 60_000_000_000n },
    { suffix: "h", nanoseconds: 3_600_000_000_000n },
  ];
  let totalNanoseconds = 0n;

  while (offset < value.length) {
    let integerDigits = "";
    while (/[0-9]/u.test(value[offset] ?? "")) {
      integerDigits += value[offset];
      offset += 1;
    }

    let fractionalDigits = "";
    if (value[offset] === ".") {
      offset += 1;
      while (/[0-9]/u.test(value[offset] ?? "")) {
        fractionalDigits += value[offset];
        offset += 1;
      }
    }
    if (integerDigits === "" && fractionalDigits === "") {
      return `time: invalid duration ${JSON.stringify(value)}`;
    }

    const unit = units.find((candidate) => value.startsWith(candidate.suffix, offset));
    if (!unit) {
      if (offset === value.length) return `time: missing unit in duration ${JSON.stringify(value)}`;
      const unknownUnit = /^[a-zA-Zµμ]+/u.exec(value.slice(offset))?.[0];
      if (unknownUnit) return `time: unknown unit ${JSON.stringify(unknownUnit)} in duration ${JSON.stringify(value)}`;
      return `time: invalid duration ${JSON.stringify(value)}`;
    }

    offset += unit.suffix.length;
    const integerNanoseconds = integerDigits === "" ? 0n : BigInt(integerDigits) * unit.nanoseconds;
    const fractionNanoseconds = fractionalDigits === ""
      ? 0n
      : BigInt(fractionalDigits.slice(0, 9)) * unit.nanoseconds / 10n ** BigInt(Math.min(fractionalDigits.length, 9));
    totalNanoseconds += integerNanoseconds + fractionNanoseconds;
  }

  const signedNanoseconds = negative ? -totalNanoseconds : totalNanoseconds;
  if (signedNanoseconds < -(1n << 63n) || signedNanoseconds > (1n << 63n) - 1n) {
    return `time: invalid duration ${JSON.stringify(value)}`;
  }
  return signedNanoseconds;
}

function parseGoIntegerFlag(value: string, flag: string): number {
  return Number(parseGoIntegerFlagValue(value, flag));
}

function formatGoIntegerFlagValue(value: string, flag: string): string {
  return parseGoIntegerFlagValue(value, flag).toString();
}

function parseGoIntegerFlagValue(value: string, flag: string): bigint {
  const invalidArgument = (reason: "invalid syntax" | "value out of range"): never => {
    throw new Error(`invalid argument ${JSON.stringify(value)} for ${JSON.stringify(flag)} flag: strconv.ParseInt: parsing ${JSON.stringify(value)}: ${reason}`);
  };
  const negative = value.startsWith("-");
  const unsignedSource = value.startsWith("-") || value.startsWith("+") ? value.slice(1) : value;
  if (unsignedSource === "") return invalidArgument("invalid syntax");

  let base = 10;
  let digits = unsignedSource;
  if (/^0[xX]/u.test(unsignedSource)) {
    base = 16;
    digits = unsignedSource.slice(2);
    if (digits.startsWith("_")) digits = digits.slice(1);
  } else if (/^0[bB]/u.test(unsignedSource)) {
    base = 2;
    digits = unsignedSource.slice(2);
    if (digits.startsWith("_")) digits = digits.slice(1);
  } else if (/^0[oO]/u.test(unsignedSource)) {
    base = 8;
    digits = unsignedSource.slice(2);
    if (digits.startsWith("_")) digits = digits.slice(1);
  } else if (unsignedSource.length > 1 && unsignedSource.startsWith("0")) {
    base = 8;
    digits = unsignedSource.slice(1);
    if (digits.startsWith("_")) digits = digits.slice(1);
  }

  const digitPattern = base === 16 ? /^[0-9a-fA-F](?:_?[0-9a-fA-F])*$/u
    : base === 10 ? /^[0-9](?:_?[0-9])*$/u
      : base === 8 ? /^[0-7](?:_?[0-7])*$/u
        : /^[01](?:_?[01])*$/u;
  if (!digitPattern.test(digits)) return invalidArgument("invalid syntax");

  const normalizedDigits = digits.replaceAll("_", "");
  let parsed: bigint;
  try {
    parsed = BigInt(base === 10 ? normalizedDigits : `${base === 16 ? "0x" : base === 8 ? "0o" : "0b"}${normalizedDigits}`);
  } catch {
    return invalidArgument("invalid syntax");
  }
  if (negative) parsed = -parsed;
  if (parsed < -(1n << 63n) || parsed > (1n << 63n) - 1n) return invalidArgument("value out of range");
  return parsed;
}

async function readStandardInput(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function readPassphraseFile(filePath: string): Promise<string> {
  if (filePath === "-") {
    const input = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
    try {
      const line = await input[Symbol.asyncIterator]().next();
      return line.value ?? "";
    } finally {
      input.close();
    }
  }
  const contents = await readFile(filePath, "utf8");
  return contents.split("\n", 1)[0]?.replace(/\r$/u, "") ?? "";
}

interface PullArguments {
  readonly chartReferences: readonly string[];
  readonly destination?: string;
  readonly untar?: boolean;
  readonly untarDirectory?: string;
  readonly version?: string;
  readonly devel?: boolean;
  readonly repositoryUrl?: string;
  readonly repositoryConfig?: string;
  readonly repositoryCache?: string;
  readonly timeoutMs?: number;
  readonly username?: string;
  readonly password?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly passCredentialsAll?: boolean;
  readonly plainHttp?: boolean;
  readonly registryConfig?: string;
  readonly provenance?: boolean;
  readonly verify?: boolean;
  readonly keyringPath?: string;
}

interface PushArguments {
  readonly chartPath: string;
  readonly remote: string;
  readonly timeoutMs?: number;
  readonly username?: string;
  readonly password?: string;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly plainHttp?: boolean;
  readonly registryConfig?: string;
}

interface RegistryLoginArguments {
  readonly host: string;
  readonly username: string;
  readonly password: string;
  readonly timeoutMs?: number;
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
  readonly plainHttp?: boolean;
  readonly registryConfig?: string;
}

interface RegistryLogoutArguments {
  readonly host: string;
  readonly registryConfig?: string;
}

async function parseRegistryLoginArguments(arguments_: readonly string[]): Promise<RegistryLoginArguments> {
  const positional: string[] = [];
  const options: { -readonly [Key in keyof Omit<RegistryLoginArguments, "host" | "username" | "password">]?: RegistryLoginArguments[Key] } = {};
  let username: string | undefined;
  let password: string | undefined;
  let passwordFromStdin = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    const inlineValue = equals < 0 ? undefined : argument.slice(equals + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = arguments_[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };
    if (flag === "--username" || flag === "-u") username = takeValue();
    else if (flag === "--password" || flag === "-p") password = takeValue();
    else if (flag === "--registry-config") options.registryConfig = takeValue();
    else if (flag === "--timeout") options.timeoutMs = parseGoDuration(takeValue(), flag);
    else if (flag === "--cert-file") options.certFile = takeValue();
    else if (flag === "--key-file") options.keyFile = takeValue();
    else if (flag === "--ca-file") options.caFile = takeValue();
    else if (flag === "--password-stdin") passwordFromStdin = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--insecure") options.insecureSkipTlsVerify = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--plain-http") options.plainHttp = parseBooleanFlag(flag, inlineValue);
    else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else positional.push(argument);
  }
  requireCommandArgumentCount(positional.length, "helm registry login", "helm registry login [host] [flags]", 1, true);
  if (passwordFromStdin) password = (await readStandardInput()).replace(/\r?\n$/u, "");
  else if (password === undefined || password === "") {
    if (!process.stdin.isTTY) throw new Error("registry login requires --password, --password-stdin, or an interactive terminal");
    if (username === undefined || username === "") {
      username = (await promptRegistryLine("Username: ", false)).trim();
      if (username === "") {
        password = await promptRegistryLine("Token: ", true);
        if (password === "") throw new Error("token required");
      } else {
        password = await promptRegistryLine("Password: ", true);
        if (password === "") throw new Error("password required");
      }
    } else {
      password = await promptRegistryLine("Password: ", true);
      if (password === "") throw new Error("password required");
    }
  }
  if (password !== undefined && !passwordFromStdin && arguments_.some((argument) => argument === "--password" || argument === "-p" || argument.startsWith("--password="))) {
    process.stderr.write('level=WARN msg="using --password via the CLI is insecure. Use --password-stdin"\n');
  }
  return { host: positional[0] ?? "", username: username ?? "", password: password ?? "", ...options };
}

function parseRegistryLogoutArguments(arguments_: readonly string[]): RegistryLogoutArguments {
  const positional: string[] = [];
  let registryConfig: string | undefined;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    if (argument === "--registry-config") {
      index += 1;
      registryConfig = arguments_[index];
      if (registryConfig === undefined) throw new Error("flag needs an argument: --registry-config");
    } else if (argument.startsWith("--registry-config=")) registryConfig = argument.slice("--registry-config=".length);
    else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else positional.push(argument);
  }
  requireCommandArgumentCount(positional.length, "helm registry logout", "helm registry logout [host] [flags]", 1, true);
  return { host: positional[0] ?? "", ...(registryConfig === undefined ? {} : { registryConfig }) };
}

function promptRegistryLine(prompt: string, silent: boolean): Promise<string> {
  const stdin = process.stdin as NodeJS.ReadStream & { isRaw?: boolean; setRawMode?: (mode: boolean) => void };
  if (!stdin.isTTY || !stdin.setRawMode) return Promise.reject(new Error("interactive credential input requires a terminal"));
  const previousRaw = stdin.isRaw ?? false;
  process.stderr.write(prompt);
  stdin.setEncoding("utf8");
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error?: Error): void => {
      stdin.off("data", onData);
      stdin.setRawMode?.(previousRaw);
      stdin.pause();
      process.stderr.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string | Buffer): void => {
      for (const character of chunk.toString("utf8")) {
        if (character === "\u0003") {
          finish(new Error("interrupted"));
          return;
        }
        if (character === "\r" || character === "\n") {
          finish();
          return;
        }
        if (character === "\u007f" || character === "\b") value = value.slice(0, -1);
        else if (character >= " ") {
          value += character;
          if (!silent) process.stderr.write(character);
        }
      }
    };
    stdin.on("data", onData);
  });
}

async function parsePushArguments(arguments_: readonly string[]): Promise<PushArguments> {
  const positional: string[] = [];
  const options: { -readonly [Key in keyof Omit<PushArguments, "chartPath" | "remote">]?: PushArguments[Key] } = {};
  let passwordFromStdin = false;
  let positionalOnly = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    if (positionalOnly) {
      positional.push(argument);
      continue;
    }
    if (argument === "--") {
      positionalOnly = true;
      continue;
    }
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    const inlineValue = equals < 0 ? undefined : argument.slice(equals + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = arguments_[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };
    if (flag === "--registry-config") options.registryConfig = takeValue();
    else if (flag === "--timeout") options.timeoutMs = parseGoDuration(takeValue(), flag);
    else if (flag === "--username") options.username = takeValue();
    else if (flag === "--password") options.password = takeValue();
    else if (flag === "--cert-file") options.certFile = takeValue();
    else if (flag === "--key-file") options.keyFile = takeValue();
    else if (flag === "--ca-file") options.caFile = takeValue();
    else if (flag === "--password-stdin") passwordFromStdin = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--insecure-skip-tls-verify") options.insecureSkipTlsVerify = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--plain-http") options.plainHttp = parseBooleanFlag(flag, inlineValue);
    else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else positional.push(argument);
  }
  requireCommandArgumentCount(positional.length, "helm push", "helm push [chart] [remote] [flags]", 2, true);
  if (passwordFromStdin) options.password = (await readStandardInput()).replace(/\r?\n$/u, "");
  return { chartPath: positional[0] ?? "", remote: positional[1] ?? "", ...options };
}

async function parsePullArguments(arguments_: readonly string[]): Promise<PullArguments> {
  const chartReferences: string[] = [];
  const options: { -readonly [Key in keyof Omit<PullArguments, "chartReferences">]?: PullArguments[Key] } = {};
  let passwordFromStdin = false;
  let positionalOnly = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    if (positionalOnly) {
      chartReferences.push(argument);
      continue;
    }
    if (argument === "--") {
      positionalOnly = true;
      continue;
    }
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    const inlineValue = equals < 0 ? undefined : argument.slice(equals + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = arguments_[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };
    if (flag === "--destination" || flag === "-d") options.destination = takeValue();
    else if (flag === "--untardir") options.untarDirectory = takeValue();
    else if (flag === "--version") options.version = takeValue();
    else if (flag === "--repo") options.repositoryUrl = takeValue();
    else if (flag === "--repository-config") options.repositoryConfig = takeValue();
    else if (flag === "--repository-cache") options.repositoryCache = takeValue();
    else if (flag === "--registry-config") options.registryConfig = takeValue();
    else if (flag === "--timeout") options.timeoutMs = parseGoDuration(takeValue(), flag);
    else if (flag === "--username") options.username = takeValue();
    else if (flag === "--password") options.password = takeValue();
    else if (flag === "--cert-file") options.certFile = takeValue();
    else if (flag === "--key-file") options.keyFile = takeValue();
    else if (flag === "--ca-file") options.caFile = takeValue();
    else if (flag === "--keyring") options.keyringPath = takeValue();
    else if (flag === "--devel") options.devel = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--untar") options.untar = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--prov") options.provenance = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--verify") options.verify = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--password-stdin") passwordFromStdin = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--insecure-skip-tls-verify") options.insecureSkipTlsVerify = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--plain-http") options.plainHttp = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--pass-credentials-all" || flag === "--pass-credentials") options.passCredentialsAll = parseBooleanFlag(flag, inlineValue);
    else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else chartReferences.push(argument);
  }
  requireCommandArgumentCount(chartReferences.length, "helm pull", "helm pull [chart URL | repo/chartname] [...] [flags]", 1, true);
  if (passwordFromStdin) options.password = (await readStandardInput()).replace(/\r?\n$/u, "");
  return { chartReferences, ...options };
}

function parseVerifyArguments(arguments_: readonly string[]): { readonly chartPath: string; readonly keyringPath: string } {
  const chartPaths: string[] = [];
  let keyringPath = defaultKeyringPath();
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    if (flag === "--keyring") {
      if (equals >= 0) keyringPath = argument.slice(equals + 1);
      else {
        index += 1;
        const value = arguments_[index];
        if (value === undefined) throw new Error("flag needs an argument: --keyring");
        keyringPath = value;
      }
    } else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else chartPaths.push(argument);
  }
  requireCommandArgumentCount(chartPaths.length, "helm verify", "helm verify PATH [flags]", 1);
  const chartPath = chartPaths[0] ?? "";
  return { chartPath, keyringPath };
}

interface RepositorySearchArguments {
  readonly terms: readonly string[];
  readonly regexp: boolean;
  readonly versions: boolean;
  readonly devel: boolean;
  readonly version?: string;
  readonly maxColumnWidth: number;
  readonly failOnNoResult: boolean;
  readonly output: "table" | "json" | "yaml";
  readonly repositoryConfig?: string;
  readonly repositoryCache?: string;
}

function parseRepositorySearchArguments(arguments_: readonly string[]): RepositorySearchArguments {
  const terms: string[] = [];
  let regexp = false;
  let versions = false;
  let devel = false;
  let version: string | undefined;
  let maxColumnWidth = 50;
  let failOnNoResult = false;
  let output: "table" | "json" | "yaml" = "table";
  let repositoryConfig: string | undefined;
  let repositoryCache: string | undefined;
  let positionalOnly = false;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    if (positionalOnly) {
      terms.push(argument);
      continue;
    }
    if (argument === "--") {
      positionalOnly = true;
      continue;
    }
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    const inlineValue = equals < 0 ? undefined : argument.slice(equals + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = arguments_[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };
    if (flag === "--regexp" || flag === "-r") regexp = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--versions" || flag === "-l") versions = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--devel") devel = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--fail-on-no-result") failOnNoResult = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--version") version = takeValue();
    else if (flag === "--repository-config") repositoryConfig = takeValue();
    else if (flag === "--repository-cache") repositoryCache = takeValue();
    else if (flag === "--max-col-width") {
      const value = takeValue();
      if (!/^\d+$/u.test(value)) throw new Error(`option ${flag} must be a non-negative integer`);
      maxColumnWidth = Number(value);
      if (!Number.isSafeInteger(maxColumnWidth)) throw new Error(`option ${flag} is outside the supported range`);
    } else if (flag === "--output" || flag === "-o") {
      output = parseHelmOutputFormat(takeValue());
    } else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else terms.push(argument);
  }
  return {
    terms,
    regexp,
    versions,
    devel,
    ...(version === undefined ? {} : { version }),
    maxColumnWidth,
    failOnNoResult,
    output,
    ...(repositoryConfig === undefined ? {} : { repositoryConfig }),
    ...(repositoryCache === undefined ? {} : { repositoryCache }),
  };
}

interface HubSearchArguments {
  readonly terms: readonly string[];
  readonly endpoint: string;
  readonly maxColumnWidth: number;
  readonly listRepoUrl: boolean;
  readonly failOnNoResult: boolean;
  readonly output: "table" | "json" | "yaml";
}

function parseHubSearchArguments(arguments_: readonly string[]): HubSearchArguments {
  const terms: string[] = [];
  let endpoint = defaultChartHubEndpoint;
  let maxColumnWidth = 50;
  let listRepoUrl = false;
  let failOnNoResult = false;
  let output: "table" | "json" | "yaml" = "table";
  let positionalOnly = false;

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    if (positionalOnly) {
      terms.push(argument);
      continue;
    }
    if (argument === "--") {
      positionalOnly = true;
      continue;
    }
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    const inlineValue = equals < 0 ? undefined : argument.slice(equals + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = arguments_[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };
    if (flag === "--endpoint") endpoint = takeValue();
    else if (flag === "--max-col-width") {
      const value = takeValue();
      if (!/^\d+$/u.test(value)) throw new Error(`option ${flag} must be a non-negative integer`);
      maxColumnWidth = Number(value);
      if (!Number.isSafeInteger(maxColumnWidth)) throw new Error(`option ${flag} is outside the supported range`);
    } else if (flag === "--list-repo-url") listRepoUrl = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--fail-on-no-result") failOnNoResult = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--output" || flag === "-o") {
      output = parseHelmOutputFormat(takeValue());
    } else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else terms.push(argument);
  }

  return { terms, endpoint, maxColumnWidth, listRepoUrl, failOnNoResult, output };
}

function parseDependencyListArguments(arguments_: readonly string[]): DependencyListArguments {
  const command = arguments_[0];
  if (command !== "list" && command !== "ls") throw new Error("dependency requires the list subcommand");
  const chartPaths: string[] = [];
  let maxColumnWidth = 80;
  for (let index = 1; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    if (flag === "--max-col-width") {
      index += equals < 0 ? 1 : 0;
      const value = equals < 0 ? arguments_[index] : argument.slice(equals + 1);
      if (value === undefined || !/^\d+$/u.test(value)) throw new Error(`option ${flag} must be a non-negative integer`);
      maxColumnWidth = Number(value);
      if (!Number.isSafeInteger(maxColumnWidth)) throw new Error(`option ${flag} is outside the supported range`);
    } else if (argument.startsWith("-")) {
      throw new Error(`unknown flag: ${argument}`);
    } else chartPaths.push(argument);
  }
  requireAtMostCommandArgumentCount(chartPaths.length, "helm dependency list", "helm dependency list CHART [flags]", 1);
  return { chartPath: chartPaths[0] ?? ".", maxColumnWidth };
}

function parsePackageArguments(arguments_: readonly string[]): PackageArguments {
  const chartPaths: string[] = [];
  const options: { -readonly [Key in keyof Omit<PackageArguments, "chartPaths">]?: PackageArguments[Key] } = {
    sign: false,
    dependencyUpdate: false,
  };
  let positionalOnly = false;

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    if (positionalOnly) {
      chartPaths.push(argument);
      continue;
    }
    if (argument === "--") {
      positionalOnly = true;
      continue;
    }
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    const inlineValue = equals < 0 ? undefined : argument.slice(equals + 1);
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = arguments_[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };

    if (flag === "--destination" || flag === "-d") options.destination = takeValue();
    else if (flag === "--version") options.version = takeValue();
    else if (flag === "--app-version") options.appVersion = takeValue();
    else if (flag === "--sign") options.sign = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--dependency-update" || flag === "-u") options.dependencyUpdate = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--key") options.key = takeValue();
    else if (flag === "--keyring") options.keyringPath = takeValue();
    else if (flag === "--passphrase-file") options.passphraseFile = takeValue();
    else if (flag === "--repository-config") options.repositoryConfig = takeValue();
    else if (flag === "--repository-cache") options.repositoryCache = takeValue();
    else if (flag === "--registry-config") options.registryConfig = takeValue();
    else if (flag === "--username") options.username = takeValue();
    else if (flag === "--password") options.password = takeValue();
    else if (flag === "--cert-file") options.certFile = takeValue();
    else if (flag === "--key-file") options.keyFile = takeValue();
    else if (flag === "--ca-file") options.caFile = takeValue();
    else if (flag === "--insecure-skip-tls-verify") options.insecureSkipTlsVerify = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--plain-http") options.plainHttp = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--pass-credentials-all" || flag === "--pass-credentials") options.passCredentialsAll = parseBooleanFlag(flag, inlineValue);
    else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else chartPaths.push(argument);
  }

  if (chartPaths.length === 0) throw new Error("need at least one argument, the path to the chart");
  return { chartPaths, ...options } as PackageArguments;
}

async function parseLintArguments(arguments_: string[]): Promise<LintArguments> {
  arguments_ = expandShortValueFlags(arguments_);
  const valueFlags = new Set(["--namespace", "-n", "--kube-version", "--values", "-f", "--set", "--set-string", "--set-json", "--set-file", "--set-literal"]);
  const booleanFlags = new Set(["--strict", "--skip-schema-validation", "--with-subcharts", "--quiet"]);
  const supportedFlags = new Set([...valueFlags, ...booleanFlags]);
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    if (argument === "--") break;
    if (!argument.startsWith("-")) continue;
    const equals = argument.startsWith("--") ? argument.indexOf("=") : -1;
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    if (!supportedFlags.has(flag)) throw new Error(`unknown flag: ${argument}`);
    if (valueFlags.has(flag) && equals < 0) {
      index += 1;
      if (arguments_[index] === undefined) throw new Error(`flag needs an argument: ${flag}`);
    }
  }
  const skipSchemaValidation = readBooleanOption(arguments_, "--skip-schema-validation");
  const withSubcharts = readBooleanOption(arguments_, "--with-subcharts");
  const quiet = readBooleanOption(arguments_, "--quiet");
  const consumedBooleanFlags = ["--skip-schema-validation", "--with-subcharts", "--quiet"];
  const templateArguments = await parseTemplateArguments(arguments_.filter((argument) =>
    !consumedBooleanFlags.some((flag) => argument === flag || argument.startsWith(`${flag}=`))), true);
  requireCommandArgumentCount(templateArguments.positionals.length, "helm lint", "helm lint PATH [flags]", 1, true);
  return {
    chartPaths: templateArguments.positionals,
    strict: templateArguments.strict,
    skipSchemaValidation,
    withSubcharts,
    quiet,
    values: templateArguments.values,
    ...(templateArguments.namespace === undefined ? {} : { namespace: templateArguments.namespace }),
    ...(templateArguments.kubeVersion === undefined ? {} : { kubeVersion: templateArguments.kubeVersion }),
  };
}

function readBooleanOption(arguments_: readonly string[], name: string): boolean {
  let value = false;
  for (const argument of arguments_) {
    if (argument === name) value = true;
    else if (argument.startsWith(`${name}=`)) value = parseBooleanFlag(name, argument.slice(name.length + 1));
  }
  return value;
}

function parseBooleanFlag(name: string, value: string | undefined): boolean {
  if (value === undefined) return true;
  const parsed = parseHelmBooleanString(value);
  if (parsed !== undefined) return parsed;
  throw new Error(`option ${name} must be true or false`);
}

function parseHelmBooleanString(value: string): boolean | undefined {
  if (["1", "t", "T", "TRUE", "true", "True"].includes(value)) return true;
  if (["0", "f", "F", "FALSE", "false", "False"].includes(value)) return false;
  return undefined;
}

function parseHelmWaitSetting(name: string, value: string | undefined): HelmWaitSetting {
  if (value === undefined) return true;
  if (["1", "t", "T", "TRUE", "true", "True"].includes(value)) return true;
  if (["0", "f", "F", "FALSE", "false", "False"].includes(value)) return false;
  if (value === "watcher" || value === "hookOnly" || value === "legacy") return value;
  throw new Error(`invalid value ${JSON.stringify(value)} for ${name}. Use watcher, hookOnly, or legacy`);
}

function generateTemplateReleaseName(chartReference: string): string {
  let base = path.basename(chartReference);
  if (base === "." || base === "") base = "chart";
  const extensionIndex = base.indexOf(".");
  if (extensionIndex >= 0) base = base.slice(0, extensionIndex);
  return `${base}-${Math.floor(Date.now() / 1_000)}`;
}

async function parseTemplateArguments(arguments_: string[], allowNoPositionals = false, allowValidate = false): Promise<TemplateArguments> {
  arguments_ = expandShortValueFlags(arguments_);
  const positional: string[] = [];
  const apiVersions: string[] = [];
  const valueFiles: string[] = [];
  const setValues: string[] = [];
  const setStringValues: string[] = [];
  const setJsonValues: string[] = [];
  const setFileValues: string[] = [];
  const setLiteralValues: string[] = [];
  let namespace: string | undefined;
  let kubeVersion: string | undefined;
  let nameTemplate: string | undefined;
  let outputDir: string | undefined;
  let dryRunValue: string | undefined;
  let dryRunSpecified = false;
  let validate = false;
  let validateSpecified = false;
  let postRendererPlugin: string | undefined;
  const postRendererArgs: string[] = [];
  let strict = false;
  let debug = false;
  let skipSchemaValidation = false;
  let disableOpenApiValidation = false;
  let includeCrds = false;
  let skipTests = false;
  let noHooks = false;
  let takeOwnership = false;
  let renderSubchartNotes = false;
  let enableDNS = false;
  let useReleaseName = false;
  let isUpgrade = false;
  let generateName = false;
  let dependencyUpdate: boolean | undefined;
  let forceReplace = false;
  let forceConflicts = false;
  let version: string | undefined;
  let devel: boolean | undefined;
  let repositoryUrl: string | undefined;
  let repositoryConfig: string | undefined;
  let repositoryCache: string | undefined;
  let registryConfig: string | undefined;
  let timeoutMs: number | undefined;
  let username: string | undefined;
  let password: string | undefined;
  let certFile: string | undefined;
  let keyFile: string | undefined;
  let caFile: string | undefined;
  let insecureSkipTlsVerify: boolean | undefined;
  let passCredentialsAll: boolean | undefined;
  let plainHttp: boolean | undefined;
  let verify: boolean | undefined;
  let keyringPath: string | undefined;
  const showOnly: string[] = [];

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index] ?? "";
    const [flag, inlineValue] = argument.startsWith("--") && argument.includes("=")
      ? [argument.slice(0, argument.indexOf("=")), argument.slice(argument.indexOf("=") + 1)]
      : [argument, undefined];
    const takeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      const value = arguments_[index];
      if (value === undefined) throw new Error(`flag needs an argument: ${flag}`);
      return value;
    };

    if (flag === "--namespace" || flag === "-n") namespace = takeValue();
    else if (flag === "--generate-name" || flag === "-g") generateName = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--dependency-update") dependencyUpdate = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--description") takeValue();
    else if (flag === "--dry-run") {
      dryRunSpecified = true;
      dryRunValue = inlineValue;
    }
    else if (flag === "--validate" && allowValidate) {
      validateSpecified = true;
      validate = parseBooleanFlag(flag, inlineValue);
      process.stderr.write("Flag --validate has been deprecated, use '--dry-run=server' instead\n");
    }
    else if (flag === "--take-ownership") takeOwnership = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--create-namespace" || flag === "--replace" || flag === "--rollback-on-failure" || flag === "--atomic" || flag === "--server-side" || flag === "--skip-crds" || flag === "--wait-for-jobs" || flag === "--hide-notes") parseBooleanFlag(flag, inlineValue);
    else if (flag === "--force-replace" || flag === "--force") forceReplace = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--force-conflicts") forceConflicts = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--wait") parseHelmWaitSetting(flag, inlineValue);
    else if (flag === "--labels" || flag === "-l") parseReleaseLabels(takeValue());
    else if (flag === "--name-template") nameTemplate = takeValue();
    else if (flag === "--output-dir") outputDir = takeValue();
    else if (flag === "--post-renderer" || flag === "--post-renderer-plugin") {
      const value = takeValue();
      if (value !== "") {
        if (postRendererPlugin !== undefined) throw new Error("cannot specify --post-renderer flag more than once");
        postRendererPlugin = value;
      }
    }
    else if (flag === "--post-renderer-args") postRendererArgs.push(takeValue());
    else if (flag === "--release-name") useReleaseName = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--kube-version") kubeVersion = takeValue();
    else if (flag === "--api-versions" || flag === "-a") apiVersions.push(...takeValue().split(","));
    else if (flag === "--show-only" || flag === "-s") showOnly.push(takeValue());
    else if (flag === "--include-crds") includeCrds = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--skip-tests") skipTests = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--no-hooks") noHooks = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--render-subchart-notes") renderSubchartNotes = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--enable-dns") enableDNS = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--is-upgrade") isUpgrade = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--values" || flag === "-f") valueFiles.push(...parseHelmStringSlice(takeValue()));
    else if (flag === "--set") setValues.push(takeValue());
    else if (flag === "--set-string") setStringValues.push(takeValue());
    else if (flag === "--set-json") setJsonValues.push(takeValue());
    else if (flag === "--set-file") setFileValues.push(takeValue());
    else if (flag === "--set-literal") setLiteralValues.push(takeValue());
    else if (flag === "--strict") strict = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--skip-schema-validation") skipSchemaValidation = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--disable-openapi-validation") disableOpenApiValidation = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--debug") debug = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--devel") devel = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--insecure-skip-tls-verify") insecureSkipTlsVerify = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--pass-credentials-all" || flag === "--pass-credentials") passCredentialsAll = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--plain-http") plainHttp = parseBooleanFlag(flag, inlineValue);
    else if (flag === "--verify") verify = parseBooleanFlag(flag, inlineValue);
    else if (["--repo", "--version", "--repository-config", "--repository-cache", "--registry-config", "--timeout", "--username", "--password", "--cert-file", "--key-file", "--ca-file", "--keyring"].includes(flag)) {
      const value = takeValue();
      if (flag === "--repo") repositoryUrl = value;
      else if (flag === "--version") version = value;
      else if (flag === "--repository-config") repositoryConfig = value;
      else if (flag === "--repository-cache") repositoryCache = value;
      else if (flag === "--registry-config") registryConfig = value;
      else if (flag === "--timeout") timeoutMs = parseGoDuration(value, flag);
      else if (flag === "--username") username = value;
      else if (flag === "--password") password = value;
      else if (flag === "--cert-file") certFile = value;
      else if (flag === "--key-file") keyFile = value;
      else if (flag === "--ca-file") caFile = value;
      else keyringPath = value;
    }
    else if (argument.startsWith("-")) throw new Error(`unknown flag: ${argument}`);
    else positional.push(argument);
  }

  if (kubeVersion !== undefined && parseHelmVersion(kubeVersion) === undefined) {
    throw new Error(`invalid kube version '${kubeVersion}': could not parse ${JSON.stringify(kubeVersion)} as version`);
  }

  let values: Values = {};
  for (const filePath of valueFiles) {
    const fileValues = parseYamlValues(await readValuesFile(filePath), "values file");
    values = mergeInputValues(values, fileValues);
  }
  for (const source of setJsonValues) await applyStrvals(values, source, "json");
  for (const source of setValues) await applyStrvals(values, source, "typed");
  for (const source of setStringValues) await applyStrvals(values, source, "string");
  for (const source of setFileValues) await applyStrvals(values, source, "file");
  for (const source of setLiteralValues) await applyStrvals(values, source, "literal");

  if (!allowNoPositionals) requireCommandArgumentCount(positional.length, "helm template", "helm template [NAME] [CHART] [flags]", 1, true);
  if (!allowNoPositionals && positional.length > 2) {
    throw new Error(`expected at most two arguments, unexpected arguments: ${positional.slice(2).join(", ")}`);
  }
  if (validateSpecified && dryRunSpecified) {
    throw new Error("if any flags in the group [validate dry-run] are set none of the others can be; [dry-run validate] were all set");
  }
  let dryRun: "client" | "server" = "client";
  if (dryRunSpecified) {
    const parsedDryRun = parseDryRunValue(dryRunValue, true);
    if (parsedDryRun !== "none") dryRun = parsedDryRun;
  }
  if (forceReplace && forceConflicts) throw new Error("cannot use --force-replace and --force-conflicts together");
  if (generateName && positional.length > 1) throw new Error("cannot set --generate-name and also specify a name");
  if (nameTemplate && (positional.length > 1 || generateName)) throw new Error(generateName ? "cannot set --generate-name and --name-template together" : "cannot set --name-template and also specify a name");
  const chartPath = positional.length > 1 ? positional[1] ?? "" : positional[0] ?? "";
  const name = nameTemplate ? undefined
    : positional.length > 1 ? positional[0]
      : generateName ? generateTemplateReleaseName(chartPath) : "release-name";
  return {
    ...(name === undefined ? {} : { name }),
    ...(nameTemplate === undefined ? {} : { nameTemplate }),
    ...(outputDir === undefined ? {} : { outputDir }),
    chartPath,
    positionalCount: positional.length,
    positionals: positional,
    ...(namespace === undefined ? {} : { namespace }),
    ...(kubeVersion === undefined ? {} : { kubeVersion }),
    dryRun: validate ? "server" : dryRun,
    dryRunSpecified,
    validate,
    validateSpecified,
    ...(dependencyUpdate === undefined ? {} : { dependencyUpdate }),
    ...(version === undefined ? {} : { version }),
    ...(devel === undefined ? {} : { devel }),
    ...(repositoryUrl === undefined ? {} : { repositoryUrl }),
    ...(repositoryConfig === undefined ? {} : { repositoryConfig }),
    ...(repositoryCache === undefined ? {} : { repositoryCache }),
    ...(registryConfig === undefined ? {} : { registryConfig }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
    ...(certFile === undefined ? {} : { certFile }),
    ...(keyFile === undefined ? {} : { keyFile }),
    ...(caFile === undefined ? {} : { caFile }),
    ...(insecureSkipTlsVerify === undefined ? {} : { insecureSkipTlsVerify }),
    ...(passCredentialsAll === undefined ? {} : { passCredentialsAll }),
    ...(plainHttp === undefined ? {} : { plainHttp }),
    ...(verify === undefined ? {} : { verify }),
    ...(keyringPath === undefined ? {} : { keyringPath }),
    apiVersions,
    values,
    strict,
    debug,
    skipSchemaValidation,
    disableOpenApiValidation,
    includeCrds,
    skipTests,
    noHooks,
    takeOwnership,
    renderSubchartNotes,
    enableDNS,
    isUpgrade,
    useReleaseName,
    showOnly,
    ...(postRendererPlugin === undefined ? {} : { postRendererPlugin }),
    postRendererArgs,
  };
}

async function readValuesFile(filePath: string): Promise<string> {
  try {
    return await readInputFile(filePath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error(`open ${filePath}: no such file or directory`, { cause: error });
    }
    throw error;
  }
}

function findMissingDependencies(chart: Awaited<ReturnType<typeof loadChart>>): string[] {
  const declarations = Array.isArray(chart.metadata.dependencies) ? chart.metadata.dependencies : [];
  return declarations.flatMap((dependency) => {
    if (!isRecord(dependency) || typeof dependency.name !== "string") return [];
    return chart.dependencies.some((child) => child.metadata.name === dependency.name) ? [] : [dependency.name];
  });
}

function isValidJson(value: string): boolean {
  try {
    JSON.parse(value) as unknown;
    return true;
  } catch {
    return false;
  }
}

function writeHelmDebugLog(message: string, attributes: readonly (readonly [string, string | number])[]): void {
  const formattedAttributes = attributes.map(([key, value]) => {
    const formattedValue = typeof value === "number" || /^[A-Za-z0-9_./:@+-]+$/u.test(value)
      ? String(value)
      : JSON.stringify(value);
    return `${key}=${formattedValue}`;
  }).join(" ");
  process.stderr.write(`level=DEBUG msg=${JSON.stringify(message)}${formattedAttributes === "" ? "" : ` ${formattedAttributes}`}\n`);
}

function writeChartSchemaDebugLogs(chart: HelmChart, values: Values): void {
  const writeChart = (currentChart: HelmChart, currentValues: Values): void => {
    const schema = currentChart.raw.get("values.schema.json");
    if (schema) {
      writeHelmDebugLog("chart name", [["chart-name", currentChart.metadata.name]]);
      const schemaText = schema.toString("utf8");
      if (isValidJson(schemaText)) writeHelmDebugLog("unmarshalled JSON schema", [["schema", schemaText]]);
    }
    writeHelmDebugLog("number of dependencies in the chart", [
      ["chart", currentChart.metadata.name],
      ["dependencies", currentChart.dependencies.length],
    ]);
    for (const dependency of currentChart.dependencies) {
      const declaration = Array.isArray(currentChart.metadata.dependencies)
        ? currentChart.metadata.dependencies.find((entry) => isRecord(entry) && entry.name === dependency.metadata.name)
        : undefined;
      const dependencyName = isRecord(declaration) && typeof declaration.alias === "string" && declaration.alias !== ""
        ? declaration.alias
        : dependency.metadata.name;
      const dependencyValues = currentValues[dependencyName];
      if (isRecord(dependencyValues)) writeChart(dependency, dependencyValues);
    }
  };
  writeChart(chart, values);
}

function validateRenderedYaml(rendered: ReadonlyMap<string, string>): string | undefined {
  const sorted = [...rendered].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  for (const [source, content] of sorted) {
    if (content.trim() === "" || source.split("/").at(-1) === "NOTES.txt") continue;
    let documents;
    try {
      documents = parseHelmYamlDocuments(content);
    } catch (error) {
      return `YAML parse error on ${source}: error converting YAML to JSON: ${error instanceof Error ? error.message : String(error)}`;
    }

    for (const document of documents) {
      const parseError = document.errors[0];
      if (parseError) {
        return `YAML parse error on ${source}: error converting YAML to JSON: ${formatHelmYamlParserError(parseError)}`;
      }

      let value: unknown;
      try {
        value = yamlDocumentValue(document);
      } catch (error) {
        return `YAML parse error on ${source}: error converting YAML to JSON: ${error instanceof Error ? error.message : String(error)}`;
      }
      if (value === null || isRecord(value)) continue;

      const type = Array.isArray(value) ? "array" : typeof value === "number" ? "number" : typeof value;
      return `YAML parse error on ${source}: error unmarshaling JSON: while decoding JSON: json: cannot unmarshal ${type} into Go value of type util.SimpleHead`;
    }
  }
  return undefined;
}

function mergeInputValues(base: Values, overrides: Values): Values {
  const result: Values = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    const existing = result[key];
    if (isRecord(existing) && isRecord(value)) result[key] = mergeInputValues(existing, value);
    else result[key] = structuredClone(value);
  }
  return result;
}

async function applyStrvals(values: Values, source: string, mode: StrvalsMode): Promise<void> {
  try {
    await parseStrvalsInto(values, source, mode, readStrvalsFile);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (mode === "json" && message.startsWith("failed parsing --set-json data JSON:")) throw error;
    if (mode === "json") throw new Error(`failed parsing --set-json data ${source}`);
    const flag = mode === "typed" ? "--set" : mode === "string" ? "--set-string" : mode === "file" ? "--set-file" : "--set-literal";
    throw new Error(`failed parsing ${flag} data: ${message}`);
  }
}

async function readStrvalsFile(filePath: string): Promise<string> {
  try {
    return await readInputFile(filePath);
  } catch (error) {
    if (filePath === "" && error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new Error("open : no such file or directory");
    }
    throw error;
  }
}

async function readInputFile(filePath: string): Promise<string> {
  if (filePath === "-") {
    standardInput ??= readStdinBytes();
    return (await standardInput).toString("utf8");
  }
  if (/^https?:\/\//iu.test(filePath)) {
    const bytes = await downloadRepositoryContent(filePath, {
      url: filePath, username: "", password: "", certFile: "", keyFile: "", caFile: "",
      insecure_skip_tls_verify: false, pass_credentials_all: false,
    });
    return bytes.toString("utf8");
  }
  return readFile(filePath, "utf8");
}

function expandShortValueFlags(arguments_: readonly string[]): string[] {
  return arguments_.flatMap((argument) => {
    if (!/^-[fnasl].+/u.test(argument) || argument.startsWith("--")) return [argument];
    return [argument.slice(0, 2), argument.slice(2).replace(/^=/u, "")];
  });
}

function parseHelmStringSlice(source: string): string[] {
  const values: string[] = [];
  let value = "";
  let quoted = false;
  let closedQuote = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (quoted && character === '"') {
      if (source[index + 1] === '"') { value += '"'; index += 1; }
      else { quoted = false; closedQuote = true; }
    } else if (!quoted && character === ",") {
      values.push(value); value = ""; closedQuote = false;
    } else if (!quoted && character === '"' && value === "" && !closedQuote) quoted = true;
    else {
      if (!quoted && (closedQuote || character === '"')) throw new Error(`invalid CSV value ${JSON.stringify(source)}`);
      value += character;
    }
  }
  if (quoted) throw new Error(`invalid CSV value ${JSON.stringify(source)}`);
  values.push(value);
  return values;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Number);
}

function metadataForDisplay(metadata: Record<string, unknown>): Record<string, unknown> {
  const fields = [
    "apiVersion", "name", "home", "sources", "version", "description", "keywords", "maintainers", "icon",
    "condition", "tags", "appVersion", "deprecated", "annotations", "kubeVersion", "dependencies", "type",
  ];
  return Object.fromEntries(fields.flatMap((field) => {
    const rawValue = metadata[field];
    const value = field === "dependencies" && Array.isArray(rawValue)
      ? rawValue.map(metadataDependencyForDisplay)
      : rawValue;
    if (isEmptyMetadataValue(value)) return [];
    return [[field, value]];
  }));
}

function metadataDependencyForDisplay(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const normalized: Record<string, unknown> = {
    name: typeof value.name === "string" ? value.name : "",
    repository: typeof value.repository === "string" ? value.repository : "",
  };
  for (const field of ["version", "condition", "tags", "enabled", "import-values", "alias"]) {
    if (!isEmptyMetadataValue(value[field])) normalized[field] = value[field];
  }
  return normalized;
}

function formatChartMetadata(chart: HelmChart): string {
  return `${stringifyChartMetadata(metadataForDisplay(chart.metadata)).trimEnd()}\n\n`;
}

function findChartReadme(chart: HelmChart): { readonly data: Buffer } | undefined {
  const readmeNames = new Set(["readme.md", "readme.txt", "readme"]);
  return chart.files.find((file) => readmeNames.has(file.name.toLowerCase()));
}

function formatChartCrds(chart: HelmChart): string {
  const output: string[] = [];
  const collect = (current: HelmChart): void => {
    for (const file of current.files) {
      if (!file.name.startsWith("crds/") || !/\.(?:yaml|yml|json)$/iu.test(file.name)) continue;
      if (file.data.subarray(0, 3).toString("utf8") !== "---") output.push("---\n");
      output.push(`${file.data.toString("utf8")}\n`);
    }
    for (const dependency of current.dependencies) collect(dependency);
  };
  collect(chart);
  return output.join("");
}

function formatShowAll(chart: HelmChart): string {
  let output = formatChartMetadata(chart);
  const values = chart.raw.get("values.yaml");
  if (values) output += `---\n${values.toString("utf8")}\n`;
  const readme = findChartReadme(chart);
  if (readme) output += `---\n${readme.data.toString("utf8")}\n`;
  return output + formatChartCrds(chart);
}

function isEmptyMetadataValue(value: unknown): boolean {
  return value === undefined || value === null || value === "" || value === false || value === 0 ||
    Array.isArray(value) && value.length === 0 || isRecord(value) && Object.keys(value).length === 0;
}
