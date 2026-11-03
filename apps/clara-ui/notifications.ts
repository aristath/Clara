import { configureBrowserPushWorker } from "../clara-web/src/notifications/browser"

configureBrowserPushWorker("/generated/firebase-messaging-sw.min.js", "/")

export { enableBrowserPush, disableBrowserPush, syncBrowserPush } from "../clara-web/src/notifications/browser"
