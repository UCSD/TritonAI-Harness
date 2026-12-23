export * from "@t3tools/shared/advertisedEndpoint";

const environmentBasePrefix = (baseUrl: string): string => {
  const url = new URL(baseUrl);
  const trimmed = url.pathname.replace(/\/+$/u, "");
  return trimmed === "" || trimmed === "/" ? "" : trimmed;
};

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const url = new URL(httpBaseUrl);
  const prefix = environmentBasePrefix(httpBaseUrl);
  const suffix = pathname.startsWith("/") ? pathname : `/${pathname}`;
  url.pathname = `${prefix}${suffix}`;
  url.search = "";
  url.hash = "";
  return url.toString();
};
