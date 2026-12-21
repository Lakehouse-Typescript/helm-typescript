
This command inspects a chart (directory, file, or URL) and displays the contents
of the README file

Usage:
  helm show readme [CHART] [flags]

Flags:
      --ca-file string             verify certificates of HTTPS-enabled servers using this CA bundle
      --cert-file string           identify HTTPS client using this SSL certificate file
      --devel                      use development versions, too. Equivalent to version '>0.0.0-0'. If --version is set, this is ignored
  -h, --help                       help for readme
      --insecure-skip-tls-verify   skip tls certificate checks for the chart download
      --key-file string            identify HTTPS client using this SSL key file
      --keyring string             location of public keys used for verification (default "/__HELM_GNUPG_HOME__/pubring.gpg")
      --pass-credentials-all       pass --username/--password credentials across all registries/repositories
      --password string            chart repository password where to locate the requested chart
      --plain-http                 use insecure HTTP connections for the chart download
      --repo string                chart repository url where to locate the requested chart
      --username string            chart repository username where to locate the requested chart
      --verify                     verify the package before using it
      --version string             specify a version constraint for the chart version to use. This constraint can be a specific tag (e.g. 1.1.1) or it may reference a valid range (e.g. ^2.0.0). If this is not specified, the latest version is used

Global Flags:
      --burst-limit int                 client-side default throttling limit (default 314159)
      --color string                    use colored output (never, auto, always) (default "never")
      --colour string                   use colored output (never, auto, always) (default "never")
      --content-cache string            path to the directory containing cached content (e.g. charts) (default "/__HELM_CONTENT_CACHE__")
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
      --qps float32                     queries per second used when communicating with the Kubernetes API, not including bursting (default 31.4159)
      --registry-config string          path to the registry config file (default "/__HELM_REGISTRY_CONFIG__")
      --repository-cache string         path to the directory containing cached repository indexes (default "/__HELM_REPOSITORY_CACHE__")
      --repository-config string        path to the file containing repository names and URLs (default "/__HELM_REPOSITORY_CONFIG__")
