import { installBridge } from './bridge'

// The pages read `window.codeburn` as soon as they are loaded.
void installBridge(window).then(() => import('./start'))
