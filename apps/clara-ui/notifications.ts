import { configureBrowserPushWorker } from "./src/notifications/browser"

configureBrowserPushWorker("/generated/firebase-messaging-sw.min.js", "/")

export { enableBrowserPush, disableBrowserPush, syncBrowserPush } from "./src/notifications/browser"
