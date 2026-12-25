import { CONFINED_PAGE_PARAM, HTML_PAGE_REPORT_METHODS } from "@t3tools/shared/htmlRender";

// Agent pages open without a click, and an agent that read private content can be steered into
// writing one. Page scripts and the previewed folder's own files load, but no web request or form
// post may name another host.
// Only CDNs with fixed or curated content: anyone can publish to jsDelivr and unpkg and watch the hits.
const LIBRARY_HOSTS = [
  "https://cdnjs.cloudflare.com",
  "https://cdn.tailwindcss.com",
  "https://code.jquery.com",
];
const FONT_STYLE_HOST = "https://fonts.googleapis.com";
const FONT_FILE_HOST = "https://fonts.gstatic.com";
const LIBRARIES = LIBRARY_HOSTS.join(" ");

/** `folderUrl` is the signed asset path that serves only the page's own folder and what is below it. */
export const htmlPageResourcePolicy = (folderUrl = "") =>
  [
    "default-src 'none'",
    `frame-src ${folderUrl || "'none'"}`,
    `script-src 'self' 'unsafe-inline' 'unsafe-eval' ${LIBRARIES}`,
    `style-src 'self' 'unsafe-inline' ${LIBRARIES} ${FONT_STYLE_HOST}`,
    `font-src 'self' data: ${LIBRARIES} ${FONT_FILE_HOST}`,
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    `connect-src data: blob: ${folderUrl}`.trimEnd(),
    "worker-src blob:",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");

// Chrome 152 and later: covers what the policy above cannot name (WebRTC, prerendering, DNS lookups).
// Redirects stay allowed because cdn.tailwindcss.com answers with one; the policy above still checks
// where a redirect ends up.
export const PAGE_CONNECTION_ALLOWLIST = `(response-origin ${[
  ...LIBRARY_HOSTS,
  FONT_STYLE_HOST,
  FONT_FILE_HOST,
]
  .map((host) => `"${host}"`)
  .join(" ")}); redirects=allow`;

/**
 * Only the document framing a page can stop it navigating away. The app cannot set that policy, since
 * it frames pages from every environment it connects to, so this server hands out the frame. It passes
 * only size and scroll reports without a click or key inside it, which the page cannot fake.
 */
export const CONFINED_PAGE_POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'self'";
export const CONFINED_PAGE_HTML = `<!doctype html><title>Preview</title><style>html,body,iframe{display:block;width:100%;height:100%;margin:0;border:0;overflow:hidden}</style><body><script>(function(){var f=document.createElement("iframe");f.allow="fullscreen";f.title=document.title;f.src=location.href.replace("${CONFINED_PAGE_PARAM}&","");addEventListener("message",function(e){var d=e.data,a=navigator.userActivation;if(e.source===parent)f.contentWindow.postMessage(d,"*");else if(e.source===f.contentWindow&&(!a||a.isActive||d&&${JSON.stringify(HTML_PAGE_REPORT_METHODS)}.indexOf(d.method)>-1))parent.postMessage(d,"*");});document.body.append(f);})();</script>`;
