export const PREVIEW_SECURITY = Object.freeze({
  DEFAULT: "default",
  HTTPS: "https",
  LOCAL_HTTP: "local-http",
});

export const LOOPBACK_IMAGE_HOSTS = Object.freeze(["localhost", "127.0.0.1"]);

export function isPreviewSecurityLevel(level) {
  return Object.values(PREVIEW_SECURITY).includes(level);
}
