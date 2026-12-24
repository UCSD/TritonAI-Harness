import { CONFINED_PAGE_PARAM, OPEN_LINK_METHOD } from "@t3tools/shared/htmlRender";

// Agent pages open without a click, and an agent that read private content can be steered into
// writing one. Page scripts and the previewed folder's own files load, but no web request or form
// post may name another host. WebRTC is not covered: Chromium ignores the CSP webrtc directive.
// Only CDNs with fixed or curated content: anyone can publish to jsDelivr and unpkg and watch the hits.
const LIBRARY_HOSTS = [
  "https://cdnjs.cloudflare.com",
  "https://cdn.tailwindcss.com",
  "https://code.jquery.com",
].join(" ");

/** `folderUrl` is the signed asset path that serves only the page's own folder and what is below it. */
export const htmlPageResourcePolicy = (folderUrl = "") =>
  [
    "default-src 'none'",
    `frame-src ${folderUrl || "'none'"}`,
    `script-src 'self' 'unsafe-inline' 'unsafe-eval' ${LIBRARY_HOSTS}`,
    `style-src 'self' 'unsafe-inline' ${LIBRARY_HOSTS} https://fonts.googleapis.com`,
    `font-src 'self' data: ${LIBRARY_HOSTS} https://fonts.gstatic.com`,
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    `connect-src data: blob: ${folderUrl}`.trimEnd(),
    "worker-src blob:",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");

/**
 * A page's own policy cannot stop it navigating itself away; only the document framing it can. The
 * app cannot set that policy itself, since it frames pages from every environment it connects to,
 * so this server hands out the frame around its own pages.
 * Links pass only after a click or key inside this frame, which the page cannot fake.
 */
export const CONFINED_PAGE_POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'self'";
export const CONFINED_PAGE_HTML = `<!doctype html><title>Preview</title><style>html,body,iframe{display:block;width:100%;height:100%;margin:0;border:0;overflow:hidden}</style><body><script>(function(){var f=document.createElement("iframe");f.allow="fullscreen";f.src=location.href.replace("${CONFINED_PAGE_PARAM}&","");addEventListener("message",function(e){var d=e.data,a=navigator.userActivation;if(e.source===parent)f.contentWindow.postMessage(d,"*");else if(e.source===f.contentWindow&&!(d&&d.method==="${OPEN_LINK_METHOD}"&&a&&!a.isActive))parent.postMessage(d,"*");});document.body.append(f);})();</script>`;
