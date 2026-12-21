import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseHelmDocumentationArguments, writeHelmDocumentation } from "../src/docs.js";

test("parses Helm documentation options and format aliases", () => {
  assert.deepEqual(parseHelmDocumentationArguments([]), {
    directory: "./",
    format: "markdown",
    generateHeaders: false,
  });
  assert.deepEqual(parseHelmDocumentationArguments([
    "--dir=generated",
    "--type",
    "md",
    "--generate-headers=true",
  ]), {
    directory: "generated",
    format: "markdown",
    generateHeaders: true,
  });
  assert.deepEqual(parseHelmDocumentationArguments(["--type=man", "--generate-headers=false"]), {
    directory: "./",
    format: "man",
    generateHeaders: false,
  });
  assert.throws(() => parseHelmDocumentationArguments(["--dir"]), /flag needs an argument/u);
  assert.throws(() => parseHelmDocumentationArguments(["unexpected"]), /docs accepts no arguments/u);
  assert.throws(() => parseHelmDocumentationArguments(["--type=html"]), /unknown doc type/u);
});

test("writes Markdown, man pages, and Bash completions to the selected directory", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-docs-"));
  const commands = [
    { path: [], help: "Helm TypeScript chart tooling\n\nUsage:\n  helm [flags]\n" },
    { path: ["create"], help: "Create a chart scaffold.\n\nUsage:\n  helm create NAME [flags]\n\nFlags:\n  --starter PATH  use a starter chart directory\n" },
  ] as const;
  try {
    const markdownDirectory = path.join(directory, "markdown");
    const markdownOptions = parseHelmDocumentationArguments([
      "--dir", markdownDirectory, "--type", "markdown", "--generate-headers",
    ]);
    await writeHelmDocumentation({ ...markdownOptions, commands });
    const markdown = await readFile(path.join(markdownDirectory, "helm_create.md"), "utf8");
    assert.match(markdown, /^---\ntitle: "Helm Create"\n---/u);
    assert.match(markdown, /Usage:\n  helm create NAME/u);
    assert.match(markdown, /\[helm\]\(helm\.md\)/u);
    assert.deepEqual((await readdir(markdownDirectory)).sort(), ["helm.md", "helm_create.md"]);

    const manDirectory = path.join(directory, "man");
    const manOptions = parseHelmDocumentationArguments(["--dir", manDirectory, "--type", "man"]);
    await writeHelmDocumentation({ ...manOptions, commands });
    const manPage = await readFile(path.join(manDirectory, "helm-create.1"), "utf8");
    assert.match(manPage, /^'\\" t\n\.nh\n\.TH "HELM-CREATE" "1"/u);
    assert.match(manPage, /\.SH SYNOPSIS/u);
    assert.match(manPage, /\.SH OPTIONS\n\.nf\nFlags:/u);
    assert.match(manPage, /helm create NAME/u);

    const bashDirectory = path.join(directory, "bash");
    const bashOptions = parseHelmDocumentationArguments(["--dir", bashDirectory, "--type", "bash"]);
    await writeHelmDocumentation({ ...bashOptions, commands });
    const completions = await readFile(path.join(bashDirectory, "completions.bash"), "utf8");
    assert.match(completions, /__complete/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
