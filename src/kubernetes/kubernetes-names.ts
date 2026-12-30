const label = "[a-z0-9]([-a-z0-9]*[a-z0-9])?";
const subdomain = `${label}(\\.${label})*`;
const serviceLabel = "[a-z]([-a-z0-9]*[a-z0-9])?";
const labelPattern = new RegExp(`^${label}$`, "u");
const subdomainPattern = new RegExp(`^${subdomain}$`, "u");
const serviceLabelPattern = new RegExp(`^${serviceLabel}$`, "u");

/** Explains why a name does not fit an object of this kind, with the wording of Kubernetes. */
export function kubernetesNameErrors(kind: string, name: string): string[] {
  switch (kind.toLowerCase()) {
    case "certificatesigningrequest": return [];
    case "role":
    case "clusterrole":
    case "rolebinding":
    case "clusterrolebinding":
      if (name === "." || name === "..") return [`may not be '${name}'`];
      return ["/", "%"].filter((text) => name.includes(text)).map((text) => `may not contain '${text}'`);
    case "service": return checkName(name, 63, serviceLabelPattern,
      "a DNS-1035 label must consist of lower case alphanumeric characters or '-', start with an alphabetic character, " +
      `and end with an alphanumeric character (e.g. 'my-name',  or 'abc-123', regex used for validation is '${serviceLabel}')`);
    case "namespace":
      return checkName(name, 63, labelPattern, subdomainPattern.test(name)
        ? "must not contain dots"
        : "a lowercase RFC 1123 label must consist of lower case alphanumeric characters or '-', and must start and end with an " +
          `alphanumeric character (e.g. 'my-name',  or '123-abc', regex used for validation is '${label}')`);
    default: return checkName(name, 253, subdomainPattern,
      "a lowercase RFC 1123 subdomain must consist of lower case alphanumeric characters, '-' or '.', and must start and end with an " +
      `alphanumeric character (e.g. 'example.com', regex used for validation is '${subdomain}')`);
  }
}

function checkName(name: string, maximumLength: number, pattern: RegExp, message: string): string[] {
  return [
    ...Buffer.byteLength(name) > maximumLength ? [`must be no more than ${maximumLength} characters`] : [],
    ...pattern.test(name) ? [] : [message],
  ];
}
